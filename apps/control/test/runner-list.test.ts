import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {test} from "node:test";
import {Pool} from "pg";
import {PairingStore} from "../src/pairing-store.ts";
import {withRepositoryAccess} from "../src/lifecycle-store.ts";

const database = process.env.PERRY_TEST_DATABASE_URL;
const scope = {installationId:"9473182340261", repoId:"3"};
const neighbor = {...scope, repoId:"9"};

test("runner list is scoped, bounded and excludes credentials", {skip:!database}, async t => {
  const schema = "perry_runner_list_" + randomUUID().replaceAll("-", "");
  const admin = new Pool({connectionString:database});
  await admin.query("CREATE SCHEMA " + schema);
  const pool = new Pool({connectionString:database,options:"-c search_path=" + schema});
  t.after(async () => {await pool.end(); try {await admin.query("DROP SCHEMA " + schema + " CASCADE");} finally {await admin.end();}});
  const store = new PairingStore(pool);
  await store.init();
  const list = (s = scope) => withRepositoryAccess(pool,s,client => store.listWithClient(client,s));
  assert.deepEqual(await list(), {runners:[],truncated:false});
  for (let i=0;i<100;i++) {
    const id = `00000000-0000-4000-8000-${i.toString(16).padStart(12,"0")}`;
    await pool.query(`INSERT INTO perry_runners (id,installation_id,repo_id,token_digest,revoked_at)
      VALUES ($1,$2,$3,$4,CASE WHEN $5 THEN now() ELSE NULL END)`, [id,scope.installationId,scope.repoId,`synthetic-${i}`,i===0]);
  }
  const before = await list();
  assert.equal(before.truncated,false);
  assert.deepEqual(before.runners[99], {id:"00000000-0000-4000-8000-000000000000",revoked:true});
  await pool.query(`INSERT INTO perry_runners (id,installation_id,repo_id,token_digest)
    VALUES ($1,$2,$3,'synthetic-100')`, ["00000000-0000-4000-8000-000000000064",scope.installationId,scope.repoId]);
  await pool.query(`INSERT INTO perry_runners (id,installation_id,repo_id,token_digest)
    VALUES ($1,$2,$3,'synthetic-neighbor')`, [randomUUID(),neighbor.installationId,neighbor.repoId]);
  const result = await list();
  assert.equal(result.truncated,true);
  assert.equal(result.runners.length,100);
  assert.deepEqual(result.runners[0], {id:"00000000-0000-4000-8000-000000000001",revoked:false});
  assert.ok(result.runners.every(row => !row.revoked));
  assert.deepEqual(result.runners.map(row=>row.id),result.runners.map(row=>row.id).slice().sort());
  assert.ok(result.runners.every(row=>Object.keys(row).sort().join(",")==="id,revoked"));
  const other = await list(neighbor);
  assert.equal(other.truncated,false);
  assert.equal(other.runners.length,1);
  assert.ok(!result.runners.some(row=>row.id===other.runners[0]!.id));
});
