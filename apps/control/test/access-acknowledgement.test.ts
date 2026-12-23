import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {test} from "node:test";
import {Pool} from "pg";
import {AccessReconciliationStore} from "../src/access-reconciliation.ts";
import {LifecycleStore} from "../src/lifecycle-store.ts";

const database = process.env.PERRY_TEST_DATABASE_URL;
test("signal acknowledgement preserves newer revisions and scope", {skip:!database, timeout:30000}, async t => {
  const schema = "perry_ack_" + randomUUID().replaceAll("-", "");
  const admin = new Pool({connectionString:database});
  await admin.query("CREATE SCHEMA " + schema);
  const pool = new Pool({connectionString:database, options:"-c search_path=" + schema, max:8});
  t.after(async () => {await pool.end(); await admin.query("DROP SCHEMA " + schema + " CASCADE"); await admin.end();});
  await pool.query(`CREATE TABLE perry_access_reconciliation (installation_id text NOT NULL, repo_id text NOT NULL,
    observed_at timestamptz NOT NULL DEFAULT clock_timestamp(), PRIMARY KEY (installation_id, repo_id));
    INSERT INTO perry_access_reconciliation (installation_id,repo_id) VALUES ('1','2')`);
  const store = new AccessReconciliationStore(pool);
  await Promise.all(Array.from({length:4}, () => new AccessReconciliationStore(pool).init()));
  const scope = {installationId:"1",repoId:"2"}, other = {installationId:"1",repoId:"3"};
  const lifecycle = new LifecycleStore(pool); await lifecycle.init();
  const lease = await lifecycle.holdService(scope);
  // An older writer leaves the legacy revision unchanged; its service lease must block acknowledgement.
  await pool.query(`INSERT INTO perry_access_reconciliation (installation_id,repo_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [scope.installationId,scope.repoId]);
  await assert.rejects(store.acknowledge(scope,"legacy"), /Stop all control processes/);
  assert.equal(await store.current(scope), "legacy");
  await lease.close();
  assert.equal(await store.current(scope), "legacy");
  const original = (await pool.query("SELECT observed_at FROM perry_access_reconciliation")).rows[0].observed_at;
  await store.mark(scope);
  const first = await store.current(scope); assert.ok(first && first !== "legacy");
  assert.equal(await store.acknowledge(scope,"legacy"),false);
  assert.equal(await store.acknowledge(other,first),false);
  await Promise.all(Array.from({length:8}, () => store.mark(scope)));
  assert.equal(await store.acknowledge(scope,first),false);
  assert.deepEqual((await pool.query("SELECT observed_at FROM perry_access_reconciliation")).rows[0].observed_at, original);
  const previous = await store.current(scope); assert.ok(previous);
  const client = await pool.connect();
  await client.query("BEGIN");
  const next = randomUUID();
  await client.query("UPDATE perry_access_reconciliation SET revision=$1 WHERE installation_id='1' AND repo_id='2'",[next]);
  const pending = store.acknowledge(scope,previous);
  let blocked = false;
  for (let i = 0; i < 100 && !blocked; i++) {
    const waiting = await admin.query("SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%DELETE FROM perry_access_reconciliation%'");
    blocked = waiting.rowCount !== 0;
    if (!blocked) await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.ok(blocked, "acknowledgement must wait for the concurrent revision update");
  await client.query("COMMIT"); client.release();
  assert.equal(await pending,false);
  assert.equal(await new AccessReconciliationStore(pool).current(scope),next);
  assert.equal(await store.acknowledge(scope,next),true);
  await store.mark(scope);
  assert.equal(await store.acknowledge(scope,next),false);
  assert.ok(await store.current(scope));
  await assert.rejects(store.acknowledge(scope,"invalid"));
});
