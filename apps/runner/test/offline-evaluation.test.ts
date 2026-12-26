import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {mkdtempSync, rmSync, symlinkSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {test} from "node:test";
import {fileURLToPath} from "node:url";
import {assessmentFixture} from "../../control/test/support/assessment.ts";
import {prepareFixture} from "../../../tools/fixtures/repository.ts";

const entry = fileURLToPath(new URL("../../../tools/evaluation/score-reports.ts", import.meta.url));
const refsByName = new Map<string,{base:string;head:string;changedPaths:string[]}>();
function caseRefs(name:string) {
  const cached = refsByName.get(name); if (cached) return cached;
  const fixture = prepareFixture(name);
  try {const refs = {base:fixture.base,head:fixture.head,changedPaths:fixture.changedPaths}; refsByName.set(name,refs); return refs;}
  finally {fixture.dispose();}
}
const secret = "synthetic-private-fixture";
const env = {PATH:process.env.PATH,SystemRoot:process.env.SystemRoot,TEMP:process.env.TEMP,TMP:process.env.TMP,
  ANTHROPIC_API_KEY:secret,OPENAI_API_KEY:secret,OPENCODE_API_KEY:secret};

function run(path?: string) {
  return spawnSync(process.execPath, path ? [entry,path] : [entry], {encoding:"utf8",env,windowsHide:true,timeout:180000,maxBuffer:2*1024*1024});
}
function fixture(t: {after: (fn:()=>void)=>void}) {
  const dir = mkdtempSync(join(tmpdir(),"perry-offline-eval-"));
  t.after(() => rmSync(dir,{recursive:true,force:true,maxRetries:3}));
  const put = (file:string, value:unknown) => writeFileSync(join(dir,file),typeof value === "string" ? value : JSON.stringify(value));
  const manifest = (cases:unknown) => {put("manifest.json",{version:1,cases}); return join(dir,"manifest.json");};
  return {dir,put,manifest};
}
function assessment(name:string, options: {blocked?: boolean; partial?: boolean} = {}) {
  const refs = caseRefs(name);
  const result = JSON.parse(JSON.stringify(assessmentFixture(refs,options)));
  result.snapshot.changes = refs.changedPaths.map(path => ({path,status:"modified"}));
  result.coverage = refs.changedPaths.map(path => ({path,disposition:"checked",reason:"Inspected the declared fixture source.",materialGap:false}));
  result.sources = refs.changedPaths.map(path => ({ref:"head",sha:refs.head,path,lineCount:1}));
  if (options.blocked) result.findings[0].evidence.path = refs.changedPaths[0];
  return result;
}

test("scores structured fixture artifacts without exposing report content", t => {
  const {put,manifest} = fixture(t);
  const detected = assessment("empty-cart",{blocked:true});
  detected.findings[0].title = "Empty cart reduce throws";
  detected.findings[0].impact = secret;
  const clean = assessment("script-rename",{blocked:true});
  clean.findings[0].impact = secret;
  const partial = assessment("script-removed",{partial:true});
  const gap = assessment("script-optional",{partial:true}); gap.limitations = ["npm configuration limits the selected check."];
  const partialMatch = assessment("module-declaration",{blocked:true,partial:true});
  partialMatch.findings[0].title = "Module fails to parse";
  partialMatch.findings[0].evidence.path = "total.mjs";
  partialMatch.snapshot.changes[0].path = "total.mjs";
  partialMatch.coverage[0].path = "total.mjs";
  partialMatch.sources[0].path = "total.mjs";
  put("bug.json",{assessment:detected, summary:secret, findings:secret});
  put("clean.json",{assessment:clean});
  put("partial.json",{assessment:partial});
  put("gap.json",{assessment:gap});
  put("invalid.json",{assessment:{status:"failed",reason:secret}});
  put("partial-match.json",{assessment:partialMatch});
  const result = run(manifest([
    {name:"empty-cart",file:"bug.json"}, {name:"script-rename",file:"clean.json"},
    {name:"script-removed",file:"partial.json"}, {name:"script-optional",file:"gap.json"},
    {name:"manifest-move",file:"invalid.json"}, {name:"module-declaration",file:"partial-match.json"},
  ]));
  assert.equal(result.status,1,result.stderr);
  assert.doesNotMatch(result.stdout+result.stderr,new RegExp(secret));
  const output = JSON.parse(result.stdout);
  assert.equal(output.version,2);
  assert.equal(output.mode,"offline-development");
  assert.equal(output.cases.length,6);
  // Cases are ordered by the fixed fixture inventory, not by manifest order.
  assert.equal(output.cases[0].status,"scored");
  assert.equal(output.cases[0].unmatchedFindingProxies,1);
  assert.equal(output.cases[1].status,"partial");
  assert.equal(output.cases[1].missedRootProxies,0);
  assert.equal(output.cases[2].status,"partial");
  assert.equal(output.cases[3].status,"invalid");
  assert.equal(output.cases[4].status,"partial");
  assert.equal(output.cases[4].matchedRootProxies,1);
  assert.equal(output.cases[5].status,"scored");
  assert.equal(output.cases[5].matchedRootProxies,1);
  assert.doesNotMatch(result.stdout,/bug\.json|Missing npm script/);
});

test("scores a completed subset and rejects unsafe or malformed inputs", t => {
  const {dir,put,manifest} = fixture(t);
  put("good.json",{assessment:assessment("script-rename")});
  let result = run(manifest([{name:"script-rename",file:"good.json"}]));
  assert.equal(result.status,0,result.stderr);
  assert.equal(JSON.parse(result.stdout).cases[0].status,"scored");
  const invalid = [
    [], [{name:"unknown",file:"good.json"}],
    [{name:"script-rename",file:"../good.json"}], [{name:"script-rename",file:"/absolute"}],
    [{name:"script-rename",file:"good.json"},{name:"script-rename",file:"other.json"}],
    [{name:"script-rename",file:"good.json"},{name:"script-existing",file:"good.json"}],
    [{name:"script-rename",file:"missing.json"}], [{name:"script-rename",file:"good.json",extra:true}],
  ];
  for (const cases of invalid) {
    result = run(manifest(cases));
    assert.notEqual(result.status,0);
    assert.doesNotMatch(result.stdout+result.stderr,new RegExp(secret));
    assert.doesNotMatch(result.stdout+result.stderr,/\.\.\/good\.json|missing\.json/);
  }
  put("manifest.json","{invalid "+secret);
  result = run(join(dir,"manifest.json"));
  assert.notEqual(result.status,0);
  assert.doesNotMatch(result.stdout+result.stderr,new RegExp(secret));
  put("manifest.json"," ".repeat(65*1024));
  assert.notEqual(run(join(dir,"manifest.json")).status,0);
  put("huge.json","x".repeat(10*1024*1024));
  assert.notEqual(run(manifest([{name:"script-rename",file:"huge.json"}])).status,0);
  assert.notEqual(run().status,0);
});

test("rejects symlinked report files when supported", t => {
  const {dir,put,manifest} = fixture(t);
  put("real.json",{assessment:assessment("script-rename")});
  try {symlinkSync(join(dir,"real.json"),join(dir,"link.json"),"file");}
  catch (error) {
    if (["EPERM","EACCES","ENOSYS"].includes((error as NodeJS.ErrnoException).code ?? "")) {t.skip("File symlinks unavailable"); return;}
    throw error;
  }
  const result = run(manifest([{name:"script-rename",file:"link.json"}]));
  assert.notEqual(result.status,0);
  assert.doesNotMatch(result.stdout+result.stderr,/link\.json/);
});

test("scores a real temporary-Git runner artifact without treating incomplete coverage as a miss", {timeout:180000}, t => {
  const {dir,put,manifest} = fixture(t);
  const gitEnv = {PATH:process.env.PATH,SystemRoot:process.env.SystemRoot,TEMP:process.env.TEMP,TMP:process.env.TMP};
  const fixtureEntry = fileURLToPath(new URL("../../../tools/fixtures/review.ts",import.meta.url));
  const review = spawnSync(process.execPath,[fixtureEntry,"empty-cart","--json"],
    {env:gitEnv,encoding:"utf8",windowsHide:true,timeout:120000,maxBuffer:10*1024*1024});
  assert.equal(review.status,0,review.stderr);
  assert.equal(JSON.parse(review.stdout).assessment.status,"partial");
  put("real-review.json",review.stdout);
  const scored = run(manifest([{name:"empty-cart",file:"real-review.json"}]));
  assert.equal(scored.status,0,scored.stderr);
  const output = JSON.parse(scored.stdout);
  assert.equal(output.cases[0].status,"partial");
  assert.equal(output.cases[0].matchedRootProxies,0);
  assert.equal(output.cases[0].missedRootProxies,0);
  assert.equal(output.totals.unevaluatedRoots,1);
  assert.equal(output.caseMappingVerified,false);
  assert.equal(output.modelParticipationVerified,false);
});
