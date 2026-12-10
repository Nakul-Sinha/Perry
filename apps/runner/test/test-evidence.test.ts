import assert from "node:assert/strict";
import { test } from "node:test";
import type { Snapshot } from "../src/contracts.ts";
import { collectTestEvidence, nodeImage, testEvidence } from "../src/test-evidence.ts";

test("operation cancellation reaches the check and prevents remaining revision work", async () => {
  const stopped = new AbortController();
  const reads: string[] = [];
  const snapshot: Snapshot = {base: "a".repeat(40), merge_base: "b".repeat(40), head: "c".repeat(40), changes: [],
    read: async ref => {reads.push(ref); return {kind: "text", text: "export {};"};}};
  let calls = 0;
  await assert.rejects(collectTestEvidence(snapshot, "check.test.mjs", async (_source, _image, _timeout, _module, signal) => {
    assert.equal(signal, stopped.signal);
    calls++;
    stopped.abort();
    return {status: "passed", detail: "This late result must not be accepted."};
  }, undefined, stopped.signal), {name: "AbortError"});
  assert.equal(calls, 1);
  assert.deepEqual(reads, ["merge_base"]);
  await assert.rejects(collectTestEvidence(snapshot, "check.test.mjs", undefined, undefined, stopped.signal), {name: "AbortError"});
  assert.deepEqual(reads, ["merge_base"]);
});

test("an approved test compares the exact merge base and head and retains both outcomes", async () => {
  const snapshot: Snapshot = {
    base: "a".repeat(40), merge_base: "b".repeat(40), head: "c".repeat(40), changes: [],
    read: async (revision, path) => {
      assert.equal(path, "total.test.mjs");
      return { kind: "text", text: revision };
    },
  };
  const calls: string[] = [];
  const notes = await testEvidence(snapshot, "total.test.mjs", async (source, image) => {
    assert.equal(image, nodeImage);
    calls.push(source);
    return { status: source === "head" ? "failed" : "passed", detail: "Test finished." };
  });
  assert.deepEqual(calls, ["merge_base", "head"]);
  assert.ok(notes.some(note => note.includes(snapshot.merge_base + ": passed")));
  assert.ok(notes.some(note => note.includes(snapshot.head + ": failed")));
});

test("structured checks retain actual pinned outcomes without interpreting display notes", async () => {
  const snapshot: Snapshot = {base: "a".repeat(40), merge_base: "b".repeat(40), head: "c".repeat(40), changes: [],
    read: async () => ({kind: "text", text: "export {};"})};
  let calls = 0;
  const result = await collectTestEvidence(snapshot, "test/cart.test.mjs", async () => {
    return ++calls === 1 ? {status: "failed", detail: "The selected baseline failed."} : {status: "passed", detail: "The selected head passed."};
  }, "src/cart.mjs");
  assert.deepEqual(result.checks.map(check => [check.ref, check.sha, check.status]), [
    ["merge_base", snapshot.merge_base, "failed"], ["head", snapshot.head, "passed"],
  ]);
  assert.ok(result.checks.every(check => check.path === "test/cart.test.mjs" && check.modulePath === "src/cart.mjs"
    && check.kind === "node_test" && check.profile === "node-single-module-v1" && check.image === nodeImage));
  assert.ok(result.notes.some(note => note.includes("merge_base " + snapshot.merge_base + ": failed")));
});

test("missing runtime inputs remain explicit unavailable checks and invalid selectors never execute", async () => {
  const snapshot: Snapshot = {base: "a".repeat(40), merge_base: "b".repeat(40), head: "c".repeat(40), changes: [],
    read: async (ref, path) => ref === "merge_base" ? {kind: "missing"} : path === "src/cart.mjs"
      ? {kind: "unavailable", reason: "Source read was unavailable."} : {kind: "text", text: "export {};"}};
  const never = async () => {assert.fail("Unavailable source must not execute.");};
  const result = await collectTestEvidence(snapshot, "test/cart.test.mjs", never, "src/cart.mjs");
  assert.deepEqual(result.checks.map(check => check.status), ["unavailable", "unavailable"]);
  assert.match(result.checks[0]!.detail, /test is absent/);
  assert.match(result.checks[1]!.detail, /source module is unavailable/);
  assert.deepEqual((await collectTestEvidence(snapshot, "cart.mjs", never)).checks, []);
  assert.deepEqual((await collectTestEvidence(snapshot, "test/cart.test.mjs", never, "../cart.mjs")).checks, []);
});

test("the selected dependency and test use the same revision, including absent files", async () => {
  const snapshot: Snapshot = {
    base: "a".repeat(40), merge_base: "b".repeat(40), head: "c".repeat(40), changes: [],
    read: async (revision, path) => path === "src/cart.mjs" && revision === "merge_base"
      ? {kind: "missing"} : {kind: "text", text: revision + " " + path},
  };
  const calls: string[] = [];
  const notes = await testEvidence(snapshot, "test/cart.test.mjs", async (source, _image, _timeout, module) => {
    assert.equal(source, "head test/cart.test.mjs");
    assert.deepEqual(module, {testPath: "test/cart.test.mjs", modulePath: "src/cart.mjs", moduleSource: "head src/cart.mjs"});
    calls.push(source);
    return {status: "passed", detail: "Fixture check finished."};
  }, "src/cart.mjs");
  assert.equal(calls.length, 1);
  assert.ok(notes.some(note => note.includes(snapshot.merge_base + ": selected source module unavailable.")));
  assert.ok(notes.some(note => note.includes(snapshot.head + ": passed.")));
});
