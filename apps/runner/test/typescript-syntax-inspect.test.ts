import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {mkdtempSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";
import type {BlobRead, Revision, Snapshot} from "../src/contracts.ts";
import {openSnapshot} from "../src/snapshot.ts";
import {inspectTypeScriptSyntax} from "../src/typescript-syntax-inspect.ts";

const base = "1".repeat(40), head = "2".repeat(40);
const good = "export const price: number = 1;\n";
const bad = "export const price: number = ;\n";
type Files = Record<string, BlobRead>;
const text = (value:string):BlobRead => ({kind:"text", text:value});
function fixture(changes:Snapshot["changes"], before:Files, after:Files) {
  const reads:string[] = [];
  const snapshot:Snapshot = {base, head, merge_base:base, changes,
    read:async (ref:Revision, path:string) => {reads.push(ref + ":" + path); return (ref === "head" ? after : before)[path] ?? {kind:"missing"};}};
  return {snapshot, reads};
}
const reasons = (value:Awaited<ReturnType<typeof inspectTypeScriptSyntax>>) => value.coverage.map(item => item.reason).join(" ");
const noObservation = (value:Awaited<ReturnType<typeof inspectTypeScriptSyntax>>) => assert.doesNotMatch(reasons(value), /reported\s+TS\d+\s+at\s+line/i);
function noFindings(value:Awaited<ReturnType<typeof inspectTypeScriptSyntax>>) {
  assert.equal(Object.hasOwn(value, "findings"), false);
  assert.ok(Array.isArray(value.coverage));
  assert.ok(Array.isArray(value.limitations));
}

test("introduced pinned TS parser rejection is a provisional path and line observation", async () => {
  const {snapshot} = fixture([{path:"price.ts",status:"modified"}], {"price.ts":text(good)}, {"price.ts":text(bad)});
  const result = await inspectTypeScriptSyntax(snapshot);
  noFindings(result);
  assert.equal(result.coverage.length, 1);
  assert.equal(result.coverage[0]!.path, "price.ts");
  assert.match(reasons(result), /(?:6\.0\.3|typescript.?6)/i);
  assert.match(reasons(result), /1109/);
  assert.match(reasons(result), /(?:line\s*1|:1\b)/i);
  assert.doesNotMatch(JSON.stringify(result), /export const price|build (?:is |will )?fail/i);
});

test("clean head and pre-existing parser errors do not become introduced observations", async () => {
  for (const [before, after] of [[good, good], [bad, bad], [bad, good], [bad, "export const value = ;\n"]]) {
    const {snapshot} = fixture([{path:"price.ts",status:"modified"}], {"price.ts":text(before!)}, {"price.ts":text(after!)});
    const result = await inspectTypeScriptSyntax(snapshot);
    noFindings(result);
    noObservation(result);
  }
});

test("new TS source needs real merge-base absence before reporting a rejection", async () => {
  for (const [before, expected] of [[{kind:"missing"}, 1], [text(good), 0], [{kind:"unavailable",reason:"private-baseline"}, 0]] as const) {
    const {snapshot} = fixture([{path:"new.ts",status:"added"}], {"new.ts":before}, {"new.ts":text(bad)});
    const result = await inspectTypeScriptSyntax(snapshot);
    noFindings(result);
    if (expected) {assert.equal(result.coverage.length, 1); assert.match(reasons(result), /1109/);}
    else noObservation(result);
    assert.doesNotMatch(JSON.stringify(result), /private-baseline|export const price/);
  }
});

test("renamed, copied, deleted, type-changed, duplicate and unsupported paths cannot gain an observation", async () => {
  const cases:Snapshot["changes"][] = [
    [{path:"new.ts",status:"added",previousPath:"old.ts"}],
    [{path:"new.ts",status:"added",previousPath:"old.ts",copied:true}],
    [{path:"old.ts",status:"deleted"}], [{path:"old.ts",status:"type_changed"}],
    [{path:"old.ts",status:"modified"},{path:"old.ts",status:"modified"}],
    [{path:"types.d.ts",status:"modified"}], [{path:"module.mts",status:"modified"}],
  ];
  for (const changes of cases) {
    const {snapshot} = fixture(changes, {"old.ts":text(good),"new.ts":text(good)}, {"old.ts":text(bad),"new.ts":text(bad)});
    const result = await inspectTypeScriptSyntax(snapshot);
    noFindings(result);
    noObservation(result);
  }
});

test("unavailable, sensitive and oversized source is withheld without raw diagnostics", async () => {
  for (const after of [{kind:"unavailable",reason:"private-reader-error"},
    text('const password = "synthetic-private-value";\n' + bad), text("x".repeat(64 * 1024 + 1))] as BlobRead[]) {
    const {snapshot, reads} = fixture([{path:"price.ts",status:"modified"}], {"price.ts":text(good)}, {"price.ts":after});
    const result = await inspectTypeScriptSyntax(snapshot);
    noFindings(result);
    noObservation(result);
    assert.ok(reads.includes("head:price.ts"));
    assert.doesNotMatch(JSON.stringify(result), /private-reader-error|synthetic-private-value|export const price/);
  }
});

test("TSX, UTF-16 and EOF map only to actual pinned source lines", async () => {
  const old = "export const View = () => <div />;\n";
  const after = "const emoji = '😀';\r\nexport const View = () => <div>\r\n";
  const {snapshot} = fixture([{path:"view.tsx",status:"modified"}], {"view.tsx":text(old)}, {"view.tsx":text(after)});
  const result = await inspectTypeScriptSyntax(snapshot);
  noFindings(result);
  assert.equal(result.coverage.length, 1);
  assert.match(reasons(result), /(?:line\s*2|:2\b)/i);
  assert.doesNotMatch(JSON.stringify(result), /emoji|<div>/);
  for (const value of ["export const price = 1;\rconst bad = ;", "export const value = 1;\u2028const bad = ;"]) {
    const f = fixture([{path:"weird.ts",status:"modified"}], {"weird.ts":text(good)}, {"weird.ts":text(value)});
    noObservation(await inspectTypeScriptSyntax(f.snapshot));
  }
});

test("a canceled inspection does not return a partial parser result", async () => {
  const f = fixture([{path:"price.ts",status:"modified"}], {"price.ts":text(good)}, {"price.ts":text(bad)});
  const canceled = new AbortController();
  canceled.abort();
  await assert.rejects(inspectTypeScriptSyntax(f.snapshot, canceled.signal), {name:"AbortError"});
  const stopped = new AbortController();
  const original = f.snapshot.read;
  f.snapshot.read = async (ref, path) => {const blob = await original(ref, path); stopped.abort(); return blob;};
  await assert.rejects(inspectTypeScriptSyntax(f.snapshot, stopped.signal), {name:"AbortError"});
});

test("changed-inventory limit omits later source without reading it", async () => {
  const changes:Snapshot["changes"] = [...Array.from({length:24}, (_, i) => ({path:`doc${i}.md`,status:"modified" as const})),
    {path:"later.ts",status:"modified"}];
  const f = fixture(changes, {"later.ts":text(good)}, {"later.ts":text(bad)});
  const result = await inspectTypeScriptSyntax(f.snapshot);
  noObservation(result);
  assert.ok(result.coverage.some(item => item.path === "later.ts"));
  assert.deepEqual(f.reads, []);
  assert.ok(result.limitations.length > 0);
});

test("real Git inspection uses pinned commits, not dirty worktree repairs", async t => {
  const repo = mkdtempSync(join(tmpdir(), "perry-ts-syntax-git-"));
  t.after(() => rmSync(repo, {recursive:true, force:true, maxRetries:3}));
  const env = {PATH:process.env.PATH, SystemRoot:process.env.SystemRoot, GIT_CONFIG_GLOBAL:"/dev/null", GIT_CONFIG_NOSYSTEM:"1"};
  const git = (...args:string[]) => execFileSync("git", ["-C", repo, ...args], {env, encoding:"utf8", windowsHide:true}).trim();
  git("init", "--template=", "-q");
  git("config", "user.name", "Fixture"); git("config", "user.email", "fixture@example.invalid");
  git("config", "core.autocrlf", "false");
  writeFileSync(join(repo, "price.ts"), good);
  git("add", "."); git("commit", "-qm", "record baseline"); const before = git("rev-parse", "HEAD");
  writeFileSync(join(repo, "price.ts"), bad);
  git("add", "."); git("commit", "-qm", "record update"); const after = git("rev-parse", "HEAD");
  writeFileSync(join(repo, "price.ts"), good);
  const snapshot = await openSnapshot(repo, before, after);
  const result = await inspectTypeScriptSyntax(snapshot);
  assert.equal(result.coverage.length, 1);
  assert.equal(result.coverage[0]!.path, "price.ts");
  assert.match(reasons(result), /1109/);
});
