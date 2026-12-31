import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {createHash} from "node:crypto";
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {dirname, join, resolve} from "node:path";
import {test, type TestContext} from "node:test";
import {openSnapshot} from "../src/snapshot.ts";
import {collectTypeScriptSources} from "../src/typescript-source-collection.ts";

const testPath = "test/cart.test.mts", sourcePath = "src/cart.mts";
function fixture(t:TestContext) {
  const parent = resolve(tmpdir()), repo = mkdtempSync(join(parent, "perry-ts-collection-"));
  t.after(() => {assert.equal(dirname(repo), parent); rmSync(repo, {recursive:true, force:true, maxRetries:3});});
  const env = {PATH:process.env.PATH, SystemRoot:process.env.SystemRoot, TEMP:process.env.TEMP, TMP:process.env.TMP,
    GIT_CONFIG_GLOBAL:"/dev/null", GIT_CONFIG_NOSYSTEM:"1"};
  const git = (...args:string[]) => execFileSync("git", ["-C", repo, ...args], {env, encoding:"utf8", windowsHide:true}).trim();
  git("init", "--template=", "-q"); git("config", "user.name", "Perry Fixture");
  git("config", "user.email", "fixture@example.invalid"); git("config", "core.autocrlf", "false");
  const put = (path:string, contents:string | Buffer) => {mkdirSync(dirname(join(repo,path)), {recursive:true}); writeFileSync(join(repo,path), contents);};
  const commit = () => {git("add", "."); git("commit", "-qm", "record source fixture"); return git("rev-parse", "HEAD");};
  return {repo, git, put, commit};
}
const digest = (source:string) => createHash("sha256").update(source, "utf8").digest("hex");

test("reads exact selected bytes from merge base and head despite dirty files and replacement commits", async t => {
  const f = fixture(t), before = "\uFEFF// café\r\nexport const n:number = 1;\r\n", after = "export const n:number = 2;\n";
  f.put(testPath, ""); f.put(sourcePath, before); const mergeBase = f.commit();
  f.put(sourcePath, "export const n = 8;\n"); const base = f.commit();
  f.git("checkout", "--detach", "-q", mergeBase); f.put(sourcePath, after); const head = f.commit();
  f.put(sourcePath, "export const n = 4;\n"); const replacement = f.commit();
  f.put(sourcePath, "export const n = 9;\n"); f.git("replace", head, replacement);
  const snapshot = await openSnapshot(f.repo, base, head);
  const result = await collectTypeScriptSources(snapshot, testPath, [sourcePath]);
  assert.equal(result.ok, true); if (!result.ok) return;
  assert.deepEqual(result.revisions.map(r => [r.ref, r.sha, r.status]), [["merge_base", mergeBase, "available"], ["head", head, "available"]]);
  for (const [index, source] of [before, after].entries()) {
    const revision = result.revisions[index]!;
    assert.equal(revision.status, "available"); if (revision.status !== "available") continue;
    assert.deepEqual(revision.files, [{path:sourcePath, source}, {path:testPath, source:""}]);
    assert.deepEqual(revision.inputs, [{path:sourcePath, sha256:digest(source), bytes:Buffer.byteLength(source)},
      {path:testPath, sha256:digest(""), bytes:0}]);
  }
});

test("missing and invalid UTF-8 inputs leave only their revision unavailable", async t => {
  const f = fixture(t); f.put(testPath, ""); f.put(sourcePath, "export const n = 1;\n"); const base = f.commit();
  f.put(sourcePath, Buffer.from([0xff, 0xfe])); const invalid = f.commit();
  const unreadable = await collectTypeScriptSources(await openSnapshot(f.repo, base, invalid), testPath, [sourcePath]);
  assert.equal(unreadable.ok, true); if (!unreadable.ok) return;
  assert.deepEqual(unreadable.revisions.map(r => r.status), ["available", "unavailable"]);
  assert.deepEqual(unreadable.revisions[1], {ref:"head", sha:invalid, status:"unavailable", files:null, inputs:null});
  f.git("rm", "-q", sourcePath); const missing = f.commit();
  const absent = await collectTypeScriptSources(await openSnapshot(f.repo, base, missing), testPath, [sourcePath]);
  assert.equal(absent.ok, true); if (absent.ok) assert.deepEqual(absent.revisions.map(r => r.status), ["available", "unavailable"]);
});

test("rejects private, duplicated, malformed and accessor selections without reading source", async t => {
  const f = fixture(t); f.put(testPath, ""); const base = f.commit(); const snapshot = await openSnapshot(f.repo, base, base);
  let called = false;
  const paths = [sourcePath]; Object.defineProperty(paths, "0", {enumerable:true, get() {called = true; return sourcePath;}});
  for (const [entry, selected] of [[testPath, paths], [testPath, [testPath]], ["secret.test.mts", []],
    [testPath, ["../src/cart.mts"]], [testPath, Array(8).fill(sourcePath)]] as const) {
    assert.deepEqual(await collectTypeScriptSources(snapshot, entry, selected), {ok:false});
  }
  assert.equal(called, false);
});

test("fails closed on revision changes and cancellation", async t => {
  const f = fixture(t); f.put(testPath, ""); const base = f.commit(); const snapshot = await openSnapshot(f.repo, base, base);
  const read = snapshot.read;
  snapshot.read = async (...args) => {const blob = await read(...args); snapshot.head = "0".repeat(40); return blob;};
  assert.deepEqual(await collectTypeScriptSources(snapshot, testPath, []), {ok:false});
  const controller = new AbortController(); controller.abort();
  await assert.rejects(collectTypeScriptSources(snapshot, testPath, [], controller.signal), {name:"AbortError"});
});

test("symlink and oversized blobs cannot yield partial source or manifests", async t => {
  const f = fixture(t); f.put(testPath, ""); f.put(sourcePath, "export const n = 1;\n"); const base = f.commit();
  f.put(sourcePath, "a".repeat(128 * 1024 + 1)); const oversized = f.commit();
  const tooLarge = await collectTypeScriptSources(await openSnapshot(f.repo, base, oversized), testPath, [sourcePath]);
  assert.equal(tooLarge.ok, true); if (tooLarge.ok) assert.deepEqual(tooLarge.revisions.map(r => r.status), ["available", "unavailable"]);
  const oid = f.git("hash-object", "-w", "src/cart.mts");
  f.git("update-index", "--cacheinfo", `120000,${oid},${sourcePath}`);
  f.git("commit", "-qm", "record symlink fixture"); const symlink = f.git("rev-parse", "HEAD");
  const link = await collectTypeScriptSources(await openSnapshot(f.repo, base, symlink), testPath, [sourcePath]);
  assert.equal(link.ok, true); if (link.ok) assert.deepEqual(link.revisions.map(r => r.status), ["available", "unavailable"]);
});

test("cancellation during a snapshot read rejects after the read settles", async t => {
  const f = fixture(t); f.put(testPath, ""); const base = f.commit();
  const snapshot = await openSnapshot(f.repo, base, base);
  let started!:() => void, release!:() => void;
  const reading = new Promise<void>(resolve => {started = resolve;});
  const gate = new Promise<void>(resolve => {release = resolve;});
  const read = snapshot.read;
  snapshot.read = async (...args) => {started(); await gate; return read(...args);};
  const controller = new AbortController();
  const pending = collectTypeScriptSources(snapshot, testPath, [], controller.signal);
  await reading; controller.abort(); release();
  await assert.rejects(pending, {name:"AbortError"});
});
