import assert from "node:assert/strict";
import test from "node:test";
import {execFileSync} from "node:child_process";
import {mkdtempSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import type {Snapshot} from "../src/contracts.ts";
import {answerQuestion} from "../src/answer.ts";
import {openSnapshot} from "../src/snapshot.ts";

const base="1".repeat(40), merge="2".repeat(40), head="3".repeat(40);
function fixture(before="const tax = 0.05;\n", after="const tax = 0.5;\n") {
  const reads:string[] = [];
  let historyCalls = 0;
  const snapshot:Snapshot = {base, merge_base:merge, head, changes:[{path:"src/tax.py", status:"modified"}],
    read:async (ref,path) => {reads.push(ref+":"+path); return {kind:"text",text:ref === "head" ? after : before};},
    listPaths:async () => ["src/tax.py"], history:async () => {historyCalls++; return {anchor:merge, changes:[], limitations:[]};}};
  return {snapshot, reads, historyCalls:() => historyCalls};
}
const question="What changed in this PR in src/tax.py?";

test("PR comparison binds paired excerpts to merge base and head", async () => {
  const f=fixture();
  const answer=await answerQuestion(f.snapshot,question,"fixture",()=>async (_role,payload)=>{
    const data=JSON.parse(payload);
    assert.equal(data.comparison,true);
    assert.deepEqual(data.excerpts.map((item:{ref:string; sha:string})=>[item.ref,item.sha]),[["merge_base",merge],["head",head]]);
    assert.equal(data.history,undefined);
    return JSON.stringify({answer:"The tax value changed from 0.05 to 0.5.",citations:[0,1]});
  });
  assert.match(answer,/tax value changed/);
  assert.ok(answer.includes(merge) && answer.includes(head));
  assert.deepEqual(f.reads,["merge_base:src/tax.py","head:src/tax.py"]);
  assert.equal(f.historyCalls(),0);
});

test("one-sided, foreign or sensitive model responses abstain", async () => {
  for (const response of [{answer:"unverified",citations:[0]},{answer:"unverified",citations:[1]},
    {answer:"unverified",citations:[0,1,2]}, {answer:'password="private-value"',citations:[0,1]},
    {answer:"unverified",citations:[0,1],historyCitations:[0]}]) {
    const answer=await answerQuestion(fixture().snapshot,question,"fixture",()=>async ()=>JSON.stringify(response));
    assert.match(answer,/could not be established/);
    assert.doesNotMatch(answer,/unverified|private-value/);
  }
});

test("a bounded contiguous block retains exact paired lines and ranges", async () => {
  const f=fixture("unchanged\n  first = 1\n    second = 2\nlast\n", "unchanged\n  first = 3\n    second = 4\nlast\n");
  const answer=await answerQuestion(f.snapshot,question,"fixture",()=>async (_role,payload)=>{
    const data=JSON.parse(payload);
    assert.deepEqual(data.excerpts.map((item:{line:number; endLine:number; text:string})=>[item.line,item.endLine,item.text]),
      [[2,3,"  first = 1\n    second = 2"],[2,3,"  first = 3\n    second = 4"]]);
    return JSON.stringify({answer:"Both assignments changed.",citations:[0,1]});
  });
  assert.match(answer,/src\/tax\.py:2-3/g);
  assert.ok(answer.includes(merge) && answer.includes(head));
  assert.match(answer,/Both assignments changed/);
  assert.match(answer,/` 2:   first = 1 `\n  - ` 3:     second = 2 `/);
  assert.match(answer,/` 2:   first = 3 `\n  - ` 3:     second = 4 `/);
});

test("block comparisons reject disjoint, inserted, reordered, private and excessive changes", async () => {
  const cases:[string,string][] = [
    ["a=1\nkeep\nb=2\n", "a=3\nkeep\nb=4\n"],
    ["a=1\n", "a=3\ninserted\n"],
    ["a=1\nb=2\n", "b=2\nc=3\n"],
    ["a=1\nb=2\n", "b=2 \na=1 \n"],
    ["password=\"private-value\"\na=1\nb=2\n", "password=\"private-value\"\na=3\nb=4\n"],
    [Array.from({length:9},(_,i)=>`a${i}=1`).join("\n"), Array.from({length:9},(_,i)=>`a${i}=2`).join("\n")],
    ["a=1\n\nb=2\n", "a=3\nchanged\nb=4\n"],
  ];
  for (const [before,after] of cases) {
    let invoked=false;
    const answer=await answerQuestion(fixture(before,after).snapshot,question,"fixture",()=>{invoked=true; throw new Error();});
    assert.equal(invoked,false);
    assert.match(answer,/could not be established/);
    assert.doesNotMatch(answer,/private-value/);
  }
});

test("common PR-scope file comparisons use both revisions and intent questions abstain", async () => {
  for (const ask of ["What changed in src/tax.py?", "What is new in src/tax.py?", "How was src/tax.py modified?"]) {
    const f=fixture();
    const answer=await answerQuestion(f.snapshot,ask,"fixture",()=>async (_role,payload)=>{
      assert.equal(JSON.parse(payload).comparison,true);
      return JSON.stringify({answer:"The tax value changed.",citations:[0,1]});
    });
    assert.match(answer,/tax value changed/);
    assert.deepEqual(f.reads,["merge_base:src/tax.py","head:src/tax.py"]);
    assert.equal(f.historyCalls(),0);
  }
  for (const ask of ["Why did this PR change src/tax.py?", "What is the impact of the change in src/tax.py?"]) {
    const f=fixture();
    const answer=await answerQuestion(f.snapshot,ask,"fixture",()=>{throw new Error("unexpected provider");});
    assert.match(answer,/could not be established/);
    assert.deepEqual(f.reads,[]);
  }
  for (const filename of ["security.py", "safe.py", "and.py"]) {
    const f=fixture();
    f.snapshot.changes[0]!.path="src/"+filename;
    const answer=await answerQuestion(f.snapshot,"What changed in src/"+filename+"?");
    assert.match(answer,/Pinned source/);
    assert.deepEqual(f.reads,["merge_base:src/"+filename,"head:src/"+filename]);
  }
  const normal=fixture();
  await answerQuestion(normal.snapshot,"How does src/tax.py work?");
  assert.ok(normal.reads.includes("head:src/tax.py"));
  assert.ok(!normal.reads.includes("merge_base:src/tax.py"));
});

test("unsupported, ambiguous and private comparisons never call a model", async () => {
  for (const variant of ["added","deleted","rename","copied","duplicate","issue","multi","multipart","mixed-history","broad","secret","oversized","badref","newlines","extra-lines"] as const) {
    const f=fixture(variant === "secret" ? 'password="private-value"\n' : "const tax = 0.05;\n",
      variant === "oversized" ? "x".repeat(9000) : variant === "newlines" ? "const tax = 0.05;" : variant === "extra-lines" ? "const tax = 0.05;\nconst fee = 2;\n" : "const tax = 0.5;\n");
    if (variant === "added") f.snapshot.changes[0]!.status="added";
    if (variant === "deleted") f.snapshot.changes[0]!.status="deleted";
    if (variant === "rename") {f.snapshot.changes[0]!.status="added"; f.snapshot.changes[0]!.previousPath="old.py";}
    if (variant === "copied") {f.snapshot.changes[0]!.status="added"; f.snapshot.changes[0]!.previousPath="old.py"; f.snapshot.changes[0]!.copied=true;}
    if (variant === "duplicate") f.snapshot.changes.push({path:"other/tax.py",status:"modified"});
    if (variant === "badref") f.snapshot.head="short";
    const ask=variant === "duplicate" ? "What changed in this PR in tax.py?" : variant === "multi" ? question+" And src/other.py?"
      : variant === "multipart" ? question+" Also is this safe?" : variant === "mixed-history" ? "What changed in this PR in src/tax.py, and what was it before this PR?" : variant === "broad" ? "What changed in this PR?" : question;
    let called=false;
    const answer=await answerQuestion(f.snapshot,ask,"fixture",()=>{called=true; throw new Error("unexpected provider");},undefined,undefined,variant === "issue" ? "issue" : "comparison");
    assert.equal(called,false,variant);
    assert.equal(f.historyCalls(),0,variant);
    assert.match(answer,variant === "issue" ? /unavailable for an issue/ : /could not be established/,variant);
    assert.doesNotMatch(answer,/private-value/);
  }
});

test("identical text, source mutation and cancellation are handled conservatively", async () => {
  const same=fixture("same\n","same\n");
  assert.match(await answerQuestion(same.snapshot,question),/no textual differences/);
  const f=fixture();
  const original=f.snapshot.read;
  f.snapshot.read=async (ref,path)=>{const value=await original(ref,path);f.snapshot.head="4".repeat(40);return value;};
  assert.match(await answerQuestion(f.snapshot,question),/could not be established/);
  const stop=new AbortController(); stop.abort();
  await assert.rejects(answerQuestion(fixture().snapshot,question,undefined,undefined,undefined,stop.signal),{name:"AbortError"});
});

test("pre-PR history remains separate from explicit PR comparison", async () => {
  const f=fixture();
  await answerQuestion(f.snapshot,"What was tax.py before this PR?");
  assert.equal(f.historyCalls(),1);
});

test("real Git comparison uses the merge base and ignores dirty edits", async t => {
  const repo=mkdtempSync(join(tmpdir(),"perry-pr-comparison-"));
  t.after(()=>rmSync(repo,{recursive:true,force:true,maxRetries:3}));
  const env={PATH:process.env.PATH,SystemRoot:process.env.SystemRoot,GIT_CONFIG_GLOBAL:"/dev/null",GIT_CONFIG_NOSYSTEM:"1"};
  const git=(...args:string[])=>execFileSync("git",["-C",repo,...args],{env,encoding:"utf8",windowsHide:true}).trim();
  git("init","--template=","-q"); git("config","user.name","Fixture"); git("config","user.email","fixture@example.invalid");
  git("config","core.autocrlf","false");
  writeFileSync(join(repo,"tax.py"),"# tax settings\ntax = 0.05\nfee = 1\n"); git("add","."); git("commit","-qm","record base"); const ancestor=git("rev-parse","HEAD");
  writeFileSync(join(repo,"tax.py"),"# tax settings\ntax = 0.5\nfee = 2\n"); git("add","."); git("commit","-qm","record update"); const tip=git("rev-parse","HEAD");
  git("checkout","--detach",ancestor); writeFileSync(join(repo,"other.txt"),"base branch\n");
  git("add","."); git("commit","-qm","advance target"); const target=git("rev-parse","HEAD");
  writeFileSync(join(repo,"tax.py"),"DIRTY_VALUE\n");
  const snapshot=await openSnapshot(repo,target,tip);
  const answer=await answerQuestion(snapshot,"What changed in this PR in tax.py?");
  assert.ok(answer.includes(ancestor) && answer.includes(tip));
  assert.ok(!answer.includes(target));
  assert.match(answer,/tax = 0\.05/); assert.match(answer,/tax = 0\.5/);
  assert.match(answer,/tax\.py:2-3/); assert.match(answer,/fee = 1/); assert.match(answer,/fee = 2/);
  assert.doesNotMatch(answer,/DIRTY_VALUE/);
});
