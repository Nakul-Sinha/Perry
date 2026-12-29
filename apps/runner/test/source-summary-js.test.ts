import assert from "node:assert/strict";
import {execFileSync, spawnSync} from "node:child_process";
import {mkdtempSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {dirname, join, resolve} from "node:path";
import {test} from "node:test";
import {fileURLToPath} from "node:url";
import type {Snapshot} from "../src/contracts.ts";
import {summarizeSourceChanges} from "../src/source-summary.ts";

function fixture(before:string, after:string, path = "handler.js") {
  const reads:string[] = [];
  const snapshot:Snapshot = {base:"1".repeat(40), merge_base:"1".repeat(40), head:"2".repeat(40),
    changes:[{path, status:"modified"}], read:async (ref, requested) => {
      reads.push(ref + ":" + requested);
      assert.equal(requested, path);
      return {kind:"text", text:ref === "head" ? after : before};
    }};
  return {snapshot, reads};
}

test("pinned JavaScript and CommonJS declarations report only syntax facts", async () => {
  for (const suffix of ["", "\nmodule.exports = handler;"]) {
    const {snapshot, reads} = fixture("function handler(request) { return request; }" + suffix,
      "async function handler(request, context) { return request; }" + suffix);
    const result = await summarizeSourceChanges(snapshot);
    assert.deepEqual(result.changes, ["Changed declaration of handler in handler.js from sync to async.",
      "Changed declaration of handler in handler.js parameter count from 1 to 2."]);
    assert.deepEqual(reads, ["merge_base:handler.js", "head:handler.js"]);
    assert.match(result.limitations.join(" "), /bodies, return types/i);
  }
});

test("JavaScript body-only changes do not invent signature facts", async () => {
  const {snapshot} = fixture("const handler = request => request;", "const handler = request => null;");
  assert.deepEqual((await summarizeSourceChanges(snapshot)).changes, []);
});

test("JavaScript const callable declarations expose only simple syntactic metadata", async () => {
  const {snapshot} = fixture("const render = (value, extra) => value;", "const render = async value => value;");
  assert.deepEqual((await summarizeSourceChanges(snapshot)).changes, [
    "Changed declaration of render in handler.js from sync to async.",
    "Changed declaration of render in handler.js parameter count from 2 to 1.",
  ]);
  for (const [before, after] of [
    ["function handler(value = 0) {}", "async function handler(value = 0) {}"],
    ["const handler = (...values) => values;", "const handler = async (...values) => values;"],
    ["function handler({value}) {}", "async function handler({value}) {}"],
    ["function* handler(value) {}", "async function* handler(value) {}"],
    ["export default function handler(value) {}", "export default async function handler(value) {}"],
  ]) {
    const result = await summarizeSourceChanges(fixture(before!, after!).snapshot);
    assert.deepEqual(result.changes, []);
    assert.match(result.limitations.join(" "), /unsupported or ambiguous/i);
  }
});

test("JavaScript writes and unsupported syntax cannot manufacture facts", async () => {
  for (const tail of ["handler = replacement;", "({handler} = other);", "eval('handler = replacement');",
    "globalThis.handler = replacement;", "window['handler'] = replacement;", "globalThis['hand' + 'ler'] = replacement;",
    "const root = globalThis; root.handler = replacement;", "Reflect.set(globalThis, 'handler', replacement);"]) {
    const {snapshot} = fixture("function handler(value) {}\n" + tail, "async function handler(value, extra) {}\n" + tail);
    const result = await summarizeSourceChanges(snapshot);
    assert.deepEqual(result.changes, [], tail);
    assert.match(result.limitations.join(" "), /unsupported or ambiguous/i);
  }
  const malformed = fixture("function handler(value) {}", "async function handler( {");
  assert.deepEqual((await summarizeSourceChanges(malformed.snapshot)).changes, []);
  const scriptOnly = fixture("function handler(value) {}\nwith (scope) {}", "async function handler(value) {}\nwith (scope) {}");
  assert.deepEqual((await summarizeSourceChanges(scriptOnly.snapshot)).changes, []);
});

test("generated, minified, private and unsupported JavaScript source is withheld", async () => {
  for (const path of ["handler.min.js", "handler.generated.js", "handler.bundle.js", "src/generated/handler.js", "credentials.js", "handler.d.ts"]) {
    const {snapshot, reads} = fixture("function handler() {}", "async function handler() {}", path);
    const result = await summarizeSourceChanges(snapshot);
    assert.deepEqual(result.changes, [], path);
    assert.deepEqual(reads, [], path);
  }
  for (const marker of ["// @generated fixture", 'const password = "synthetic-private-value";']) {
    const {snapshot} = fixture("function handler() {}", marker + "\nasync function handler() {}");
    const result = await summarizeSourceChanges(snapshot);
    assert.deepEqual(result.changes, []);
    assert.doesNotMatch(JSON.stringify(result), /synthetic-private-value/);
  }
  const encoded = "gh\\u0070_" + "a".repeat(30), decoded = "ghp_" + "a".repeat(30);
  const {snapshot} = fixture("function " + encoded + "() {}", "async function " + encoded + "() {}");
  const result = await summarizeSourceChanges(snapshot);
  assert.deepEqual(result.changes, []);
  assert.ok(!JSON.stringify(result).includes(decoded));
});

test("added, removed, copied and renamed JavaScript files do not acquire same-path facts", async () => {
  for (const change of [{path:"handler.js",status:"added" as const}, {path:"handler.js",status:"deleted" as const},
    {path:"handler.js",status:"modified" as const,previousPath:"old.js"}, {path:"handler.js",status:"modified" as const,copied:true as const},
    {path:"handler.js",status:"type_changed" as const}]) {
    const {snapshot, reads} = fixture("function handler() {}", "async function handler() {}");
    snapshot.changes = [change];
    assert.deepEqual((await summarizeSourceChanges(snapshot)).changes, []);
    assert.deepEqual(reads, []);
  }
});

test("public review uses pinned JavaScript revisions instead of a dirty repair", t => {
  const parent = resolve(tmpdir()), repo = mkdtempSync(join(parent, "perry-js-summary-"));
  t.after(() => {assert.equal(dirname(repo), parent); rmSync(repo, {recursive:true, force:true, maxRetries:3});});
  const env = {PATH:process.env.PATH, SystemRoot:process.env.SystemRoot, TEMP:process.env.TEMP, TMP:process.env.TMP,
    GIT_CONFIG_GLOBAL:"/dev/null", GIT_CONFIG_NOSYSTEM:"1"};
  const git = (...args:string[]) => execFileSync("git", ["-C", repo, ...args], {env, encoding:"utf8", windowsHide:true}).trim();
  git("init", "--template=", "-q"); git("config", "user.name", "Fixture"); git("config", "user.email", "fixture@example.invalid");
  git("config", "core.autocrlf", "false");
  const file = join(repo, "handler.js");
  const commit = () => {git("add", "."); git("commit", "-qm", "record source fixture"); return git("rev-parse", "HEAD");};
  writeFileSync(file, "function handler(request) { return request; }\nmodule.exports = handler;\n");
  const base = commit();
  writeFileSync(file, "async function handler(request, context) { return request; }\nmodule.exports = handler;\n");
  const head = commit();
  writeFileSync(file, "function handler() { return 'dirty-fixture-sentinel'; }\n");
  const entry = fileURLToPath(new URL("../src/index.ts", import.meta.url));
  const result = spawnSync(process.execPath, [entry, "review", "--repo", repo, "--base", base, "--head", head, "--json"],
    {env, encoding:"utf8", windowsHide:true, timeout:60_000, maxBuffer:2 * 1024 * 1024});
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.ok(report.assessment.changes.includes("Changed declaration of handler in handler.js from sync to async."));
  assert.ok(report.assessment.changes.includes("Changed declaration of handler in handler.js parameter count from 1 to 2."));
  assert.doesNotMatch(result.stdout, /dirty-fixture-sentinel/);
});
