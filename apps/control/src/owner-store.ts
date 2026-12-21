import type {Pool, PoolClient} from "pg";
import {LifecycleStore, withRepositoryAccess} from "./lifecycle-store.ts";
import {OwnerVault} from "./owner-vault.ts";

export interface OwnerScope {appId: string; installationId: string; repoId: string}
export interface OwnerIdentity {userId: string; sessionDigest: string; subjectEpoch: string}
export class OwnerStoreError extends Error {
  constructor() {super("Owner session store operation failed."); this.name = "OwnerStoreError";}
}

const id = /^[1-9][0-9]{0,19}$/, digest = /^[a-f0-9]{64}$/;
function checkScope(scope: OwnerScope): string[] {
  if (!scope || ![scope.appId, scope.installationId, scope.repoId].every(value => typeof value === "string" && id.test(value))) throw new OwnerStoreError();
  return [scope.appId, scope.installationId, scope.repoId];
}
function checkDigest(...values: string[]) {
  if (!values.every(value => typeof value === "string" && digest.test(value))) throw new OwnerStoreError();
}
function checkId(value: string) {if (typeof value !== "string" || !id.test(value)) throw new OwnerStoreError();}

/** Storage only: callers must independently verify current GitHub access before use. */
export class OwnerStore {
  private readonly pool: Pool;
  private readonly vault: OwnerVault;
  constructor(pool: Pool, vault: OwnerVault) {this.pool = pool; this.vault = vault;}

  async init(): Promise<void> {
    try {
      await new LifecycleStore(this.pool).init();
      await this.pool.query(`
        SELECT pg_advisory_xact_lock(185309, 0);
        CREATE TABLE IF NOT EXISTS perry_owner_pending_logins (
          app_id text NOT NULL, installation_id text NOT NULL, repo_id text NOT NULL,
          state_digest text PRIMARY KEY, browser_digest text NOT NULL, verifier text NOT NULL,
          created_at timestamptz NOT NULL, expires_at timestamptz NOT NULL, consumed_at timestamptz
        );
        CREATE TABLE IF NOT EXISTS perry_owner_subjects (
          app_id text NOT NULL, user_id text NOT NULL, epoch bigint NOT NULL DEFAULT 0,
          revoked_at timestamptz, PRIMARY KEY (app_id, user_id)
        );
        CREATE TABLE IF NOT EXISTS perry_owner_sessions (
          app_id text NOT NULL, installation_id text NOT NULL, repo_id text NOT NULL,
          session_digest text PRIMARY KEY, user_id text NOT NULL, subject_epoch bigint NOT NULL,
          csrf_digest text NOT NULL, credentials text NOT NULL, created_at timestamptz NOT NULL,
          last_seen_at timestamptz NOT NULL, expires_at timestamptz NOT NULL,
          FOREIGN KEY (app_id, user_id) REFERENCES perry_owner_subjects (app_id, user_id)
        );
        CREATE TABLE IF NOT EXISTS perry_owner_revocation_deliveries (
          app_id text NOT NULL, delivery_digest text NOT NULL, received_at timestamptz NOT NULL,
          PRIMARY KEY (app_id, delivery_digest)
        );
      `);
    } catch {throw new OwnerStoreError();}
  }

  async createPending(scope: OwnerScope, input: {stateDigest: string; browserDigest: string; pkceVerifier: Uint8Array}): Promise<{createdAt: Date; expiresAt: Date}> {
    try {
      const values = checkScope(scope); checkDigest(input.stateDigest, input.browserDigest);
      const verifier = this.vault.seal(input.pkceVerifier, {...scope, purpose: "pending-login", stateDigest: input.stateDigest});
      const result = await withRepositoryAccess(this.pool, scope, client => client.query<{created_at: Date; expires_at: Date}>(`
        INSERT INTO perry_owner_pending_logins (app_id, installation_id, repo_id, state_digest, browser_digest, verifier, created_at, expires_at)
        SELECT $1, $2, $3, $4, $5, $6, now, now + interval '10 minutes' FROM (SELECT clock_timestamp() AS now) t
        RETURNING created_at, expires_at
      `, [...values, input.stateDigest, input.browserDigest, verifier]));
      return {createdAt: result.rows[0]!.created_at, expiresAt: result.rows[0]!.expires_at};
    } catch {throw new OwnerStoreError();}
  }

  async consumePending(scope: OwnerScope, input: {stateDigest: string; browserDigest: string}): Promise<{pkceVerifier: Buffer} | null> {
    try {
      const values = checkScope(scope); checkDigest(input.stateDigest, input.browserDigest);
      return await withRepositoryAccess(this.pool, scope, async client => {
        const result = await client.query<{verifier: string}>(`
          UPDATE perry_owner_pending_logins SET consumed_at = clock_timestamp()
          WHERE app_id=$1 AND installation_id=$2 AND repo_id=$3 AND state_digest=$4 AND browser_digest=$5
            AND consumed_at IS NULL AND expires_at > clock_timestamp() RETURNING verifier
        `, [...values, input.stateDigest, input.browserDigest]);
        return result.rows[0] ? {pkceVerifier: this.vault.open(result.rows[0].verifier, {...scope, purpose: "pending-login", stateDigest: input.stateDigest})} : null;
      });
    } catch {throw new OwnerStoreError();}
  }

  async completeLogin(scope: OwnerScope, input: {stateDigest: string; browserDigest: string; userId: string; sessionDigest: string; csrfDigest: string; credentials: Uint8Array; tokenExpiresAt: Date}): Promise<(OwnerIdentity & {expiresAt: Date}) | null> {
    try {
      const values = checkScope(scope); checkDigest(input.stateDigest, input.browserDigest, input.sessionDigest, input.csrfDigest); checkId(input.userId);
      if (!(input.tokenExpiresAt instanceof Date) || !Number.isFinite(input.tokenExpiresAt.getTime())) throw new OwnerStoreError();
      const credentials = this.vault.seal(input.credentials, {...scope, purpose: "owner-session", sessionDigest: input.sessionDigest, userId: input.userId});
      return await withRepositoryAccess(this.pool, scope, async client => {
        await client.query("INSERT INTO perry_owner_subjects (app_id,user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING", [scope.appId, input.userId]);
        const subject = await client.query<{epoch: string; revoked_at: Date | null}>("SELECT epoch, revoked_at FROM perry_owner_subjects WHERE app_id=$1 AND user_id=$2 FOR UPDATE", [scope.appId, input.userId]);
        const row = await client.query<{created_at: Date}>(`
          SELECT created_at FROM perry_owner_pending_logins WHERE app_id=$1 AND installation_id=$2 AND repo_id=$3
            AND state_digest=$4 AND browser_digest=$5 AND consumed_at IS NOT NULL AND expires_at > clock_timestamp() FOR UPDATE
        `, [...values, input.stateDigest, input.browserDigest]);
        if (!row.rows[0] || subject.rows[0]!.revoked_at && row.rows[0].created_at <= subject.rows[0]!.revoked_at) return null;
        const inserted = await client.query<{expires_at: Date}>(`
          INSERT INTO perry_owner_sessions (app_id,installation_id,repo_id,session_digest,user_id,subject_epoch,csrf_digest,credentials,created_at,last_seen_at,expires_at)
          SELECT $1,$2,$3,$4,$5,$6,$7,$8,now,now,least(now + interval '8 hours',$9::timestamptz)
          FROM (SELECT clock_timestamp() AS now) t WHERE $9::timestamptz > now RETURNING expires_at
        `, [...values, input.sessionDigest, input.userId, subject.rows[0]!.epoch, input.csrfDigest, credentials, input.tokenExpiresAt]);
        if (!inserted.rows[0]) return null;
        await client.query("DELETE FROM perry_owner_pending_logins WHERE state_digest=$1", [input.stateDigest]);
        return {userId: input.userId, sessionDigest: input.sessionDigest, subjectEpoch: subject.rows[0]!.epoch, expiresAt: inserted.rows[0].expires_at};
      });
    } catch {throw new OwnerStoreError();}
  }

  async loadSession(scope: OwnerScope, sessionDigest: string): Promise<(OwnerIdentity & {csrfDigest: string; credentials: Buffer; expiresAt: Date}) | null> {
    try {
      const values = checkScope(scope); checkDigest(sessionDigest);
      return await withRepositoryAccess(this.pool, scope, async client => {
        const result = await client.query<{user_id: string; subject_epoch: string; csrf_digest: string; credentials: string; expires_at: Date}>(`
          SELECT s.user_id,s.subject_epoch,s.csrf_digest,s.credentials,s.expires_at FROM perry_owner_sessions s
          JOIN perry_owner_subjects u ON u.app_id=s.app_id AND u.user_id=s.user_id AND u.epoch=s.subject_epoch
          WHERE s.app_id=$1 AND s.installation_id=$2 AND s.repo_id=$3 AND s.session_digest=$4
            AND s.expires_at > clock_timestamp() AND s.last_seen_at > clock_timestamp() - interval '30 minutes'
        `, [...values, sessionDigest]);
        const row = result.rows[0];
        return row ? {userId: row.user_id, sessionDigest, subjectEpoch: row.subject_epoch, csrfDigest: row.csrf_digest,
          credentials: this.vault.open(row.credentials, {...scope, purpose: "owner-session", sessionDigest, userId: row.user_id}), expiresAt: row.expires_at} : null;
      });
    } catch {throw new OwnerStoreError();}
  }

  async withSession<T>(scope: OwnerScope, identity: OwnerIdentity, action: (client: PoolClient) => Promise<T>): Promise<{value: T} | null> {
    try {
      const values = checkScope(scope); checkId(identity.userId); checkDigest(identity.sessionDigest);
      if (typeof identity.subjectEpoch !== "string" || !/^(0|[1-9][0-9]{0,18})$/.test(identity.subjectEpoch)) throw new OwnerStoreError();
      return await withRepositoryAccess(this.pool, scope, async client => {
        const subject = await client.query("SELECT 1 FROM perry_owner_subjects WHERE app_id=$1 AND user_id=$2 AND epoch=$3::bigint FOR UPDATE", [scope.appId, identity.userId, identity.subjectEpoch]);
        if (!subject.rowCount) return null;
        const session = await client.query(`
          UPDATE perry_owner_sessions SET last_seen_at=clock_timestamp() WHERE app_id=$1 AND installation_id=$2 AND repo_id=$3
            AND session_digest=$4 AND user_id=$5 AND subject_epoch=$6::bigint AND expires_at > clock_timestamp()
            AND last_seen_at > clock_timestamp() - interval '30 minutes' RETURNING session_digest
        `, [...values, identity.sessionDigest, identity.userId, identity.subjectEpoch]);
        return session.rowCount ? {value: await action(client)} : null;
      });
    } catch {throw new OwnerStoreError();}
  }

  async logout(scope: OwnerScope, sessionDigest: string): Promise<boolean> {
    try {
      const values = checkScope(scope); checkDigest(sessionDigest);
      const result = await withRepositoryAccess(this.pool, scope, client => client.query("DELETE FROM perry_owner_sessions WHERE app_id=$1 AND installation_id=$2 AND repo_id=$3 AND session_digest=$4", [...values, sessionDigest]));
      return result.rowCount === 1;
    } catch {throw new OwnerStoreError();}
  }

  async revokeUser(appId: string, userId: string, deliveryDigest: string): Promise<boolean> {
    try {
      checkId(appId); checkId(userId); checkDigest(deliveryDigest);
      const client = await this.pool.connect(); let discard = false;
      try {
        await client.query("BEGIN");
        const receipt = await client.query<{received_at: Date}>(`INSERT INTO perry_owner_revocation_deliveries (app_id,delivery_digest,received_at)
          VALUES ($1,$2,clock_timestamp()) ON CONFLICT DO NOTHING RETURNING received_at`, [appId, deliveryDigest]);
        if (!receipt.rowCount) {await client.query("COMMIT"); return false;}
        await client.query(`INSERT INTO perry_owner_subjects (app_id,user_id,epoch,revoked_at) VALUES ($1,$2,1,$3)
          ON CONFLICT (app_id,user_id) DO UPDATE SET epoch=perry_owner_subjects.epoch+1,
            revoked_at=greatest(perry_owner_subjects.revoked_at,EXCLUDED.revoked_at)`, [appId, userId, receipt.rows[0]!.received_at]);
        await client.query("DELETE FROM perry_owner_sessions WHERE app_id=$1 AND user_id=$2", [appId, userId]);
        await client.query("COMMIT"); return true;
      } catch (error) {try {await client.query("ROLLBACK");} catch {discard = true;} throw error;}
      finally {client.release(discard);}
    } catch {throw new OwnerStoreError();}
  }

  async cleanup(limit = 100): Promise<{pending: number; sessions: number}> {
    try {
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new OwnerStoreError();
      const pending = await this.pool.query(`DELETE FROM perry_owner_pending_logins WHERE state_digest IN
        (SELECT state_digest FROM perry_owner_pending_logins WHERE expires_at <= clock_timestamp() LIMIT $1 FOR UPDATE SKIP LOCKED)`, [limit]);
      const sessions = await this.pool.query(`DELETE FROM perry_owner_sessions WHERE session_digest IN
        (SELECT session_digest FROM perry_owner_sessions WHERE expires_at <= clock_timestamp() OR last_seen_at <= clock_timestamp() - interval '30 minutes' LIMIT $1 FOR UPDATE SKIP LOCKED)`, [limit]);
      return {pending: pending.rowCount ?? 0, sessions: sessions.rowCount ?? 0};
    } catch {throw new OwnerStoreError();}
  }
}
