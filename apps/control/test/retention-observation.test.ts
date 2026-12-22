import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {test} from "node:test";
import {Pool} from "pg";
import {Store} from "../src/store.ts";
import {LifecycleStore} from "../src/lifecycle-store.ts";
import {RetentionObservationStore} from "../src/retention-observation.ts";

const database = process.env.PERRY_TEST_DATABASE_URL;
const scope = {installationId:"9473182340250",repoId:"3"};
const neighbor = {...scope,repoId:"9"};
const thread = (s: typeof scope) => JSON.stringify([s.installationId,s.repoId,1]);

test("retention observations only follow committed completion and survive restart", {skip:!database}, async t => {
  const schema = "perry_observe_" + randomUUID().replaceAll("-", "");
  const admin = new Pool({connectionString:database});
  await admin.query("CREATE SCHEMA " + schema);
  const pool = new Pool({connectionString:database,options:"-c search_path=" + schema});
  t.after(async () => {await pool.end(); try {await admin.query("DROP SCHEMA " + schema + " CASCADE");} finally {await admin.end();}});
  const store = new Store(pool);
  await store.init(); await store.init();
  const observer = new RetentionObservationStore(pool);
  for (const [id,state,s] of [["1","done",scope],["2","pending",scope],["3","failed",scope],["4","done",neighbor],["5","done",scope]] as const) {
    await pool.query("INSERT INTO perry_mentions(scope,comment_id,request,state) VALUES ($1,$2,$3::jsonb,$4)",[thread(s),id,JSON.stringify(s),state]);
  }
  await pool.query("INSERT INTO perry_mentions(scope,comment_id,request,state) VALUES ($1,'6',$2::jsonb,'done'),('invalid','7',$2::jsonb,'done')",[thread(neighbor),JSON.stringify(scope)]);
  await pool.query("DROP TABLE perry_retention_cursors; ALTER TABLE perry_mentions DROP COLUMN retention_observed_at");
  await store.init();
  assert.equal((await pool.query("SELECT retention_observed_at FROM perry_mentions WHERE comment_id='1'")).rows[0].retention_observed_at,null);
  for (const invalid of [0,-1,1001,1.5,NaN]) await assert.rejects(observer.observe(scope,invalid));
  await pool.query(`CREATE FUNCTION fail_observation() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.comment_id='5' THEN RAISE EXCEPTION 'synthetic failure'; END IF; RETURN NEW; END $$;
    CREATE TRIGGER fail_observation BEFORE UPDATE ON perry_mentions FOR EACH ROW EXECUTE FUNCTION fail_observation()`);
  await assert.rejects(observer.observe(scope,10));
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM perry_mentions WHERE retention_observed_at IS NOT NULL")).rows[0].n,0);
  await pool.query("DROP TRIGGER fail_observation ON perry_mentions");
  const locked = await pool.connect();
  try {
    await locked.query("BEGIN");
    await locked.query("UPDATE perry_mentions SET state='done' WHERE scope=$1 AND comment_id='2'",[thread(scope)]);
    await locked.query("SELECT id FROM perry_mentions WHERE scope=$1 AND comment_id='1' FOR UPDATE",[thread(scope)]);
    assert.equal(await observer.observe(scope,10),1);
    assert.equal(await observer.observe(scope,10),0);
    await locked.query("COMMIT");
  } finally {await locked.query("ROLLBACK"); locked.release();}
  const before = (await pool.query("SELECT clock_timestamp() AS t")).rows[0].t as Date;
  const counts = await Promise.all([observer.observe(scope,1),new RetentionObservationStore(pool).observe(scope,10)]);
  assert.equal(counts[0]! + counts[1]!,2);
  const rows = await pool.query("SELECT scope,comment_id,state,retention_observed_at FROM perry_mentions ORDER BY comment_id");
  for (const row of rows.rows.filter(r => ["1","2"].includes(r.comment_id))) assert.ok(row.retention_observed_at >= before);
  assert.equal(rows.rows.find(r=>r.comment_id==='3').retention_observed_at,null);
  assert.equal(rows.rows.find(r=>r.comment_id==='4').retention_observed_at,null);
  assert.equal(rows.rows.find(r=>r.comment_id==='6').retention_observed_at,null);
  assert.equal(rows.rows.find(r=>r.comment_id==='7').retention_observed_at,null);
  const previous = rows.rows.find(r=>r.comment_id==='5').retention_observed_at.getTime();
  await store.init();
  assert.equal(await observer.observe(scope),0);
  if ((await pool.query("SELECT high_id FROM perry_retention_cursors WHERE installation_id=$1 AND repo_id=$2",[scope.installationId,scope.repoId])).rows[0].high_id !== null) assert.equal(await observer.observe(scope),0);
  assert.equal((await pool.query("SELECT retention_observed_at FROM perry_mentions WHERE comment_id='5'")).rows[0].retention_observed_at.getTime(),previous);
  const late = await pool.connect();
  try {
    await late.query("BEGIN");
    await late.query("INSERT INTO perry_mentions(scope,comment_id,request,state) VALUES ($1,'8',$2::jsonb,'done')",[thread(scope),JSON.stringify(scope)]);
    await pool.query("INSERT INTO perry_mentions(scope,comment_id,request,state) VALUES ($1,'9',$2::jsonb,'done')",[thread(scope),JSON.stringify(scope)]);
    assert.equal(await observer.observe(scope,10),1);
    await late.query("COMMIT");
  } finally {await late.query("ROLLBACK"); late.release();}
  assert.equal(await observer.observe(scope,10),0);
  assert.equal(await observer.observe(scope,10),1);
  assert.ok((await pool.query("SELECT retention_observed_at FROM perry_mentions WHERE comment_id='8'")).rows[0].retention_observed_at instanceof Date);
  assert.equal(await observer.observe(scope,10),0);
  await pool.query("INSERT INTO perry_mentions(scope,comment_id,request,state) VALUES ($1,'10',$2::jsonb,'done')",[thread(scope),JSON.stringify(scope)]);
  await observer.observe(scope,1);
  const high = (await pool.query("SELECT high_id FROM perry_retention_cursors WHERE installation_id=$1 AND repo_id=$2",[scope.installationId,scope.repoId])).rows[0].high_id;
  await pool.query("INSERT INTO perry_mentions(scope,comment_id,request,state) VALUES ($1,'11',$2::jsonb,'done')",[thread(scope),JSON.stringify(scope)]);
  for (let i=0;i<20;i++) {
    await observer.observe(scope,2);
    const cursor = (await pool.query("SELECT high_id FROM perry_retention_cursors WHERE installation_id=$1 AND repo_id=$2",[scope.installationId,scope.repoId])).rows[0];
    if (cursor.high_id === null) break;
    assert.equal(cursor.high_id,high);
  }
  assert.equal((await pool.query("SELECT high_id FROM perry_retention_cursors WHERE installation_id=$1 AND repo_id=$2",[scope.installationId,scope.repoId])).rows[0].high_id,null);
  assert.equal((await pool.query("SELECT retention_observed_at FROM perry_mentions WHERE comment_id='11'")).rows[0].retention_observed_at,null);
  assert.equal(await observer.observe(scope,100),1);
  assert.ok((await pool.query("SELECT retention_observed_at FROM perry_mentions WHERE comment_id='11'")).rows[0].retention_observed_at instanceof Date);
  await pool.query("DELETE FROM perry_mentions WHERE scope='invalid'");
  const lifecycle = new LifecycleStore(pool);
  await lifecycle.disconnect(scope);
  await assert.rejects(observer.observe(scope));
  assert.equal(await observer.observe(neighbor),1);
});
