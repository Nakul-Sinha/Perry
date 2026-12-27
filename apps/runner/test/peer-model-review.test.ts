import assert from "node:assert/strict";
import test from "node:test";
import type {BlobRead, Snapshot} from "../src/contracts.ts";
import {collectChangedPeers, readChangedPeers} from "../src/changed-peers.ts";
import {investigate, type ContextFile} from "../src/model-review.ts";

const base = "1".repeat(40), head = "2".repeat(40);
const previous = "export const calculate = (value = 1) => value * 2;";
const current = "export const calculate = (value) => value * 2;";
const beforeCaller = "export const invoice = () => calculate();";
const afterCaller = "export const invoice = () => calculate(1);";
const draft = (candidates: unknown[]) => JSON.stringify({candidates, incomplete:false});
const decisions = (...items: unknown[]) => JSON.stringify({decisions:items});

async function fixture() {
  const changes:Snapshot["changes"] = [{path:"calculate.ts", status:"modified"}, {path:"caller.ts", status:"modified"}];
  const before:Record<string,string> = {"calculate.ts":previous, "caller.ts":beforeCaller};
  const after:Record<string,string> = {"calculate.ts":current, "caller.ts":afterCaller};
  const snapshot:Snapshot = {base, head, merge_base:base, changes,
    read:async (ref, path):Promise<BlobRead> => {
      const files = ref === "head" ? after : before;
      return Object.hasOwn(files, path) ? {kind:"text", text:files[path]!} : {kind:"missing"};
    }};
  const context:ContextFile[] = [{path:"calculate.ts", ref:"merge_base", sha:base, changed:true, text:previous},
    {path:"calculate.ts", ref:"head", sha:head, changed:true, text:current}];
  const collected = await collectChangedPeers(snapshot, context);
  assert.ok(collected.proof);
  return {snapshot, context, proof:collected.proof};
}

const cause = {file:1, line:1, quote:current};
const prior = {file:0, line:1, quote:previous};
const claim = {title:"Default argument removed", severity:"high", trigger:"Call the function without an argument.",
  impact:"The result is invalid.", fix:"Restore the default.", cause, prior};
const accepted = {index:0, verdict:"accept", reason:"The changed function affects the call.", cause, prior};

test("both model passes receive identical separate pinned peers as counterevidence", async () => {
  const {snapshot, context, proof} = await fixture();
  const requests:Record<string,unknown>[] = [];
  const review = await investigate(context, async (role, payload) => {
    const request = JSON.parse(payload);
    requests.push(request);
    assert.deepEqual(request.changedPeers, [{path:"caller.ts", status:"modified", before:beforeCaller, after:afterCaller}]);
    assert.equal(request.files.length, 2);
    assert.ok(!request.files.some((file:ContextFile) => file.path === "caller.ts"));
    if (role === "investigator") return draft([claim]);
    return decisions({index:0, verdict:"reject", reason:"The changed caller supplies the required argument."});
  }, undefined, [], undefined, undefined, undefined, {snapshot, proof});
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[0]!.changedPeers, requests[1]!.changedPeers);
  assert.deepEqual(review.findings, []);
});

test("a supported finding retains its numbered pinned witnesses with complete peers", async () => {
  const {snapshot, context, proof} = await fixture();
  const review = await investigate(context, async role => role === "investigator" ? draft([claim]) : decisions(accepted),
    undefined, [], undefined, undefined, undefined, {snapshot, proof});
  assert.equal(review.findings.length, 1);
  assert.deepEqual(review.findings[0]!.evidence, {path:"calculate.ts", line:1, sha:head});
});

test("peer records cannot be cited as numbered source by either model pass", async () => {
  for (const forgedStage of ["investigator", "verifier"] as const) {
    const {snapshot, context, proof} = await fixture();
    const peerCause = {file:2, line:1, quote:afterCaller};
    let calls = 0;
    const review = await investigate(context, async role => {
      calls++;
      if (role === "investigator") return draft([{...claim, cause:forgedStage === role ? peerCause : cause}]);
      return decisions({...accepted, cause:peerCause});
    }, undefined, [], undefined, undefined, undefined, {snapshot, proof});
    assert.equal(calls, forgedStage === "investigator" ? 1 : 2);
    assert.deepEqual(review.findings, []);
    assert.deepEqual(review.coveredPaths, []);
  }
});

test("forged, stale and foreign peer proofs are rejected before the model runs", async () => {
  for (const variant of ["forged", "foreign", "context", "inventory"] as const) {
    const f = await fixture();
    const snapshot = variant === "foreign" ? {...f.snapshot} : f.snapshot;
    if (variant === "context") f.context[1]!.text = "different source";
    if (variant === "inventory") f.snapshot.changes.reverse();
    let calls = 0;
    const proof = variant === "forged" ? Object.freeze({}) : f.proof;
    const review = await investigate(f.context, async () => {calls++; return draft([]);},
      undefined, [], undefined, undefined, undefined, {snapshot, proof});
    assert.equal(calls, 0, variant);
    assert.deepEqual(review.findings, [], variant);
    assert.deepEqual(review.coveredPaths, [], variant);
  }
});

for (const stage of ["investigator", "verifier"] as const) {
  for (const mutation of ["context", "inventory"] as const) {
    for (const fails of [false, true]) {
      test(`peer binding rejects ${mutation} mutation during ${stage}${fails ? " failure" : ""}`, async () => {
        const {snapshot, context, proof} = await fixture();
        const marker = "synthetic-private-mutation";
        const roles:string[] = [];
        const review = await investigate(context, async role => {
          roles.push(role);
          if (role === stage) {
            if (mutation === "context") context[1]!.text = marker;
            else snapshot.changes.reverse();
            if (fails) throw new Error(marker);
          }
          return role === "investigator" ? draft([claim]) : decisions(accepted);
        }, undefined, [], undefined, undefined, undefined, {snapshot, proof});
        assert.deepEqual(roles, stage === "investigator" ? ["investigator"] : ["investigator", "verifier"]);
        assert.deepEqual(review.findings, []);
        assert.deepEqual(review.coveredPaths, []);
        assert.doesNotMatch(JSON.stringify(review), /synthetic-private-mutation/);
      });
    }
  }
}

test("the serialized request ceiling includes peers and escaped ancillary context", async () => {
  const {snapshot, context, proof} = await fixture();
  let calls = 0;
  const review = await investigate(context, async () => {calls++; return draft([]);}, ['"'.repeat(49 * 1024)], [],
    undefined, undefined, undefined, {snapshot, proof});
  assert.equal(calls, 0);
  assert.deepEqual(review.findings, []);
  assert.deepEqual(review.coveredPaths, []);
});

test("the serialized request ceiling admits the exact boundary and rejects one additional byte", async () => {
  for (const extra of [0, 1]) {
    const {snapshot, context, proof} = await fixture();
    const changedPeers = readChangedPeers(proof, snapshot, context);
    assert.ok(changedPeers);
    const envelope = {files:context, checksRun:[""], verifiedAdditions:[], verifiedRenames:[], changedPeers};
    const padding = 96 * 1024 - Buffer.byteLength(JSON.stringify(envelope)) + extra;
    assert.ok(padding > 0);
    let calls = 0;
    const review = await investigate(context, async (_role, payload) => {
      calls++;
      assert.equal(Buffer.byteLength(payload), 96 * 1024);
      return draft([]);
    }, ["x".repeat(padding)], [], undefined, undefined, undefined, {snapshot, proof});
    assert.equal(calls, extra === 0 ? 1 : 0);
    assert.deepEqual(review.findings, []);
    if (extra) assert.deepEqual(review.coveredPaths, []);
  }
});

test("verifier claims cannot exceed the shared serialized request ceiling", async () => {
  const {snapshot, context, proof} = await fixture();
  const changedPeers = readChangedPeers(proof, snapshot, context);
  assert.ok(changedPeers);
  const envelope = {files:context, checksRun:[""], verifiedAdditions:[], verifiedRenames:[], changedPeers};
  const padding = 96 * 1024 - Buffer.byteLength(JSON.stringify(envelope)) - 10;
  let calls = 0;
  const review = await investigate(context, async role => {
    calls++;
    assert.equal(role, "investigator");
    return draft([claim]);
  }, ["x".repeat(padding)], [], undefined, undefined, undefined, {snapshot, proof});
  assert.equal(calls, 1);
  assert.deepEqual(review.findings, []);
  assert.deepEqual(review.coveredPaths, []);
});
