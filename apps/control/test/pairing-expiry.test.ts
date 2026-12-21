import assert from "node:assert/strict";
import {createHash, randomUUID} from "node:crypto";
import {test} from "node:test";
import {setTimeout as sleep} from "node:timers/promises";
import {Pool} from "pg";
import {PairingStore} from "../src/pairing-store.ts";

const database = process.env.PERRY_TEST_DATABASE_URL;
const scope = {installationId:"9473182340210", repoId:"3"};

test("expired pairing cleanup is bounded, scoped and skips locked exchanges", {skip:!database}, async t => {
  const schema = "perry_pair_expiry_" + randomUUID().replaceAll("-", "");
  const admin = new Pool({connectionString:database});
  await admin.query("CREATE SCHEMA " + schema);
  const pool = new Pool({connectionString:database, options:"-c search_path=" + schema, application_name:schema});
  t.after(async () => {await pool.end(); try {await admin.query("DROP SCHEMA " + schema + " CASCADE");} finally {await admin.end();}});
  const store = new PairingStore(pool);
  await store.init();
  const live = await store.issue(scope);
  await pool.query(`INSERT INTO perry_pairing_codes (code_digest, installation_id, repo_id, expires_at) VALUES
    ('old-a',$1,$2,clock_timestamp()-interval '3 minutes'),
    ('old-b',$1,$2,clock_timestamp()-interval '2 minutes'),
    ('old-c',$1,$2,clock_timestamp()-interval '1 minute'),
    ('other',$1,'9',clock_timestamp()-interval '3 minutes')`, [scope.installationId,scope.repoId]);
  for (const invalid of [0,-1,1001,1.5,NaN]) await assert.rejects(store.cleanupExpired(scope,invalid));
  const locked = await pool.connect();
  try {
    await locked.query("BEGIN");
    await locked.query("SELECT code_digest FROM perry_pairing_codes WHERE code_digest='old-a' FOR UPDATE");
    assert.equal(await store.cleanupExpired(scope,1),1);
    assert.equal(await store.cleanupExpired(scope,10),1);
    await locked.query("ROLLBACK");
  } finally {locked.release();}
  assert.equal(await store.cleanupExpired(scope,10),1);
  assert.equal(await store.cleanupExpired(scope,10),0);
  assert.equal((await pool.query("SELECT code_digest FROM perry_pairing_codes WHERE code_digest='other'")).rowCount,1);
  const exchangeLock = await pool.connect();
  let pairing: ReturnType<typeof store.pair>;
  try {
    await exchangeLock.query("BEGIN");
    const codeDigest = createHash("sha256").update(live.code).digest("hex");
    await exchangeLock.query("SELECT code_digest FROM perry_pairing_codes WHERE code_digest=$1 FOR UPDATE", [codeDigest]);
    pairing = store.pair(scope,live.code);
    let waiting = false;
    for (let attempt = 0; attempt < 100 && !waiting; attempt++) {
      const rows = await admin.query(`SELECT 1 FROM pg_stat_activity
        WHERE application_name=$1 AND wait_event_type='Lock' AND query LIKE '%WITH consumed AS%'`, [schema]);
      waiting = !!rows.rowCount;
      if (!waiting) await sleep(10);
    }
    assert.ok(waiting, "pairing exchange did not reach the locked code");
    assert.equal(await store.cleanupExpired(scope),0);
    await exchangeLock.query("COMMIT");
  } finally {
    await exchangeLock.query("ROLLBACK");
    exchangeLock.release();
  }
  assert.ok(await pairing);
  assert.equal(await store.pair(scope,live.code),null);
});
