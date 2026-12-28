import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {copyFileSync, mkdtempSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";
import {openSnapshot} from "../src/snapshot.ts";
import {sameInventory} from "../../../tools/evaluation/score-reports.ts";

test("evaluation binds statuses, rename and copy metadata from the pinned Git snapshot", async t => {
  const repo=mkdtempSync(join(tmpdir(),"perry-evaluation-inventory-"));
  t.after(()=>rmSync(repo,{recursive:true,force:true,maxRetries:3}));
  const env={PATH:process.env.PATH,SystemRoot:process.env.SystemRoot,TEMP:process.env.TEMP,TMP:process.env.TMP,
    GIT_CONFIG_GLOBAL:"/dev/null",GIT_CONFIG_NOSYSTEM:"1"};
  const git=(...args:string[])=>execFileSync("git",["-C",repo,...args],{env,encoding:"utf8",windowsHide:true}).trim();
  git("init","--template=","-q"); git("config","user.name","Perry Fixture"); git("config","user.email","fixture@example.invalid");
  writeFileSync(join(repo,"rename.js"),"export const renamed = 'unique rename content';\n");
  writeFileSync(join(repo,"copy.js"),"export const copied = 'unique copy content';\n");
  writeFileSync(join(repo,"edit.js"),"export const value = 1;\n");
  writeFileSync(join(repo,"delete.js"),"export const removed = true;\n");
  git("add","."); git("commit","-qm","record fixture base"); const base=git("rev-parse","HEAD");
  git("mv","rename.js","renamed.js");
  copyFileSync(join(repo,"copy.js"),join(repo,"copied.js"));
  writeFileSync(join(repo,"edit.js"),"export const value = 2;\n");
  rmSync(join(repo,"delete.js"));
  git("add","-A"); git("commit","-qm","record fixture changes"); const head=git("rev-parse","HEAD");
  const expected=(await openSnapshot(repo,base,head)).changes;
  assert.ok(expected.some(item=>item.path === "edit.js" && item.status === "modified"));
  assert.ok(expected.some(item=>item.path === "delete.js" && item.status === "deleted"));
  assert.ok(expected.some(item=>item.path === "renamed.js" && item.previousPath === "rename.js" && !item.copied));
  assert.ok(expected.some(item=>item.path === "copied.js" && item.previousPath === "copy.js" && item.copied));
  assert.equal(sameInventory([...expected].reverse(),expected),true);
  for (const path of ["edit.js","delete.js","renamed.js","copied.js"]) {
    const actual=expected.map(item=>({...item}));
    const target=actual.find(item=>item.path === path)!;
    if (path === "edit.js" || path === "delete.js") target.status="added";
    else if (path === "renamed.js") delete target.previousPath;
    else delete target.copied;
    assert.equal(sameInventory(actual,expected),false,path);
  }
  assert.equal(sameInventory([...expected,expected[0]!],expected),false);
});
