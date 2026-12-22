import assert from "node:assert/strict";
import {createServer} from "node:http";
import type {AddressInfo} from "node:net";
import {test} from "node:test";
import {ownerHttp, type OwnerHttpOptions} from "../src/owner-http.ts";

const scope = {appId:"1", installationId:"2", repoId:"3"};
const origin = "https://perry.example";

test("owner login, access checks, CSRF and pairing are fenced", async t => {
  let pending: any, session: any, state = "", verifier = "", live = true, access = "manage", checks = 0, issues = 0;
  const options = {
    scope, origin, callbackUrl: origin + "/owner/callback",
    github: {
      authorizationUrl(s: string, v: string) {state=s; verifier=v; return "https://github.com/login/oauth/authorize?state=" + s;},
      async exchangeCode(code: string, v: string) {assert.equal(code,"synthetic-code"); assert.equal(v,verifier); return {accessToken:"synthetic-token",expiresIn:300};},
      async authenticatedUser() {return {id:"4",login:"example"};},
    },
    store: {
      async createPending(_scope: unknown, input: any) {pending = input; return {createdAt:new Date(),expiresAt:new Date()};},
      async consumePending(_scope: unknown, input: any) {
        if (!pending || input.stateDigest !== pending.stateDigest || input.browserDigest !== pending.browserDigest) return null;
        const result = {pkceVerifier:Buffer.from(pending.pkceVerifier)}; pending = null; return result;
      },
      async completeLogin(_scope: unknown, input: any) {session = {...input,credentials:Buffer.from(input.credentials),subjectEpoch:"0",expiresAt:new Date()}; return session;},
      async loadSession(_scope: unknown, digest: string) {return live && digest === session?.sessionDigest ? {...session,credentials:Buffer.from(session.credentials)} : null;},
      async withSession(_scope: unknown, _identity: unknown, action: any) {return live ? {value:await action({})} : null;},
      async logout() {live=false; return true;},
    },
    pairs: {async issueWithClient() {issues++; return {code:"single-use-code",expiresAt:new Date()};},
      async listWithClient() {return {runners:[],truncated:false};}, async revokeWithClient() {return false;}},
    async currentAccess(input: any) {checks++; assert.equal(input.scope,scope); assert.equal(input.userToken,"synthetic-token"); return {access};},
  } as unknown as OwnerHttpOptions;
  const server = createServer((req,res) => void ownerHttp(options)(req,res));
  await new Promise<void>(resolve => server.listen(0,"127.0.0.1",resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  const login = await fetch(base + "/owner/login",{redirect:"manual"});
  assert.equal(login.status,303);
  assert.match(login.headers.get("set-cookie")!,/Secure; HttpOnly; SameSite=Lax/);
  const pendingCookie = login.headers.getSetCookie()[0]!.split(";")[0]!;
  const callbackPath = "/owner/callback?state=" + state + "&code=synthetic-code";
  assert.equal((await fetch(base+callbackPath,{headers:{cookie:"__Host-PerryPending=" + "a".repeat(43)}})).status,403);
  assert.equal((await fetch(base+callbackPath+"&state="+state,{headers:{cookie:pendingCookie}})).status,400);
  const callback = await fetch(base+callbackPath,{headers:{cookie:pendingCookie},redirect:"manual"});
  assert.equal(callback.status,303); assert.equal(callback.headers.get("location"),"/owner/setup");
  const set = callback.headers.getSetCookie();
  const cookies = set.slice(1).map(value => value.split(";")[0]).join("; ");
  assert.equal((await fetch(base+callbackPath,{headers:{cookie:pendingCookie}})).status,403);
  const setup = await fetch(base+"/owner/setup",{headers:{cookie:cookies}});
  assert.equal(setup.status,200); assert.equal(setup.headers.get("cache-control"),"no-store");
  const body = await setup.text(); assert.doesNotMatch(body,/synthetic-token/);
  const csrf = /name="csrf" value="([^"]+)"/.exec(body)![1]!;
  const post = (path: string, input: string, headers: Record<string,string> = {}) => fetch(base+path,{method:"POST",redirect:"manual",
    headers:{cookie:cookies,origin,"content-type":"application/x-www-form-urlencoded",...headers},body:input});
  assert.equal((await post("/owner/pairing","csrf="+csrf,{origin:"https://evil.example"})).status,403);
  assert.equal((await post("/owner/pairing","csrf="+csrf+"&csrf="+csrf)).status,403);
  access = "read"; assert.equal((await post("/owner/pairing","csrf="+csrf)).status,403);
  access = "unavailable"; assert.equal((await post("/owner/pairing","csrf="+csrf)).status,503);
  access = "manage"; const paired = await post("/owner/pairing","csrf="+csrf);
  assert.equal(paired.status,200); assert.match(await paired.text(),/single-use-code/); assert.equal(issues,1); assert.ok(checks>=4);
  assert.equal((await post("/owner/logout","csrf="+csrf)).status,303);
  assert.equal((await fetch(base+"/owner/setup",{headers:{cookie:cookies}})).status,401);
});

test("owner configuration requires canonical HTTPS callback", () => {
  assert.throws(() => ownerHttp({origin:"http://example.com",callbackUrl:"http://example.com/owner/callback"} as OwnerHttpOptions));
  assert.throws(() => ownerHttp({origin,callbackUrl:origin+"/other"} as OwnerHttpOptions));
});

test("failed exchange clears browser state and verifier", async t => {
  let state = "", verifier: Buffer | undefined;
  const handler = ownerHttp({scope, origin, callbackUrl:origin+"/owner/callback",
    github: {
      authorizationUrl(s: string) {state=s; return "https://github.com/login/oauth/authorize";},
      async exchangeCode() {throw new Error("unavailable");},
      async authenticatedUser() {throw new Error("unexpected");},
    },
    store: {
      async createPending() {return {createdAt:new Date(),expiresAt:new Date()};},
      async consumePending() {verifier=Buffer.from("x".repeat(43)); return {pkceVerifier:verifier};},
    }, pairs:{}, currentAccess:async () => ({access:"denied"}),
  } as unknown as OwnerHttpOptions);
  const server = createServer((req,res) => void handler(req,res));
  await new Promise<void>(resolve => server.listen(0,"127.0.0.1",resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const base = "http://127.0.0.1:"+(server.address() as AddressInfo).port;
  const login = await fetch(base+"/owner/login",{redirect:"manual"});
  const pending = login.headers.getSetCookie()[0]!.split(";")[0]!;
  const result = await fetch(base+"/owner/callback?state="+state+"&code=synthetic",{headers:{cookie:pending},redirect:"manual"});
  assert.equal(result.status,503);
  assert.match(result.headers.get("set-cookie")!,/Max-Age=0/);
  assert.ok(verifier!.every(byte => byte === 0));
});
