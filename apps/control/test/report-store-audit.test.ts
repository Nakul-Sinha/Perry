import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {test} from "node:test";
import {Pool} from "pg";
import {Store} from "../src/store.ts";
import {ReportStore} from "../src/report-store.ts";
import {LifecycleStore, withRepositoryAccess} from "../src/lifecycle-store.ts";
import {assessmentFixture} from "./support/assessment.ts";

const connectionString = process.env.PERRY_TEST_DATABASE_URL;
// Advisory locks span schemas, so this suite needs its own repository scope.
const scope = {appId:"1",installationId:"9473182340193",repoId:"3"};
const otherScope = {...scope,repoId:"9"};
const refs = {base:"a".repeat(40),head:"b".repeat(40)};

test("disconnect removes persisted reports before mentions and preserves another repository", {skip:!connectionString}, async t => {
  const admin = new Pool({connectionString});
  const schema = "perry_reports_audit_" + randomUUID().replaceAll("-", "");
  await admin.query("CREATE SCHEMA " + schema);
  const pool = new Pool({connectionString,options:"-c search_path="+schema});
  t.after(async () => {
    await pool.end();
    try {await admin.query("DROP SCHEMA " + schema + " CASCADE");} finally {await admin.end();}
  });
  await new Store(pool).init();
  const reports = new ReportStore(pool), lifecycle = new LifecycleStore(pool);
  await reports.init();
  const assessment = assessmentFixture(refs,{blocked:true});
  const original = structuredClone(assessment);
  const create = async (s: typeof scope) => {
    const request = {kind:"review",installationId:s.installationId,repoId:s.repoId,number:1};
    const row = await pool.query<{id:string}>(`INSERT INTO perry_mentions (scope,comment_id,request,result)
      VALUES ($1,'1',$2::jsonb,$3::jsonb) RETURNING id`, [JSON.stringify([s.installationId,s.repoId,1]),
      JSON.stringify(request),JSON.stringify({refs,bodies:{assessment}})]);
    return reports.create(s,{mentionId:row.rows[0]!.id,refs,assessment});
  };
  const first = await create(scope), other = await create(otherScope);
  assert.deepEqual(assessment,original);
  const read = (s: typeof scope, id: string) => withRepositoryAccess(pool,s,client=>reports.getWithClient(client,s,id));
  assert.deepEqual(await read(scope,first.id),{refs,assessment});
  await lifecycle.disconnect(scope);
  assert.equal(Number((await pool.query("SELECT count(*) FROM perry_protected_reports WHERE repo_id=$1",[scope.repoId])).rows[0].count),0);
  assert.equal(Number((await pool.query("SELECT count(*) FROM perry_mentions WHERE request->>'repoId'=$1",[scope.repoId])).rows[0].count),0);
  assert.deepEqual(await read(otherScope,other.id),{refs,assessment});
  await lifecycle.connect(scope);
  assert.equal(await read(scope,first.id),null);
  assert.deepEqual(await read(otherScope,other.id),{refs,assessment});
});
