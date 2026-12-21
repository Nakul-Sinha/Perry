import assert from "node:assert/strict";
import {createHash, randomUUID} from "node:crypto";
import {createServer} from "node:http";
import type {AddressInfo} from "node:net";
import {test, type TestContext} from "node:test";
import {Pool} from "pg";
import {Store} from "../src/store.ts";
import {OwnerStore, type OwnerScope} from "../src/owner-store.ts";
import {OwnerVault} from "../src/owner-vault.ts";
import {PairingStore} from "../src/pairing-store.ts";
import {LifecycleStore} from "../src/lifecycle-store.ts";
import {ReportStore} from "../src/report-store.ts";
import {ownerHttp} from "../src/owner-http.ts";
import type {OwnerAccess} from "../src/owner-access.ts";
import {assessmentFixture} from "./support/assessment.ts";

const database = process.env.PERRY_TEST_DATABASE_URL;
// Advisory locks span schemas, so this suite needs its own repository scope.
const scope = {appId:"1", installationId:"9473182340192", repoId:"3"};
const otherScope = {...scope, repoId:"9"};
const refs = {base:"a".repeat(40), head:"b".repeat(40)};
const origin = "https://perry.example";

async function fixture(t: TestContext) {
  const schema = "perry_report_http_" + randomUUID().replaceAll("-", "");
  const admin = new Pool({connectionString:database});
  await admin.query("CREATE SCHEMA " + schema);
  const pool = new Pool({connectionString:database, options:"-c search_path=" + schema});
  t.after(async () => {
    await pool.end();
    try {await admin.query("DROP SCHEMA " + schema + " CASCADE");} finally {await admin.end();}
  });
  await new Store(pool).init();
  const owners = new OwnerStore(pool, new OwnerVault({activeKeyId:"test", keys:new Map([["test",Buffer.alloc(32,7)]])}));
  const pairs = new PairingStore(pool), reports = new ReportStore(pool), lifecycle = new LifecycleStore(pool);
  await owners.init(); await pairs.init(); await reports.init();
  let access: OwnerAccess["access"] = "read";
  let accessHook: (() => Promise<void>) | undefined;
  function handler(selected: OwnerScope) {
    return ownerHttp({scope:selected, origin, callbackUrl:origin+"/owner/callback", store:owners, pairs, reports,
      github:{authorizationUrl(state) {return "https://github.com/login/oauth/authorize?state="+state;},
        async exchangeCode(code) {assert.equal(code,"synthetic-code"); return {accessToken:"synthetic-auth-value",expiresIn:300};},
        async authenticatedUser(value) {assert.equal(value,"synthetic-auth-value"); return {id:"4",login:"example"};}},
      async currentAccess(input) {assert.deepEqual(input.scope,selected); assert.equal(input.userToken,"synthetic-auth-value");
        await accessHook?.(); return {access};}});
  }
  const main = handler(scope), other = handler(otherScope);
  const server = createServer((req,res) => {
    if (req.url?.startsWith("/other/")) {req.url = req.url.slice(6); void other(req,res);}
    else void main(req,res);
  });
  await new Promise<void>(resolve => server.listen(0,"127.0.0.1",resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  async function signIn(prefix = "") {
    const start = await fetch(base+prefix+"/owner/login",{redirect:"manual"});
    assert.equal(start.status,303);
    const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
    const pending = start.headers.getSetCookie()[0]!.split(";")[0]!;
    const callback = await fetch(base+prefix+"/owner/callback?state="+state+"&code=synthetic-code",{redirect:"manual",headers:{cookie:pending}});
    assert.equal(callback.status,303);
    return callback.headers.getSetCookie().slice(1).map(value => value.split(";")[0]).join("; ");
  }
  async function saveReport() {
    const assessment = assessmentFixture(refs,{blocked:true});
    assessment.reason = "Inspect <script>alert('unsafe')</script> & the calculation.";
    const request = {kind:"review",installationId:scope.installationId,repoId:scope.repoId,number:1};
    const saved = await pool.query<{id:string}>(`INSERT INTO perry_mentions (scope,comment_id,request,result)
      VALUES ($1,'1',$2::jsonb,$3::jsonb) RETURNING id`, [JSON.stringify([scope.installationId,scope.repoId,1]),
      JSON.stringify(request),JSON.stringify({refs,bodies:{assessment}})]);
    return (await reports.create(scope,{mentionId:saved.rows[0]!.id,refs,assessment})).id;
  }
  function read(id: string, cookies = "", prefix = "") {
    return fetch(base+prefix+"/owner/reports/"+id,{headers: cookies ? {cookie:cookies} : {}});
  }
  return {pool, owners, lifecycle, signIn, saveReport, read,
    setAccess(value: OwnerAccess["access"]) {access=value;},
    onAccess(hook?: () => Promise<void>) {accessHook=hook;}};
}

test("protected report HTTP authorizes scope and escapes stored assessment", {skip:!database}, async t => {
  const f = await fixture(t), id = await f.saveReport(), cookies = await f.signIn();
  assert.equal((await f.read(id)).status,401);
  const response = await f.read(id,cookies);
  assert.equal(response.status,200);
  assert.equal(response.headers.get("cache-control"),"no-store");
  assert.match(response.headers.get("content-security-policy")!,/default-src 'none'/);
  const body = await response.text();
  assert.match(body,/Historical assessment/);
  assert.match(body,/&lt;script&gt;alert\(&#39;unsafe&#39;\)&lt;\/script&gt; &amp;/);
  assert.doesNotMatch(body,/<script>|synthetic-auth-value/);
  assert.equal((await f.read("z".repeat(43),cookies)).status,404);
  const otherCookies = await f.signIn("/other");
  assert.equal((await f.read(id,otherCookies,"/other")).status,404);
  await f.pool.query("UPDATE perry_protected_reports SET assessment=jsonb_set(assessment,'{reason}',to_jsonb($2::text)) WHERE id=$1",
    [id,"token='synthetic-private-value'"]);
  assert.equal((await f.read(id,cookies)).status,404);
  f.setAccess("denied"); assert.equal((await f.read(id,cookies)).status,403);
  f.setAccess("unavailable"); assert.equal((await f.read(id,cookies)).status,503);
  f.setAccess("expired"); assert.equal((await f.read(id,cookies)).status,401);
  f.setAccess("read"); assert.equal((await f.read(id,cookies)).status,401);
});

test("revocation fences report reads and disconnect permanently purges them", {skip:!database}, async t => {
  const f = await fixture(t), id = await f.saveReport(), cookies = await f.signIn();
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  f.onAccess(async () => {entered.resolve(); await release.promise;});
  const reading = f.read(id,cookies);
  await entered.promise;
  await f.owners.revokeUser(scope.appId,"4",createHash("sha256").update("synthetic-delivery").digest("hex"));
  release.resolve(); assert.equal((await reading).status,401);
  f.onAccess();
  assert.equal((await f.read(id,cookies)).status,401);
  const fresh = await f.signIn();
  assert.equal((await f.read(id,fresh)).status,200);
  await f.pool.query("UPDATE perry_owner_sessions SET expires_at=clock_timestamp()-interval '1 second'");
  assert.equal((await f.read(id,fresh)).status,401);
  await f.lifecycle.disconnect(scope);
  assert.equal(Number((await f.pool.query("SELECT count(*) FROM perry_protected_reports")).rows[0].count),0);
  await f.lifecycle.connect(scope);
  const reconnected = await f.signIn();
  assert.equal((await f.read(id,reconnected)).status,404);
});
