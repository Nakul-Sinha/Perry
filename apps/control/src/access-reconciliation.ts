import type {Pool} from "pg";
import {repositoryScope} from "./lifecycle-store.ts";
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
    )`);
  }

  async mark(scope: RunnerScope): Promise<boolean> {
    repositoryScope(scope);
    const result = await this.pool.query(`INSERT INTO perry_access_reconciliation (installation_id, repo_id)
      VALUES ($1, $2) ON CONFLICT DO NOTHING`, [scope.installationId, scope.repoId]);
    return result.rowCount === 1;
  }

  async status(scope: RunnerScope): Promise<boolean> {
    repositoryScope(scope);
    const result = await this.pool.query(`SELECT 1 FROM perry_access_reconciliation
      WHERE installation_id = $1 AND repo_id = $2`, [scope.installationId, scope.repoId]);
    return result.rows.length !== 0;
  }
}
