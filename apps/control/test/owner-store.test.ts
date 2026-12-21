import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {test} from "node:test";
import {Pool} from "pg";
import {LifecycleStore} from "../src/lifecycle-store.ts";
import {OwnerStore, OwnerStoreError, type OwnerScope} from "../src/owner-store.ts";
import {OwnerVault} from "../src/owner-vault.ts";

const connectionString = process.env.PERRY_TEST_DATABASE_URL;
// Advisory locks span schemas, so this suite needs its own repository scope.
const scope: OwnerScope = {appId: "1", installationId: "9473182340196", repoId: "3"};
const hash = (n: number) => n.toString(16).padStart(64, "0");
const verifier = Buffer.from("synthetic verifier");
const credentials = Buffer.from("synthetic credential");

test("owner sessions preserve state, scope, expiry and revocation boundaries", {skip: !connectionString}, async t => {
  const schema = "perry_owner_" + randomUUID().replaceAll("-", "");
  const admin = new Pool({connectionString});
  const pool = new Pool({connectionString, options: "-c search_path=" + schema, max: 8});
  t.after(async () => {
    await pool.end();
    try {await admin.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");} finally {await admin.end();}
  });
  await admin.query("CREATE SCHEMA " + schema);
  const vault = new OwnerVault({activeKeyId: "test", keys: new Map([["test", Buffer.alloc(32, 7)]])});
  const store = new OwnerStore(pool, vault);
  await store.init();
  const pending = (n: number, target = scope) => store.createPending(target, {stateDigest: hash(n), browserDigest: hash(n + 100), pkceVerifier: verifier});
  const consume = (n: number, target = scope) => store.consumePending(target, {stateDigest: hash(n), browserDigest: hash(n + 100)});
  const complete = (n: number, target = scope, userId = "4") => store.completeLogin(target, {
    stateDigest: hash(n), browserDigest: hash(n + 100), userId, sessionDigest: hash(n + 200), csrfDigest: hash(n + 300),
    credentials, tokenExpiresAt: new Date(Date.now() + 3_600_000),
  });

  await pending(1);
  assert.equal(await store.consumePending(scope, {stateDigest: hash(1), browserDigest: hash(999)}), null);
  assert.equal(await consume(1, {...scope, repoId: "9"}), null);
  const consumed = await Promise.all([consume(1), consume(1)]);
  assert.equal(consumed.filter(Boolean).length, 1);
  assert.deepEqual(consumed.find(Boolean)?.pkceVerifier, verifier);
  assert.equal((await pool.query("SELECT count(*)::int AS count FROM perry_owner_pending_logins")).rows[0].count, 1);
  const login = await complete(1);
  assert.ok(login);
  assert.equal(await complete(1), null);
  const loaded = await store.loadSession(scope, login.sessionDigest);
  assert.deepEqual(loaded?.credentials, credentials);
  assert.equal(loaded?.csrfDigest, hash(301));
  assert.equal(await store.loadSession({...scope, repoId: "9"}, login.sessionDigest), null);
  const stored = await pool.query("SELECT credentials FROM perry_owner_sessions WHERE session_digest=$1", [login.sessionDigest]);
  assert.ok(!stored.rows[0].credentials.includes(credentials.toString()));
  assert.deepEqual(await store.withSession(scope, login, async client => {
    await client.query("CREATE TABLE action_fixture (value integer)");
    await client.query("INSERT INTO action_fixture VALUES (1)");
    return "done";
  }), {value: "done"});
  await assert.rejects(store.withSession(scope, login, async client => {
    await client.query("INSERT INTO action_fixture VALUES (2)");
    throw new Error("synthetic private detail");
  }), (error: Error) => error instanceof OwnerStoreError && !error.message.includes("private"));
  assert.equal((await pool.query("SELECT count(*)::int AS count FROM action_fixture")).rows[0].count, 1);
  assert.equal(await store.logout(scope, login.sessionDigest), true);
  assert.equal(await store.withSession(scope, login, async () => assert.fail("logged out action ran")), null);
  assert.equal(await store.logout(scope, login.sessionDigest), false);

  await pending(2); await consume(2);
  assert.equal(await store.revokeUser(scope.appId, "4", hash(900)), true);
  assert.equal(await complete(2), null);
  assert.equal(await store.revokeUser(scope.appId, "4", hash(900)), false);
  await pending(3); await consume(3);
  const next = await complete(3);
  assert.ok(next);
  assert.equal(next.subjectEpoch, "1");
  const neighbor = {...scope, repoId: "8"};
  await pending(4, neighbor); await consume(4, neighbor);
  const neighborLogin = await complete(4, neighbor);
  assert.ok(neighborLogin);
  await store.revokeUser(scope.appId, "4", hash(901));
  assert.equal(await store.loadSession(scope, next.sessionDigest), null);
  assert.equal(await store.loadSession(neighbor, neighborLogin.sessionDigest), null);

  await pending(7); await consume(7);
  const race = await complete(7);
  assert.ok(race);
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>(resolve => {release = resolve;});
  const started = new Promise<void>(resolve => {entered = resolve;});
  const active = store.withSession(scope, race, async client => {
    entered();
    await gate;
    await client.query("INSERT INTO action_fixture VALUES (3)");
  });
  await started;
  const revoked = store.revokeUser(scope.appId, "4", hash(902));
  release();
  assert.ok(await active);
  assert.equal(await revoked, true);
  assert.equal(await store.withSession(scope, race, async () => assert.fail("revoked action ran")), null);

  await pending(8); await consume(8);
  const lifecycle = new LifecycleStore(pool);
  await lifecycle.disconnect(scope);
  await lifecycle.connect(scope);
  assert.equal(await complete(8), null);

  await pending(9); await consume(9);
  const blocker = await pool.connect();
  try {
    await blocker.query("BEGIN");
    await blocker.query("SELECT 1 FROM perry_owner_subjects WHERE app_id=$1 AND user_id=$2 FOR UPDATE", [scope.appId, "4"]);
    const revocation = store.revokeUser(scope.appId, "4", hash(903));
    // Ensure revocation has reached its subject lock before starting completion.
    let waiting = false;
    for (let attempts = 0; attempts < 100 && !waiting; attempts++) {
      const rows = await pool.query("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE '%INSERT INTO perry_owner_subjects (app_id,user_id,epoch,revoked_at)%'");
      waiting = !!rows.rowCount;
      if (!waiting) await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.ok(waiting, "revocation did not reach subject lock");
    const callback = complete(9);
    await blocker.query("COMMIT");
    assert.equal(await revocation, true);
    assert.equal(await callback, null);
  } finally {await blocker.query("ROLLBACK"); blocker.release();}

  await pending(10); await consume(10);
  const logoutRace = await complete(10);
  assert.ok(logoutRace);
  let finish!: () => void;
  let actionStarted!: () => void;
  const held = new Promise<void>(resolve => {finish = resolve;});
  const actionEntered = new Promise<void>(resolve => {actionStarted = resolve;});
  const action = store.withSession(scope, logoutRace, async () => {actionStarted(); await held;});
  await actionEntered;
  const logout = store.logout(scope, logoutRace.sessionDigest);
  finish();
  assert.ok(await action);
  assert.equal(await logout, true);
  assert.equal(await store.withSession(scope, logoutRace, async () => assert.fail("logged out action ran")), null);

  await pending(5);
  await pool.query("UPDATE perry_owner_pending_logins SET expires_at=clock_timestamp()-interval '1 second' WHERE state_digest=$1", [hash(5)]);
  assert.equal(await consume(5), null);
  await pending(6); await consume(6);
  const expiring = await complete(6);
  assert.ok(expiring);
  await pool.query("UPDATE perry_owner_sessions SET last_seen_at=clock_timestamp()-interval '31 minutes' WHERE session_digest=$1", [expiring.sessionDigest]);
  assert.equal(await store.loadSession(scope, expiring.sessionDigest), null);
  assert.equal(await store.withSession(scope, expiring, async () => assert.fail("expired action ran")), null);
  assert.deepEqual(await store.cleanup(), {pending: 1, sessions: 1});
  await assert.rejects(store.createPending(scope, {stateDigest: "invalid", browserDigest: hash(2), pkceVerifier: verifier}), OwnerStoreError);
});
