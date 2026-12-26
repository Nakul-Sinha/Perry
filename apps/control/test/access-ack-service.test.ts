import assert from "node:assert/strict";
import {execFile, spawn, type ChildProcess} from "node:child_process";
import {createHmac, randomUUID} from "node:crypto";
import {once} from "node:events";
import {mkdtemp, rm, writeFile} from "node:fs/promises";
import {createServer, type AddressInfo} from "node:net";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {test} from "node:test";
import {fileURLToPath} from "node:url";
import {promisify} from "node:util";
import {Pool} from "pg";
import {AccessReconciliationStore} from "../src/access-reconciliation.ts";

const database = process.env.PERRY_TEST_DATABASE_URL;
test("operator acknowledges only the inspected access signal revision", {skip:!database, timeout:90_000}, async t => {
  const schema = "perry_ack_service_" + randomUUID().replaceAll("-", "");
  const admin = new Pool({connectionString:database});
  const root = await mkdtemp(join(tmpdir(), "perry-ack-"));
  const children: {child:ChildProcess; closed:Promise<unknown>}[] = [];
  await admin.query("CREATE SCHEMA " + schema);
  const url = new URL(database!); url.searchParams.set("options", "-c search_path=" + schema);
  const pool = new Pool({connectionString:url.href});
  t.after(async () => {
    for (const {child, closed} of children) {if (child.exitCode === null && child.signalCode === null) child.kill(); await closed;}
    await pool.end();
    try {await admin.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");}
    finally {await admin.end(); await rm(root,{recursive:true,force:true,maxRetries:3});}
  });
  const pem = join(root,"app-fixture"); await writeFile(pem,"inert fixture");
  const listener = createServer(); await new Promise<void>(resolve => listener.listen(0,"127.0.0.1",resolve));
  const port = (listener.address() as AddressInfo).port; await new Promise<void>(resolve => listener.close(() => resolve()));
  const entry = fileURLToPath(new URL("../src/index.ts",import.meta.url));
  const env = {PATH:process.env.PATH,SystemRoot:process.env.SystemRoot,DATABASE_URL:url.href,
    PERRY_INSTALLATION_ID:"903101",PERRY_REPOSITORY_ID:"903202",PERRY_PORT:String(port),PERRY_WEBHOOK_SECRET:"fixture",
    PERRY_CACHE_DIR:root,PERRY_APP_KEY_FILE:pem,PERRY_APP_ID:"1",PERRY_BOT_ID:"2"};
  const run = promisify(execFile);
  const command = (...args:string[]) => run(process.execPath,[entry,...args],{env,windowsHide:true});
  async function revision() {
    const {stdout} = await command("--access-status");
    const match = /Revision:\s*([a-zA-Z0-9-]+)/.exec(stdout);
    assert.ok(match, stdout); return match[1]!;
  }
  async function start() {
    const child = spawn(process.execPath,[entry],{env,windowsHide:true,stdio:["ignore","pipe","pipe"]});
    const closed = once(child,"close"); children.push({child,closed});
    let stderr = ""; child.stderr!.on("data",data => {stderr += data;});
    await Promise.race([once(child.stdout!,"data"),closed.then(() => {throw new Error("Control failed to start: " + stderr);})]);
    return {child,closed};
  }
  const body = JSON.stringify({action:"removed",installation:{id:903101},repositories_removed:[{id:903202}],repositories_added:[]});
  const signature = createHmac("sha256","fixture").update(body).digest("hex");
  async function send() {
    return fetch("http://127.0.0.1:" + port + "/webhooks/github",{method:"POST",body,headers:{"x-github-event":"installation_repositories",
      "x-github-delivery":randomUUID(),"x-hub-signature-256":"sha256=" + signature}});
  }
  const service = await start();
  assert.equal((await send()).status,202);
  const first = await revision();
  assert.equal((await send()).status,202);
  const second = await revision(); assert.notEqual(first,second);
  await assert.rejects(command("--acknowledge-access",second));
  assert.equal(await revision(),second);
  service.child.kill(); await service.closed;
  const neighbor = new AccessReconciliationStore(pool); await neighbor.init();
  await neighbor.mark({installationId:"903101",repoId:"903203"});
  await command("--suspend");
  await assert.rejects(command("--acknowledge-access",first));
  await assert.rejects(command("--acknowledge-access",randomUUID()));
  assert.equal(await revision(),second);
  await command("--acknowledge-access",second);
  assert.equal(await neighbor.status({installationId:"903101",repoId:"903203"}),true);
  await assert.rejects(command("--acknowledge-access",second));
  await assert.rejects(command("--issue-pairing",join(root,"code")));
  await command("--resume");
  const restarted = await start();
  assert.equal((await send()).status,202);
  assert.notEqual(await revision(),second);
  restarted.child.kill(); await restarted.closed;
  const again = await start();
  assert.notEqual(await revision(),second);
  again.child.kill(); await again.closed;
});
