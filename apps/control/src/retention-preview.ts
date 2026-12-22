import type {Pool} from "pg";
import {assertRepositoryActive, LifecycleError, repositoryScope} from "./lifecycle-store.ts";
import type {RunnerScope} from "./pairing-store.ts";

export class RetentionPreviewError extends Error {
  constructor() {super("Retention preview is unavailable. Check the database and schema version.");}
}

export interface RetentionPreview {
  scanned: number;
  scoped: number;
  pending: number;
  failed: number;
  done: number;
  missingObservation: number;
  apparentOlderThan30Days: number;
  nextCursor: string | null;
}

// Counts are a changing sample, not deletion eligibility or a retention guarantee.
export async function retentionPreview(pool: Pool, scope: RunnerScope, after = "0", limit = 1000): Promise<RetentionPreview> {
  const key = repositoryScope(scope);
  if (typeof after !== "string" || !/^(0|[1-9]\d{0,18})$/.test(after) || BigInt(after) > 9223372036854775807n
    || !Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw new RetentionPreviewError();
  const prefix = JSON.stringify([scope.installationId,scope.repoId]).slice(0,-1) + ",";
  const client = await pool.connect().catch(() => {throw new RetentionPreviewError();});
  let discard = false;
  try {
    await client.query("BEGIN READ ONLY");
    await client.query("SET LOCAL statement_timeout = '5s'");
    await client.query("SELECT pg_advisory_xact_lock_shared(185308, hashtext($1))", [key]);
    await assertRepositoryActive(client, scope);
    const scan = await client.query<{id:string}>("SELECT id FROM perry_mentions WHERE id > $1::bigint ORDER BY id LIMIT $2", [after,limit+1]);
    const selected = scan.rows.slice(0,limit);
    // The aggregate always references the current schema, even for an empty page.
    const rows = await client.query<{scoped:number; pending:number; failed:number; done:number; missing:number; older:number}>(`
      SELECT count(*)::int AS scoped,
        count(*) FILTER (WHERE state='pending')::int AS pending,
        count(*) FILTER (WHERE state='failed')::int AS failed,
        count(*) FILTER (WHERE state='done')::int AS done,
        count(*) FILTER (WHERE state='done' AND retention_observed_at IS NULL)::int AS missing,
        count(*) FILTER (WHERE state='done' AND retention_observed_at <= statement_timestamp()-interval '30 days')::int AS older
      FROM perry_mentions WHERE id=ANY($1::bigint[])
        AND request->>'installationId'=$2 AND request->>'repoId'=$3 AND scope LIKE $4 || '%'
    `, [selected.map(row=>row.id),scope.installationId,scope.repoId,prefix]);
    await client.query("COMMIT");
    const result = rows.rows[0]!;
    return {scanned:selected.length,scoped:result.scoped,pending:result.pending,failed:result.failed,done:result.done,
      missingObservation:result.missing,apparentOlderThan30Days:result.older,
      nextCursor:scan.rows.length > limit ? selected[selected.length-1]!.id : null};
  } catch (error) {
    try {await client.query("ROLLBACK");} catch {discard = true;}
    if (error instanceof LifecycleError) throw error;
    throw new RetentionPreviewError();
  } finally {client.release(discard);}
}
