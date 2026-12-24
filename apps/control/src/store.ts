import type { Pool, PoolClient } from "pg";
import type { MentionRequest } from "./intake.ts";
import type { Observation, PublishedReview, ReviewWatch } from "./worker.ts";
import type { ReadinessRevision } from "./readiness.ts";
import { parseAssessment, type CodeAssessment } from "@perry/review";
import { RESULT_BYTES } from "./review-result.ts";
import { assertRepositoryActive, LifecycleError, LifecycleStore, repositoryScope, withRepositoryAccess } from "./lifecycle-store.ts";
import type { RunnerScope } from "./pairing-store.ts";
import type { RemoteReceipt } from "./remote-receipt.ts";
import { RemoteConsumptionConnectionError, saveRemoteConsumption } from "./remote-consumption.ts";
import { ReportStore } from "./report-store.ts";
import { decodeDisclosableAssessment } from "./report-disclosure.ts";
import type { Refs } from "./worker.ts";

type Slot = "summary" | "findings" | "answer";
export interface Job {
  readonly signal: AbortSignal;
  loadResult<T>(): Promise<T | null>;
  saveResult<T>(result: T, receipt?: RemoteReceipt, operationSignal?: AbortSignal): Promise<void>;
  createProtectedReport?(refs: Refs, assessment: CodeAssessment): Promise<string | null>;
  getSlot(slot: Slot): Promise<string | null>;
  markCreating(slot: Slot): Promise<void>;
  saveSlot(slot: Slot, commentId: string): Promise<void>;
}

const maxAttempts = 5;
const ddl = `
  CREATE TABLE IF NOT EXISTS perry_deliveries (id text PRIMARY KEY);
  ALTER TABLE perry_deliveries ADD COLUMN IF NOT EXISTS installation_id text;
  ALTER TABLE perry_deliveries ADD COLUMN IF NOT EXISTS repo_id text;
  ALTER TABLE perry_deliveries ADD COLUMN IF NOT EXISTS mention_id bigint;
  ALTER TABLE perry_deliveries ADD COLUMN IF NOT EXISTS received_at timestamptz;
  CREATE TABLE IF NOT EXISTS perry_mention_tombstones (
    scope text NOT NULL,
    comment_id text NOT NULL,
    PRIMARY KEY (scope, comment_id)
  );
  CREATE TABLE IF NOT EXISTS perry_mentions (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    scope text NOT NULL,
    comment_id text NOT NULL,
    request jsonb NOT NULL,
    result jsonb,
    state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'done', 'failed')),
    attempts integer NOT NULL DEFAULT 0,
    available_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (scope, comment_id)
  );
  ALTER TABLE perry_mentions ADD COLUMN IF NOT EXISTS completed_at timestamptz;
  ALTER TABLE perry_mentions ADD COLUMN IF NOT EXISTS retention_observed_at timestamptz;
  CREATE INDEX IF NOT EXISTS perry_queue_heads ON perry_mentions (scope, id) WHERE state <> 'done';
  CREATE TABLE IF NOT EXISTS perry_retention_cursors (
    installation_id text NOT NULL,
    repo_id text NOT NULL,
    last_id bigint NOT NULL DEFAULT 0,
    high_id bigint,
    PRIMARY KEY (installation_id, repo_id)
  );
  CREATE TABLE IF NOT EXISTS perry_slots (
    scope text NOT NULL,
    name text NOT NULL,
    comment_id text NOT NULL,
    PRIMARY KEY (scope, name)
  );
  CREATE TABLE IF NOT EXISTS perry_review_watches (
    scope text PRIMARY KEY,
    mention_id bigint NOT NULL REFERENCES perry_mentions(id),
    reviewed jsonb NOT NULL,
    observed jsonb,
    due_at timestamptz,
    failures integer NOT NULL DEFAULT 0
  );
  ALTER TABLE perry_review_watches ADD COLUMN IF NOT EXISTS readiness jsonb;
  ALTER TABLE perry_review_watches ADD COLUMN IF NOT EXISTS pending_readiness jsonb;
  CREATE INDEX IF NOT EXISTS perry_watch_due ON perry_review_watches (due_at) WHERE due_at IS NOT NULL;
  INSERT INTO perry_review_watches (scope, mention_id, reviewed, due_at)
  SELECT DISTINCT ON (m.scope) m.scope, m.id, m.result->'refs', now() + interval '5 minutes'
  FROM perry_mentions m
  WHERE m.state = 'done' AND m.request->>'kind' = 'review' AND m.result->'bodies' ? 'summary'
    AND m.result->'refs'->>'base' ~ '^[0-9a-f]{40}$' AND m.result->'refs'->>'head' ~ '^[0-9a-f]{40}$'
    AND NOT EXISTS (SELECT 1 FROM perry_review_watches w WHERE w.scope = m.scope)
  ORDER BY m.scope, m.id DESC ON CONFLICT DO NOTHING;
`;

type ReportOptions = Readonly<{appId: string; origin: string}>;

function createJob(client: PoolClient, id: string, scope: string, request: MentionRequest, signal: AbortSignal,
  reports?: {store: ReportStore; options: ReportOptions}): Job {
  const slotName = (slot: Slot) => {
    signal.throwIfAborted();
    if (request.kind === "review" && (slot === "summary" || slot === "findings")) return slot;
    if (request.kind !== "review" && slot === "answer") return "answer:" + request.commentId;
    throw new Error("The request cannot publish to this comment slot.");
  };
  return {
    signal,
    async loadResult<T>() {
      signal.throwIfAborted();
      const result = await client.query<{result: T | null}>("SELECT result FROM perry_mentions WHERE id = $1", [id]);
      return result.rows[0]!.result;
    },
    async saveResult(value, receipt, operationSignal) {
      const active = operationSignal ? AbortSignal.any([signal, operationSignal]) : signal;
      active.throwIfAborted();
      if (receipt) return saveRemoteConsumption(client, id, request, value, receipt, active);
      const json = JSON.stringify(value);
      if (!json || json === "null" || Buffer.byteLength(json) > RESULT_BYTES) throw new Error("Invalid stored result.");
      const saved = await client.query(`
        UPDATE perry_mentions SET result = $2::jsonb
        WHERE id = $1 AND (result IS NULL OR result = $2::jsonb)
      `, [id, json]);
      if (saved.rowCount !== 1) throw new Error("The stored result is immutable.");
    },
    async createProtectedReport(refs, assessment) {
      signal.throwIfAborted();
      if (!reports || request.kind !== "review") return null;
      const checked = decodeDisclosableAssessment(assessment);
      if (!checked) return null;
      const report = await reports.store.createWithClient(client,
        {appId: reports.options.appId, installationId: request.installationId, repoId: request.repoId},
        {mentionId: id, refs, assessment: checked});
      signal.throwIfAborted();
      return reports.options.origin + "/owner/reports/" + report.id;
    },
    async getSlot(slot) {
      const row = await client.query<{comment_id: string}>(
        "SELECT comment_id FROM perry_slots WHERE scope = $1 AND name = $2", [scope, slotName(slot)],
      );
      return row.rows[0]?.comment_id ?? null;
    },
    async markCreating(slot) {
      const created = await client.query(`
        INSERT INTO perry_slots (scope, name, comment_id) VALUES ($1, $2, 'creating')
        ON CONFLICT DO NOTHING
      `, [scope, slotName(slot)]);
      if (created.rowCount !== 1) throw new Error("The comment slot already exists. Reconcile it before publishing.");
    },
    async saveSlot(slot, commentId) {
      if (!/^[1-9][0-9]*$/.test(commentId)) throw new Error("Expected a GitHub comment ID.");
      const saved = await client.query(`
        UPDATE perry_slots SET comment_id = $3
        WHERE scope = $1 AND name = $2 AND comment_id IN ('creating', $3)
      `, [scope, slotName(slot), commentId]);
      if (saved.rowCount !== 1) throw new Error("Cannot replace the comment slot owner.");
    },
  };
}

export class Store {
  private readonly pool: Pool;
  private readonly reports?: {store: ReportStore; options: ReportOptions};
  constructor(pool: Pool, options?: ReportOptions) {
    this.pool = pool;
    if (options) {
      let origin: URL;
      try { origin = new URL(options.origin); } catch { throw new Error("Invalid protected report origin."); }
      if (!/^[1-9][0-9]{0,19}$/.test(options.appId) || options.origin.length > 300 || origin.protocol !== "https:"
        || origin.origin !== options.origin || origin.username || origin.password) throw new Error("Invalid protected report configuration.");
      this.reports = {store: new ReportStore(pool), options: {appId: options.appId, origin: options.origin}};
    }
  }

  async init(): Promise<void> {
    await new LifecycleStore(this.pool).init();
    // The implicit transaction includes the startup lock and all DDL.
    await this.pool.query("SELECT pg_advisory_xact_lock(185299, 0);" + ddl);
  }

  async accept(deliveryId: string, request: MentionRequest): Promise<void> {
    const scope = JSON.stringify([request.installationId, request.repoId, request.number]);
    // Serialize admission for one thread so visible jobs have stable commit order.
    // Admission and processing use distinct lock namespaces.
    await withRepositoryAccess(this.pool, request, async client => {
      // Take the lock before the statements below acquire their snapshots.
      await client.query("SELECT pg_advisory_xact_lock(185300, hashtext($1))", [scope]);
      const received = await client.query(`
        INSERT INTO perry_deliveries (id, installation_id, repo_id, received_at)
        VALUES ($1, $2, $3, clock_timestamp()) ON CONFLICT DO NOTHING RETURNING id
      `, [deliveryId, request.installationId, request.repoId]);
      if (!received.rowCount) return;
      const retired = await client.query("SELECT 1 FROM perry_mention_tombstones WHERE scope=$1 AND comment_id=$2", [scope, request.commentId]);
      if (retired.rowCount) return;
      await client.query(`INSERT INTO perry_mentions (scope, comment_id, request) VALUES ($1, $2, $3::jsonb)
        ON CONFLICT (scope, comment_id) DO NOTHING`, [scope, request.commentId, JSON.stringify(request)]);
      const mention = await client.query<{id: string}>("SELECT id FROM perry_mentions WHERE scope=$1 AND comment_id=$2", [scope, request.commentId]);
      if (!mention.rows[0]) throw new Error("Could not map delivery to mention.");
      await client.query("UPDATE perry_deliveries SET mention_id=$2 WHERE id=$1", [deliveryId, mention.rows[0].id]);
    });
  }

  async retryFailed(installationId: string, repoId: string, number: number, commentId: string): Promise<boolean> {
    const row = await this.pool.query(`
      UPDATE perry_mentions SET state = 'pending', completed_at = NULL, retention_observed_at = NULL, available_at = now(), attempts = 0
      WHERE scope = $1 AND comment_id = $2 AND state = 'failed'
    `, [JSON.stringify([installationId, repoId, number]), commentId]);
    return row.rowCount === 1;
  }

  private async session<T>(run: (client: PoolClient, signal: AbortSignal) => Promise<T>, repository?: RunnerScope): Promise<T> {
    const client = await this.pool.connect();
    const lifetime = new AbortController();
    const lost = () => lifetime.abort(new Error("The PostgreSQL publisher session closed."));
    client.on("error", lost);
    client.on("end", lost);
    let destroy = false;
    let key: string | undefined;
    try {
      if (repository) {
        key = repositoryScope(repository);
        const row = await client.query<{locked: boolean}>("SELECT pg_try_advisory_lock_shared(185308, hashtext($1)) AS locked", [key]);
        if (!row.rows[0]!.locked) throw new LifecycleError("A repository lifecycle action is in progress.");
        await assertRepositoryActive(client, repository);
      }
      return await run(client, lifetime.signal);
    } catch (error) {
      destroy = true;
      throw error;
    } finally {
      if (key && !destroy) {
        try { await client.query("SELECT pg_advisory_unlock_shared(185308, hashtext($1))", [key]); }
        catch { destroy = true; }
      }
      lifetime.abort();
      client.removeListener("error", lost);
      client.removeListener("end", lost);
      client.release(destroy);
    }
  }

  async workOne(process: (request: MentionRequest, job: Job) => Promise<void | PublishedReview>, repository?: { installationId: string; repoId: string }): Promise<boolean> {
    return this.session(async (client, signal) => {
      let after = "0";
      while (!signal.aborted) {
        const candidates = await client.query<{id: string; scope: string}>(`
          SELECT j.id, j.scope FROM perry_mentions j
          WHERE j.id > $1 AND j.state = 'pending' AND j.available_at <= now()
            AND ($2::text IS NULL OR (j.request->>'installationId' = $2 AND j.request->>'repoId' = $3))
            AND NOT EXISTS (SELECT 1 FROM perry_mentions p WHERE p.scope = j.scope AND p.id < j.id AND p.state <> 'done')
            AND (j.request->>'kind' <> 'review' OR NOT EXISTS (
              SELECT 1 FROM perry_review_watches w WHERE w.scope = j.scope AND (w.observed IS NOT NULL OR w.pending_readiness IS NOT NULL)
            ))
          ORDER BY j.id LIMIT 16
        `, [after, repository?.installationId ?? null, repository?.repoId ?? null]);
        if (!candidates.rowCount) return false;
        for (const { id, scope } of candidates.rows) {
          after = id;
          const lock = await client.query<{locked:boolean}>(
            "SELECT pg_try_advisory_lock(185301, hashtext($1)) AS locked", [scope],
          );
          if (!lock.rows[0]!.locked) continue;
          try {
            // Recheck state inside the session lock. The candidate could have
            // completed between discovery and lock acquisition.
            const claimed = await client.query<{request:MentionRequest; attempts:number}>(`
              UPDATE perry_mentions SET attempts = attempts + 1, retention_observed_at = NULL
              WHERE id = $1 AND state = 'pending' AND available_at <= now()
                AND (request->>'kind' <> 'review' OR NOT EXISTS (
                  SELECT 1 FROM perry_review_watches w WHERE w.scope = perry_mentions.scope AND (w.observed IS NOT NULL OR w.pending_readiness IS NOT NULL)
                ))
              RETURNING request, attempts
            `, [id]);
            const row = claimed.rows[0];
            if (!row) continue;
            if (row.attempts <= maxAttempts) {
              try {
                const fencedReports = repository && repository.installationId === row.request.installationId && repository.repoId === row.request.repoId
                  ? this.reports : undefined;
                const refs = await process(row.request, createJob(client, id, scope, row.request, signal, fencedReports));
                signal.throwIfAborted();
                if (refs && row.request.kind === "review") {
                  const {readiness = null, ...reviewed} = refs;
                  await client.query(`
                    WITH finished AS (UPDATE perry_mentions SET state = 'done', completed_at = clock_timestamp() WHERE id = $1 RETURNING id, scope)
                    INSERT INTO perry_review_watches(scope, mention_id, reviewed, readiness, due_at)
                    SELECT scope, id, $2::jsonb, $3::jsonb, now() + interval '5 minutes' FROM finished
                    ON CONFLICT (scope) DO UPDATE SET mention_id = EXCLUDED.mention_id, reviewed = EXCLUDED.reviewed,
                      observed = NULL, pending_readiness = NULL, readiness = EXCLUDED.readiness, due_at = EXCLUDED.due_at, failures = 0
                  `, [id, JSON.stringify(reviewed), JSON.stringify(readiness)]);
                } else await client.query("UPDATE perry_mentions SET state = 'done', completed_at = clock_timestamp() WHERE id = $1", [id]);
                return true;
              } catch (error) {
                if (signal.aborted || error instanceof RemoteConsumptionConnectionError) throw error;
                if (row.attempts < maxAttempts) {
                  await client.query(`
                    UPDATE perry_mentions SET available_at = now() + $2 * interval '1 second' WHERE id = $1
                  `, [id, 2 ** row.attempts]);
                  return true;
                }
              }
            }
            // Quarantine this thread until an operator reconciles the failed
            // publication. Later jobs must not overtake an ambiguous old write.
            await client.query("UPDATE perry_mentions SET state = 'failed' WHERE id = $1", [id]);
            return true;
          } finally {
            if (!signal.aborted) {
              await client.query("SELECT pg_advisory_unlock(185301, hashtext($1))", [scope]);
            }
          }
        }
      }
      throw signal.reason;
    }, repository);
  }

  async pollOne(repository: {installationId: string; repoId: string}, check: (watch: ReviewWatch) => Promise<boolean>) {
    return this.session(async (client, signal) => {
      // A queued review takes precedence until a stale write is in flight.
      // Then writers must finish reconciliation before publishing a newer pair.
      const eligible = `w.due_at <= now() AND (w.observed IS NOT NULL OR w.pending_readiness IS NOT NULL OR NOT EXISTS (
        SELECT 1 FROM perry_mentions n WHERE n.scope = w.scope AND n.id > w.mention_id
          AND n.request->>'kind' = 'review' AND n.state <> 'done'))`;
      const args = [repository.installationId, repository.repoId];
      const candidates = await client.query<{scope:string; id:string}>(`
        SELECT w.scope, m.id FROM perry_review_watches w JOIN perry_mentions m ON m.id = w.mention_id
        WHERE m.request->>'installationId' = $1 AND m.request->>'repoId' = $2 AND ${eligible}
        ORDER BY w.due_at, w.mention_id LIMIT 16
      `, args);
      for (const {scope, id} of candidates.rows) {
        const acquired = await client.query<{locked:boolean}>("SELECT pg_try_advisory_lock(185301, hashtext($1)) AS locked", [scope]);
        if (!acquired.rows[0]!.locked) continue;
        try {
          const selected = await client.query<{
            request:MentionRequest; refs:PublishedReview; observed:Observation|null; summary:string|null; findings:string|null;
            assessmentSummary:string|null; codeAssessment:CodeAssessment|null; readiness:ReadinessRevision|null; pendingReadiness:ReadinessRevision|null;
          }>(`
            SELECT m.request, w.reviewed AS refs, w.observed, s.comment_id AS summary, f.comment_id AS findings,
              m.result->'bodies'->>'summary' AS "assessmentSummary", m.result->'bodies'->'assessment' AS "codeAssessment",
              w.readiness, w.pending_readiness AS "pendingReadiness"
            FROM perry_review_watches w JOIN perry_mentions m ON m.id = w.mention_id
            LEFT JOIN perry_slots s ON s.scope = w.scope AND s.name = 'summary'
            LEFT JOIN perry_slots f ON f.scope = w.scope AND f.name = 'findings'
            WHERE w.scope = $1 AND w.mention_id = $2 AND ${eligible}
          `, [scope, id]);
          const row = selected.rows[0];
          if (!row) continue;
          try {
            if (!row.summary || !row.findings || !/^\d+$/.test(row.summary) || !/^\d+$/.test(row.findings) || !row.assessmentSummary) {
              throw new Error("Both owned slots are required for review maintenance.");
            }
            const retired = await check({
              ...row, summary: row.summary, findings: row.findings, assessmentSummary: row.assessmentSummary,
              codeAssessment: row.codeAssessment ? parseAssessment(row.codeAssessment, row.refs) : null, signal,
              async begin(observed) {
                signal.throwIfAborted();
                const saved = await client.query(`
                  UPDATE perry_review_watches w SET observed = $3::jsonb
                  WHERE w.scope = $1 AND w.mention_id = $2 AND w.observed IS NULL AND ${eligible}
                `, [scope, id, JSON.stringify(observed)]);
                return saved.rowCount === 1;
              },
              async beginReadiness(revision) {
                signal.throwIfAborted();
                const saved = await client.query(`
                  UPDATE perry_review_watches w SET pending_readiness = $3::jsonb
                  WHERE w.scope = $1 AND w.mention_id = $2 AND w.observed IS NULL AND w.pending_readiness IS NULL AND ${eligible}
                `, [scope, id, JSON.stringify(revision)]);
                return saved.rowCount === 1;
              },
              async finishReadiness() {
                signal.throwIfAborted();
                const saved = await client.query(`
                  UPDATE perry_review_watches SET readiness = pending_readiness, pending_readiness = NULL
                  WHERE scope = $1 AND mention_id = $2 AND pending_readiness IS NOT NULL
                `, [scope, id]);
                if (saved.rowCount !== 1) throw new Error("No matching readiness publication is pending.");
              },
            });
            signal.throwIfAborted();
            await client.query(`
              UPDATE perry_review_watches SET observed = NULL, failures = 0,
                pending_readiness = CASE WHEN $3::boolean THEN NULL ELSE pending_readiness END,
                due_at = CASE WHEN $3::boolean THEN NULL ELSE now() + interval '5 minutes' END
              WHERE scope = $1 AND mention_id = $2
            `, [scope, id, retired]);
          } catch (error) {
            if (signal.aborted) throw error;
            // Persist bounded backoff across restarts. A partial publication
            // retains its observation until both owned comments are confirmed.
            await client.query(`
              UPDATE perry_review_watches SET failures = least(failures + 1, 6),
                due_at = now() + least(60, 2 ^ least(failures, 6)) * interval '1 minute'
              WHERE scope = $1 AND mention_id = $2
            `, [scope, id]);
          }
          return true;
        } finally {
          if (!signal.aborted) await client.query("SELECT pg_advisory_unlock(185301, hashtext($1))", [scope]);
        }
      }
      return false;
    }, repository);
  }
}
