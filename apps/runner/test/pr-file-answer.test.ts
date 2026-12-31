import assert from "node:assert/strict";
import {execFileSync, spawnSync} from "node:child_process";
import {mkdtempSync, mkdirSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {dirname, join} from "node:path";
import test from "node:test";
import {fileURLToPath} from "node:url";
import {answerQuestion} from "../src/answer.ts";
import type {Snapshot} from "../src/contracts.ts";

const base = "1".repeat(40), mergeBase = "3".repeat(40), head = "2".repeat(40);
function fixture(changes:Snapshot["changes"]): Snapshot {
  return {base, merge_base:mergeBase, head, changes,
    read:async () => {throw new Error("Inventory questions must not read source");},
    listPaths:async () => {throw new Error("Inventory questions must not list the working tree");}};
}
const noModel = () => {throw new Error("Inventory questions must not invoke a model");};

test("explicit PR inventory and count use pinned changed entries without source or model calls", async () => {
  const snapshot = fixture([
    {path:"changed.py",status:"modified"}, {path:"added.py",status:"added"},
    {path:"removed.py",status:"deleted"}, {path:"old.py",status:"deleted"},
    {path:"new.py",status:"added",previousPath:"old.py"},
    {path:"copy.py",status:"added",previousPath:"original.py",copied:true},
    {path:"link.py",status:"type_changed"},
  ]);
  const answer = await answerQuestion(snapshot, "Which files changed in this PR?", "fixture", noModel);
  for (const value of ["changed.py", "added.py", "removed.py", "old.py", "new.py", "copy.py", "original.py", "link.py", head, mergeBase]) {
    assert.ok(answer.includes(value), value);
  }
  for (const status of [/modified/i, /added/i, /deleted/i, /renam/i, /copied/i, /type\s*changed/i]) assert.match(answer, status);
  assert.match(answer, /\b7\b/);
  assert.match(answer, /(?:entries|paths)/i);
  const count = await answerQuestion(snapshot, "How many files changed in this PR?", "fixture", noModel);
  assert.match(count, /\b7\b/);
  assert.match(count, /(?:entries|paths)/i);
  assert.ok(count.includes(head));
  assert.ok(count.includes(mergeBase));
});

test("an empty pinned inventory reports zero without asking the model", async () => {
  const answer = await answerQuestion(fixture([]), "How many files changed in this PR?", "fixture", noModel);
  assert.match(answer, /\b0\b/);
  assert.ok(answer.includes(head));
  assert.ok(answer.includes(mergeBase));
});

test("explicit status questions classify pinned entries without confusing renames and copies", async () => {
  const snapshot = fixture([{path:"added.py",status:"added"}, {path:"copied.py",status:"added",previousPath:"original.py",copied:true},
    {path:"old.py",status:"deleted"}, {path:"new.py",status:"added",previousPath:"old.py"},
    {path:"removed.py",status:"deleted"}, {path:"changed.py",status:"modified"}, {path:"link.py",status:"type_changed"}]);
  for (const [status, wanted, absent, count] of [
    ["added", ["added.py", "copied.py"], ["new.py", "old.py", "removed.py", "changed.py"], 2],
    ["deleted", ["removed.py"], ["new.py", "old.py", "added.py", "changed.py"], 1],
    ["modified", ["changed.py"], ["new.py", "old.py", "removed.py", "added.py"], 1],
  ] as const) {
    const result = await answerQuestion(snapshot, `Which files were ${status} in this PR?`, "fixture", noModel);
    for (const path of wanted) assert.ok(result.includes(path), path);
    for (const path of absent) assert.ok(!result.includes(path), path);
    assert.match(result, new RegExp(`: ${count}\\.`));
    assert.match(result, /Renames and type changes are excluded/);
    const counted = await answerQuestion(snapshot, `How many files were ${status} in this PR?`, "fixture", noModel);
    assert.match(counted, new RegExp(`: ${count}\\.`));
    for (const path of wanted) assert.ok(!counted.includes(path));
  }
});

test("filtered inventory retains private-path and malformed-inventory protections", async () => {
  const privatePath = "secret-credentials.py";
  const answer = await answerQuestion(fixture([{path:"visible.py",status:"added"},{path:privatePath,status:"added"}]),
    "Which files were added in this PR?", "fixture", noModel);
  assert.match(answer, /visible\.py/);
  assert.ok(!answer.includes(privatePath));
  assert.match(answer, /1 path entries withheld/);
  const invalid = await answerQuestion(fixture([{path:"valid.py",status:"added"},{path:"../escape.py",status:"modified"}]),
    "Which files were added in this PR?", "fixture", noModel);
  assert.match(invalid, /could not be verified/);
  const copiedRename = await answerQuestion(fixture([{path:"old.py",status:"deleted"},
    {path:"new.py",status:"added",previousPath:"old.py"}, {path:"copy.py",status:"added",previousPath:"old.py",copied:true}]),
    "Which files were added in this PR?", "fixture", noModel);
  assert.ok(copiedRename.includes("copy.py"));
  assert.ok(!copiedRename.includes("new.py"));
});

test("sensitive destination and origin paths are withheld without leaking names", async () => {
  const secret = "ghp_" + "A".repeat(32);
  const snapshot = fixture([{path:"visible.py",status:"modified"}, {path:`${secret}.py`,status:"added"},
    {path:"new.py",status:"added",previousPath:`${secret}-old.py`,copied:true}]);
  const answer = await answerQuestion(snapshot, "List the changed files in this PR", "fixture", noModel);
  assert.ok(answer.includes("visible.py"));
  assert.doesNotMatch(answer, new RegExp(secret));
  assert.ok(!answer.includes("new.py"));
  assert.match(answer, /(?:withheld|omitted|hidden)/i);
  assert.match(answer, /\b2\b/);
});

test("inventory names are bounded and extra entries are disclosed only as a count", async () => {
  const snapshot = fixture(Array.from({length:35}, (_, i) => ({path:`entry-${String(i).padStart(2,"0")}.py`,status:"modified" as const})));
  const answer = await answerQuestion(snapshot, "Which files changed in this PR?", "fixture", noModel);
  assert.match(answer, /\b35\b/);
  assert.match(answer, /(?:omitted|truncated|additional|withheld)/i);
  assert.match(answer, /\b15\b/);
  const emitted = Array.from({length:35}, (_, i) => `entry-${String(i).padStart(2,"0")}.py`).filter(path => answer.includes(path));
  assert.equal(emitted.length, 20);
  assert.ok(Buffer.byteLength(answer) <= 6000);
});

test("the byte budget omits whole long paths without exposing partial names", async () => {
  const paths = Array.from({length:5}, (_, i) => `part-${i}/` + "a".repeat(1400) + `${i}.py`);
  const answer = await answerQuestion(fixture(paths.map(path => ({path,status:"modified" as const}))),
    "Which files changed in this PR?", "fixture", noModel);
  const shown = paths.filter(path => answer.includes(path));
  assert.ok(shown.length > 0 && shown.length < paths.length);
  assert.match(answer, /(?:omitted|truncated|additional|withheld)/i);
  assert.ok(Buffer.byteLength(answer) <= 6000);
  for (const [i,path] of paths.entries()) if (!answer.includes(path)) assert.ok(!answer.includes(`part-${i}/`));
});

test("changed path markup, mentions and backticks remain literal", async () => {
  const path = "src/@billing-[click](https)/back`tick.py";
  const answer = await answerQuestion(fixture([{path,status:"modified"}]), "Which files changed in this PR?", "fixture", noModel);
  assert.ok(answer.includes(path));
  assert.match(answer, /``[^\n]*@billing-\[click\]\(https\)[^\n]*back`tick\.py[^\n]*``/);
});

test("invalid or duplicate inventories fail closed instead of inventing an answer", async () => {
  const cases:Snapshot["changes"][] = [
    [{path:"a.py",status:"modified"},{path:"a.py",status:"added"}],
    [{path:"../escape.py",status:"modified"}],
    [{path:"a.py",status:"added",previousPath:"../escape.py"}],
    [{path:".git/config",status:"modified"}],
    [{path:"a.py",status:"modified",previousPath:"old.py"}],
    [{path:"a.py",status:"added",previousPath:"old.py"}],
    [{path:"old.py",status:"deleted"},{path:"new.py",status:"added",previousPath:"old.py"},{path:"other.py",status:"added",previousPath:"old.py"}],
    [{path:"a.py",status:"added",copied:true}],
  ];
  for (const changes of cases) {
    const answer = await answerQuestion(fixture(changes), "Which files changed in this PR?", "fixture", noModel);
    assert.doesNotMatch(answer, /\.\.\/escape\.py/);
    assert.match(answer, /(?:unavailable|unable|could not|cannot|not establish)/i);
  }
});

test("cancelled inventory requests throw before source or model access", async () => {
  const canceled = new AbortController(); canceled.abort();
  await assert.rejects(answerQuestion(fixture([{path:"a.py",status:"modified"}]), "Which files changed in this PR?", "fixture", noModel, undefined, canceled.signal), {name:"AbortError"});
});

test("semantic, status-filtered and commit requests use normal source Q&A", async () => {
  for (const question of ["Which modified files mention subtotal?", "How does subtotal work?", "How many files changed in this commit?"]) {
    const snapshot:Snapshot = {base, merge_base:mergeBase, head, changes:[{path:"invoice.py",status:"modified"}],
      listPaths:async () => ["invoice.py"], read:async () => ({kind:"text",text:"def subtotal(): return 42 # changed commit\n"})};
    let invoked = 0;
    const answer = await answerQuestion(snapshot, question, "fixture", () => async (_role, payload) => {
      invoked++;
      const request = JSON.parse(payload);
      assert.ok(request.excerpts.some((item:{path:string}) => item.path === "invoice.py"));
      return JSON.stringify({answer:"The subtotal returns 42.",citations:[0]});
    });
    assert.equal(invoked, 1, question);
    assert.match(answer, /subtotal returns 42/i);
  }
});

test("public CLI reports the pinned Git change inventory rather than the dirty tree", t => {
  const repo = mkdtempSync(join(tmpdir(), "perry-pr-files-"));
  t.after(() => rmSync(repo, {recursive:true,force:true,maxRetries:3}));
  const env = {PATH:process.env.PATH, SystemRoot:process.env.SystemRoot, TEMP:process.env.TEMP, TMP:process.env.TMP,
    GIT_CONFIG_GLOBAL:"/dev/null", GIT_CONFIG_NOSYSTEM:"1"};
  const git = (...args:string[]) => execFileSync("git", ["-C",repo,...args], {env,encoding:"utf8",windowsHide:true}).trim();
  const put = (path:string, value:string) => {mkdirSync(dirname(join(repo,path)), {recursive:true}); writeFileSync(join(repo,path),value);};
  git("init","--template=","-q"); git("config","user.name","Fixture"); git("config","user.email","fixture@example.invalid");
  git("config","core.autocrlf","false");
  put("old.py", Array.from({length:20}, (_, i) => `old_line_${i} = ${i}\n`).join(""));
  put("modified.py", "value = 1\n"); put("deleted.py", "removed = True\n");
  put("original.py", "def copied(): return 12345\n");
  git("add","."); git("commit","-qm","record baseline"); const before = git("rev-parse","HEAD");
  git("mv","old.py","new.py"); git("rm","deleted.py");
  put("modified.py", "value = 2\n"); put("added.py", "added = True\n"); put("copy.py", "def copied(): return 12345\n");
  git("add","."); git("commit","-qm","record changes"); const after = git("rev-parse","HEAD");
  put("dirty.py", "not part of either commit\n");
  const entry = fileURLToPath(new URL("../src/index.ts",import.meta.url));
  const run = spawnSync(process.execPath,[entry,"ask","--repo",repo,"--base",before,"--head",after,"--question","Which files changed in this PR?","--json"],
    {env,encoding:"utf8",windowsHide:true,timeout:60000});
  assert.equal(run.status, 0, run.stderr);
  const {answer} = JSON.parse(run.stdout);
  for (const value of ["old.py","new.py","modified.py","deleted.py","added.py","copy.py",before,after]) assert.ok(answer.includes(value), value);
  assert.doesNotMatch(answer, /dirty\.py/);
  assert.match(answer, /renam/i);
  assert.match(answer, /copied/i);
  const filtered = spawnSync(process.execPath,[entry,"ask","--repo",repo,"--base",before,"--head",after,"--question","Which files were deleted in this PR?","--json"],
    {env,encoding:"utf8",windowsHide:true,timeout:60000});
  assert.equal(filtered.status, 0, filtered.stderr);
  const deleted = JSON.parse(filtered.stdout).answer as string;
  assert.ok(deleted.includes("deleted.py"));
  for (const path of ["old.py","new.py","modified.py","added.py","copy.py","dirty.py"]) assert.ok(!deleted.includes(path), path);
});
