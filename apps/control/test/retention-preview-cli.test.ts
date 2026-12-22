import assert from "node:assert/strict";
import {execFile} from "node:child_process";
import {randomUUID} from "node:crypto";
import {test} from "node:test";
import {fileURLToPath} from "node:url";
import {promisify} from "node:util";
import {Pool} from "pg";
import {Store} from "../src/store.ts";

const database = process.env.PERRY_TEST_DATABASE_URL;
const entry = fileURLToPath(new URL("../src/index.ts",import.meta.url));
const scope = {installationId:"9473182340270",repoId:"3"};

test("retention preview CLI is scoped, read-only and redacted", {skip:!database}, async t => {
  const schema = "perry_preview_cli_"+randomUUID().replaceAll("-","");
  const admin = new Pool({connectionString:database});
  await admin.query("CREATE SCHEMA "+schema);
  const pool = new Pool({connectionString:database,options:"-c search_path="+schema});
  t.after(async () => {await pool.end(); try {await admin.query("DROP SCHEMA "+schema+" CASCADE");} finally {await admin.end();}});
  const url = new URL(database!);
  url.searchParams.set("options","-c search_path="+schema);
  const env = {PATH:process.env.PATH,SystemRoot:process.env.SystemRoot,DATABASE_URL:url.href,
    PERRY_INSTALLATION_ID:scope.installationId,PERRY_REPOSITORY_ID:scope.repoId};
  const run = promisify(execFile);
  const command = (...args:string[]) => run(process.execPath,[entry,"--retention-preview",...args],{env,windowsHide:true});
  await assert.rejects(command(),(error:unknown) => error instanceof Error && "stderr" in error && /unavailable/i.test(String(error.stderr)));
  assert.equal((await admin.query("SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema=$1",[schema])).rows[0].n,0);
  const store = new Store(pool);
  await store.init();
  const neighbor = {...scope,repoId:"9"};
  for (const [s,id,state] of [[scope,"1","done"],[scope,"2","pending"],[neighbor,"3","done"]] as const) {
    await pool.query(`INSERT INTO perry_mentions(scope,comment_id,request,result,state)
      VALUES ($1,$2,$3::jsonb,$4::jsonb,$5)`,[JSON.stringify([s.installationId,s.repoId,1]),id,
      JSON.stringify({...s,text:"synthetic-private-source"}),JSON.stringify({answer:"synthetic-private-answer"}),state]);
  }
  const before = await pool.query("SELECT id,scope,comment_id,request,result,state,retention_observed_at FROM perry_mentions ORDER BY id");
  const result = await command();
  assert.match(result.stdout,/Approximate sample only; this does not authorize deletion\./);
  assert.match(result.stdout,/"scoped"\s*:\s*2/);
  assert.match(result.stdout,/"pending"\s*:\s*1/);
  assert.match(result.stdout,/"done"\s*:\s*1/);
  assert.doesNotMatch(result.stdout+result.stderr,/synthetic-private|9473182340270|perry_preview_cli_/);
  const explicit = await command("0");
  assert.match(explicit.stdout,/"scoped"\s*:\s*2/);
  const firstId = String(before.rows[0].id);
  const later = await command(firstId);
  assert.match(later.stdout,/"scoped"\s*:\s*1/);
  for (const cursor of ["-1","01","synthetic-secret-cursor","9223372036854775808"]) {
    await assert.rejects(command(cursor),(error:unknown) => error instanceof Error && "stderr" in error &&
      !String(error.stderr).includes(cursor));
  }
  await assert.rejects(command("0","1"));
  assert.deepEqual((await pool.query("SELECT id,scope,comment_id,request,result,state,retention_observed_at FROM perry_mentions ORDER BY id")).rows,before.rows);
});
