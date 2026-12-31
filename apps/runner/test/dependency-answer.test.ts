import assert from "node:assert/strict";
import test from "node:test";
import {execFileSync,spawnSync} from "node:child_process";
import {mkdtempSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {answerQuestion} from "../src/answer.ts";
import type {BlobRead,Snapshot} from "../src/contracts.ts";

const base="1".repeat(40), head="2".repeat(40), question="What version of react is declared in package.json?";
function fixture(text:string, paths=["package.json"]) {
  let calls=0;
  const snapshot:Snapshot = {base,merge_base:base,head,changes:[],listPaths:async ref=>{assert.equal(ref,"head");return paths;},
    read:async (ref,path):Promise<BlobRead>=>{assert.equal(ref,"head");calls++;return paths.includes(path) ? {kind:"text",text} : {kind:"missing"};}};
  return {snapshot,calls:()=>calls};
}
const noModel=()=>{throw new Error("Deterministic questions must not use a provider.");};

test("returns every declared dependency group at the pinned head without a model", async () => {
  const f=fixture('{"dependencies":{"react":"^18.2.0"},"devDependencies":{"react":"19.0.0"}}');
  const answer=await answerQuestion(f.snapshot,question,"fixture",noModel);
  for (const value of ["dependencies","devDependencies","^18.2.0","19.0.0",head,"package.json"]) assert.ok(answer.includes(value),value);
  assert.match(answer,/not installed or resolved/i);
  assert.equal(f.calls(),1);
  const issue=await answerQuestion(f.snapshot,question,"fixture",noModel,undefined,undefined,"issue");
  assert.ok(issue.includes(head)); assert.ok(issue.includes("^18.2.0"));
});

test("returns common short ranges and workspace declarations literally", async () => {
  for (const value of ["^18", "~18.2", "18", "18.2", "*", "latest", "workspace:*", "workspace:^", "workspace:~"]) {
    const answer = await answerQuestion(fixture(JSON.stringify({dependencies:{react:value}})).snapshot,question,"fixture",noModel);
    assert.ok(answer.includes("` " + value + " `"), value);
    assert.match(answer,/declared specifications, not installed or resolved versions/i);
  }
});

test("unsupported aliases, locations and markup stay unavailable without a provider call", async () => {
  for (const value of ["npm:@scope/react@1.0.0", "git+https://example.invalid/private.git", "workspace:@everyone",
    "latest`@everyone", "latest\n@everyone", "latest\n", "latest\r", "latest\u2028", "1-alpha", "1.2-beta"]) {
    let calls = 0;
    const connect = () => {calls++; throw new Error("unexpected provider call");};
    const answer = await answerQuestion(fixture(JSON.stringify({dependencies:{react:value}})).snapshot,question,"fixture",connect);
    assert.match(answer,/could not be established/);
    assert.ok(!answer.includes(value));
    assert.doesNotMatch(answer,/@everyone|example\.invalid/);
    assert.equal(calls, 0);
  }
  const control = await answerQuestion(fixture('{"dependencies":{"react":"^18.2"}}').snapshot,question,"fixture",noModel);
  assert.ok(control.includes("^18.2"));
  const prerelease = await answerQuestion(fixture('{"dependencies":{"react":"1.2.3-beta.1"}}').snapshot,question,"fixture",noModel);
  assert.ok(prerelease.includes("1.2.3-beta.1"));
  const tag = await answerQuestion(fixture('{"dependencies":{"react":"latest"}}').snapshot,question,"fixture",noModel);
  assert.ok(tag.includes("` latest `"));
});

test("scoped package and explicit workspace paths preserve exact identity", async () => {
  const f=fixture('{"dependencies":{"@scope/name":"~1.2.3"}}',["other/package.json","apps/web/package.json"]);
  const answer=await answerQuestion(f.snapshot,"What version of @scope/name is listed in apps/web/package.json?","fixture",noModel);
  assert.ok(answer.includes("@scope/name") && answer.includes("~1.2.3") && answer.includes("apps/web/package.json"));
  const ambiguous=await answerQuestion(f.snapshot,"What version of @scope/name is declared in package.json?","fixture",noModel);
  assert.match(ambiguous,/could not be established/);
  const nestedOnly=fixture('{"dependencies":{"react":"1.0.0"}}',["apps/web/package.json"]);
  assert.match(await answerQuestion(nestedOnly.snapshot,question,"fixture",noModel),/could not be established/);
  assert.equal(nestedOnly.calls(),0);
  const wrongCase=fixture('{"dependencies":{"react":"1.0.0"}}',["package.JSON"]);
  assert.match(await answerQuestion(wrongCase.snapshot,"What version of react is declared in package.JSON?","fixture",noModel),/could not be established/);
  assert.equal(wrongCase.calls(),0);
});

test("missing dependency is distinct from installed dependency", async () => {
  const result=await answerQuestion(fixture('{"dependencies":{"other":"1.0.0"}}').snapshot,question,"fixture",noModel);
  assert.match(result,/does not declare/); assert.match(result,/does not establish whether it is installed/);
});

test("unsafe, ambiguous and malformed manifests fail closed without exposing private content", async () => {
  for (const text of ['{"dependencies":{"react":"file:../private"}}', '{"dependencies":{"react":"workspace:../private"}}',
    '{"dependencies":{"react":"latest-private-secret"}}', '{"dependencies":{"react":"https://user:password@private.example/x"}}',
    '{"dependencies":{"react":"^1.0.0","react":"^2.0.0"}}',
    String.raw`{"dependencies":{"react":"^1.0.0","r\u0065act":"^2.0.0"}}`,
    '{"dependencies":{"react":"1.0.0"},"dependencies":{"react":"2.0.0"}}',
    '{"x":{"foo":1,"foo":2},"dependencies":{"react":"1.0.0"}}', '{"dependencies":[]}', '{"dependencies":', "x".repeat(64*1024+1)]) {
    const result=await answerQuestion(fixture(text).snapshot,question,"fixture",noModel);
    assert.match(result,/could not be established/);
    assert.doesNotMatch(result,/private\.example|user:password/);
  }
});

test("only narrow declared requests use this route and mutation or cancellation aborts safely", async () => {
  for (const question of ["What version of react is installed in package.json?", "What version of react is resolved in package.json?", "What transitive version of react is in package.json?", "What version of react is declared in package.json and why?", "How did the version of react change in package.json?"]) {
    const f=fixture('{"dependencies":{"react":"1.0.0"}}');
    const result=await answerQuestion(f.snapshot,question,"fixture",noModel);
    assert.doesNotMatch(result,/declares ` react `/);
    assert.match(result,/unavailable here/);
    assert.equal(f.calls(),0);
  }
  const changed=fixture('{"dependencies":{"react":"1.0.0"}}');
  const read=changed.snapshot.read;
  changed.snapshot.read=async (ref,path)=>{const blob=await read(ref,path);changed.snapshot.head=base;return blob;};
  assert.match(await answerQuestion(changed.snapshot,question),/could not be established/);
  const stop=new AbortController(); const cancelled=fixture('{}');
  cancelled.snapshot.listPaths=async ()=>{stop.abort();return ["package.json"];};
  await assert.rejects(answerQuestion(cancelled.snapshot,question,undefined,undefined,undefined,stop.signal),{name:"AbortError"});
});

test("real Git manifest answers use pinned head, not the dirty working tree", t => {
  const repo=mkdtempSync(join(tmpdir(),"perry-dependency-answer-"));
  t.after(()=>rmSync(repo,{recursive:true,force:true,maxRetries:3}));
  const env={PATH:process.env.PATH,SystemRoot:process.env.SystemRoot,TEMP:process.env.TEMP,TMP:process.env.TMP,
    GIT_CONFIG_GLOBAL:"/dev/null",GIT_CONFIG_NOSYSTEM:"1"};
  const git=(...args:string[])=>execFileSync("git",["-C",repo,...args],{env,encoding:"utf8",windowsHide:true}).trim();
  git("init","--template=","-q");git("config","user.name","Fixture");git("config","user.email","fixture@example.invalid");
  writeFileSync(join(repo,"package.json"),'{"dependencies":{"react":"1.0.0"}}'); git("add",".");git("commit","-qm","record base");const before=git("rev-parse","HEAD");
  writeFileSync(join(repo,"package.json"),'{"dependencies":{"react":"^18.2"}}');git("add",".");git("commit","-qm","record update");const after=git("rev-parse","HEAD");
  writeFileSync(join(repo,"package.json"),'{"dependencies":{"react":"9.0.0"}}');
  const entry=fileURLToPath(new URL("../src/index.ts",import.meta.url));
  const result=spawnSync(process.execPath,[entry,"ask","--repo",repo,"--base",before,"--head",after,"--question",question,"--json"],
    {env,encoding:"utf8",windowsHide:true,timeout:60000});
  assert.equal(result.status,0,result.stderr);
  const {answer}=JSON.parse(result.stdout);
  assert.ok(answer.includes("^18.2") && answer.includes(after));
  assert.ok(!answer.includes("9.0.0"));
});
