import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import type { MentionRequest } from "./intake.ts";
import type { RunnerScope } from "./pairing-store.ts";
import type { Bodies, Refs } from "./worker.ts";
import { COMMENT_BUDGET_BYTES, parseAssessment } from "@perry/review";
import { decodeReview } from "./review-result.ts";

export interface RemoteClaim {
  jobId: string;
  leaseToken: string;
  request: MentionRequest;
  refs: Refs;
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const leaseFormat = /^[A-Za-z0-9_-]{43}$/;
const digest = (token: string) => createHash("sha256").update(token).digest("hex");
const leaseDuration = "interval '90 seconds'";

// A shared row lock orders runner mutations against operator revocation.
const activeRunner = `
  WITH active_runner AS MATERIALIZED (
    SELECT id FROM perry_runners
    WHERE installation_id = $1 AND repo_id = $2 AND id = $3 AND revoked_at IS NULL
    FOR SHARE
  )`;
const ownedLease = activeRunner + `, owned AS MATERIALIZED (
    SELECT j.id, j.lease_until, j.expires_at, j.request->>'kind' AS kind, j.result, j.base_sha, j.head_sha
    FROM active_runner r JOIN perry_remote_jobs j ON j.runner_id = r.id
    WHERE j.installation_id = $1 AND j.repo_id = $2 AND j.id = $4 AND j.lease_digest = $5 AND NOT j.cancelled
    FOR UPDATE OF j
  )`;

function checkedResult(bodies: unknown): {kind: "review" | "question"; bodies: object} | null {
  if (bodies === null || typeof bodies !== "object" || Array.isArray(bodies)) return null;
  const fields = Object.keys(bodies);
  const data = bodies as Record<string, unknown>;
  if (fields.length === 1 && fields[0] === "answer" && typeof data.answer === "string" && data.answer.startsWith("## Perry answer\n\n")
    && Buffer.byteLength(data.answer) <= COMMENT_BUDGET_BYTES && !/[\u0000\uD800-\uDFFF]/u.test(data.answer)) return {kind: "question", bodies: {answer: data.answer}};
  if (fields.length === 1 && fields[0] === "assessment") {
    try {return {kind: "review", bodies: {assessment: parseAssessment(data.assessment)}};}
    catch {return null;}
  }
  return null;
  return null;
}

export class RemoteStore {
  private readonly pool: Pool;
  constructor(pool: Pool) { this.pool = pool; }

  async init(): Promise<void> {
    await this.pool.query(`
      SELECT pg_advisory_xact_lock(185305, 0);
      CREATE TABLE IF NOT EXISTS perry_remote_jobs (
        id uuid PRIMARY KEY,
        installation_id text NOT NULL,
        repo_id text NOT NULL,
        comment_id text NOT NULL,
        base_sha text NOT NULL,
        head_sha text NOT NULL,
        same_repository boolean,
        request jsonb NOT NULL,
        queued_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        expires_at timestamptz NOT NULL DEFAULT (clock_timestamp() + interval '20 minutes'),
        runner_id uuid,
        lease_digest text,
        lease_until timestamptz,
        result jsonb,
        cancelled boolean NOT NULL DEFAULT false,
        UNIQUE (installation_id, repo_id, comment_id, base_sha, head_sha)
      );
      CREATE INDEX IF NOT EXISTS perry_remote_pending
        ON perry_remote_jobs (installation_id, repo_id, queued_at, id) WHERE NOT cancelled AND result IS NULL;
    `);
  }

  async enqueue(request: MentionRequest, refs: Refs): Promise<string> {
    if (request.kind === "clarification" || ![refs.base, refs.head].every(sha => /^[0-9a-f]{40}$/.test(sha))) {
      throw new Error("A remote assessment requires a review or question pinned to source commits.");
    }
    const row = await this.pool.query<{id: string}>(`
      INSERT INTO perry_remote_jobs AS j
        (id, installation_id, repo_id, comment_id, base_sha, head_sha, same_repository, request)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
      ON CONFLICT (installation_id, repo_id, comment_id, base_sha, head_sha) DO UPDATE SET id = j.id
        WHERE j.request = EXCLUDED.request AND j.same_repository IS NOT DISTINCT FROM EXCLUDED.same_repository
      RETURNING id
    `, [randomUUID(), request.installationId, request.repoId, request.commentId, refs.base, refs.head,
      refs.sameRepository ?? null, JSON.stringify(request)]);
    if (!row.rows[0]) throw new Error("The remote job identity conflicts with a stored request.");
    return row.rows[0].id;
  }

  async claim(scope: RunnerScope, runnerId: string): Promise<RemoteClaim | null> {
    if (!uuid.test(runnerId)) return null;
    const token = randomBytes(32).toString("base64url");
    const row = await this.pool.query<{id: string; request: MentionRequest; base_sha: string; head_sha: string; same_repository: boolean | null}>(activeRunner + `,
      next_job AS (
        SELECT j.id FROM active_runner CROSS JOIN perry_remote_jobs j
        WHERE j.installation_id = $1 AND j.repo_id = $2 AND NOT j.cancelled AND j.result IS NULL AND j.expires_at > clock_timestamp()
          AND (j.lease_until IS NULL OR j.lease_until <= clock_timestamp())
        ORDER BY j.queued_at, j.id LIMIT 1 FOR UPDATE OF j SKIP LOCKED
      )
      UPDATE perry_remote_jobs j SET runner_id = $3, lease_digest = $4, lease_until = least(j.expires_at, clock_timestamp() + ${leaseDuration})
      FROM next_job WHERE j.id = next_job.id
      RETURNING j.id, j.request, j.base_sha, j.head_sha, j.same_repository
    `, [scope.installationId, scope.repoId, runnerId, digest(token)]);
    const job = row.rows[0];
    if (!job) return null;
    const refs: Refs = {base: job.base_sha, head: job.head_sha};
    if (job.same_repository !== null) refs.sameRepository = job.same_repository;
    return {jobId: job.id, leaseToken: token, request: job.request, refs};
  }

  async heartbeat(scope: RunnerScope, runnerId: string, jobId: string, leaseToken: string): Promise<boolean> {
    if (!uuid.test(runnerId) || !uuid.test(jobId) || !leaseFormat.test(leaseToken)) return false;
    // Check the database clock after acquiring the job lock, including time spent waiting.
    const updated = await this.pool.query(ownedLease + `
      UPDATE perry_remote_jobs j SET lease_until = least(owned.expires_at, clock_timestamp() + ${leaseDuration})
      FROM owned WHERE j.id = owned.id AND owned.result IS NULL AND least(owned.lease_until, owned.expires_at) > clock_timestamp()
    `, [scope.installationId, scope.repoId, runnerId, jobId, digest(leaseToken)]);
    return updated.rowCount === 1;
  }

  async complete(scope: RunnerScope, runnerId: string, jobId: string, leaseToken: string, bodies: unknown): Promise<boolean> {
    const checked = checkedResult(bodies);
    if (!checked || !uuid.test(runnerId) || !uuid.test(jobId) || !leaseFormat.test(leaseToken)) return false;
    // Keep the digest as a receipt so the winning runner can retry a lost acknowledgement.
    const saved = await this.pool.query(ownedLease + `, saved AS (
      UPDATE perry_remote_jobs j SET result = $7::jsonb, lease_until = NULL
      FROM owned WHERE j.id = owned.id AND owned.result IS NULL AND least(owned.lease_until, owned.expires_at) > clock_timestamp() AND owned.kind = $6
        AND ($6 = 'question' OR $7::jsonb->'assessment'->'snapshot' = 'null'::jsonb OR
          ($7::jsonb->'assessment'->'snapshot'->>'base' = owned.base_sha AND $7::jsonb->'assessment'->'snapshot'->>'head' = owned.head_sha))
      RETURNING j.id
    )
      SELECT id FROM saved UNION ALL SELECT id FROM owned WHERE result = $7::jsonb
    `, [scope.installationId, scope.repoId, runnerId, jobId, digest(leaseToken), checked.kind, JSON.stringify(checked.bodies)]);
    return saved.rowCount === 1;
  }

  async result(jobId: string): Promise<Bodies | null> {
    const row = await this.pool.query<{result: Bodies | {assessment: unknown} | null; cancelled: boolean; base_sha: string; head_sha: string}>(`
      WITH job AS MATERIALIZED (
        SELECT id, result, cancelled, expires_at, base_sha, head_sha FROM perry_remote_jobs WHERE id = $1 FOR UPDATE
      ), expired AS (
        UPDATE perry_remote_jobs j SET cancelled = true, runner_id = NULL, lease_digest = NULL, lease_until = NULL
        FROM job WHERE j.id = job.id AND job.result IS NULL AND NOT job.cancelled AND job.expires_at <= clock_timestamp()
        RETURNING j.id
      )
      SELECT result, base_sha, head_sha, (cancelled OR EXISTS (SELECT 1 FROM expired)) AS cancelled FROM job
    `, [jobId]);
    if (row.rows[0]?.cancelled) throw new Error("The remote assessment was cancelled.");
    const job = row.rows[0];
    if (!job?.result) return null;
    return "answer" in job.result ? job.result : decodeReview(job.result, {base: job.base_sha, head: job.head_sha});
  }

  async cancel(jobId: string): Promise<void> {
    await this.pool.query(`
      UPDATE perry_remote_jobs SET cancelled = true, runner_id = NULL, lease_digest = NULL, lease_until = NULL
      WHERE id = $1 AND result IS NULL AND NOT cancelled
    `, [jobId]);
  }
}
