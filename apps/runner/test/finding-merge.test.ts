import assert from "node:assert/strict";
import {test} from "node:test";
import {mergeCorroboration, mergeFinding} from "../src/finding-merge.ts";
import type {Finding} from "../src/contracts.ts";

test("merge uses host IDs and preserves distinct same-line findings", () => {
  const original:Finding = {id:"model:a.ts:1",title:"Bug",trigger:"Call it",impact:"Fails",fix:"Fix it",severity:"low",
    evidence:{path:"a.ts",line:1,sha:"1".repeat(40)}};
  const findings:Finding[] = [];
  assert.equal(mergeFinding(findings,original),"added");
  assert.equal(mergeFinding(findings,{...original}),"duplicate");
  assert.equal(mergeFinding(findings,{...original,id:"another",severity:"high"}),"added");
  assert.equal(findings.length,2);
  assert.equal(mergeFinding(findings,{...original,title:"Other claim",severity:"critical"}),"collapsed");
  assert.equal(findings.length,2);
  assert.equal(findings[0]!.severity,"critical");
  assert.equal(findings[0]!.title,"Other claim");
  assert.equal(mergeFinding(findings,original),"collapsed");
  assert.equal(findings[0]!.severity,"critical");
});

test("static corroboration retains the strongest model evidence in either order", () => {
  const base:Finding = {id:"esm-export:a.mjs:value",title:"Missing export",trigger:"Import it",impact:"Fails",fix:"Restore it",
    severity:"medium",evidence:{path:"caller.mjs",line:1,sha:"1".repeat(40)}};
  const low:Finding = {...base,title:"Low claim",severity:"low",evidence:{path:"a.mjs",line:1,sha:"1".repeat(40)}};
  const critical:Finding = {...low,title:"Critical claim",severity:"critical",evidence:{...low.evidence,line:2}};
  for (const pair of [[low,critical],[critical,low]] as const) {
    const finding:Finding = {...base}, models:Finding[] = [];
    assert.equal(mergeCorroboration(finding,models,pair[0]),"added");
    assert.equal(mergeCorroboration(finding,models,pair[1]),"collapsed");
    assert.equal(finding.severity,"critical");
    assert.deepEqual(finding.evidence,base.evidence);
    assert.deepEqual(finding.verifiedProvider,critical.evidence);
    assert.equal(mergeCorroboration(finding,models,critical),"duplicate");
    assert.throws(() => mergeCorroboration(finding,models,{...low,id:"different"}));
  }
});
