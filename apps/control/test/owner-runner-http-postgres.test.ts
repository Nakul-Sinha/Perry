import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {createServer} from "node:http";
import type {AddressInfo} from "node:net";
import {test} from "node:test";
import {setTimeout as sleep} from "node:timers/promises";
import {Pool} from "pg";
import {OwnerVault} from "../src/owner-vault.ts";
import {OwnerStore} from "../src/owner-store.ts";
import {PairingStore} from "../src/pairing-store.ts";
import {RemoteStore} from "../src/remote-store.ts";
import {ownerHttp} from "../src/owner-http.ts";
import type {OwnerAccess} from "../src/owner-access.ts";

const database = process.env.PERRY_TEST_DATABASE_URL;
const scope = {appId:"1",installationId:"9473182340260",repoId:"3"};
const neighbor = {...scope,repoId:"9"};
const origin = "https://perry.example";

test("owner runner management checks access, scope, CSRF and revocation", {skip:!database}, async t => {
  const schema = "perry_runner_http_" + randomUUID().replaceAll("-","");
  const admin = new Pool({connectionString:database});
  await admin.query("CREATE SCHEMA " + schema);
  const pool = new Pool({connectionString:database,options:"-c search_path="+schema,application_name:schema});
  t.after(async () => {await pool.end(); try {await admin.query("DROP SCHEMA " + schema + " CASCADE");} finally {await admin.end();}});
  const store = new OwnerStore(pool,new OwnerVault({activeKeyId:"test",keys:new Map([["test",Buffer.alloc(32,7)]])}));
  const pairs = new PairingStore(pool);
  await store.init(); await pairs.init();
  async function enroll(s: typeof scope) {
    const issued = await pairs.issue(s);
    const runner = await pairs.pair(s,issued.code);
    assert.ok(runner);
    return runner;
  }
  const first = await enroll(scope), second = await enroll(scope), other = await enroll(neighbor);
  const remote = new RemoteStore(pool);
  await remote.init();
  const job = await remote.enqueue({...scope,owner:"example",repo:"repo",number:1,commentId:"11",
    sender:"maintainer",senderId:"4",kind:"question",text:"what changed",isPR:true},
    {base:"a".repeat(40),head:"b".repeat(40)});
  const originalClaim = await remote.claim(scope,first.runnerId);
  assert.ok(originalClaim);
  assert.equal(originalClaim.jobId,job);
  let access: OwnerAccess["access"] = "manage";
  let accessHook: (() => Promise<void>) | undefined;
  const handler = ownerHttp({scope,origin,callbackUrl:origin+"/owner/callback",store,pairs,
    github:{authorizationUrl(state) {return "https://github.com/login/oauth/authorize?state="+state;},
      async exchangeCode() {return {accessToken:"synthetic-token",expiresIn:300};},
      async authenticatedUser() {return {id:"4",login:"example"};}},
    async currentAccess() {await accessHook?.(); return {access};}});
  const server = createServer((req,res) => void handler(req,res));
  await new Promise<void>(resolve => server.listen(0,"127.0.0.1",resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  async function signIn() {
    const start = await fetch(base+"/owner/login",{redirect:"manual"});
    assert.equal(start.status,303);
    const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
    const pending = start.headers.getSetCookie()[0]!.split(";")[0]!;
    const result = await fetch(base+"/owner/callback?state="+state+"&code=synthetic",{redirect:"manual",headers:{cookie:pending}});
    assert.equal(result.status,303);
    const cookies = result.headers.getSetCookie().slice(1).map(value=>value.split(";")[0]).join("; ");
    const setup = await fetch(base+"/owner/setup",{headers:{cookie:cookies}});
    assert.equal(setup.status,200);
    const body = await setup.text();
    const csrf = /name="csrf" value="([^"]+)"/.exec(body)![1]!;
    return {cookies,csrf,body};
  }
  function post(path:string, s:{cookies:string;csrf:string}, csrf=s.csrf, from=origin) {
    return fetch(base+path,{method:"POST",redirect:"manual",headers:{cookie:s.cookies,origin:from,
      "content-type":"application/x-www-form-urlencoded"},body:new URLSearchParams({csrf})});
  }
  const session = await signIn();
  assert.match(session.body,new RegExp(first.runnerId));
  assert.match(session.body,new RegExp(second.runnerId));
  assert.doesNotMatch(session.body,new RegExp(other.runnerId));
  assert.doesNotMatch(session.body,new RegExp(first.token));
  const revoke = (id:string) => "/owner/runners/"+id+"/revoke";
  assert.equal((await post(revoke(first.runnerId),session,"wrong")).status,403);
  assert.equal((await post(revoke(first.runnerId),session,session.csrf,"https://evil.example")).status,403);
  access = "read";
  const reader = await fetch(base+"/owner/setup",{headers:{cookie:session.cookies}});
  assert.equal(reader.status,200);
  const readerBody = await reader.text();
  assert.doesNotMatch(readerBody,new RegExp(first.runnerId));
  assert.equal((await post(revoke(first.runnerId),session)).status,403);
  assert.equal(await pairs.identify(scope,first.token),first.runnerId);
  access = "manage";
  const foreignResponse = await post(revoke(other.runnerId),session);
  assert.equal(foreignResponse.status,303);
  assert.equal(await pairs.identify(neighbor,other.token),other.runnerId);
  const lock = await pool.connect();
  let removedResponse: Response;
  try {
    await lock.query("BEGIN");
    await lock.query("SELECT id FROM perry_remote_jobs WHERE id=$1 FOR UPDATE",[job]);
    const heartbeat = remote.heartbeat(scope,first.runnerId,job,originalClaim.leaseToken);
    let heartbeatPid: number | undefined;
    for (let i=0; i<200 && !heartbeatPid; i++) {
      const waiting = await admin.query<{pid:number}>(`SELECT pid FROM pg_stat_activity
        WHERE application_name=$1 AND wait_event_type='Lock' AND query LIKE '%UPDATE perry_remote_jobs j SET lease_until%'`,[schema]);
      heartbeatPid = waiting.rows[0]?.pid;
      if (!heartbeatPid) await sleep(10);
    }
    assert.ok(heartbeatPid, "heartbeat did not reach the held job lock");
    const revoking = post(revoke(first.runnerId),session);
    let revokeWaiting = false;
    for (let i=0; i<200 && !revokeWaiting; i++) {
      const waiting = await admin.query(`SELECT 1 FROM pg_stat_activity WHERE application_name=$1
        AND wait_event_type='Lock' AND query LIKE '%UPDATE perry_runners SET revoked_at%'
        AND $2::integer = ANY(pg_blocking_pids(pid))`,[schema,heartbeatPid]);
      revokeWaiting = !!waiting.rowCount;
      if (!revokeWaiting) await sleep(10);
    }
    assert.ok(revokeWaiting, "revoke did not wait for the in-flight heartbeat");
    await lock.query("COMMIT");
    assert.equal(await heartbeat,true);
    removedResponse = await revoking;
  } finally {await lock.query("ROLLBACK"); lock.release();}
  assert.equal(removedResponse.status,303);
  assert.equal(foreignResponse.headers.get("location"),removedResponse.headers.get("location"));
  assert.equal(await foreignResponse.text(),await removedResponse.text());
  assert.equal(await pairs.identify(scope,first.token),null);
  assert.equal(await remote.heartbeat(scope,first.runnerId,job,originalClaim.leaseToken),false);
  assert.equal(await remote.complete(scope,first.runnerId,job,originalClaim.leaseToken,{answer:"## Perry answer\n\nChecked source."}),false);
  await pool.query("UPDATE perry_remote_jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1",[job]);
  assert.equal(await remote.claim(scope,first.runnerId),null);
  const healthyClaim = await remote.claim(scope,second.runnerId);
  assert.ok(healthyClaim);
  assert.equal(healthyClaim.jobId,job);
  assert.equal(await remote.complete(scope,second.runnerId,job,healthyClaim.leaseToken,{answer:"## Perry answer\n\nChecked source."}),true);
  assert.equal((await post(revoke(first.runnerId),session)).status,303);
  assert.equal(await pairs.identify(scope,second.token),second.runnerId);

  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  accessHook = async () => {entered.resolve(); await release.promise;};
  const racing = post(revoke(second.runnerId),session);
  await entered.promise;
  assert.equal((await post("/owner/logout",session)).status,303);
  release.resolve();
  assert.equal((await racing).status,401);
  assert.equal(await pairs.identify(scope,second.token),second.runnerId);
  accessHook = undefined;
  const refreshed = await signIn();
  const enteredAgain = Promise.withResolvers<void>(), releaseAgain = Promise.withResolvers<void>();
  accessHook = async () => {enteredAgain.resolve(); await releaseAgain.promise;};
  const racingRevocation = post(revoke(second.runnerId),refreshed);
  await enteredAgain.promise;
  await store.revokeUser(scope.appId,"4","e".repeat(64));
  releaseAgain.resolve();
  assert.equal((await racingRevocation).status,401);
  assert.equal(await pairs.identify(scope,second.token),second.runnerId);
});
