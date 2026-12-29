import assert from "node:assert/strict";
import {execFileSync,spawnSync} from "node:child_process";
import {existsSync,mkdtempSync,mkdirSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {test} from "node:test";
import {fileURLToPath} from "node:url";
import {parseAssessment} from "@perry/review";
import {openSnapshot} from "../src/snapshot.ts";
import {inspectCommonjsDeletions} from "../src/commonjs-deletion.ts";

test("public review finds a pinned deleted CommonJS provider without running repository code", t => {
  const repo=mkdtempSync(join(tmpdir(),"perry-cjs-deletion-"));
  t.after(()=>rmSync(repo,{recursive:true,force:true,maxRetries:3}));
  const env={PATH:process.env.PATH,SystemRoot:process.env.SystemRoot,TEMP:process.env.TEMP,TMP:process.env.TMP,
    GIT_CONFIG_GLOBAL:"/dev/null",GIT_CONFIG_NOSYSTEM:"1"};
  const git=(...args:string[])=>execFileSync("git",["-C",repo,...args],{env,encoding:"utf8",windowsHide:true}).trim();
  git("init","--template=","-q"); git("config","user.name","Fixture"); git("config","user.email","fixture@example.invalid");
  writeFileSync(join(repo,"provider.cjs"),"module.exports = 42;\n");
  writeFileSync(join(repo,"main.cjs"),"const value = require('./provider.cjs');\nprocess.getBuiltinModule('fs').writeFileSync('executed.txt', String(value));\n");
  git("add","."); git("commit","-qm","record baseline"); const base=git("rev-parse","HEAD");
  git("rm","provider.cjs"); git("commit","-qm","remove provider"); const head=git("rev-parse","HEAD");
  writeFileSync(join(repo,"provider.cjs"),"module.exports = 99;\n");
  const entry=fileURLToPath(new URL("../src/index.ts",import.meta.url));
  const output=spawnSync(process.execPath,[entry,"review","--repo",repo,"--base",base,"--head",head,"--json"],
    {env,encoding:"utf8",timeout:60000,windowsHide:true});
  assert.equal(output.status,0,output.stderr);
  const assessment=parseAssessment(JSON.parse(output.stdout).assessment,{base,head});
  const finding=assessment.findings.find(item=>item.id === "commonjs-deleted-module:provider.cjs");
  assert.deepEqual(finding?.evidence,{ref:"head",sha:head,path:"main.cjs",line:1,endLine:1});
  assert.equal(assessment.status,"partial");
  assert.ok(assessment.coverage.some(item=>item.path === "provider.cjs" && item.materialGap));
  assert.doesNotMatch(output.stdout,/module\.exports = 99/);
  assert.equal(existsSync(join(repo,"executed.txt")),false);
});

test("a tracked symlink replacing a provider ancestor prevents a deletion finding", async t => {
  const repo=mkdtempSync(join(tmpdir(),"perry-cjs-symlink-"));
  t.after(()=>rmSync(repo,{recursive:true,force:true,maxRetries:3}));
  const env={PATH:process.env.PATH,SystemRoot:process.env.SystemRoot,GIT_CONFIG_GLOBAL:"/dev/null",GIT_CONFIG_NOSYSTEM:"1"};
  const git=(...args:string[])=>execFileSync("git",["-C",repo,...args],{env,encoding:"utf8",windowsHide:true}).trim();
  git("init","--template=","-q"); git("config","user.name","Fixture"); git("config","user.email","fixture@example.invalid");
  mkdirSync(join(repo,"lib")); mkdirSync(join(repo,"alternate"));
  writeFileSync(join(repo,"lib","provider.cjs"),"module.exports = 1;\n");
  writeFileSync(join(repo,"alternate","provider.cjs"),"module.exports = 2;\n");
  writeFileSync(join(repo,"main.cjs"),"require('./lib/provider.cjs');\n");
  git("add","."); git("commit","-qm","record baseline"); const base=git("rev-parse","HEAD");
  git("rm","lib/provider.cjs");
  const object=execFileSync("git",["-C",repo,"hash-object","-w","--stdin"],{env,input:"alternate",encoding:"utf8",windowsHide:true}).trim();
  git("update-index","--add","--cacheinfo",`120000,${object},lib`); git("commit","-qm","replace directory");
  const snapshot=await openSnapshot(repo,base,git("rev-parse","HEAD"));
  assert.ok((await snapshot.listPaths!("head")).includes("lib"));
  assert.deepEqual((await inspectCommonjsDeletions(snapshot)).findings,[]);
});
