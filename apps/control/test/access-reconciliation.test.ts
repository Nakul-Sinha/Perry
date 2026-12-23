import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {test} from "node:test";
import {Pool} from "pg";
import {AccessReconciliationStore} from "../src/access-reconciliation.ts";
import {LifecycleStore} from "../src/lifecycle-store.ts";

const connectionString = process.env.PERRY_TEST_DATABASE_URL;
test("access notifications persist idempotently and stay scoped while service holds its lease", {skip: !connectionString}, async t => {
  const schema = "perry_access_" + randomUUID().replaceAll("-", "");
  const admin = new Pool({connectionString});
  await admin.query("CREATE SCHEMA " + schema);
  const pool = new Pool({connectionString, options:"-c search_path=" + schema, max:8});
  t.after(async () => {await pool.end(); await admin.query("DROP SCHEMA " + schema + " CASCADE"); await admin.end();});
  const store = new AccessReconciliationStore(pool);
  const lifecycle = new LifecycleStore(pool);
  await lifecycle.init();
  await Promise.all(Array.from({length:8}, () => new AccessReconciliationStore(pool).init()));
  const scope = {installationId:"10", repoId:"20"};
  const neighbor = {installationId:"10", repoId:"21"};
  const other = {installationId:"11", repoId:"20"};
  const lease = await lifecycle.holdService(scope);
  try {
    assert.equal(await store.status(scope), false);
    const inserted = await Promise.all(Array.from({length:8}, () => store.mark(scope)));
    assert.equal(inserted.filter(Boolean).length, 1);
    const restarted = new AccessReconciliationStore(pool);
    await restarted.init();
    assert.equal(await restarted.status(scope), true);
    assert.equal(await restarted.status(neighbor), false);
    assert.equal(await restarted.status(other), false);
    const rows = await pool.query("SELECT count(*)::int AS count FROM perry_access_reconciliation");
    assert.equal(rows.rows[0].count, 1);
    assert.equal(lease.signal.aborted, false);
    await assert.rejects(store.mark({installationId:"bad", repoId:"20"}));
  } finally {await lease.close();}
  await lifecycle.disconnect(scope);
  assert.equal(await store.status(scope), true);
  await lifecycle.connect(scope);
  assert.equal(await store.status(scope), true);
});
