import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { parse } from "acorn";
import type { BlobRead, Snapshot } from "../src/contracts.ts";
import { summarizeSourceChanges } from "../src/source-summary.ts";
import { openSnapshot } from "../src/snapshot.ts";

function snapshot(before: string | BlobRead, after: string | BlobRead, path = "handler.mjs") {
  const reads: string[] = [];
  const source: Snapshot = {base: "a".repeat(40), merge_base: "b".repeat(40), head: "c".repeat(40), changes: [{path, status: "modified"}],
    read: async (ref, selected) => {assert.equal(selected, path); assert.notEqual(ref, "base"); reads.push(ref + ":" + selected);
      const value = ref === "head" ? after : before; return typeof value === "string" ? {kind: "text", text: value} : value;}};
  return {source, reads};
}

test("actual Git summary reports async and arity changes while ignoring a dirty repair", async t => {
  const parent = resolve(tmpdir());
  const root = mkdtempSync(join(parent, "perry-source-summary-"));
  t.after(() => {assert.equal(dirname(root), parent); rmSync(root, {recursive: true, force: true, maxRetries: 3});});
  const env = {PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1"};
  const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], {env, encoding: "utf8", windowsHide: true}).trim();
  git("init", "--template=", "-q"); git("config", "core.autocrlf", "false");
  const commit = () => {git("add", "."); git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "record source summary fixture"); return git("rev-parse", "HEAD");};
  writeFileSync(join(root, "handler.mjs"), "export function handler(request) { return request; }\n");
  const base = commit();
  writeFileSync(join(root, "handler.mjs"), "export async function handler(request, context) { return request; }\n");
  const head = commit();
  writeFileSync(join(root, "handler.mjs"), "export function handler() { return 0; }\n");
  const result = await summarizeSourceChanges(await openSnapshot(root, base, head));
  assert.deepEqual(result.changes, ["Changed handler in handler.mjs from sync to async.", "Changed handler in handler.mjs parameter count from 1 to 2."]);
});

test("body-only changes do not invent signature, return-type or intent summaries", async () => {
  const {source, reads} = snapshot("export function handler(request) { return request; }", "export function handler(request) { throw new Error('fixture'); }");
  const result = await summarizeSourceChanges(source);
  assert.deepEqual(result.changes, []);
  assert.deepEqual(reads, ["merge_base:handler.mjs", "head:handler.mjs"]);
  assert.match(result.limitations.join(" "), /bodies, return types/);
});

test("const arrows and function expressions expose only their named binding metadata", async () => {
  const {source} = snapshot("export const first = async (one, two) => one;\nconst second = function internal(one) { return one; };",
    "export const first = one => one;\nconst second = async function internal(one, two) { return one; };");
  assert.deepEqual((await summarizeSourceChanges(source)).changes, [
    "Changed first in handler.mjs from async to sync.", "Changed first in handler.mjs parameter count from 2 to 1.",
    "Changed second in handler.mjs from sync to async.", "Changed second in handler.mjs parameter count from 1 to 2.",
  ]);
});

test("same-path metadata does not describe added, deleted, moved, copied or type-changed files", async () => {
  for (const change of [
    {path: "handler.mjs", status: "added" as const}, {path: "handler.mjs", status: "deleted" as const},
    {path: "handler.mjs", status: "modified" as const, previousPath: "old.mjs"},
    {path: "handler.mjs", status: "modified" as const, copied: true as const}, {path: "handler.mjs", status: "type_changed" as const},
  ]) {
    const {source, reads} = snapshot("function handler() {}", "async function handler() {}"); source.changes = [change];
    const result = await summarizeSourceChanges(source); assert.deepEqual(result.changes, []); assert.deepEqual(reads, []);
    assert.ok(result.limitations.length);
  }
});

test("unsupported parameter forms, generators and default exports remain explicit", async () => {
  for (const [before, after] of [
    ["function handler(value = 0) {}", "async function handler(value = 0, extra = 0) {}"],
    ["const handler = (...values) => values;", "const handler = async (...values) => values;"],
    ["function handler({value}) {}", "async function handler({value}) {}"],
    ["function* handler(value) {}", "async function* handler(value) {}"],
    ["export default function handler(value) {}", "export default async function handler(value) {}"],
    ["function handler(value) {}\nexport {handler as default};", "async function handler(value) {}\nexport {handler as default};"],
    ["export default () => 0;", "export default async () => 0;"],
  ]) {
    const result = await summarizeSourceChanges(snapshot(before!, after!).source);
    assert.deepEqual(result.changes, []); assert.match(result.limitations.join(" "), /unsupported or ambiguous/);
  }
});

test("nested functions and methods do not become top-level signature facts", async () => {
  const before = "function outer() { function inner(value) {} return inner; }\nclass Item { method(value) {} }";
  const after = "function outer() { async function inner(value, extra) {} return inner; }\nclass Item { async method(value, extra) {} }";
  const result = await summarizeSourceChanges(snapshot(before, after).source);
  assert.deepEqual(result.changes, []); assert.match(result.limitations.join(" "), /nested functions and methods/);
});

test("ambiguous declarations, duplicate inventory, renamed bindings and invalid syntax cannot produce facts", async () => {
  for (const [before, after] of [
    ["function handler() {}", "function handler() {}\nasync function handler() {}"],
    ["var handler = () => 0; var handler = () => 1;", "var handler = async () => 0; var handler = () => 1;"],
    ["function original() {}", "async function replacement() {}"],
    ["function handler() {}", "async function handler( {}"],
  ]) {
    const result = await summarizeSourceChanges(snapshot(before!, after!).source); assert.deepEqual(result.changes, []);
    assert.match(result.limitations.join(" "), /unsupported or ambiguous/);
  }
  const {source, reads} = snapshot("function handler() {}", "async function handler() {}"); source.changes.push({...source.changes[0]!});
  assert.deepEqual((await summarizeSourceChanges(source)).changes, []); assert.deepEqual(reads, []);
});

test("a destructuring assignment cannot produce facts for an overwritten function binding", async () => {
  for (const assignment of ["({handler} = other);", "handler = other;"]) {
    const before = "function handler(value) {}\n" + assignment;
    const after = "async function handler(value, context) {}\n" + assignment;
    assert.doesNotThrow(() => parse(before, {ecmaVersion: 2024, sourceType: "module"}));
    const result = await summarizeSourceChanges(snapshot(before, after).source);
    assert.deepEqual(result.changes, []); assert.match(result.limitations.join(" "), /unsupported or ambiguous/);
  }
});

test("unsafe or oversized identifiers are omitted with a constant gap", async () => {
  for (const name of ["caf\u00e9", "handler\u200c", "a".repeat(97)]) {
    const result = await summarizeSourceChanges(snapshot("function " + name + "(value) {}", "async function " + name + "(value) {}").source);
    assert.deepEqual(result.changes, []); assert.match(result.limitations.join(" "), /unsupported or ambiguous/);
    assert.ok(!result.limitations.join(" ").includes(name));
  }
  const result = await summarizeSourceChanges(snapshot("function handler(caf\u00e9) {}", "async function handler(caf\u00e9) {}").source);
  assert.deepEqual(result.changes, []);
});

test("sensitive, generated and unsupported paths are skipped without reading source", async () => {
  for (const path of ["handler.d.ts", ".private/handler.mjs", "credentials.mjs", "src/generated/handler.mjs", "vendor/handler.mjs", "handler.min.mjs",
    "src/ghp_" + "a".repeat(30) + ".mjs", "src/\u202ehandler.mjs"]) {
    const {source, reads} = snapshot("function handler() {}", "async function handler() {}", path);
    const result = await summarizeSourceChanges(source); assert.deepEqual(result.changes, []); assert.deepEqual(reads, []);
    assert.ok(!result.limitations.join(" ").includes(path));
  }
});

test("source egress filters withhold both facts and private diagnostics", async () => {
  for (const text of ['const token = "private-fixture-value";', 'const address = "postgresql://fixture:private-fixture-value@localhost/db";',
    "// ghp_" + "a".repeat(30), "/* @generated fixture */"]) {
    const {source} = snapshot("function handler() {}", text + "\nasync function handler() {}");
    const result = await summarizeSourceChanges(source); assert.deepEqual(result.changes, []);
    assert.doesNotMatch(JSON.stringify(result), /private-fixture-value|ghp_/); assert.match(result.limitations.join(" "), /withheld/);
  }
  const {source} = snapshot({kind: "unavailable", reason: "private-source-diagnostic"}, "async function handler() {}");
  assert.doesNotMatch(JSON.stringify(await summarizeSourceChanges(source)), /private-source-diagnostic/);
  source.read = async () => {throw new Error("private-source-diagnostic");};
  assert.doesNotMatch(JSON.stringify(await summarizeSourceChanges(source)), /private-source-diagnostic/);
});

test("missing baseline source is not inferred from the current head", async () => {
  const {source, reads} = snapshot({kind: "missing"}, "async function handler() {}");
  const result = await summarizeSourceChanges(source); assert.deepEqual(result.changes, []);
  assert.deepEqual(reads, ["merge_base:handler.mjs"]); assert.match(result.limitations.join(" "), /unavailable/);
});

test("six-fact and 24-path limits report omissions instead of truncating silently", async () => {
  const before = Array.from({length: 8}, (_, i) => "function handler" + i + "(value) {}").join("\n");
  const after = before.replaceAll("function ", "async function ");
  const result = await summarizeSourceChanges(snapshot(before, after).source);
  assert.equal(result.changes.length, 6); assert.match(result.limitations.join(" "), /six-fact limit/);
  const source: Snapshot = {base: "a".repeat(40), merge_base: "b".repeat(40), head: "c".repeat(40),
    changes: Array.from({length: 25}, (_, i) => ({path: "file" + i + ".mjs", status: "modified"})),
    read: async (_ref, path) => {assert.notEqual(path, "file24.mjs"); return {kind: "text", text: "function same() {}"};}};
  assert.match((await summarizeSourceChanges(source)).limitations.join(" "), /24-path/);
});

test("byte budgets count UTF8 bytes and bound aggregate source reads", async () => {
  const oversized = "//" + "\u754c".repeat(22 * 1024);
  const result = await summarizeSourceChanges(snapshot(oversized, "async function handler() {}").source);
  assert.deepEqual(result.changes, []); assert.match(result.limitations.join(" "), /64 KiB/);
  let reads = 0;
  const text = "//" + "x".repeat(64 * 1024 - 2);
  const source: Snapshot = {base: "a".repeat(40), merge_base: "b".repeat(40), head: "c".repeat(40),
    changes: Array.from({length: 10}, (_, i) => ({path: "file" + i + ".mjs", status: "modified"})),
    read: async () => {reads++; return {kind: "text", text};}};
  assert.match((await summarizeSourceChanges(source)).limitations.join(" "), /512 KiB/);
  assert.equal(reads, 8);
});

test("cancellation before or during reads aborts the summary instead of publishing partial facts", async () => {
  const stopped = new AbortController();
  const {source, reads} = snapshot("function handler() {}", "async function handler() {}");
  const original = source.read;
  source.read = async (ref, path) => {const blob = await original(ref, path); stopped.abort(); return blob;};
  await assert.rejects(summarizeSourceChanges(source, stopped.signal), {name: "AbortError"});
  assert.deepEqual(reads, ["merge_base:handler.mjs"]);
  await assert.rejects(summarizeSourceChanges(source, stopped.signal), {name: "AbortError"});
  assert.deepEqual(reads, ["merge_base:handler.mjs"]);
});
