import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {test} from "node:test";
import {Pool} from "pg";
import {Store} from "../src/store.ts";
import {LifecycleStore, withRepositoryAccess} from "../src/lifecycle-store.ts";
import {ReportStore} from "../src/report-store.ts";
import {assessmentFixture} from "./support/assessment.ts";

const connectionString = process.env.PERRY_TEST_DATABASE_URL;
// Advisory locks span schemas, so this suite needs its own repository scope.
const scope = {appId:"1", installationId:"9473182340194", repoId:"3"};
const refs = {base:"a".repeat(40), head:"b".repeat(40)};

test("protected reports bind immutable stored assessments to repository and lifecycle", {skip: !connectionString}, async t => {
  const schema = "perry_reports_" + randomUUID().replaceAll("-", "");
  const admin = new Pool({connectionString});
  const pool = new Pool({connectionString, options:"-c search_path=" + schema, max:8});
  await admin.query("CREATE SCHEMA " + schema);
  t.after(async () => {
    await pool.end();
    try {await admin.query("DROP SCHEMA " + schema + " CASCADE");} finally {await admin.end();}
  });
  await new Store(pool).init();
  const reports = new ReportStore(pool), lifecycle = new LifecycleStore(pool);
  await reports.init();
  const assessment = assessmentFixture(refs, {blocked:true});
  const request = {kind:"review",installationId:scope.installationId,repoId:scope.repoId,number:1};
  const saved = await pool.query<{id:string}>(`INSERT INTO perry_mentions (scope,comment_id,request,result)
    VALUES ($1,'1',$2::jsonb,$3::jsonb) RETURNING id`,
    [JSON.stringify([scope.installationId,scope.repoId,1]),JSON.stringify(request),JSON.stringify({refs,bodies:{assessment}})]);
  const mentionId = saved.rows[0]!.id;
  const input = {mentionId, refs, assessment};
  const transaction = await pool.connect();
  try {
    await transaction.query("BEGIN");
    await transaction.query("SELECT pg_advisory_xact_lock_shared(185308, hashtext($1))", [JSON.stringify([scope.installationId,scope.repoId])]);
    const rolledBack = await reports.createWithClient(transaction, scope, input);
    assert.match(rolledBack.id, /^[A-Za-z0-9_-]{43}$/);
    await assert.rejects(lifecycle.disconnect(scope));
    await transaction.query("ROLLBACK");
  } finally {transaction.release();}
  assert.equal((await pool.query("SELECT count(*)::int AS count FROM perry_protected_reports")).rows[0].count, 0);
  const [created, concurrent] = await Promise.all([reports.create(scope,input), reports.create(scope,input)]);
  assert.match(created.id, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(concurrent.id, created.id);
  assert.deepEqual(await reports.create(scope,input), created);
  const read = (s = scope, reportId = created.id) => withRepositoryAccess(pool,s,client => reports.getWithClient(client,s,reportId));
  assert.deepEqual(await read(), {refs,assessment});
  assert.equal(await read({...scope, appId:"9"}), null);
  assert.equal(await read({...scope, repoId:"9"}), null);
  assert.equal(await read(scope, "invalid"), null);
  await assert.rejects(reports.create({...scope, appId:"9"},input));
  await assert.rejects(reports.create({...scope, repoId:"9"},input));
  await assert.rejects(reports.create(scope,{...input,refs:{...refs,head:"c".repeat(40)}}));
  const changed = structuredClone(assessment); changed.reason = "A different assessment.";
  await assert.rejects(reports.create(scope,{...input,assessment:changed}));
  await pool.query("UPDATE perry_protected_reports SET assessment='{}'::jsonb WHERE id=$1", [created.id]);
  await assert.rejects(read());
  await pool.query("UPDATE perry_protected_reports SET assessment=$2::jsonb WHERE id=$1", [created.id,JSON.stringify(assessment)]);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("DELETE FROM perry_protected_reports WHERE id=$1", [created.id]);
    await client.query("ROLLBACK");
  } finally {client.release();}
  assert.deepEqual(await read(),{refs,assessment});
  await pool.query("DELETE FROM perry_protected_reports WHERE id=$1",[created.id]);
  await lifecycle.disconnect(scope);
  await assert.rejects(reports.create(scope,input));
  await assert.rejects(read());
});
