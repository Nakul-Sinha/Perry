import {randomBytes} from "node:crypto";
import type {Pool, PoolClient} from "pg";
import {parseAssessment, type CodeAssessment} from "@perry/review";
import {LifecycleStore, withRepositoryAccess} from "./lifecycle-store.ts";
import type {OwnerScope} from "./owner-store.ts";

export class ReportStoreError extends Error {
  constructor() {super("Protected report store operation failed."); this.name = "ReportStoreError";}
}

type Refs = {base: string; head: string};
type Report = {refs: Refs; assessment: CodeAssessment};
const id = /^[1-9][0-9]{0,19}$/;
const opaque = /^[A-Za-z0-9_-]{43}$/;
const sha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
function validateScope(scope: OwnerScope) {
  if (!scope || ![scope.appId, scope.installationId, scope.repoId].every(value => typeof value === "string" && id.test(value))) throw new ReportStoreError();
}
function validateReport(refs: Refs, value: unknown): Report {
  if (!refs || typeof refs.base !== "string" || typeof refs.head !== "string" || !sha.test(refs.base)
    || !sha.test(refs.head) || refs.base.length !== refs.head.length) throw new ReportStoreError();
  const assessment = parseAssessment(value, refs);
  if (!assessment.snapshot) throw new ReportStoreError();
  return {refs: {base: refs.base, head: refs.head}, assessment};
}

/** Storage does not authorize readers or establish whether content is safe to disclose. */
export class ReportStore {
  private readonly pool: Pool;
  constructor(pool: Pool) {this.pool = pool;}

  async init(): Promise<void> {
    try {
      await new LifecycleStore(this.pool).init();
      await this.pool.query(`
        SELECT pg_advisory_xact_lock(185310, 0);
        CREATE TABLE IF NOT EXISTS perry_protected_reports (
          id text PRIMARY KEY, app_id text NOT NULL, installation_id text NOT NULL, repo_id text NOT NULL,
          mention_id bigint NOT NULL UNIQUE REFERENCES perry_mentions(id),
          base_sha text NOT NULL, head_sha text NOT NULL, assessment jsonb NOT NULL,
          created_at timestamptz NOT NULL DEFAULT clock_timestamp()
        );
      `);
    } catch {throw new ReportStoreError();}
  }

  /** Caller must perform the disclosure check before invoking this method. */
  async create(scope: OwnerScope, input: {mentionId: string; refs: Refs; assessment: CodeAssessment}): Promise<{id: string}> {
    try {
      return await withRepositoryAccess(this.pool, scope, client => this.createWithClient(client, scope, input));
    } catch {throw new ReportStoreError();}
  }

  /** Caller must hold the repository lifecycle fence; the caller checks disclosure. */
  async createWithClient(client: PoolClient, scope: OwnerScope, input: {mentionId: string; refs: Refs; assessment: CodeAssessment}): Promise<{id: string}> {
    try {
      validateScope(scope);
      if (typeof input.mentionId !== "string" || !id.test(input.mentionId)) throw new ReportStoreError();
      const report = validateReport(input.refs, input.assessment);
      const reportId = randomBytes(32).toString("base64url");
      const result = await client.query<{id: string}>(`
          INSERT INTO perry_protected_reports (id,app_id,installation_id,repo_id,mention_id,base_sha,head_sha,assessment)
          SELECT $1,$2,$3,$4,m.id,$6,$7,$8::jsonb FROM perry_mentions m
          WHERE m.id=$5::bigint AND m.request->>'kind'='review'
            AND m.request->>'installationId'=$3 AND m.request->>'repoId'=$4
            AND m.result->'refs'->>'base'=$6 AND m.result->'refs'->>'head'=$7
            AND m.result->'bodies'->'assessment'=$8::jsonb
          ON CONFLICT (mention_id) DO UPDATE SET mention_id=perry_protected_reports.mention_id
          WHERE perry_protected_reports.app_id=EXCLUDED.app_id AND perry_protected_reports.installation_id=EXCLUDED.installation_id
            AND perry_protected_reports.repo_id=EXCLUDED.repo_id AND perry_protected_reports.base_sha=EXCLUDED.base_sha
            AND perry_protected_reports.head_sha=EXCLUDED.head_sha AND perry_protected_reports.assessment=EXCLUDED.assessment
          RETURNING id
        `, [reportId, scope.appId, scope.installationId, scope.repoId, input.mentionId, report.refs.base, report.refs.head, JSON.stringify(report.assessment)]);
      if (!result.rows[0]) throw new ReportStoreError();
      return result.rows[0];
    } catch {throw new ReportStoreError();}
  }

  /** Caller must hold the owner session and repository lifecycle authorization transaction. */
  async getWithClient(client: PoolClient, scope: OwnerScope, reportId: string): Promise<Report | null> {
    try {
      validateScope(scope);
      if (typeof reportId !== "string" || !opaque.test(reportId)) return null;
      const result = await client.query<{base_sha: string; head_sha: string; assessment: unknown}>(`
        SELECT base_sha,head_sha,assessment FROM perry_protected_reports
        WHERE id=$1 AND app_id=$2 AND installation_id=$3 AND repo_id=$4
      `, [reportId, scope.appId, scope.installationId, scope.repoId]);
      const row = result.rows[0];
      return row ? validateReport({base: row.base_sha, head: row.head_sha}, row.assessment) : null;
    } catch {throw new ReportStoreError();}
  }
}

