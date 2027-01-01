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
  const low:Finding = {...base,title:"Low claim",trigger:"Low trigger",impact:"Low impact",fix:"Low fix",severity:"low",
    evidence:{path:"a.mjs",line:1,sha:"1".repeat(40)}};
  const critical:Finding = {...low,title:"Critical claim",trigger:"Critical trigger",impact:"Critical impact",fix:"Critical fix",
    severity:"critical",evidence:{...low.evidence,line:2}};
  for (const pair of [[low,critical],[critical,low]] as const) {
    const finding:Finding = {...base}, models:Finding[] = [];
    assert.equal(mergeCorroboration(finding,models,pair[0]),"added");
    assert.equal(mergeCorroboration(finding,models,pair[1]),"collapsed");
    assert.equal(finding.severity,"critical");
    assert.deepEqual(finding.evidence,base.evidence);
    assert.deepEqual(finding.verifiedProvider,critical.evidence);
    assert.equal(finding.trigger,critical.trigger);
    assert.equal(finding.impact,critical.impact);
    assert.equal(finding.fix,critical.fix);
    assert.equal(mergeCorroboration(finding,models,critical),"duplicate");
    assert.throws(() => mergeCorroboration(finding,models,{...low,id:"different"}));
  }
});

test("lower or equal corroboration keeps the static finding wording", () => {
  const base:Finding = {id:"esm-export:a.mjs:value",title:"Missing export",trigger:"Static trigger",impact:"Static impact",fix:"Static fix",
    severity:"medium",evidence:{path:"caller.mjs",line:1,sha:"1".repeat(40)}};
  const models:Finding[] = [];
  for (const severity of ["low","medium"] as const) {
    mergeCorroboration(base,models,{...base,trigger:"Model trigger",impact:"Model impact",fix:"Model fix",severity,
      evidence:{path:"a.mjs",line:2,sha:"1".repeat(40)}});
    assert.equal(base.trigger,"Static trigger");
    assert.equal(base.impact,"Static impact");
    assert.equal(base.fix,"Static fix");
    assert.equal(base.severity,"medium");
  }
});
