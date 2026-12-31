import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {mkdtempSync, rmSync, symlinkSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {test} from "node:test";
import {fileURLToPath} from "node:url";

const script = fileURLToPath(new URL("../../../tools/evaluation/compare-registries.ts",import.meta.url));
const sha = (character:string) => character.repeat(40);
const original = {id:"one",split:"dev",repo:"private-repository",base:sha("a"),head:sha("b"),merge_base:sha("a"),
  merge_base_tree:sha("c"),head_tree:sha("d"),changes:[{path:"private-file.ts",status:"modified"}]};

test("registry comparison reports cross-file leakage without disclosing inputs", async t => {
  const dir = mkdtempSync(join(tmpdir(),"perry-registry-comparison-"));
  t.after(() => rmSync(dir,{recursive:true,force:true,maxRetries:3}));
  const first = join(dir,"first.json"), second = join(dir,"second.json");
  const write = (path:string,cases:unknown[]) => writeFileSync(path,JSON.stringify({version:1,cases}));
  const run = (...args:string[]) => spawnSync(process.execPath,[script,...args],{encoding:"utf8",windowsHide:true,timeout:30000});
  const verifyRedacted = (result:ReturnType<typeof run>) => assert.doesNotMatch(result.stdout + result.stderr,/private-repository|private-file|perry-registry-comparison/);
  write(first,[original]);
  write(second,[{...original,id:"two",split:"holdout",base:sha("1"),merge_base:sha("1"),head:sha("2"),merge_base_tree:sha("3"),head_tree:sha("4")}]);
  let result = run(first,second); verifyRedacted(result);
  assert.equal(result.status,0,result.stderr);
  assert.deepEqual(JSON.parse(result.stdout),{version:1,registries:2,cases:2,duplicateIds:0,duplicateRevisions:0,duplicateTreePairs:0,crossSplitHeadTrees:0,crossSplitTrees:0});

  write(second,[{...original,split:"holdout"}]);
  result = run(first,second); verifyRedacted(result);
  assert.equal(result.status,1);
  assert.deepEqual(JSON.parse(result.stdout),{version:1,registries:2,cases:2,duplicateIds:1,duplicateRevisions:1,duplicateTreePairs:1,crossSplitHeadTrees:1,crossSplitTrees:2});

  write(second,[{...original,id:"two",split:"holdout",base:sha("1"),merge_base:sha("1"),head:sha("2"),merge_base_tree:sha("3")}]);
  result = run(first,second); verifyRedacted(result);
  assert.equal(result.status,1);
  assert.equal(JSON.parse(result.stdout).crossSplitHeadTrees,1);

  write(second,[{...original,id:"two",base:sha("1"),merge_base:sha("1"),head:sha("2")}]);
  result = run(first,second); verifyRedacted(result);
  assert.equal(result.status,1);
  assert.equal(JSON.parse(result.stdout).duplicateTreePairs,1);
  assert.equal(JSON.parse(result.stdout).duplicateRevisions,0);

  write(second,[{...original,id:"two",split:"holdout",base:sha("1"),merge_base:sha("1"),head:sha("2"),merge_base_tree:sha("d"),head_tree:sha("4")}]);
  result = run(first,second); verifyRedacted(result);
  assert.equal(result.status,1);
  assert.equal(JSON.parse(result.stdout).crossSplitHeadTrees,0);
  assert.equal(JSON.parse(result.stdout).crossSplitTrees,1);

  for (const raw of ['{"version":1,"version":1,"cases":[]}',JSON.stringify({version:1,cases:[{...original,label:"private-label"}]}),
    JSON.stringify({version:1,cases:[{...original,head:sha("A")}]}),
    JSON.stringify({version:1,cases:[{...original,base:"1".repeat(64),head:"2".repeat(64),merge_base:"1".repeat(64),merge_base_tree:"3".repeat(64),head_tree:"4".repeat(64)}]}),
    "x".repeat(8*1024*1024+1)]) {
    writeFileSync(second,raw);
    result = run(first,second); verifyRedacted(result);
    assert.equal(result.status,2);
    assert.equal(result.stdout,"");
  }
  result = run(first); verifyRedacted(result); assert.equal(result.status,2);
  if (process.platform !== "win32") {
    write(second,[{...original,id:"two",split:"holdout",base:sha("1"),merge_base:sha("1"),head:sha("2"),merge_base_tree:sha("3"),head_tree:sha("4")}]);
    assert.equal(run(first,second).status,0);
    const link = join(dir,"link.json"); symlinkSync(first,link);
    result = run(link,second); verifyRedacted(result); assert.equal(result.status,2);
  }
});
