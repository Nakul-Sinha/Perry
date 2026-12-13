import assert from "node:assert/strict";
import { test } from "node:test";
import { types } from "node:util";
import type { Snapshot } from "../src/contracts.ts";
import { summarizeSourceChanges } from "../src/source-summary.ts";

for (const invocation of ["eval", "e\\u0076al"]) {
  test("source summaries decline binding uncertainty from " + invocation + " calls", async () => {
    const tail = "\nconst replacement = value => value;\n" + invocation + '("handler = replacement");\nexport {handler};\n';
    const before = "function handler(value) {return value;}" + tail;
    const after = "async function handler(value, context) {return value;}" + tail;
    // Only fixed synthetic modules execute in this control.
    const original = await import("data:text/javascript," + encodeURIComponent(before));
    const current = await import("data:text/javascript," + encodeURIComponent(after));
    for (const module of [original, current]) {
      assert.equal(types.isAsyncFunction(module.handler), false);
      assert.equal(module.handler.length, 1);
    }
    const source: Snapshot = {
      base: "a".repeat(40), merge_base: "b".repeat(40), head: "c".repeat(40),
      changes: [{path: "handler.mjs", status: "modified"}],
      read: async ref => ({kind: "text", text: ref === "head" ? after : before}),
    };
    const result = await summarizeSourceChanges(source);
    assert.deepEqual(result.changes, []);
    assert.match(result.limitations.join(" "), /unsupported or ambiguous/);
  });
}

test("exhausting the syntax walk discards bindings before an unseen earlier write", async () => {
  const tail = "\nconst replacement = value => value;\nhandler = replacement;\nconst noise = ["
    + Array.from({length: 9000}, () => "{a:0}").join(",") + "];\nexport {handler};\n";
  const before = "function handler(value) {return value;}" + tail;
  const after = "async function handler(value, context) {return value;}" + tail;
  assert.ok(Buffer.byteLength(before) < 64 * 1024 && Buffer.byteLength(after) < 64 * 1024);
  const original = await import("data:text/javascript," + encodeURIComponent(before));
  const current = await import("data:text/javascript," + encodeURIComponent(after));
  for (const module of [original, current]) {
    assert.equal(types.isAsyncFunction(module.handler), false);
    assert.equal(module.handler.length, 1);
  }
  const source: Snapshot = {
    base: "a".repeat(40), merge_base: "b".repeat(40), head: "c".repeat(40),
    changes: [{path: "handler.mjs", status: "modified"}],
    read: async ref => ({kind: "text", text: ref === "head" ? after : before}),
  };
  const result = await summarizeSourceChanges(source);
  assert.deepEqual(result.changes, []);
  assert.match(result.limitations.join(" "), /40,000 syntax objects/);
});
