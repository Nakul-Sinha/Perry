import type {Pool} from "pg";
import {repositoryScope, withRepositoryAccess} from "./lifecycle-store.ts";
import type {RunnerScope} from "./pairing-store.ts";

// This records an observation only. It does not authorize deletion.
export class RetentionObservationStore {
  private readonly pool: Pool;
  constructor(pool: Pool) {this.pool = pool;}

  async observe(scope: RunnerScope, limit = 100): Promise<number> {
    repositoryScope(scope);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw new Error("Invalid retention observation limit.");
    const prefix = JSON.stringify([scope.installationId,scope.repoId]).slice(0,-1) + ",";
    return withRepositoryAccess(this.pool, scope, async client => {
      await client.query(`INSERT INTO perry_retention_cursors(installation_id,repo_id)
        VALUES ($1,$2) ON CONFLICT DO NOTHING`, [scope.installationId,scope.repoId]);
      const cursor = await client.query<{last_id:string;high_id:string|null}>(`
        SELECT last_id,high_id FROM perry_retention_cursors
        WHERE installation_id=$1 AND repo_id=$2 FOR UPDATE`, [scope.installationId,scope.repoId]);
      const row = cursor.rows[0]!;
      const high = row.high_id ?? (await client.query<{id:string|null}>("SELECT max(id) AS id FROM perry_mentions")).rows[0]!.id;
      const scanned = high === null ? [] : (await client.query<{id:string}>(`
        SELECT id FROM perry_mentions WHERE id > $1::bigint AND id <= $2::bigint ORDER BY id LIMIT $3
      `, [row.last_id,high,limit])).rows;
      if (!scanned.length) {
        await client.query("UPDATE perry_retention_cursors SET last_id=0,high_id=NULL WHERE installation_id=$1 AND repo_id=$2", [scope.installationId,scope.repoId]);
        return 0;
      }
      const observed = await client.query(`
        WITH selected AS MATERIALIZED (
          SELECT id FROM perry_mentions WHERE id=ANY($4::bigint[])
            AND request->>'installationId'=$1 AND request->>'repoId'=$2 AND scope LIKE $3 || '%'
            AND state='done' AND retention_observed_at IS NULL FOR UPDATE SKIP LOCKED
        )
        UPDATE perry_mentions m SET retention_observed_at=clock_timestamp()
        FROM selected WHERE m.id=selected.id AND m.state='done' AND m.retention_observed_at IS NULL
      `, [scope.installationId,scope.repoId,prefix,scanned.map(item=>item.id)]);
      await client.query("UPDATE perry_retention_cursors SET last_id=$3,high_id=$4 WHERE installation_id=$1 AND repo_id=$2", [scope.installationId,scope.repoId,scanned[scanned.length-1]!.id,high]);
      return observed.rowCount ?? 0;
    });
  }
}
