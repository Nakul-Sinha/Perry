import assert from "node:assert/strict";
import test from "node:test";
import {execFileSync,spawnSync} from "node:child_process";
import {existsSync,mkdtempSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import type {Snapshot} from "../src/contracts.ts";
import {answerQuestion} from "../src/answer.ts";

const base="1".repeat(40),head="2".repeat(40),question="What changed in this PR?";
const noModel=()=>{throw new Error("A PR summary must not call a model.");};
function fixture():Snapshot {
  return {base,merge_base:base,head,changes:[{path:"handler.mjs",status:"modified"},{path:"notes.txt",status:"added"}],
    async read(ref,path) {if (path !== "handler.mjs") throw new Error("unexpected read");
      return {kind:"text",text:ref === "head" ? "export async function handle(x) { return x; }\n" : "export function handle(x) { return x; }\n"};}};
}

test("exact PR summary uses pinned inventory and bounded declaration facts without a model", async () => {
  const answer=await answerQuestion(fixture(),question,"fixture",noModel);
  assert.ok(answer.includes(base) && answer.includes(head));
  assert.match(answer,/handler\.mjs/);assert.match(answer,/notes\.txt/);assert.match(answer,/sync to async/);
  assert.match(answer,/partial summary/i);assert.match(answer,/behavior.*omitted/i);
  assert.equal(await answerQuestion(fixture(),question,"fixture",noModel,undefined,undefined,"issue"),
    "## Perry answer\n\nA pull request change summary is unavailable for an issue. Ask this question on a pull request.");
});

test("unsupported questions do not use the direct summary route", async () => {
  for (const q of ["What changed in this PR and why?", "What changed before this PR?", "Why did this PR change?"]) {
    const snapshot=fixture();snapshot.listPaths=async()=>[];
    const answer=await answerQuestion(snapshot,q);
    assert.doesNotMatch(answer,/Partial technical summary/);
  }
});

test("private names, unsupported facts and invalid inventories stay withheld", async () => {
  const snapshot=fixture();
  snapshot.changes.push({path:"secret/password.mjs",status:"modified"});
  const read=snapshot.read;snapshot.read=async(ref,path)=>{assert.notEqual(path,"secret/password.mjs");return read(ref,path);};
  const answer=await answerQuestion(snapshot,question,"fixture",noModel);
  assert.doesNotMatch(answer,/password\.mjs/);assert.match(answer,/withheld/);
  snapshot.changes.push({path:"../invalid.mjs",status:"modified"});
  assert.match(await answerQuestion(snapshot,question,"fixture",noModel),/could not be verified/);
});

test("body-only changes and private declaration names do not become technical claims", async () => {
  const snapshot=fixture();
  snapshot.changes=[{path:"body.mjs",status:"modified"},{path:"service.mjs",status:"modified"}];
  snapshot.read=async(ref,path) => ({kind:"text",text:path === "body.mjs"
    ? `export function run() { return ${ref === "head" ? 2 : 1}; }\n`
    : `export ${ref === "head" ? "async " : ""}function secretHandler() {}\n`});
  const answer=await answerQuestion(snapshot,question,"fixture",noModel);
  assert.doesNotMatch(answer,/secretHandler|body\.mjs.*(?:sync to async|parameter count)/i);
  assert.match(answer,/No eligible declaration facts/);
  assert.match(answer,/technical facts were withheld/i);
});

test("TypeScript declaration facts use the bounded pinned source profile", async () => {
  const snapshot=fixture();snapshot.changes=[{path:"handler.ts",status:"modified"}];
  snapshot.read=async(ref) => ({kind:"text",text:`export ${ref === "head" ? "async " : ""}function handler(x: number) { return x; }\n`});
  const answer=await answerQuestion(snapshot,question,"fixture",noModel);
  assert.match(answer,/handler\.ts/);assert.match(answer,/sync to async/);assert.match(answer,/partial summary/i);
});

test("mutation and cancellation cannot publish a stale partial summary", async () => {
  const snapshot=fixture(), original=snapshot.read;
  snapshot.read=async(ref,path)=>{const result=await original(ref,path);snapshot.head=base;return result;};
  assert.match(await answerQuestion(snapshot,question,"fixture",noModel),/could not be verified/);
  const stopped=new AbortController(), canceled=fixture(), read=canceled.read;
  canceled.read=async(ref,path)=>{const result=await read(ref,path);stopped.abort();return result;};
  await assert.rejects(answerQuestion(canceled,question,"fixture",noModel,undefined,stopped.signal),{name:"AbortError"});
});

test("large path lists and facts are bounded without showing partial paths", async () => {
  const snapshot=fixture();
  snapshot.changes=Array.from({length:24},(_,i)=>({path:`src${i}/`+"a".repeat(1000)+".mjs",status:"modified" as const}));
  snapshot.read=async(ref)=>({kind:"text",text:`export ${ref === "head" ? "async " : ""}function handler() {}\n`});
  const answer=await answerQuestion(snapshot,question,"fixture",noModel);
  assert.ok(Buffer.byteLength(answer) < 9000);
  assert.match(answer,/omitted|display limit/i);
  for (const [i,change] of snapshot.changes.entries()) if (!answer.includes(change.path)) assert.ok(!answer.includes(`src${i}/`));
});

test("real Git summary uses pinned commits and ignores dirty edits", t => {
  const repo=mkdtempSync(join(tmpdir(),"perry-summary-question-"));
  t.after(()=>rmSync(repo,{recursive:true,force:true,maxRetries:3}));
  const env={PATH:process.env.PATH,SystemRoot:process.env.SystemRoot,TEMP:process.env.TEMP,TMP:process.env.TMP,
    GIT_CONFIG_GLOBAL:"/dev/null",GIT_CONFIG_NOSYSTEM:"1"};
  const git=(...args:string[])=>execFileSync("git",["-C",repo,...args],{env,encoding:"utf8",windowsHide:true}).trim();
  git("init","--template=","-q");git("config","user.name","Fixture");git("config","user.email","fixture@example.invalid");
  const sideEffect=`process.getBuiltinModule('fs').writeFileSync(${JSON.stringify(join(repo,"executed.txt"))},'yes');\n`;
  writeFileSync(join(repo,"handler.mjs"),"export function handle(x) { return x; }\n"+sideEffect);git("add",".");git("commit","-qm","record baseline");const before=git("rev-parse","HEAD");
  writeFileSync(join(repo,"handler.mjs"),"export async function handle(x) { return x; }\n"+sideEffect);git("add",".");git("commit","-qm","record update");const after=git("rev-parse","HEAD");
  writeFileSync(join(repo,"handler.mjs"),"export function DIRTY_ONLY() {}\n");
  const entry=fileURLToPath(new URL("../src/index.ts",import.meta.url));
  const output=spawnSync(process.execPath,[entry,"ask","--repo",repo,"--base",before,"--head",after,"--question",question,"--json"],
    {env,encoding:"utf8",windowsHide:true,timeout:60000});
  assert.equal(output.status,0,output.stderr);
  const {answer}=JSON.parse(output.stdout);
  assert.ok(answer.includes(before) && answer.includes(after));assert.match(answer,/sync to async/);assert.doesNotMatch(answer,/DIRTY_ONLY/);
  assert.equal(existsSync(join(repo,"executed.txt")),false);
});
