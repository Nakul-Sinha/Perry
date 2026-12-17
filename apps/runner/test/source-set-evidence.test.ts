import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {test} from "node:test";
import type {BlobRead, Snapshot} from "../src/contracts.ts";
import {collectSourceSetEvidence} from "../src/source-set-evidence.ts";

const testPath = "tests/cart.test.mjs", sourcePaths = ["src/barrel.mjs", "src/total.mjs"];
const files: Record<string, string> = {
  [testPath]: "import {total} from '../src/barrel.mjs';\nexport const result = total([]);\n",
  [sourcePaths[0]!]: "export {total} from './total.mjs';\n",
  [sourcePaths[1]!]: "export const total = values => values.reduce((sum, value) => sum + value, 0);\r\n",
};
function fixture(read?: (ref: string, path: string) => BlobRead) {
  const reads: string[] = [];
  const snapshot: Snapshot = {base: "a".repeat(40), merge_base: "b".repeat(40), head: "c".repeat(40), changes: [],
    read: async (ref, path) => {reads.push(ref + ":" + path); return read?.(ref, path) ?? {kind: "text", text: files[path]!};}};
  return {snapshot, reads};
}
test("source-set evidence binds exact UTF8 bytes and both independent revision outcomes", async () => {
  const {snapshot, reads} = fixture((ref, path) => ({kind: "text", text: ref === "head" && path === sourcePaths[1]
    ? files[path]!.replace(", 0)", ")") : files[path]!}));
  let calls = 0;
  const result = await collectSourceSetEvidence(snapshot, testPath, sourcePaths, async (check, _image, timeout) => {
    assert.equal(timeout, 10_000);
    assert.equal(check.testPath, testPath);
    assert.deepEqual(check.files.map(file => file.path), [...sourcePaths, testPath]);
    return {status: ++calls === 1 ? "passed" : "failed", detail: "The selected fixture completed."};
  });
  assert.equal(calls, 2);
  assert.deepEqual(result.checks.map(check => [check.ref, check.sha, check.status]), [
    ["merge_base", snapshot.merge_base, "passed"], ["head", snapshot.head, "failed"],
  ]);
  const [before, after] = result.checks;
  assert.ok(before?.profile === "node-source-set-v1" && after?.profile === "node-source-set-v1");
  assert.ok(before.inputs && after.inputs);
  for (const file of before.inputs) {
    assert.equal(file.bytes, Buffer.byteLength(files[file.path]!));
    assert.equal(file.sha256, createHash("sha256").update(files[file.path]!, "utf8").digest("hex"));
  }
  assert.notEqual(before.inputs[1]!.sha256, after.inputs[1]!.sha256);
  assert.equal(before.inputs[0]!.sha256, after.inputs[0]!.sha256);
  assert.equal(before.inputs[2]!.sha256, after.inputs[2]!.sha256);
  assert.deepEqual(reads, ["merge_base", "head"].flatMap(ref => [...sourcePaths, testPath].map(path => ref + ":" + path)));
});
test("invalid owner source selectors never read or execute source", async () => {
  for (const sources of [[testPath], ["../total.mjs"], ["node_modules/a.mjs"], [...sourcePaths, sourcePaths[0]!],
    Array.from({length: 8}, (_, i) => "src/a" + i + ".mjs")]) {
    const {snapshot, reads} = fixture();
    const result = await collectSourceSetEvidence(snapshot, testPath, sources, async () => assert.fail("Invalid selector executed."));
    assert.deepEqual(result.checks, []); assert.deepEqual(reads, []);
  }
});
test("missing, unreadable and oversized inputs cannot become executable or complete manifests", async () => {
  for (const blob of [{kind: "missing"}, {kind: "unavailable", reason: "Do not publish this fixture-only diagnostic."},
    {kind: "text", text: " ".repeat(128 * 1024 + 1)}] as BlobRead[]) {
    const {snapshot} = fixture((_ref, path) => path === sourcePaths[1] ? blob : {kind: "text", text: files[path]!});
    const result = await collectSourceSetEvidence(snapshot, testPath, sourcePaths, async () => assert.fail("Unavailable input executed."));
    assert.deepEqual(result.checks.map(check => check.status), ["unavailable", "unavailable"]);
    assert.ok(result.checks.every(check => check.profile === "node-source-set-v1" && check.inputs === null));
    assert.doesNotMatch(JSON.stringify(result), /fixture-only diagnostic/);
  }
});
test("complete but unclosed source keeps its manifest and does not execute a synthetic missing dependency", async () => {
  const {snapshot} = fixture((_ref, path) => ({kind: "text", text: path === sourcePaths[1]
    ? "export {total} from './not-selected.mjs';" : files[path]!}));
  const result = await collectSourceSetEvidence(snapshot, testPath, sourcePaths, async () => assert.fail("Unclosed source executed."));
  assert.ok(result.checks.every(check => check.profile === "node-source-set-v1" && check.inputs?.length === 3 && check.status === "unavailable"));
});
test("owner path mutation after the first await cannot change the selected source set", async () => {
  const selected = [...sourcePaths];
  const {snapshot, reads} = fixture((_ref, path) => {selected.splice(0, selected.length, "../escape.mjs"); return {kind: "text", text: files[path]!};});
  const result = await collectSourceSetEvidence(snapshot, testPath, selected, async () => ({status: "passed", detail: "The selected fixture passed."}));
  assert.equal(result.checks.length, 2);
  assert.ok(reads.every(read => !read.includes("escape")));
});
test("source-set cancellation prevents remaining revisions and unavailable results from swallowing abort", async () => {
  const stopped = new AbortController(), {snapshot, reads} = fixture();
  let calls = 0;
  await assert.rejects(collectSourceSetEvidence(snapshot, testPath, sourcePaths, async (_check, _image, _timeout, signal) => {
    assert.equal(signal, stopped.signal); calls++; stopped.abort(); return {status: "passed", detail: "Late result."};
  }, stopped.signal), {name: "AbortError"});
  assert.equal(calls, 1); assert.ok(reads.every(read => read.startsWith("merge_base:")));
  await assert.rejects(collectSourceSetEvidence(snapshot, testPath, sourcePaths, undefined, stopped.signal), {name: "AbortError"});
});
