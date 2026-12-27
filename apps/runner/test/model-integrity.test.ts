import assert from "node:assert/strict";
import test from "node:test";
import type { Snapshot } from "../src/contracts.ts";
import { investigate, verifyAddedSources, type ContextFile } from "../src/model-review.ts";

const head = "2".repeat(40), base = "1".repeat(40);
const changed = "export const amount = 50;";
const privateMarker = "export const amount = 999; // synthetic-private-marker";

function claim(cause: {file:number; line:number; quote:string}, prior: {file:number; line:number; quote:string} | null) {
  return {title:"Incorrect amount", severity:"high", trigger:"Calculate an amount.", impact:"The amount is incorrect.",
    fix:"Restore the intended value.", cause, prior};
}
const proposal = (candidate: unknown) => JSON.stringify({candidates:[candidate], incomplete:false});
const decision = (cause: unknown, prior: unknown) => JSON.stringify({decisions:[{index:0, verdict:"accept",
  reason:"The changed value violates the expected result.", cause, prior, introduced:true,
  trigger:"Call the added function.", impact:"The result is incorrect.", counterEvidence:"No guard changes the value."}]});

for (const kind of ["modified", "added"] as const) {
  for (const stage of ["investigator", "verifier"] as const) {
    test(`${kind} source mutation during ${stage} cannot become model evidence`, async () => {
      const files: ContextFile[] = kind === "modified"
        ? [{path:"amount.ts", ref:"merge_base", sha:base, changed:true, text:"export const amount = 5;"},
          {path:"amount.ts", ref:"head", sha:head, changed:true, text:changed}]
        : [{path:"amount.ts", ref:"head", sha:head, changed:true, text:changed}];
      const index = kind === "modified" ? 1 : 0;
      const snapshot: Snapshot = {base, head, merge_base:base, changes:[{path:"amount.ts", status:"added"}],
        read:async () => ({kind:"missing"})};
      const proof = kind === "added" ? (await verifyAddedSources(snapshot, files)).proof : undefined;
      const prior = kind === "modified" ? {file:0, line:1, quote:files[0]!.text} : null;
      const citation = () => ({file:index, line:1, quote:files[index]!.text});
      const calls: string[] = [];
      const result = await investigate(files, async role => {
        calls.push(role);
        if (role === stage) files[index]!.text = privateMarker;
        return role === "investigator" ? proposal(claim(citation(), prior)) : decision(citation(), prior);
      }, undefined, [], proof);
      assert.deepEqual(result.findings, []);
      assert.equal(result.assessed, false);
      assert.ok(result.limitations.some(note => /context changed/i.test(note)));
      assert.doesNotMatch(JSON.stringify(result), /synthetic-private-marker/);
      assert.deepEqual(calls, stage === "investigator" ? ["investigator"] : ["investigator", "verifier"]);
    });
    test(`${kind} source mutation during a failed ${stage} clears assessment`, async () => {
      const files: ContextFile[] = kind === "modified"
        ? [{path:"amount.ts", ref:"merge_base", sha:base, changed:true, text:"export const amount = 5;"},
          {path:"amount.ts", ref:"head", sha:head, changed:true, text:changed}]
        : [{path:"amount.ts", ref:"head", sha:head, changed:true, text:changed}];
      const index = kind === "modified" ? 1 : 0;
      const snapshot: Snapshot = {base, head, merge_base:base, changes:[{path:"amount.ts", status:"added"}],
        read:async () => ({kind:"missing"})};
      const proof = kind === "added" ? (await verifyAddedSources(snapshot, files)).proof : undefined;
      const prior = kind === "modified" ? {file:0, line:1, quote:files[0]!.text} : null;
      const cause = {file:index, line:1, quote:changed};
      const result = await investigate(files, async role => {
        if (role === stage) { files[index]!.text = privateMarker; throw new Error(privateMarker); }
        return proposal(claim(cause, prior));
      }, undefined, [], proof);
      assert.equal(result.assessed, false);
      assert.deepEqual(result.findings, []);
      assert.ok(result.limitations.some(note => /context changed/i.test(note)));
      assert.doesNotMatch(JSON.stringify(result), /synthetic-private-marker/);
    });
  }
  test(`${kind} source keeps valid independent findings`, async () => {
    const files: ContextFile[] = kind === "modified"
      ? [{path:"amount.ts", ref:"merge_base", sha:base, changed:true, text:"export const amount = 5;"},
        {path:"amount.ts", ref:"head", sha:head, changed:true, text:changed}]
      : [{path:"amount.ts", ref:"head", sha:head, changed:true, text:changed}];
    const snapshot: Snapshot = {base, head, merge_base:base, changes:[{path:"amount.ts", status:"added"}],
      read:async () => ({kind:"missing"})};
    const proof = kind === "added" ? (await verifyAddedSources(snapshot, files)).proof : undefined;
    const cause = {file:kind === "modified" ? 1 : 0, line:1, quote:changed};
    const prior = kind === "modified" ? {file:0, line:1, quote:files[0]!.text} : null;
    const result = await investigate(files, async role => role === "investigator"
      ? proposal(claim(cause, prior)) : decision(cause, prior), undefined, [], proof);
    assert.equal(result.findings.length, 1);
    assert.deepEqual(result.limitations, []);
  });
}
