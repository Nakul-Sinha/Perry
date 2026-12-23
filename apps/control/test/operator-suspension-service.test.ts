import assert from "node:assert/strict";
import {execFile, spawn, type ChildProcess} from "node:child_process";
import {randomUUID} from "node:crypto";
import {once} from "node:events";
import {mkdtemp, rm, writeFile} from "node:fs/promises";
import {createServer, type AddressInfo} from "node:net";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {test} from "node:test";
import {fileURLToPath} from "node:url";
import {promisify} from "node:util";
import {Pool} from "pg";

const database = process.env.PERRY_TEST_DATABASE_URL;
const entry = fileURLToPath(new URL("../src/index.ts", import.meta.url));

test("operator suspension fences a drained service and preserves its records", {skip:!database, timeout:90_000}, async t => {
  const schema = "perry_suspend_service_" + randomUUID().replaceAll("-", "");
  const admin = new Pool({connectionString:database});
  const root = await mkdtemp(join(tmpdir(), "perry-suspend-service-"));
  const children: {child:ChildProcess; closed:Promise<unknown>}[] = [];
  t.after(async () => {
    for (const {child, closed} of children) {if (child.exitCode === null && child.signalCode === null) child.kill(); await closed;}
    try {await admin.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");}
    finally {await admin.end(); await rm(root,{recursive:true,force:true,maxRetries:3});}
  });
  await admin.query("CREATE SCHEMA " + schema);
  const url = new URL(database!); url.searchParams.set("options", "-c search_path=" + schema);
  const pem = join(root,"inert-app"); await writeFile(pem,"inert fixture");
  const listener = createServer(); await new Promise<void>(resolve => listener.listen(0,"127.0.0.1",resolve));
  const port = (listener.address() as AddressInfo).port; await new Promise<void>(resolve => listener.close(() => resolve()));
  const env = {PATH:process.env.PATH,SystemRoot:process.env.SystemRoot,DATABASE_URL:url.href,
    PERRY_INSTALLATION_ID:"8101",PERRY_REPOSITORY_ID:"8102",PERRY_PORT:String(port),PERRY_EXECUTION_MODE:"remote",
    PERRY_WEBHOOK_SECRET:"fixture",PERRY_APP_KEY_FILE:pem,PERRY_APP_ID:"1",PERRY_BOT_ID:"2"};
  const run = promisify(execFile);
  const command = (...args:string[]) => run(process.execPath,[entry,...args],{env,windowsHide:true});
  const fails = (text:RegExp) => (error:unknown) => error instanceof Error && "stderr" in error && text.test(String(error.stderr));
  const child = spawn(process.execPath,[entry],{env,windowsHide:true,stdio:["ignore","pipe","pipe"]});
  const closed = once(child,"close"); children.push({child,closed});
  let stderr = ""; child.stderr!.on("data",data => {stderr += data;});
  await Promise.race([once(child.stdout!,"data"),closed.then(() => {throw new Error("Control failed to start: " + stderr);})]);
  assert.equal((await fetch("http://127.0.0.1:" + port + "/health/ready")).status,200);
  await assert.rejects(command("--suspend"),fails(/Stop all control processes/));
  child.kill(); await closed;
  const scope = JSON.stringify(["8101","8102",1]);
  await admin.query(`INSERT INTO ${schema}.perry_mentions (scope,comment_id,request,state) VALUES ($1,'55','{}','failed')`,[scope]);
  await command("--suspend");
  await assert.rejects(run(process.execPath,[entry],{env,windowsHide:true}),fails(/suspend/i));
  await assert.rejects(command("--issue-pairing",join(root,"code")),fails(/suspend/i));
  await assert.rejects(command("--retry","8101","8102","1","55"),fails(/suspend/i));
  const neighbor = {...env,PERRY_REPOSITORY_ID:"8103"};
  const neighborScope = JSON.stringify(["8101","8103",1]);
  await admin.query(`INSERT INTO ${schema}.perry_mentions (scope,comment_id,request,state) VALUES ($1,'56','{}','failed')`,[neighborScope]);
  assert.match((await run(process.execPath,[entry,"--retry","8101","8103","1","56"],{env:neighbor,windowsHide:true})).stdout,/Queued/);
  assert.equal((await admin.query(`SELECT count(*)::int AS count FROM ${schema}.perry_mentions WHERE scope=$1`,[scope])).rows[0].count,1);
  await command("--resume");
  assert.match((await command("--retry","8101","8102","1","55")).stdout,/Queued/);
  await command("--disconnect");
  await command("--resume");
  await assert.rejects(command("--issue-pairing",join(root,"disconnected-code")),fails(/disconnect/i));
});
