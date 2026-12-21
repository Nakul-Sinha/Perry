import assert from "node:assert/strict";
import {createHash, createHmac, randomUUID} from "node:crypto";
import {createServer} from "node:http";
import type {AddressInfo} from "node:net";
import {test, type TestContext} from "node:test";
import {Pool} from "pg";
import {OwnerVault} from "../src/owner-vault.ts";
import {OwnerStore} from "../src/owner-store.ts";
import {PairingStore} from "../src/pairing-store.ts";
import {LifecycleStore} from "../src/lifecycle-store.ts";
import {ownerHttp} from "../src/owner-http.ts";
import {webhookHandler} from "../src/intake.ts";
import type {OwnerAccess} from "../src/owner-access.ts";

const database = process.env.PERRY_TEST_DATABASE_URL;
const scope = {appId:"1",installationId:"2",repoId:"3"};
const origin = "https://perry.example";
const signingSecret = "synthetic-webhook-secret";

async function fixture(t: TestContext) {
  const admin = new Pool({connectionString:database});
  const schema = "perry_owner_http_" + randomUUID().replaceAll("-", "");
  await admin.query("CREATE SCHEMA " + schema);
  const pool = new Pool({connectionString:database, options:"-c search_path="+schema});
  t.after(async () => {
    await pool.end();
    try {await admin.query("DROP SCHEMA " + schema + " CASCADE");} finally {await admin.end();}
  });
  const store = new OwnerStore(pool,new OwnerVault({activeKeyId:"test",keys:new Map([["test",Buffer.alloc(32,7)]])}));
  const pairs = new PairingStore(pool), lifecycle = new LifecycleStore(pool);
  await store.init(); await pairs.init();
  let exchangeHook: (() => Promise<void>) | undefined;
  let accessHook: (() => Promise<void>) | undefined;
  let access: OwnerAccess["access"] = "manage";
  const handler = ownerHttp({scope, origin, callbackUrl:origin+"/owner/callback",store,pairs,
    github:{
      authorizationUrl(state) {return "https://github.com/login/oauth/authorize?state="+state;},
      async exchangeCode(code, verifier) {
        assert.equal(code,"synthetic-code"); assert.match(verifier,/^[A-Za-z0-9_-]{43}$/);
        await exchangeHook?.(); return {accessToken:"synthetic-token",expiresIn:300};
      },
      async authenticatedUser(token) {assert.equal(token,"synthetic-token"); return {id:"4",login:"example"};},
    },
    async currentAccess(input) {assert.deepEqual(input.scope,scope); assert.equal(input.userId,"4");
      await accessHook?.(); return {access};},
  });
  const webhook = webhookHandler(signingSecret,async () => assert.fail("unexpected mention"),
    async (delivery,userId) => {await store.revokeUser(scope.appId,userId,createHash("sha256").update(delivery).digest("hex"));});
  const server = createServer((req,res) => void (req.url === "/webhooks/github" ? webhook(req,res) : handler(req,res)));
  await new Promise<void>(resolve => server.listen(0,"127.0.0.1",resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  async function start() {
    const response = await fetch(base+"/owner/login",{redirect:"manual"}); assert.equal(response.status,303);
    const state = new URL(response.headers.get("location")!).searchParams.get("state")!;
    return {path:"/owner/callback?state="+state+"&code=synthetic-code", pending:response.headers.getSetCookie()[0]!.split(";")[0]!};
  }
  async function callback(login: Awaited<ReturnType<typeof start>>, pending = login.pending) {
    return fetch(base+login.path,{redirect:"manual",headers:{cookie:pending}});
  }
  async function signIn() {
    const login = await start(), response = await callback(login); assert.equal(response.status,303);
    const cookies = response.headers.getSetCookie().slice(1).map(value => value.split(";")[0]).join("; ");
    const setup = await fetch(base+"/owner/setup",{headers:{cookie:cookies}}); assert.equal(setup.status,200);
    const csrf = /name="csrf" value="([^"]+)"/.exec(await setup.text())![1]!;
    return {cookies,csrf};
  }
  function post(path: string, session: {cookies:string;csrf:string}, csrf = session.csrf, requestOrigin = origin) {
    return fetch(base+path,{method:"POST",redirect:"manual",headers:{cookie:session.cookies,origin:requestOrigin,
      "content-type":"application/x-www-form-urlencoded"},body:new URLSearchParams({csrf})});
  }
  async function revoke() {
    const raw = JSON.stringify({action:"revoked",sender:{id:4,type:"User"}});
    return fetch(base+"/webhooks/github",{method:"POST",headers:{"x-github-event":"github_app_authorization",
      "x-github-delivery":randomUUID(),"x-hub-signature-256":"sha256="+createHmac("sha256",signingSecret).update(raw).digest("hex")},body:raw});
  }
  return {pool, pairs, lifecycle,base,start,callback,signIn,post,revoke,
    setAccess(value: OwnerAccess["access"]) {access=value;},
    onExchange(hook?: () => Promise<void>) {exchangeHook=hook;},
    onAccess(hook?: () => Promise<void>) {accessHook=hook;}};
}

test("owner HTTP login and scoped pairing use durable single-use state", {skip:!database}, async t => {
  const f = await fixture(t);
  const first = await f.start(), other = await f.start();
  assert.equal((await f.callback(first,other.pending)).status,403);
  const result = await f.callback(first); assert.equal(result.status,303);
  assert.equal((await f.callback(first)).status,403);
  const cookies = result.headers.getSetCookie().slice(1).map(value => value.split(";")[0]).join("; ");
  const setup = await fetch(f.base+"/owner/setup",{headers:{cookie:cookies}}); assert.equal(setup.status,200);
  const csrf = /name="csrf" value="([^"]+)"/.exec(await setup.text())![1]!;
  const session = {cookies,csrf};
  assert.equal((await f.post("/owner/pairing",session,"wrong")).status,403);
  assert.equal((await f.post("/owner/pairing",session,csrf,"https://evil.example")).status,403);
  f.setAccess("read"); assert.equal((await f.post("/owner/pairing",session)).status,403);
  f.setAccess("manage"); const issued = await f.post("/owner/pairing",session); assert.equal(issued.status,200);
  const code = /<pre>([^<]+)<\/pre>/.exec(await issued.text())![1]!;
  assert.equal(await f.pairs.pair({installationId:"2",repoId:"99"},code),null);
  assert.ok(await f.pairs.pair(scope,code)); assert.equal(await f.pairs.pair(scope,code),null);
  f.setAccess("expired"); assert.equal((await fetch(f.base+"/owner/setup",{headers:{cookie:cookies}})).status,401);
  f.setAccess("manage"); assert.equal((await fetch(f.base+"/owner/setup",{headers:{cookie:cookies}})).status,401);
});

test("signed revocation and logout fence in-flight pairing", {skip:!database}, async t => {
  const f = await fixture(t);
  for (const end of ["revoke","logout"] as const) {
    const session = await f.signIn();
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    f.onAccess(async () => {entered.resolve(); await release.promise;});
    const pairing = f.post("/owner/pairing",session);
    await entered.promise;
    const stopped = end === "revoke" ? await f.revoke() : await f.post("/owner/logout",session);
    assert.equal(stopped.status,end === "revoke" ? 202 : 303);
    release.resolve(); assert.equal((await pairing).status,401);
    f.onAccess();
    assert.equal(Number((await f.pool.query("SELECT count(*) FROM perry_pairing_codes")).rows[0].count),0);
  }
});

test("disconnect and reconnect invalidate an in-flight OAuth callback", {skip:!database}, async t => {
  const f = await fixture(t), login = await f.start();
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  f.onExchange(async () => {entered.resolve(); await release.promise;});
  const callback = f.callback(login);
  await entered.promise;
  await f.lifecycle.disconnect(scope); await f.lifecycle.connect(scope);
  release.resolve(); assert.equal((await callback).status,403);
  assert.equal(Number((await f.pool.query("SELECT count(*) FROM perry_owner_sessions")).rows[0].count),0);
});
