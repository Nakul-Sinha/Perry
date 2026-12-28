import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {mkdtempSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";
import {test, type TestContext} from "node:test";
import {collectChangedPeers, readChangedPeers} from "../src/changed-peers.ts";
import type {ContextFile} from "../src/model-review.ts";
import {openSnapshot} from "../src/snapshot.ts";

type Fixture = "clean" | "sensitive" | "oversized" | "binary" | "nonregular" | "budget";

function selected(base:string, head:string): ContextFile[] {
  return [{path:"selected.ts", ref:"merge_base", sha:base, changed:true, text:"export const selected = 'before';\n"},
    {path:"selected.ts", ref:"head", sha:head, changed:true, text:"export const selected = 'after';\n"}];
}

function repository(t:TestContext, fixture:Fixture) {
  const parent = resolve(tmpdir());
  const repo = mkdtempSync(join(parent, "perry-peer-git-"));
  t.after(() => rmSync(repo, {recursive:true, force:true, maxRetries:3}));
  const env = {PATH:process.env.PATH, SystemRoot:process.env.SystemRoot, GIT_CONFIG_GLOBAL:"/dev/null", GIT_CONFIG_NOSYSTEM:"1"};
  const git = (...args:string[]) => execFileSync("git", ["-C", repo, ...args], {env, encoding:"utf8", windowsHide:true}).trim();
  const commit = () => {git("add", "-A"); git("commit", "-qm", "record source fixture"); return git("rev-parse", "HEAD");};
  git("init", "--template=", "-q");
  git("config", "user.name", "Perry Fixture");
  git("config", "user.email", "fixture@example.invalid");
  git("config", "core.autocrlf", "false");
  writeFileSync(join(repo, "selected.ts"), "export const selected = 'before';\n");
  writeFileSync(join(repo, "edited.ts"), fixture === "budget" ? "a".repeat(8192) : "export const before = 120;\n");
  writeFileSync(join(repo, "deleted.ts"), "export const removed = 'obsolete behavior';\n");
  const base = commit();
  writeFileSync(join(repo, "selected.ts"), "export const selected = 'after';\n");
  writeFileSync(join(repo, "edited.ts"), fixture === "budget" ? "b".repeat(8192)
    : fixture === "sensitive" ? 'const password = "synthetic-private-value";\n'
    : fixture === "oversized" ? "z".repeat(12 * 1024 + 1)
    : fixture === "binary" ? Buffer.from([0, 1, 2]) : "export const after = 240;\n");
  rmSync(join(repo, "deleted.ts"));
  if (fixture === "nonregular") {
    git("add", "-A");
    const oid = execFileSync("git", ["-C", repo, "hash-object", "-w", "--stdin"],
      {env, input:"synthetic-target", encoding:"utf8", windowsHide:true}).trim();
    git("update-index", "--add", "--cacheinfo", `120000,${oid},link.ts`);
  } else {
    writeFileSync(join(repo, "added.ts"), fixture === "budget" ? "c".repeat(8192) : "export const added = 'new behavior';\n");
  }
  const head = fixture === "nonregular" ? (git("commit", "-qm", "record source fixture"), git("rev-parse", "HEAD")) : commit();
  writeFileSync(join(repo, "edited.ts"), "// DIRTY_FIXTURE_NOT_PINNED\n");
  return {repo, base, head};
}

test("real Git peer records contain pinned modifications and verified additions and deletions", async t => {
  const {repo, base, head} = repository(t, "clean");
  const snapshot = await openSnapshot(repo, base, head);
  assert.deepEqual(snapshot.changes.map(({path,status}) => [path,status]), [["added.ts", "added"], ["deleted.ts", "deleted"], ["edited.ts", "modified"], ["selected.ts", "modified"]]);
  const context = selected(snapshot.merge_base, head);
  const result = await collectChangedPeers(snapshot, context);
  assert.deepEqual(result.limitations, []);
  assert.ok(result.proof);
  const peers = readChangedPeers(result.proof, snapshot, context);
  assert.deepEqual(peers, [
    {path:"added.ts", status:"added", before:null, after:"export const added = 'new behavior';\n"},
    {path:"deleted.ts", status:"deleted", before:"export const removed = 'obsolete behavior';\n", after:null},
    {path:"edited.ts", status:"modified", before:"export const before = 120;\n", after:"export const after = 240;\n"},
  ]);
  assert.doesNotMatch(JSON.stringify(peers), /DIRTY_FIXTURE_NOT_PINNED/);
  assert.deepEqual(await snapshot.read("merge_base", "added.ts"), {kind:"missing"});
  assert.deepEqual(await snapshot.read("head", "deleted.ts"), {kind:"missing"});
  assert.equal(readChangedPeers(result.proof, snapshot, [...context]), undefined);
  const forged = selected(snapshot.merge_base, head);
  forged[1]!.text = "// DIRTY_FIXTURE_NOT_PINNED\n";
  assert.equal((await collectChangedPeers(snapshot, forged)).proof, undefined);
  assert.equal((await collectChangedPeers(snapshot, [context[1]!])).proof, undefined);
});

test("a committed small npm lockfile is pinned and never taken from the dirty worktree", async t => {
  const {repo, base} = repository(t, "clean");
  const env = {PATH:process.env.PATH, SystemRoot:process.env.SystemRoot, GIT_CONFIG_GLOBAL:"/dev/null", GIT_CONFIG_NOSYSTEM:"1"};
  const git = (...args:string[]) => execFileSync("git", ["-C",repo,...args], {env,encoding:"utf8",windowsHide:true}).trim();
  const text = '{"lockfileVersion":3,"packages":{"node_modules/example":{"version":"1.0.0","resolved":"https://registry.npmjs.org/example/-/example-1.0.0.tgz"}}}';
  writeFileSync(join(repo,"package-lock.json"),text);
  git("add","package-lock.json"); git("commit","-qm","record lockfile"); const head=git("rev-parse","HEAD");
  writeFileSync(join(repo,"package-lock.json"),'DIRTY_FIXTURE_NOT_PINNED');
  const snapshot=await openSnapshot(repo,base,head), context=selected(snapshot.merge_base,head);
  const result=await collectChangedPeers(snapshot,context);
  assert.ok(result.proof);
  assert.deepEqual(readChangedPeers(result.proof,snapshot,context)?.find(peer=>peer.path === "package-lock.json"),
    {path:"package-lock.json",status:"added",before:null,after:text});
  assert.doesNotMatch(JSON.stringify(readChangedPeers(result.proof,snapshot,context)),/DIRTY_FIXTURE_NOT_PINNED/);
});

for (const fixture of ["sensitive", "oversized", "binary", "nonregular", "budget"] as const) {
  test(`real Git ${fixture} peer source fails closed without disclosing contents`, async t => {
    const {repo, base, head} = repository(t, fixture);
    const snapshot = await openSnapshot(repo, base, head);
    const result = await collectChangedPeers(snapshot, selected(snapshot.merge_base, head));
    assert.equal(result.proof, undefined);
    assert.equal(result.limitations.length, 1);
    assert.doesNotMatch(JSON.stringify(result), /synthetic-private-value|synthetic-target|DIRTY_FIXTURE_NOT_PINNED/);
  });
}

test("canceled real Git peer acquisition cannot produce a proof", async t => {
  const {repo, base, head} = repository(t, "clean");
  const snapshot = await openSnapshot(repo, base, head);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(collectChangedPeers(snapshot, selected(snapshot.merge_base, head), controller.signal), {name:"AbortError"});
});
