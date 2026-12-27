import assert from "node:assert/strict";
import test from "node:test";
import type {Snapshot} from "../src/contracts.ts";
import {investigate, verifyAddedSources, verifyRenamedSources, type ContextFile} from "../src/model-review.ts";

const base = "1".repeat(40), head = "2".repeat(40);
const paired = (): ContextFile[] => [
  {path:"a.ts", ref:"merge_base", sha:base, changed:true, text:"export const a = 1;"},
  {path:"a.ts", ref:"head", sha:head, changed:true, text:"export const a = 2;"},
  {path:"unpaired.ts", ref:"head", sha:head, changed:true, text:"export const b = 2;"},
  {path:"other.ts", ref:"head", sha:head, changed:false, text:"export const c = 2;"},
];
const cause = {file:1, line:1, quote:"export const a = 2;"};
const prior = {file:0, line:1, quote:"export const a = 1;"};
const claim = {title:"Value changed", severity:"high", trigger:"Call the consumer.", impact:"The value is wrong.",
  fix:"Restore the value.", cause, prior};
const proposal = (candidates: unknown[], incomplete = false) => JSON.stringify({candidates, incomplete});
const accept = {index:0, verdict:"accept", reason:"The caller uses the changed value.", cause, prior};
const decision = (decisions: unknown[]) => JSON.stringify({decisions});

test("a complete empty investigation covers only individually paired changed head paths", async () => {
  const result = await investigate(paired(), async role => {
    assert.equal(role, "investigator");
    return proposal([]);
  });
  assert.equal(result.assessed, true);
  assert.deepEqual(result.coveredPaths, ["a.ts"]);
  assert.deepEqual(result.findings, []);
  const same = paired().map(file => file.ref === "merge_base" ? {...file, sha:head} : file);
  assert.deepEqual((await investigate(same, async () => proposal([]))).coveredPaths, []);
  const unpaired = paired().filter(file => file.path === "unpaired.ts");
  assert.deepEqual((await investigate(unpaired, async () => {throw new Error("unexpected call");})).coveredPaths, []);
});

test("accepted and rejected candidates can complete coverage", async () => {
  for (const verdict of [accept, {index:0, verdict:"reject", reason:"The original behavior is unchanged."}]) {
    const result = await investigate(paired(), async role => role === "investigator" ? proposal([claim]) : decision([verdict]));
    assert.deepEqual(result.coveredPaths, ["a.ts"]);
    assert.equal(result.findings.length, verdict === accept ? 1 : 0);
  }
});

test("incomplete, oversized, dropped and malformed proposals cannot mark coverage", async () => {
  const responses = [proposal([], true), proposal([claim, claim, claim, claim, claim]), proposal([{}]),
    JSON.stringify({candidates:[], incomplete:"false"}), "not JSON"];
  for (const response of responses) {
    const result = await investigate(paired(), async role => role === "investigator" ? response : decision([accept]));
    assert.deepEqual(result.coveredPaths, []);
  }
});

test("unresolved, invalid and failed verifier replies cannot mark coverage", async () => {
  const replies = [decision([{index:0, verdict:"unresolved", reason:"More context is needed."}]),
    decision([{...accept, cause:{...cause, quote:"not the cited source"}}]), decision([]),
    decision([accept, accept]), "not JSON"];
  for (const reply of replies) {
    const result = await investigate(paired(), async role => role === "investigator" ? proposal([claim]) : reply);
    assert.deepEqual(result.coveredPaths, []);
  }
  const result = await investigate(paired(), async role => {
    if (role === "verifier") throw new Error("synthetic failure");
    return proposal([claim]);
  });
  assert.deepEqual(result.coveredPaths, []);
});

test("a verified finding survives another unresolved candidate without marking coverage", async () => {
  const second = {...claim, title:"Second issue"};
  const result = await investigate(paired(), async role => role === "investigator" ? proposal([claim, second])
    : decision([accept, {index:1, verdict:"unresolved", reason:"The evidence is incomplete."}]));
  assert.equal(result.findings.length, 1);
  assert.deepEqual(result.coveredPaths, []);
});

test("changing source while a provider call is pending clears coverage", async () => {
  const context = paired();
  const result = await investigate(context, async () => {context[1]!.text = "different source"; return proposal([]);});
  assert.equal(result.assessed, false);
  assert.deepEqual(result.coveredPaths, []);
});

test("host-attested added and renamed paths can establish individual coverage", async () => {
  const added: ContextFile[] = [{path:"new.ts", ref:"head", sha:head, changed:true, text:"export const n = 2;"}];
  const newSnapshot: Snapshot = {base, head, merge_base:base, changes:[{path:"new.ts", status:"added"}],
    read:async () => ({kind:"missing"})};
  const addedProof = (await verifyAddedSources(newSnapshot, added)).proof;
  assert.deepEqual((await investigate(added, async () => proposal([]), undefined, [], addedProof)).coveredPaths, ["new.ts"]);
  assert.deepEqual((await investigate(added, async () => proposal([]))).coveredPaths, []);

  const renamed: ContextFile[] = [{path:"old.ts", ref:"merge_base", sha:base, changed:true, text:"export const n = 1;"},
    {path:"new.ts", ref:"head", sha:head, changed:true, text:"export const n = 2;"}];
  const renameSnapshot: Snapshot = {base, head, merge_base:base,
    changes:[{path:"old.ts", status:"deleted"}, {path:"new.ts", status:"added", previousPath:"old.ts"}],
    read:async (ref, path) => ref === "merge_base" && path === "old.ts" ? {kind:"text", text:renamed[0]!.text}
      : ref === "head" && path === "new.ts" ? {kind:"text", text:renamed[1]!.text} : {kind:"missing"}};
  const renameProof = (await verifyRenamedSources(renameSnapshot, renamed)).proof;
  assert.deepEqual((await investigate(renamed, async () => proposal([]), undefined, [], undefined, undefined, renameProof)).coveredPaths, ["new.ts"]);
  assert.deepEqual((await investigate(renamed, async () => proposal([]))).coveredPaths, []);
});
