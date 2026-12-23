import type { Pool, PoolClient } from "pg";
import type { RunnerScope } from "./pairing-store.ts";

export class LifecycleError extends Error {}

export function repositoryScope(scope: RunnerScope): string {
  if (![scope.installationId, scope.repoId].every(id => typeof id === "string" && /^[1-9]\d{0,19}$/.test(id))) {
    throw new LifecycleError("Configure PERRY_INSTALLATION_ID and PERRY_REPOSITORY_ID as positive identifiers.");
  }
  return JSON.stringify([scope.installationId, scope.repoId]);
}

export async function assertRepositoryActive(client: PoolClient, scope: RunnerScope) {
  const row = await client.query<{disconnected: boolean; suspended: boolean}>(`
    SELECT disconnected_at IS NOT NULL AS disconnected, suspended_at IS NOT NULL AS suspended FROM perry_repository_lifecycle
    WHERE installation_id = $1 AND repo_id = $2
  `, [scope.installationId, scope.repoId]);
  if (row.rows[0]?.disconnected) throw new LifecycleError("The repository is disconnected. Run --connect explicitly before starting Perry or requesting new work.");
  if (row.rows[0]?.suspended) throw new LifecycleError("The repository is suspended. Run --resume explicitly before starting Perry or requesting new work.");
}

export async function withRepositoryAccess<T>(pool: Pool, scope: RunnerScope, action: (client: PoolClient) => Promise<T>): Promise<T> {
  const key = repositoryScope(scope);
  const client = await pool.connect();
  let discard = false;
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock_shared(185308, hashtext($1))", [key]);
    await assertRepositoryActive(client, scope);
    const result = await action(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch { discard = true; }
    throw error;
  } finally { client.release(discard); }
}

export interface ServiceLease {
  readonly signal: AbortSignal;
  close(): Promise<void>;
}

export class LifecycleStore {
  private readonly pool: Pool;
  constructor(pool: Pool) { this.pool = pool; }

  async init(): Promise<void> {
    await this.pool.query(`
      SELECT pg_advisory_xact_lock(185307, 0);
      CREATE TABLE IF NOT EXISTS perry_repository_lifecycle (
        installation_id text NOT NULL,
        repo_id text NOT NULL,
        disconnected_at timestamptz,
        PRIMARY KEY (installation_id, repo_id)
      );
      ALTER TABLE perry_repository_lifecycle ADD COLUMN IF NOT EXISTS suspended_at timestamptz;
    `);
  }

  async holdService(scope: RunnerScope): Promise<ServiceLease> {
    const key = repositoryScope(scope);
    const client = await this.pool.connect();
    try {
      const row = await client.query<{locked: boolean}>("SELECT pg_try_advisory_lock_shared(185308, hashtext($1)) AS locked", [key]);
      if (!row.rows[0]!.locked) throw new LifecycleError("A repository lifecycle action is in progress. Try starting Perry again after it finishes.");
      // Check in a new statement after taking the lock so a completed disconnect
      // cannot be hidden by a snapshot taken before the lock was acquired.
      await assertRepositoryActive(client, scope);
    } catch (error) { client.release(true); throw error; }
    const lifetime = new AbortController();
    let released = false;
    let checking = false;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const lost = () => {
      if (released) return;
      released = true;
      clearInterval(timer);
      clearTimeout(deadline);
      lifetime.abort(new LifecycleError("The repository service lease closed. Perry stopped to protect repository state."));
      client.release(true);
    };
    client.on("error", lost);
    client.on("end", lost);
    const timer = setInterval(() => {
      if (checking || released) return;
      checking = true;
      deadline = setTimeout(lost, 5000);
      void client.query("SELECT 1").then(() => {
        clearTimeout(deadline);
        checking = false;
      }, lost);
    }, 5000);
    timer.unref();
    return {
      signal: lifetime.signal,
      async close() {
        if (released) return;
        clearInterval(timer);
        try { await client.query("SELECT pg_advisory_unlock_shared(185308, hashtext($1))", [key]); }
        catch { lost(); }
        if (!released) {
          released = true;
          clearTimeout(deadline);
          client.release(true);
          lifetime.abort(new LifecycleError("The repository service lease closed."));
        }
      },
    };
  }

  async disconnect(scope: RunnerScope): Promise<void> {
    await this.change(scope, async client => {
      await client.query(`
        INSERT INTO perry_repository_lifecycle (installation_id, repo_id, disconnected_at)
        VALUES ($1, $2, clock_timestamp())
        ON CONFLICT (installation_id, repo_id) DO UPDATE
          SET disconnected_at = coalesce(perry_repository_lifecycle.disconnected_at, EXCLUDED.disconnected_at)
      `, [scope.installationId, scope.repoId]);
      // Delete enrollment codes before runner identities so an exchange that was
      // already in flight cannot leave a new identity behind the purge.
      const tables = ["perry_protected_reports", "perry_owner_pending_logins", "perry_owner_sessions", "perry_pairing_codes", "perry_runners", "perry_remote_jobs", "perry_review_watches",
        "perry_slots", "perry_mentions", "perry_mention_tombstones", "perry_retention_cursors", "perry_usage_reservations", "perry_usage_days", "perry_deliveries"];
      for (const table of tables) {
        const exists = await client.query("SELECT to_regclass($1) AS relation", [table]);
        if (!exists.rows[0]!.relation) continue;
        if (table === "perry_deliveries") {
          const mapped = await client.query(`
            SELECT count(*)::int AS count FROM pg_attribute
            WHERE attrelid = to_regclass('perry_deliveries') AND attname IN ('installation_id', 'repo_id') AND NOT attisdropped
          `);
          if (mapped.rows[0]!.count !== 2) continue;
        }
        const condition = ["perry_review_watches", "perry_slots", "perry_mentions", "perry_mention_tombstones"].includes(table)
          ? "scope::jsonb->>0 = $1 AND scope::jsonb->>1 = $2" : "installation_id = $1 AND repo_id = $2";
        await client.query("DELETE FROM " + table + " WHERE " + condition, [scope.installationId, scope.repoId]);
      }
    });
  }

  async connect(scope: RunnerScope): Promise<void> {
    await this.change(scope, async client => {
      await client.query(`
        INSERT INTO perry_repository_lifecycle (installation_id, repo_id, disconnected_at) VALUES ($1, $2, NULL)
        ON CONFLICT (installation_id, repo_id) DO UPDATE SET disconnected_at = NULL
      `, [scope.installationId, scope.repoId]);
    });
  }

  async suspend(scope: RunnerScope): Promise<void> {
    await this.change(scope, async client => {
      await client.query(`
        INSERT INTO perry_repository_lifecycle (installation_id, repo_id, suspended_at) VALUES ($1, $2, clock_timestamp())
        ON CONFLICT (installation_id, repo_id) DO UPDATE
          SET suspended_at = coalesce(perry_repository_lifecycle.suspended_at, EXCLUDED.suspended_at)
      `, [scope.installationId, scope.repoId]);
    });
  }

  async resume(scope: RunnerScope): Promise<void> {
    await this.change(scope, async client => {
      await client.query(`
        INSERT INTO perry_repository_lifecycle (installation_id, repo_id, suspended_at) VALUES ($1, $2, NULL)
        ON CONFLICT (installation_id, repo_id) DO UPDATE SET suspended_at = NULL
      `, [scope.installationId, scope.repoId]);
    });
  }

  private async change(scope: RunnerScope, action: (client: PoolClient) => Promise<void>) {
    const key = repositoryScope(scope);
    const client = await this.pool.connect();
    let discard = false;
    try {
      await client.query("BEGIN");
      const row = await client.query<{locked: boolean}>("SELECT pg_try_advisory_xact_lock(185308, hashtext($1)) AS locked", [key]);
      if (!row.rows[0]!.locked) throw new LifecycleError("Stop all control processes and active repository operations before changing the repository connection.");
      await action(client);
      await client.query("COMMIT");
    } catch (error) {
      try { await client.query("ROLLBACK"); } catch { discard = true; }
      throw error;
    } finally { client.release(discard); }
  }
}
