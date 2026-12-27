import assert from "node:assert/strict";
import test from "node:test";
import type {BlobRead, Snapshot} from "../src/contracts.ts";
import {collectContext} from "../src/model-context.ts";

const base = "1".repeat(40), head = "2".repeat(40);
function fixture(files: Record<string, string>, changes: Snapshot["changes"] = [{path:"main.py", status:"modified"}]) {
  const missing = new Set<string>();
  const reads: string[] = [];
  const snapshot: Snapshot = {base, head, merge_base:base, changes,
    listPaths: async () => Object.keys(files),
    read: async (ref, path): Promise<BlobRead> => {
      reads.push(ref + ":" + path);
      if (missing.has(ref + ":" + path)) return {kind:"unavailable", reason:"private fixture diagnostic"};
      return Object.hasOwn(files, path) ? {kind:"text", text:files[path]!} : {kind:"missing"};
    }};
  return {snapshot, reads, missing};
}

test("an unavailable related source creates a generic material gap", async () => {
  const f = fixture({"main.py":"import related\n", "related.py":"shared behavior\n"});
  f.missing.add("head:related.py");
  const result = await collectContext(f.snapshot);
  assert.equal(result.materialGap, true);
  assert.match(result.limitations.join(" "), /source context was unavailable/i);
  assert.doesNotMatch(JSON.stringify(result), /private fixture diagnostic/);
  assert.ok(f.reads.includes("head:related.py"));
});

test("complete bounded source leaves informational notes without a material gap", async () => {
  const f = fixture({"main.py":"import related\n", "related.py":"shared behavior\n"});
  const result = await collectContext(f.snapshot);
  assert.equal(result.materialGap, false);
  assert.ok(result.limitations.some(note => /model context is limited/i.test(note)));
});

test("unavailable, oversized, and sensitive selected source creates a material gap", async () => {
  for (const text of ["x".repeat(12 * 1024 + 1), "ghp_" + "a".repeat(30)]) {
    const f = fixture({"main.py":text});
    const result = await collectContext(f.snapshot);
    assert.equal(result.materialGap, true);
    assert.match(result.limitations.join(" "), /withheld/i);
    assert.ok(!JSON.stringify(result).includes(text));
  }
  const f = fixture({"main.py":"valid source"});
  f.missing.add("merge_base:main.py");
  assert.equal((await collectContext(f.snapshot)).materialGap, true);
});

test("source path and changed-file limits report actual omissions", async () => {
  for (const count of [6, 7]) {
    const files = Object.fromEntries(Array.from({length:count}, (_, i) => [`file${i}.py`, "source"]));
    const f = fixture(files, Object.keys(files).map(path => ({path, status:"modified" as const})));
    const result = await collectContext(f.snapshot);
    assert.equal(result.materialGap, count > 6);
    assert.equal(result.limitations.some(note => /six-path context limit/i.test(note)), count > 6);
  }
  const secretPath = "ghp_" + "a".repeat(30) + ".py";
  const f = fixture({"main.py":"valid source", [secretPath]:"private"});
  const result = await collectContext(f.snapshot);
  assert.equal(result.materialGap, true);
  assert.ok(!f.reads.some(path => path.includes(secretPath)));
  assert.ok(!JSON.stringify(result).includes(secretPath));
});

test("an omitted changed dependency makes selected-file context incomplete", async () => {
  const files = Object.fromEntries(Array.from({length:7}, (_, i) => [`file${i}.py`, i === 0 ? "from file6 import target\n" : "def target(): return 1\n"]));
  const f = fixture(files, Object.keys(files).map(path => ({path, status:"modified" as const})));
  const result = await collectContext(f.snapshot);
  assert.ok(result.files.some(file => file.ref === "head" && file.path === "file0.py"));
  assert.ok(!result.files.some(file => file.path === "file6.py"));
  assert.equal(result.materialGap, true);
  assert.match(result.limitations.join(" "), /six-path context limit/i);
});

test("an exhausted context skips actual related candidates but not an empty inventory", async () => {
  const contents = "x".repeat(12 * 1024);
  const changed = {"first.py":contents, "second.py":contents};
  const changes: Snapshot["changes"] = [{path:"first.py", status:"modified"}, {path:"second.py", status:"modified"}];
  for (const more of [false, true]) {
    const f = fixture({...changed, ...(more ? {"related.py":"source"} : {})}, changes);
    const result = await collectContext(f.snapshot);
    assert.equal(result.materialGap, more);
    assert.equal(result.limitations.some(note => /search was skipped/i.test(note)), more);
    assert.ok(!f.reads.includes("head:related.py"));
  }
});

test("related search limits distinguish exact bounds from omitted files", async () => {
  for (const [count, size, expected] of [[64, 8192, false], [64, 8193, true], [65, 1, true]] as const) {
    const related = Object.fromEntries(Array.from({length:count}, (_, i) => [`related${i}.py`, "x".repeat(size)]));
    const f = fixture({"main.py":"source", ...related});
    const result = await collectContext(f.snapshot);
    assert.equal(result.materialGap, expected, `${count} files of ${size} bytes`);
    if (expected) assert.ok(result.limitations.some(note => /search exceeded/i.test(note)));
  }
});
