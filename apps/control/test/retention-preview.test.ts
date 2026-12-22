import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {test} from "node:test";
import {Pool} from "pg";
import {Store} from "../src/store.ts";
import {LifecycleStore} from "../src/lifecycle-store.ts";
import {retentionPreview, RetentionPreviewError} from "../src/retention-preview.ts";

const database = process.env.PERRY_TEST_DATABASE_URL;
const scope = {installationId:"9473182340271",repoId:"3"};

test("retention preview samples scoped counts without changing stored data", {skip:!database}, async t => {
  const schema = "perry_preview_" + randomUUID().replaceAll("-","");
  const admin = new Pool({connectionString:database});
  await admin.query("CREATE SCHEMA " + schema);
  const pool = new Pool({connectionString:database,options:"-c search_path=" + schema});
  t.after(async () => {await pool.end(); try {await admin.query("DROP SCHEMA " + schema + " CASCADE");} finally {await admin.end();}});
  await new Store(pool).init();
  const neighbor = {...scope,repoId:"9"};
  const insert = async (id:string,state:string,s=scope,age:string|null=null) => pool.query(`
    INSERT INTO perry_mentions(scope,comment_id,request,state,retention_observed_at)
    VALUES($1,$2,$3::jsonb,$4,CASE WHEN $5::text IS NULL THEN NULL ELSE clock_timestamp()-$5::interval END)`,
    [JSON.stringify([s.installationId,s.repoId,1]),id,JSON.stringify({...s,text:"synthetic-private-source"}),state,age]);
  await insert("1","pending",neighbor);
  await insert("2","pending");
  await insert("3","failed");
  await insert("4","done");
  await insert("5","done",scope,"31 days");
  await insert("6","done",scope,"1 day");
  const before = (await pool.query("SELECT jsonb_agg(to_jsonb(m) ORDER BY id) AS data FROM perry_mentions m")).rows[0].data;
  const first = await retentionPreview(pool,scope,"0",3);
  assert.deepEqual(first,{scanned:3,scoped:2,pending:1,failed:1,done:0,missingObservation:0,apparentOlderThan30Days:0,nextCursor:"3"});
  const second = await retentionPreview(pool,scope,first.nextCursor!,3);
  assert.deepEqual(second,{scanned:3,scoped:3,pending:0,failed:0,done:3,missingObservation:1,apparentOlderThan30Days:1,nextCursor:null});
  assert.ok(!JSON.stringify([first,second]).includes("synthetic-private-source"));
  assert.deepEqual((await pool.query("SELECT jsonb_agg(to_jsonb(m) ORDER BY id) AS data FROM perry_mentions m")).rows[0].data,before);
  const readOnly = new Pool({connectionString:database,options:"-c search_path=" + schema + " -c default_transaction_read_only=on"});
  try {assert.deepEqual(await retentionPreview(readOnly,scope,"0",3),first);} finally {await readOnly.end();}
  assert.equal((await retentionPreview(pool,neighbor,"0",10)).scoped,1);
  for (const invalid of ["-1","1e3","01","9223372036854775808"]) await assert.rejects(retentionPreview(pool,scope,invalid),RetentionPreviewError);
  await assert.rejects(retentionPreview(pool,scope,"0",1001),RetentionPreviewError);
  await pool.query("ALTER TABLE perry_mentions DROP COLUMN retention_observed_at");
  await assert.rejects(retentionPreview(pool,scope),RetentionPreviewError);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM information_schema.columns WHERE table_schema=$1 AND table_name='perry_mentions' AND column_name='retention_observed_at'",[schema])).rows[0].n,0);
  await new LifecycleStore(pool).disconnect(scope);
  await assert.rejects(retentionPreview(pool,scope),/repository is disconnected/);
});
