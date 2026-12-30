import assert from "node:assert/strict";
import {execFileSync, spawnSync} from "node:child_process";
import {mkdtempSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import test from "node:test";
import {parseAssessment} from "@perry/review";

const cli=fileURLToPath(new URL("../src/index.ts",import.meta.url));
for (const mode of ["technical", "early-package", "no-technical", "private-spec", "private-name"] as const) {
  test("public review balances technical, package and file summaries: "+mode, t=>{
    const repo=mkdtempSync(join(tmpdir(),"perry-summary-order-"));
    t.after(()=>rmSync(repo,{recursive:true,force:true,maxRetries:3}));
    const env={PATH:process.env.PATH,SystemRoot:process.env.SystemRoot,TEMP:process.env.TEMP,TMP:process.env.TMP,
      GIT_CONFIG_GLOBAL:"/dev/null",GIT_CONFIG_NOSYSTEM:"1"};
    const git=(...args:string[])=>execFileSync("git",["-C",repo,...args],{env,encoding:"utf8",windowsHide:true}).trim();
    git("init","--template=","-q"); git("config","user.name","Perry Fixture"); git("config","user.email","fixture@example.invalid");
    git("config","core.autocrlf","false");
    const prefix=mode === "early-package" ? "z" : "a";
    for (let index=0;index<6;index++) writeFileSync(join(repo,`${prefix}${index}.md`),"Original notes\n");
    const handler=join(repo,"z_handler.ts"), manifest=join(repo,"package.json");
    writeFileSync(handler,"export function handler(value: number) { return value; }\n");
    writeFileSync(manifest,JSON.stringify({name:"fixture",dependencies:{example:"1.0.0"}})+"\n");
    const commit=()=>{git("add","."); git("commit","-qm","record source changes"); return git("rev-parse","HEAD");};
    const base=commit();
    for (let index=0;index<6;index++) writeFileSync(join(repo,`${prefix}${index}.md`),"Changed notes\n");
    writeFileSync(handler,mode === "technical" || mode === "early-package" ? "export async function handler(value: number, context: string) { return value; }\n"
      : "export function handler(value: number) { return value + 1; }\n");
    const spec=mode === "private-spec" ? "https://user:synthetic-private-value@example.invalid/pkg" : "2.0.0";
    writeFileSync(manifest,JSON.stringify({name:"fixture",dependencies:mode === "private-name" ? {customerPassword:"2.0.0"} : {example:spec}})+"\n");
    const head=commit();
    const result=spawnSync(process.execPath,[cli,"review","--repo",repo,"--base",base,"--head",head,"--json"],
      {env,encoding:"utf8",timeout:60000,maxBuffer:2*1024*1024,windowsHide:true});
    assert.equal(result.status,0,result.stderr);
    const report=JSON.parse(result.stdout), assessment=parseAssessment(report.assessment,{base,head});
    const details=assessment.changes.find(change=>change.startsWith("Changed package requirements in package.json"));
    if (mode === "private-name") {
      assert.ok(details);
      assert.match(details,/removed dependencies example/);
      assert.match(details,/1 dependency names withheld by the privacy filter/);
      assert.ok(assessment.limitations.some(note=>note.includes("package identifiers were withheld by the privacy filter")));
      assert.ok(report.summary.includes(details));
      assert.doesNotMatch(result.stdout+result.stderr,/customerPassword/);
      assert.equal(report.recommendation,"HOLD");
      assert.equal(assessment.status,"unassessed");
      return;
    }
    assert.ok(details);
    if (mode === "early-package") assert.doesNotMatch(details,/included in the additional file count/);
    else assert.match(details,/included in the additional file count/);
    assert.ok(report.summary.includes("Changed package requirements in package.json"));
    assert.ok(report.summary.includes("Changed 3 additional files."));
    assert.ok(report.summary.includes(`Modified ${prefix}0.md.`));
    for (let index=0;index<(mode === "early-package" ? 4 : 5);index++) assert.equal(assessment.changes.filter(change=>change === `Modified ${prefix}${index}.md.`).length,1);
    assert.equal(assessment.changes.filter(change=>change === "Changed 3 additional files.").length,1);
    if (mode === "technical" || mode === "early-package") {
      for (const fact of ["Changed declaration of handler in z_handler.ts from sync to async.",
        "Changed declaration of handler in z_handler.ts parameter count from 1 to 2."]) {
        assert.ok(assessment.changes.includes(fact));
        assert.ok(report.summary.includes(fact));
      }
    } else assert.ok(!assessment.changes.some(change=>change.includes("Changed declaration of handler")));
    assert.equal(report.recommendation,"HOLD");
    assert.equal(report.score,4);
    assert.equal(assessment.status,"partial");
    assert.deepEqual(assessment.findings,[]);
    assert.doesNotMatch(result.stdout+result.stderr,/synthetic-private-value|example\.invalid\/pkg/);
  });
}
