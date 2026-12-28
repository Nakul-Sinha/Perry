import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { Pool, type PoolClient } from "pg";
import type { MentionRequest } from "../src/intake.ts";
import { LifecycleError, LifecycleStore, repositoryScope } from "../src/lifecycle-store.ts";
import { PairingStore, type RunnerScope } from "../src/pairing-store.ts";
import { RemoteStore } from "../src/remote-store.ts";
import { Store } from "../src/store.ts";
import { UsageStore } from "../src/usage-store.ts";

const connectionString = process.env.PERRY_TEST_DATABASE_URL;
const refs = {base: "a".repeat(40), head: "b".repeat(40)};
const bodies = {summary: "## Perry review\n\n**HOLD | 6/10 merge readiness**", findings: "## Bugs and suggested fixes\n\nNo verified bugs."};
const mention = (scope: RunnerScope, commentId = "1"): MentionRequest => ({
  ...scope, owner: "fixture", repo: "demo", number: 1, sender: "dev", senderId: "11", commentId,
  kind: "review", isPR: true, text: "review",
});

test("repository lifecycle removes only scoped control data and fences reuse", {skip: !connectionString}, async t => {
  const schema = "perry_lifecycle_" + randomUUID().replaceAll("-", "");
  const admin = new Pool({connectionString});
  const options = {connectionString, options: "-c search_path=" + schema, max: 8, connectionTimeoutMillis: 4000};
  const pool = new Pool(options);
  const peer = new Pool(options);
  t.after(async () => {
    await Promise.all([pool.end(), peer.end()]);
    try { await admin.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE"); }
    finally { await admin.end(); }
  });
  await admin.query("CREATE SCHEMA " + schema);
  const lifecycle = new LifecycleStore(pool);
  const other = new LifecycleStore(peer);
  const store = new Store(pool);
  const pairs = new PairingStore(pool);
  const remote = new RemoteStore(pool);
  const usage = new UsageStore(pool);
  await Promise.all([store.init(), pairs.init(), remote.init(), usage.init()]);
  await t.test("disconnect removes scoped owner records without touching another repository", async () => {
    await pool.query(`
      CREATE TABLE perry_owner_pending_logins (installation_id text NOT NULL, repo_id text NOT NULL);
      CREATE TABLE perry_owner_sessions (installation_id text NOT NULL, repo_id text NOT NULL);
      INSERT INTO perry_owner_pending_logins VALUES ('701', '801'), ('701', '802');
      INSERT INTO perry_owner_sessions VALUES ('701', '801'), ('701', '802');
    `);
    await lifecycle.disconnect({installationId: "701", repoId: "801"});
    for (const table of ["perry_owner_pending_logins", "perry_owner_sessions"]) {
      assert.deepEqual((await pool.query("SELECT installation_id, repo_id FROM " + table)).rows,
        [{installation_id: "701", repo_id: "802"}]);
    }
    await pool.query("DROP TABLE perry_owner_pending_logins, perry_owner_sessions");
  });
  const tables = ["perry_pairing_codes", "perry_runners", "perry_remote_jobs", "perry_review_watches", "perry_slots",
    "perry_mentions", "perry_usage_reservations", "perry_usage_days", "perry_deliveries"];
  async function rows(scope: RunnerScope) {
    const result: Record<string, unknown[]> = {};
    for (const table of tables) {
      const condition = ["perry_review_watches", "perry_slots", "perry_mentions"].includes(table)
        ? "scope::jsonb->>0 = $1 AND scope::jsonb->>1 = $2" : "installation_id = $1 AND repo_id = $2";
      result[table] = (await pool.query("SELECT * FROM " + table + " WHERE " + condition + " ORDER BY 1, 2", [scope.installationId, scope.repoId])).rows;
    }
    return result;
  }
  async function seed(scope: RunnerScope) {
    const request = mention(scope);
    await store.accept(randomUUID(), request);
    await store.workOne(async (_r, job) => {
      await job.saveResult({refs, bodies});
      for (const [slot, id] of [["summary", "100"], ["findings", "101"]] as const) {
        await job.markCreating(slot);
        await job.saveSlot(slot, id);
      }
      return refs;
    }, scope);
    const enrolled = await pairs.issue(scope);
    const runner = (await pairs.pair(scope, enrolled.code))!;
    const unused = await pairs.issue(scope);
    const jobId = await remote.enqueue(request, refs);
    const claim = (await remote.claim(scope, runner.runnerId))!;
    assert.equal(claim.jobId, jobId);
    await usage.reserve(scope, "review", 2);
    return {runner, unused, claim};
  }

  await t.test("all running processes must stop and neighboring repositories do not share their lease", async () => {
    const scope = {installationId: "10", repoId: "20"};
    const first = await lifecycle.holdService(scope);
    const second = await other.holdService(scope);
    const neighbor = await other.holdService({...scope, repoId: "21"});
    try {
      await assert.rejects(lifecycle.disconnect(scope), /Stop all control processes/);
      await first.close();
      await assert.rejects(lifecycle.disconnect(scope), /Stop all control processes/);
      await second.close();
      await lifecycle.disconnect(scope);
      await assert.rejects(lifecycle.holdService(scope), /repository is disconnected/);
      assert.equal(neighbor.signal.aborted, false);
    } finally { await Promise.all([first.close(), second.close(), neighbor.close()]); }
  });

  await t.test("purge removes requests, results, slots, remote jobs, enrollment and usage without crossing scope", async () => {
    const scope = {installationId: "30", repoId: "40"};
    const neighbors = [{...scope, repoId: "41"}, {...scope, installationId: "31"}];
    const seeded = await seed(scope);
    for (const neighbor of neighbors) await seed(neighbor);
    const before = await Promise.all(neighbors.map(rows));
    await pool.query("INSERT INTO perry_deliveries(id) VALUES ('legacy-unmapped-fixture')");
    await lifecycle.disconnect(scope);
    assert.ok(Object.values(await rows(scope)).every(data => data.length === 0));
    assert.deepEqual(await Promise.all(neighbors.map(rows)), before);
    assert.equal(await pairs.identify(scope, seeded.runner.token), null);
    assert.equal(await pairs.pair(scope, seeded.unused.code), null);
    assert.equal(await remote.complete(scope, seeded.runner.runnerId, seeded.claim.jobId, seeded.claim.leaseToken, bodies), false);
    assert.equal((await pool.query("SELECT id FROM perry_deliveries WHERE id = 'legacy-unmapped-fixture'")).rowCount, 1);
    await assert.rejects(store.accept(randomUUID(), mention(scope, "2")), LifecycleError);
    await assert.rejects(pairs.issue(scope), LifecycleError);
    await assert.rejects(store.workOne(async () => assert.fail("Disconnected worker ran."), scope), LifecycleError);
    await assert.rejects(store.pollOne(scope, async () => assert.fail("Disconnected poll ran.")), LifecycleError);
    const first = (await pool.query("SELECT disconnected_at FROM perry_repository_lifecycle WHERE installation_id = '30' AND repo_id = '40'")).rows[0].disconnected_at;
    await lifecycle.disconnect(scope);
    const repeated = (await pool.query("SELECT disconnected_at FROM perry_repository_lifecycle WHERE installation_id = '30' AND repo_id = '40'")).rows[0].disconnected_at;
    assert.deepEqual(repeated, first);
    await lifecycle.connect(scope);
    await lifecycle.connect(scope);
    assert.ok(Object.values(await rows(scope)).every(data => data.length === 0));
    assert.equal(await pairs.identify(scope, seeded.runner.token), null);
    assert.equal(await pairs.pair(scope, seeded.unused.code), null);
    const lease = await lifecycle.holdService(scope);
    await lease.close();
    const fresh = await pairs.issue(scope);
    assert.ok(await pairs.pair(scope, fresh.code));
    await store.accept(randomUUID(), mention(scope, "2"));
    assert.equal((await rows(scope)).perry_mentions!.length, 1);
  });

  await t.test("a failed purge rolls back deletion, revocation and the tombstone together", async () => {
    const scope = {installationId: "50", repoId: "60"};
    const seeded = await seed(scope);
    const before = await rows(scope);
    await pool.query(`
      CREATE FUNCTION reject_purge() RETURNS trigger LANGUAGE plpgsql AS $fixture$
      BEGIN IF OLD.repo_id = '60' THEN RAISE EXCEPTION 'Synthetic purge failure'; END IF; RETURN OLD; END $fixture$;
      CREATE TRIGGER reject_purge BEFORE DELETE ON perry_usage_days FOR EACH ROW EXECUTE FUNCTION reject_purge();
    `);
    try { await assert.rejects(lifecycle.disconnect(scope), /Synthetic purge failure/); }
    finally { await pool.query("DROP TRIGGER reject_purge ON perry_usage_days; DROP FUNCTION reject_purge()"); }
    assert.deepEqual(await rows(scope), before);
    assert.equal(await pairs.identify(scope, seeded.runner.token), seeded.runner.runnerId);
    const lease = await lifecycle.holdService(scope);
    await lease.close();
  });

  await t.test("a completed disconnect remains visible to admission after an exclusive-lock wait", async () => {
    const scope = {installationId: "70", repoId: "80"};
    const locked = await peer.connect();
    try {
      await locked.query("BEGIN");
      await locked.query("SELECT pg_advisory_xact_lock(185308, hashtext($1))", [repositoryScope(scope)]);
      const admitted = store.accept(randomUUID(), mention(scope));
      const issued = pairs.issue(scope);
      const settled = Promise.allSettled([admitted, issued]);
      // Prove the admission statement started before the tombstone committed.
      let waiting = false;
      for (let attempt = 0; attempt < 50 && !waiting; attempt++) {
        const result = await pool.query("SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND classid = 185308 AND objid = hashtext($1)::bigint & 4294967295 AND NOT granted", [repositoryScope(scope)]);
        waiting = result.rowCount === 2;
        if (!waiting) await sleep(10);
      }
      assert.ok(waiting);
      await locked.query("INSERT INTO perry_repository_lifecycle VALUES ($1, $2, clock_timestamp())", [scope.installationId, scope.repoId]);
      await locked.query("COMMIT");
      for (const result of await settled) {
        assert.equal(result.status, "rejected");
        if (result.status === "rejected") assert.match(String(result.reason), /repository is disconnected/);
      }
      assert.ok(Object.values(await rows(scope)).every(data => data.length === 0));
    } finally { await locked.query("ROLLBACK"); locked.release(); }
  });

  await t.test("busy lifecycle changes refuse startup and scoped worker sessions fence an aborting process", async () => {
    const scope = {installationId: "90", repoId: "100"};
    const locked = await peer.connect();
    try {
      await locked.query("BEGIN");
      await locked.query("SELECT pg_advisory_xact_lock(185308, hashtext($1))", [repositoryScope(scope)]);
      await assert.rejects(lifecycle.holdService(scope), /lifecycle action is in progress/);
      await locked.query("COMMIT");
    } finally { await locked.query("ROLLBACK"); locked.release(); }
    await store.accept(randomUUID(), mention(scope));
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const lease = await lifecycle.holdService(scope);
    const working = store.workOne(async () => { started.resolve(); await finish.promise; }, scope);
    await started.promise;
    await lease.close();
    try { await assert.rejects(other.disconnect(scope), /Stop all control processes/); }
    finally { finish.resolve(); await working; }
    await other.disconnect(scope);
  });

  await t.test("losing the dedicated lease connection aborts its signal", async () => {
    const scope = {installationId: "110", repoId: "120"};
    const lease = await lifecycle.holdService(scope);
    const lost = once(lease.signal, "abort");
    const backend = await pool.query(`
      SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND classid = 185308
        AND objid = hashtext($1)::bigint & 4294967295 AND mode = 'ShareLock'
    `, [repositoryScope(scope)]);
    assert.equal(backend.rowCount, 1);
    const terminated = await pool.query<{terminated: boolean}>("SELECT pg_terminate_backend($1, 2000) AS terminated", [backend.rows[0].pid]);
    assert.equal(terminated.rows[0]!.terminated, true);
    await Promise.race([lost, sleep(2000).then(() => assert.fail("Lease loss did not abort."))]);
    assert.equal(lease.signal.aborted, true);
    await lease.close();
    await lifecycle.disconnect(scope);
  });

  await t.test("a failed heartbeat aborts a healthy-looking socket and releases the service lock", async () => {
    const scope = {installationId: "130", repoId: "140"};
    const heartbeatPool = new Pool(options);
    t.after(() => heartbeatPool.end());
    const connect = heartbeatPool.connect.bind(heartbeatPool);
    heartbeatPool.connect = (async () => {
      const client = await connect();
      const query = client.query.bind(client);
      client.query = ((...args: Parameters<PoolClient["query"]>) => {
        if (args[0] === "SELECT 1") return Promise.reject(new Error("Synthetic heartbeat failure"));
        return query(...args);
      }) as PoolClient["query"];
      return client;
    }) as Pool["connect"];
    const lease = await new LifecycleStore(heartbeatPool).holdService(scope);
    const lost = once(lease.signal, "abort");
    await Promise.race([lost, sleep(6500).then(() => assert.fail("Heartbeat failure did not abort."))]);
    await lease.close();
    // Releasing a destroyed socket is asynchronous; let PostgreSQL observe EOF.
    await sleep(20);
    await lifecycle.disconnect(scope);
  });
});

test("disconnect works before service schema creation and preserves unmapped legacy delivery identifiers", {skip: !connectionString}, async t => {
  const schema = "perry_legacy_lifecycle_" + randomUUID().replaceAll("-", "");
  const admin = new Pool({connectionString});
  const pool = new Pool({connectionString, options: "-c search_path=" + schema});
  t.after(async () => {
    await pool.end();
    try { await admin.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE"); }
    finally { await admin.end(); }
  });
  await admin.query("CREATE SCHEMA " + schema);
  const lifecycle = new LifecycleStore(pool);
  await lifecycle.init();
  const scope = {installationId: "7101", repoId: "7102"};
  await lifecycle.disconnect(scope);
  await assert.rejects(lifecycle.holdService(scope), /repository is disconnected/);
  await pool.query("CREATE TABLE perry_deliveries(id text PRIMARY KEY); INSERT INTO perry_deliveries VALUES ('legacy-fixture')");
  await lifecycle.disconnect(scope);
  await new Store(pool).init();
  const row = await pool.query("SELECT * FROM perry_deliveries");
  assert.deepEqual(row.rows, [{id: "legacy-fixture", installation_id: null, repo_id: null, mention_id: null, received_at: null}]);
  await lifecycle.disconnect(scope);
  assert.equal((await pool.query("SELECT id FROM perry_deliveries")).rowCount, 1);
});
