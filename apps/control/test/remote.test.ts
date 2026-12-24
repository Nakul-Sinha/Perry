import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { Pool } from "pg";
import { PairingStore } from "../src/pairing-store.ts";
import { RemoteStore } from "../src/remote-store.ts";
import { initRemoteConsumption } from "../src/remote-consumption.ts";
import { remoteHandler, awaitRemote } from "../src/remote.ts";
import { runRemoteOnce } from "../../runner/src/remote-runner.ts";
import { reviewFixture } from "./support/assessment.ts";
import { Store } from "../src/store.ts";
import { processMention } from "../src/worker.ts";
import type { MentionRequest } from "../src/intake.ts";

const connectionString = process.env.PERRY_TEST_DATABASE_URL;
const scope = {installationId:"101",repoId:"202"};
const request: MentionRequest = {...scope, owner:"fixture",repo:"demo",number:4,commentId:"11",
  sender:"developer",senderId:"12",kind:"review",text:"review",isPR:true};
const refs = {base:"a".repeat(40),head:"b".repeat(40),sameRepository:true};

test("a scoped outbound runner completes a durable mention and returns its pair for publication", {skip:!connectionString,timeout:20000}, async t => {
  const schema = "perry_remote_http_" + randomUUID().replaceAll("-","");
  const admin = new Pool({connectionString});
  await admin.query("CREATE SCHEMA " + schema);
  const pool = new Pool({connectionString,options:"-c search_path=" + schema});
  t.after(async () => {
    await pool.end();
    try {await admin.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");}
    finally {await admin.end();}
  });
  const pairs = new PairingStore(pool);
  const remote = new RemoteStore(pool);
  const mentions = new Store(pool);
  await pairs.init(); await remote.init(); await mentions.init(); await initRemoteConsumption(pool);
  const {code} = await pairs.issue(scope);
  const runner = (await pairs.pair(scope,code))!;
  let authorised = true;
  let revokeOnGrant = false;
  let grants = 0;
  const github = {
    async authorize() {return authorised;}, async refs() {return refs;},
    async sourceToken() {
      grants++;
      if (revokeOnGrant) await pairs.revoke(scope,runner.runnerId);
      return "synthetic-source-grant";
    },
  };
  const handler = remoteHandler(pairs,remote,github,scope);
  const server = createServer((req,res) => void handler(req,res).catch(() => res.writeHead(503).end()));
  await new Promise<void>(resolve => server.listen(0,"127.0.0.1",resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const id = {...scope,...runner,origin:"http://127.0.0.1:" + (server.address() as AddressInfo).port};
  const submitted = reviewFixture(refs);
  const cancel = new AbortController();
  const published: string[] = [];
  await mentions.accept("delivery",request);
  let entered!: () => void;
  const ready = new Promise<void>(resolve => {entered=resolve;});
  const publishing = mentions.workOne((r,job) => processMention(r,job,{
    ...github,
    async writeSlot(_r,slot,body,known,_create,_signal,reserve) {
      await reserve?.();
      published.push(body);
      return known ?? (slot === "summary" ? "901" : "902");
    },
  }, async (r,rev,signal) => {
    await remote.enqueue(r,rev);
    entered();
    return awaitRemote(remote,r,rev,signal);
  }),scope);
  await ready;
  for (const protocolVersion of [undefined, 1, 2, "3"]) {
    const response = await fetch(id.origin + "/runners/jobs/claim", {method: "POST",
      headers: {authorization: "Bearer " + id.token, "content-type": "application/json"}, body: JSON.stringify({protocolVersion})});
    assert.equal(response.status, 426);
    assert.equal(grants, 0, "Incompatible runners cannot obtain a source grant or consume this job.");
    assert.match(await response.text(), /protocol 3/);
  }
  let assessed = 0;
  assert.equal(await runRemoteOnce(id,cancel.signal,async job => {
    assessed++;
    assert.deepEqual(job.refs,refs);
    assert.equal(job.request.number,request.number);
    assert.equal(job.sourceToken,"synthetic-source-grant");
    return submitted;
  }),true);
  assert.equal(await publishing,true);
  assert.equal(assessed,1);
  assert.equal(published.length,3);
  assert.ok(published.at(-1)!.includes(submitted.summary));
  assert.ok(published.at(-1)!.includes(refs.head));
  assert.ok(!published.join("").includes(id.token));

  authorised = false;
  const declined = await remote.enqueue({...request,commentId:"20"},refs);
  assert.equal(await runRemoteOnce(id,cancel.signal,async()=>assert.fail("revoked requester received work")),false);
  await assert.rejects(remote.result(declined),/cancel/i);
  assert.equal(grants,1);

  authorised = true; revokeOnGrant = true;
  await remote.enqueue({...request,commentId:"21"},refs);
  await assert.rejects(runRemoteOnce(id,cancel.signal,async()=>assert.fail("revoked runner received a source token")));
});

test("service shutdown cancels an in-flight source grant and fences later remote requests", {skip: !connectionString, timeout: 10000}, async t => {
  const schema = "perry_remote_shutdown_" + randomUUID().replaceAll("-", "");
  const admin = new Pool({connectionString});
  await admin.query("CREATE SCHEMA " + schema);
  const pool = new Pool({connectionString, options: "-c search_path=" + schema});
  t.after(async () => {
    await pool.end();
    try { await admin.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE"); }
    finally { await admin.end(); }
  });
  const scope = {installationId: "7201", repoId: "7202"};
  const pairs = new PairingStore(pool);
  const remote = new RemoteStore(pool);
  await pairs.init();
  await remote.init();
  const {code} = await pairs.issue(scope);
  const runner = (await pairs.pair(scope, code))!;
  await remote.enqueue({...request, ...scope}, refs);
  const shutdown = new AbortController();
  const entered = Promise.withResolvers<void>();
  let grantSignal: AbortSignal | undefined;
  const handler = remoteHandler(pairs, remote, {
    async authorize() { return true; },
    async refs() { return refs; },
    async sourceToken(_request, signal) {
      assert.ok(signal);
      grantSignal = signal;
      entered.resolve();
      await new Promise<void>((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), {once: true}));
      return "unreachable-fixture";
    },
  }, scope, shutdown.signal);
  const server = createServer((req, res) => void handler(req, res).catch(() => res.writeHead(503).end()));
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const endpoint = "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/runners/jobs/claim";
  const post = () => fetch(endpoint, {method: "POST", headers: {authorization: "Bearer " + runner.token, "content-type": "application/json"}, body: '{"protocolVersion":3}'});
  const claiming = post();
  await entered.promise;
  shutdown.abort(new Error("Service stopped"));
  const response = await claiming;
  assert.equal(response.status, 503);
  assert.equal(grantSignal!.aborted, true);
  assert.equal(await response.text(), "");
  assert.equal((await post()).status, 503);
});
