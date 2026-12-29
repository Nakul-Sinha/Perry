import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {existsSync, mkdtempSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";
import type {Revision, Snapshot} from "../src/contracts.ts";
import {collectContext} from "../src/model-context.ts";
import {openSnapshot} from "../src/snapshot.ts";
import {indexTypeScript} from "../src/typescript-index.ts";

const base="1".repeat(40), head="2".repeat(40);
function fixture(before:Record<string,string>, after:Record<string,string>, changes:Snapshot["changes"]) {
  const snapshot:Snapshot={base,merge_base:base,head,changes,
    listPaths:async ref=>Object.keys(ref === "head" ? after : before),
    read:async (ref:Revision,path:string)=>{
      const text=(ref === "head" ? after : before)[path];
      return text === undefined ? {kind:"missing"} : {kind:"text",text};
    }};
  return snapshot;
}
const includes=(context:Awaited<ReturnType<typeof collectContext>>,path:string)=>context.files.some(file=>file.path === path && file.ref === "head");

test("a changed CommonJS module retrieves bounded literal callers across three hops", async () => {
  const old={"provider.cjs":"module.exports = () => 1;\n", "one.cjs":"require('./provider.cjs');\n",
    "two.cjs":"require('./one.cjs');\n", "three.cjs":"require('./two.cjs');\n", "four.cjs":"require('./three.cjs');\n"};
  const next={...old,"provider.cjs":"module.exports = () => 2;\n"};
  const context=await collectContext(fixture(old,next,[{path:"provider.cjs",status:"modified"}]));
  for (const path of ["one.cjs","two.cjs","three.cjs"]) assert.ok(includes(context,path),path);
  assert.equal(includes(context,"four.cjs"),false);
  assert.equal(context.materialGap,true);
  assert.match(context.limitations.join(" "),/dynamic_import/);
});

test("a changed caller retrieves its pinned provider while shadowed require remains a hint", async () => {
  const old={"provider.cjs":"module.exports = 1;\n", "caller.cjs":"const get = () => 1;\n"};
  const next={...old,"caller.cjs":"function get(require) { return require('./provider.cjs'); }\n"};
  const context=await collectContext(fixture(old,next,[{path:"caller.cjs",status:"modified"}]));
  assert.ok(includes(context,"provider.cjs"));
  assert.equal(context.materialGap,true);
  assert.match(context.limitations.join(" "),/dynamic_import/);
});

test("a retrieved CommonJS caller with a sensitive value is withheld", async () => {
  const old={"provider.cjs":"module.exports = 1;\n", "caller.cjs":'require("./provider.cjs"); const password = "synthetic-private-value";\n'};
  const next={...old,"provider.cjs":"module.exports = 2;\n"};
  const context=await collectContext(fixture(old,next,[{path:"provider.cjs",status:"modified"}]));
  assert.equal(includes(context,"caller.cjs"),false);
  assert.equal(context.materialGap,true);
  assert.match(context.limitations.join(" "),/sensitive-content filter/);
  assert.doesNotMatch(JSON.stringify(context),/synthetic-private-value/);
});

test("strings, comments, regular expressions and unsupported calls do not invent loader hints", async () => {
  const source="module.exports = 1;\n";
  const files=[{path:"provider.cjs",text:source},
    {path:"comment.cjs",text:"// require('./provider.cjs')\nconst n = 1;\n"},
    {path:"string.cjs",text:'const x = "require(\\\'./provider.cjs\\\')";\n'},
    {path:"regex.cjs",text:"const x = /require\\(['\"]\\.\\/provider\\.cjs['\"]\\)/;\n"},
    {path:"dynamic.cjs",text:"const x = require('./' + 'provider.cjs');\n"},
    {path:"member.cjs",text:"const x = loader.require('./provider.cjs');\n"},
    {path:"escaped.cjs",text:String.raw`const x = require('./pro\u0076ider.cjs');`},
    {path:"traversal.cjs",text:"require('../provider.cjs');\n"},
    {path:"invalid.cjs",text:"require('./provider.cjs'); const = ;\n"},
    {path:"other.js",text:"require('./provider.cjs');\n"}];
  const result=await indexTypeScript({schema:1,ref:"head",sha:head,files,queries:[]});
  assert.notEqual(result.status,"unavailable");
  assert.equal(result.imports.length,0);
  assert.ok(result.gaps.includes("dynamic_import"));
  assert.ok(result.gaps.includes("unsupported_syntax"));
});

test("cancellation prevents CommonJS source retrieval", async () => {
  const old={"provider.cjs":"module.exports = 1;", "caller.cjs":"require('./provider.cjs');"};
  const next={...old,"provider.cjs":"module.exports = 2;"};
  const snapshot=fixture(old,next,[{path:"provider.cjs",status:"modified"}]);
  const stopped=new AbortController(), read=snapshot.read;
  snapshot.read=async (ref,path)=>{const value=await read(ref,path); stopped.abort(); return value;};
  await assert.rejects(collectContext(snapshot,undefined,stopped.signal),{name:"AbortError"});
});

test("real Git retrieval uses pinned CommonJS callers without executing them", async t => {
  const repo=mkdtempSync(join(tmpdir(),"perry-cjs-context-"));
  t.after(()=>rmSync(repo,{recursive:true,force:true,maxRetries:3}));
  const env={PATH:process.env.PATH,SystemRoot:process.env.SystemRoot,GIT_CONFIG_GLOBAL:"/dev/null",GIT_CONFIG_NOSYSTEM:"1"};
  const git=(...args:string[])=>execFileSync("git",["-C",repo,...args],{env,encoding:"utf8",windowsHide:true}).trim();
  git("init","--template=","-q"); git("config","user.name","Perry Fixture"); git("config","user.email","fixture@example.invalid");
  git("config","core.autocrlf","false");
  const provider=join(repo,"provider.cjs"), caller=join(repo,"caller.cjs");
  writeFileSync(provider,"module.exports = () => 1;\n");
  writeFileSync(caller,"require('fs').writeFileSync('EXECUTED_MARKER', 'yes');\nconst provider = require('./provider.cjs');\n");
  git("add","."); git("commit","-qm","record baseline"); const old=git("rev-parse","HEAD");
  writeFileSync(provider,"module.exports = () => 2;\n");
  git("add","."); git("commit","-qm","record change"); const current=git("rev-parse","HEAD");
  writeFileSync(caller,"// DIRTY_FIXTURE_NOT_PINNED\n");
  const context=await collectContext(await openSnapshot(repo,old,current));
  assert.ok(includes(context,"caller.cjs"));
  assert.equal(context.materialGap,true);
  assert.doesNotMatch(JSON.stringify(context),/DIRTY_FIXTURE_NOT_PINNED/);
  assert.equal(existsSync(join(repo,"EXECUTED_MARKER")),false);
});
