import assert from "node:assert/strict";
import { test } from "node:test";
import { types } from "node:util";
import type { Snapshot } from "../src/contracts.ts";
import { summarizeSourceChanges } from "../src/source-summary.ts";

function snapshot(before: string, after: string): Snapshot {
  return {base: "a".repeat(40), merge_base: "b".repeat(40), head: "c".repeat(40),
    changes: [{path: "handler.mjs", status: "modified"}],
    read: async ref => ({kind: "text", text: ref === "head" ? after : before})};
}

function shape(value: unknown) {
  return typeof value === "function" ? {kind: "function", async: types.isAsyncFunction(value), parameters: value.length}
    : {kind: typeof value, nan: Number.isNaN(value)};
}

for (const [name, write] of [
  ["sequence assignment", "(handler = replacement, 0);"],
  ["conditional assignment", "if (true) handler = replacement;"],
  ["for-of assignment", "for (handler of [replacement]) {}"],
  ["identifier update", "handler++;"],
]) {
  test("source summaries decline ambiguous bindings with " + name, async () => {
    const tail = "\nconst replacement = value => value;\n" + write + "\nexport {handler};\n";
    const before = "function handler(value) {return value;}" + tail;
    const after = "async function handler(value, context) {return value;}" + tail;
    // Only these fixed synthetic modules execute, proving the overwritten
    // exported binding has the same observable shape on both revisions.
    const original = await import("data:text/javascript," + encodeURIComponent(before));
    const current = await import("data:text/javascript," + encodeURIComponent(after));
    assert.deepEqual(shape(original.handler), shape(current.handler));
    const result = await summarizeSourceChanges(snapshot(before, after));
    assert.deepEqual(result.changes, []);
    assert.match(result.limitations.join(" "), /unsupported or ambiguous/);
  });
}

test("an unambiguous const function retains exact async and parameter-count facts", async () => {
  const before = "const handler = value => value; export {handler};";
  const after = "const handler = async (value, context) => value; export {handler};";
  const result = await summarizeSourceChanges(snapshot(before, after));
  assert.deepEqual(result.changes, [
    "Changed handler in handler.mjs from sync to async.",
    "Changed handler in handler.mjs parameter count from 1 to 2.",
  ]);
});

test("a decoded token-shaped identifier never enters source summary egress", async () => {
  const encoded = "gh\\u0070_" + "a".repeat(30);
  const sentinel = "ghp_" + "a".repeat(30);
  const before = "function " + encoded + "(value) {}";
  const after = "async function " + encoded + "(value) {}";
  assert.ok(!before.includes(sentinel) && !after.includes(sentinel));
  const result = await summarizeSourceChanges(snapshot(before, after));
  assert.deepEqual(result.changes, []);
  assert.ok(!JSON.stringify(result).includes(sentinel));
});
