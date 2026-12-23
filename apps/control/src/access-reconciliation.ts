import {randomUUID} from "node:crypto";
import type {Pool} from "pg";
import {LifecycleError, repositoryScope} from "./lifecycle-store.ts";
import type {RunnerScope} from "./pairing-store.ts";

// A notification is not proof of access loss and does not stop existing work.
export class AccessReconciliationStore {
  private readonly pool: Pool;
  constructor(pool: Pool) { this.pool = pool; }

  async init(): Promise<void> {
    await this.pool.query(`SELECT pg_advisory_xact_lock(185307, 0);
      CREATE TABLE IF NOT EXISTS perry_access_reconciliation (
      installation_id text NOT NULL,
      repo_id text NOT NULL,
      observed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      PRIMARY KEY (installation_id, repo_id)
    );
    ALTER TABLE perry_access_reconciliation ADD COLUMN IF NOT EXISTS revision text;`);
  }

  async mark(scope: RunnerScope): Promise<void> {
    repositoryScope(scope);
    await this.pool.query(`INSERT INTO perry_access_reconciliation (installation_id, repo_id, revision)
      VALUES ($1, $2, $3) ON CONFLICT (installation_id, repo_id)
      DO UPDATE SET revision = EXCLUDED.revision`, [scope.installationId, scope.repoId, randomUUID()]);
  }

  async current(scope: RunnerScope): Promise<string | null> {
    repositoryScope(scope);
    const result = await this.pool.query<{revision: string}>(`SELECT coalesce(revision, 'legacy') AS revision
      FROM perry_access_reconciliation WHERE installation_id = $1 AND repo_id = $2`, [scope.installationId, scope.repoId]);
    return result.rows[0]?.revision ?? null;
  }

  async acknowledge(scope: RunnerScope, expected: string): Promise<boolean> {
    const key = repositoryScope(scope);
    if (expected !== "legacy" && !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(expected)) throw new Error("Invalid access signal revision.");
    const client = await this.pool.connect();
    let discard = false;
    try {
      await client.query("BEGIN");
      const lock = await client.query<{locked: boolean}>("SELECT pg_try_advisory_xact_lock(185308, hashtext($1)) AS locked", [key]);
      if (!lock.rows[0]!.locked) throw new LifecycleError("Stop all control processes and active repository operations before acknowledging access signals.");
      const result = await client.query(`DELETE FROM perry_access_reconciliation
        WHERE installation_id = $1 AND repo_id = $2 AND coalesce(revision, 'legacy') = $3`,
        [scope.installationId, scope.repoId, expected]);
      await client.query("COMMIT");
      return result.rowCount === 1;
    } catch (error) {
      try {await client.query("ROLLBACK");} catch {discard = true;}
      throw error;
    } finally {client.release(discard);}
  }

  async status(scope: RunnerScope): Promise<boolean> {
    repositoryScope(scope);
    const result = await this.pool.query(`SELECT 1 FROM perry_access_reconciliation
      WHERE installation_id = $1 AND repo_id = $2`, [scope.installationId, scope.repoId]);
    return result.rows.length !== 0;
  }
}
