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

const database = process.env.PERRY_TEST_DATABASE_URL;

test("signed access changes persist as an advisory operator warning", {skip:!database, timeout:60_000}, async t => {
  const schema = "perry_access_service_" + randomUUID().replaceAll("-", "");
  const admin = new Pool({connectionString:database});
  const root = await mkdtemp(join(tmpdir(), "perry-access-service-"));
  const children: {child:ChildProcess; closed:Promise<unknown>}[] = [];
  t.after(async () => {
    for (const {child, closed} of children) {if (child.exitCode === null && child.signalCode === null) child.kill(); await closed;}
    try {await admin.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");}
    finally {await admin.end(); await rm(root,{recursive:true,force:true,maxRetries:3});}
  });
  await admin.query("CREATE SCHEMA " + schema);
  const url = new URL(database!);
  url.searchParams.set("options", "-c search_path=" + schema);
  const pem = join(root, "app-fixture");
  await writeFile(pem, "inert fixture");
  const listener = createServer();
  await new Promise<void>(resolve => listener.listen(0,"127.0.0.1",resolve));
  const port = (listener.address() as AddressInfo).port;
  await new Promise<void>(resolve => listener.close(() => resolve()));
  const entry = fileURLToPath(new URL("../src/index.ts",import.meta.url));
  const env = {PATH:process.env.PATH,SystemRoot:process.env.SystemRoot,DATABASE_URL:url.href,
    PERRY_INSTALLATION_ID:"101",PERRY_REPOSITORY_ID:"202",PERRY_PORT:String(port),PERRY_WEBHOOK_SECRET:"fixture",
    PERRY_CACHE_DIR:root,PERRY_APP_KEY_FILE:pem,PERRY_APP_ID:"1",PERRY_BOT_ID:"2"};
  const host = "http://127.0.0.1:" + port;
  async function start() {
    const child = spawn(process.execPath,[entry],{env,windowsHide:true,stdio:["ignore","pipe","pipe"]});
    const closed = once(child,"close");
    children.push({child,closed});
    let stderr = "";
    child.stderr!.on("data",data => {stderr += data;});
    await Promise.race([once(child.stdout!,"data"),closed.then(() => {throw new Error("Control exited before startup: " + stderr);})]);
    return {child,closed};
  }
  async function send(repo:number, valid = true) {
    const body = JSON.stringify({action:"removed",installation:{id:101},repositories_removed:[{id:repo}],repositories_added:[]});
    const signature = createHmac("sha256",valid ? "fixture" : "wrong").update(body).digest("hex");
    return fetch(host + "/webhooks/github",{method:"POST",body,headers:{"x-github-event":"installation_repositories",
      "x-github-delivery":randomUUID(),"x-hub-signature-256":"sha256=" + signature}});
  }
  const first = await start();
  assert.equal((await fetch(host + "/health/ready")).status,200);
  assert.equal((await send(202,false)).status,401);
  assert.equal((await fetch(host + "/health/ready")).status,200);
  assert.ok((await send(203)).ok);
  assert.equal((await fetch(host + "/health/ready")).status,200);
  assert.equal((await send(202)).status,202);
  assert.equal((await fetch(host + "/health/live")).status,200);
  assert.equal((await fetch(host + "/health/ready")).status,200);
  assert.match((await promisify(execFile)(process.execPath,[entry,"--access-status"],{env,windowsHide:true})).stdout,/requires investigation/i);
  first.child.kill(); await first.closed;
  await start();
  assert.equal((await fetch(host + "/health/ready")).status,200);
  assert.match((await promisify(execFile)(process.execPath,[entry,"--access-status"],{env,windowsHide:true})).stdout,/requires investigation/i);
});
