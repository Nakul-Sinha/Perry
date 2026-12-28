import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {mkdtempSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {test} from "node:test";
import {fileURLToPath} from "node:url";
import {prepareFixture} from "../../../tools/fixtures/repository.ts";

const scorer = fileURLToPath(new URL("../../../tools/evaluation/score-reports.ts",import.meta.url));
const fixture = fileURLToPath(new URL("../../../tools/fixtures/review.ts",import.meta.url));
const env = {PATH:process.env.PATH,SystemRoot:process.env.SystemRoot,TEMP:process.env.TEMP,TMP:process.env.TMP};
const privateText = "synthetic-private-artifact";

test("fixture snapshots are repeatable and isolated", {timeout:120000}, () => {
  const first = prepareFixture("empty-cart");
  try {
    const second = prepareFixture("empty-cart");
    try {
      assert.notEqual(first.dir,second.dir);
      assert.equal(first.base,second.base);
      assert.equal(first.head,second.head);
    } finally {second.dispose();}
  } finally {first.dispose();}
});

test("offline scoring checks named snapshot refs without claiming execution", {timeout:180000}, t => {
  const root=mkdtempSync(join(tmpdir(),"perry-fixture-binding-"));
  t.after(() => rmSync(root,{recursive:true,force:true,maxRetries:3}));
  const run=(command:string,args:string[], extra:Record<string,string|undefined>={}) => spawnSync(process.execPath,[command,...args],{
    encoding:"utf8",env:{...env,...extra},windowsHide:true,timeout:120000,maxBuffer:10*1024*1024,
  });
  const reviewed=run(fixture,["empty-cart","--json"]);
  assert.equal(reviewed.status,0,reviewed.stderr);
  const artifact=JSON.parse(reviewed.stdout);
  assert.equal(artifact.assessment.status,"partial");
  artifact.privateMarker=privateText;
  const artifactPath=join(root,"artifact.json");
  writeFileSync(artifactPath,JSON.stringify(artifact));
  const manifestPath=join(root,"manifest.json");
  const select=(name:string)=>writeFileSync(manifestPath,JSON.stringify({version:1,cases:[{name,file:"artifact.json"}]}));

  select("empty-cart");
  let runResult=run(scorer,[manifestPath]);
  assert.equal(runResult.status,0,runResult.stderr);
  assert.doesNotMatch(runResult.stdout+runResult.stderr,new RegExp(privateText));
  let output=JSON.parse(runResult.stdout);
  assert.equal(output.cases[0].snapshotRefsMatch,true);
  assert.equal(output.cases[0].status,"partial");
  assert.equal(output.caseMappingVerified,false);
  assert.equal(output.modelParticipationVerified,false);

  select("cart-refactor");
  runResult=run(scorer,[manifestPath]);
  assert.equal(runResult.status,1,runResult.stderr);
  output=JSON.parse(runResult.stdout);
  assert.equal(output.cases[0].snapshotRefsMatch,false);
  assert.equal(output.cases[0].status,"invalid");
  assert.equal(output.cases[0].missedRootProxies,0);
  assert.doesNotMatch(runResult.stdout+runResult.stderr,new RegExp(privateText));

  select("empty-cart");
  const alteredInventory=JSON.parse(reviewed.stdout);
  alteredInventory.assessment.snapshot.changes[0].path="elsewhere.mjs";
  alteredInventory.assessment.coverage[0].path="elsewhere.mjs";
  writeFileSync(artifactPath,JSON.stringify(alteredInventory));
  runResult=run(scorer,[manifestPath]);
  assert.equal(runResult.status,1,runResult.stderr);
  output=JSON.parse(runResult.stdout);
  assert.equal(output.cases[0].snapshotRefsMatch,true);
  assert.equal(output.cases[0].changedPathsMatch,false);
  assert.equal(output.cases[0].status,"invalid");
  assert.equal(output.cases[0].missedRootProxies,0);

  for (const change of [{status:"added"}, {status:"added",previousPath:"old-cart.mjs"},
    {status:"added",previousPath:"old-cart.mjs",copied:true}]) {
    const alteredMetadata=JSON.parse(reviewed.stdout);
    Object.assign(alteredMetadata.assessment.snapshot.changes[0],change);
    writeFileSync(artifactPath,JSON.stringify(alteredMetadata));
    runResult=run(scorer,[manifestPath]);
    assert.equal(runResult.status,1,runResult.stderr);
    output=JSON.parse(runResult.stdout);
    assert.equal(output.cases[0].snapshotRefsMatch,true);
    assert.equal(output.cases[0].changedPathsMatch,true);
    assert.equal(output.cases[0].status,"invalid");
  }

  artifact.assessment.snapshot.base="c".repeat(40);
  writeFileSync(artifactPath,JSON.stringify(artifact));
  runResult=run(scorer,[manifestPath]);
  assert.equal(runResult.status,1,runResult.stderr);
  output=JSON.parse(runResult.stdout);
  assert.equal(output.cases[0].status,"invalid");
  assert.equal(output.cases[0].missedRootProxies,0);

  writeFileSync(artifactPath,reviewed.stdout);
  runResult=run(scorer,[manifestPath],{PATH:""});
  assert.notEqual(runResult.status,0);
  assert.doesNotMatch(runResult.stdout+runResult.stderr,/artifact\.json|perry-fixture-binding/);
  if (runResult.stdout) {
    output=JSON.parse(runResult.stdout);
    assert.equal(output.cases[0].status,"invalid");
    assert.equal(output.cases[0].snapshotRefsMatch,null);
    assert.equal(output.cases[0].missedRootProxies,0);
  }
});

test("offline scoring accepts an authentic rename and rejects altered rename metadata", {timeout:180000}, t => {
  const root=mkdtempSync(join(tmpdir(),"perry-rename-binding-"));
  t.after(()=>rmSync(root,{recursive:true,force:true,maxRetries:3}));
  const run=(command:string,args:string[])=>spawnSync(process.execPath,[command,...args],{
    encoding:"utf8",env,windowsHide:true,timeout:120000,maxBuffer:10*1024*1024,
  });
  const reviewed=run(fixture,["manifest-move","--json"]);
  assert.equal(reviewed.status,0,reviewed.stderr);
  const artifact=JSON.parse(reviewed.stdout);
  const renamed=artifact.assessment.snapshot.changes.find((item:{previousPath?:string})=>item.previousPath);
  assert.ok(renamed);
  const artifactPath=join(root,"artifact.json"), manifestPath=join(root,"manifest.json");
  writeFileSync(manifestPath,JSON.stringify({version:1,cases:[{name:"manifest-move",file:"artifact.json"}]}));
  writeFileSync(artifactPath,JSON.stringify(artifact));
  let result=run(scorer,[manifestPath]);
  assert.equal(result.status,0,result.stderr);
  assert.notEqual(JSON.parse(result.stdout).cases[0].status,"invalid");
  renamed.previousPath="different/package.json";
  writeFileSync(artifactPath,JSON.stringify(artifact));
  result=run(scorer,[manifestPath]);
  assert.equal(result.status,1,result.stderr);
  const output=JSON.parse(result.stdout).cases[0];
  assert.equal(output.snapshotRefsMatch,true);
  assert.equal(output.changedPathsMatch,true);
  assert.equal(output.status,"invalid");
});
