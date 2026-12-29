import assert from "node:assert/strict";
import test from "node:test";
import type {Octokit} from "@octokit/rest";
import {collectReadiness,reviseReadiness} from "../src/readiness.ts";
import type {MentionRequest} from "../src/intake.ts";
import {assessmentFixture} from "./support/assessment.ts";
import {checkReview,type ReviewWatch} from "../src/worker.ts";

const refs={base:"a".repeat(40),head:"b".repeat(40)}, merge="c".repeat(40);
const request:MentionRequest={installationId:"5",repoId:"17",owner:"fixture",repo:"demo",number:3,
  sender:"owner",senderId:"7",commentId:"8",kind:"review",text:"review",isPR:true};
const pull={id:"PR",number:3,state:"OPEN",baseRefName:"main",baseRefOid:refs.base,headRefOid:refs.head,
  isDraft:false,isMergeQueueEnabled:false,reviewDecision:"APPROVED",mergeable:"MERGEABLE",mergeStateStatus:"CLEAN",
  potentialMergeCommit:{oid:merge,parents:{nodes:[{oid:refs.base},{oid:refs.head}]}}};
const node={id:"run",__typename:"CheckRun",isRequired:true,name:"build",status:"COMPLETED",conclusion:"FAILURE",checkSuite:{app:{databaseId:17}}};
const entry=(context="build",integration_id=17)=>({context,integration_id});
type RuleEntry=ReturnType<typeof entry>;
type Classic={checks:{context:string; app_id:number | null}[]; strict?:boolean} | {contexts:string[]; strict?:boolean};

function fixture(options:{rules?:[RuleEntry[],RuleEntry[]];rulesStrict?:[boolean|null,boolean|null];classic?:[Classic,Classic];failRules?:boolean;failClassic?:boolean;failInitialRules?:boolean;failInitialClassic?:boolean;
  moved?:boolean; testMergeMoved?:boolean; signal?:AbortController; noClassic?:boolean}={}) {
  let ruleReads=0, classicReads=0, pullReads=0;
  const rules=options.rules ?? [[entry()],[entry()]];
  const classic=options.classic ?? [{checks:[{context:"build",app_id:17}]},{checks:[{context:"build",app_id:17}]}];
  const api={
    async request(route:string) {
      if (route.includes("/rules/branches/")) {
        const index=ruleReads++;
        if (options.failRules && index === 1 || options.failInitialRules && index === 0) throw new Error("private diagnostic");
        if (options.signal && index === 1) options.signal.abort();
        return {data:[{type:"required_status_checks",parameters:{strict_required_status_checks_policy:options.rulesStrict?.[Math.min(index,1)] ?? (options.rulesStrict ? null : true),required_status_checks:rules[Math.min(index,1)]}}],headers:{}};
      }
      const index=classicReads++;
      if (options.failClassic && index === 1 || options.failInitialClassic && index === 0) throw new Error("private diagnostic");
      return {data:{strict:true,...classic[Math.min(index,1)]},headers:{}};
    },
    async graphql(query:string, variables:{sha:string}) {
      if (query.includes("PerryPull")) {
        const call=++pullReads;
        return {repository:{databaseId:17,pullRequest:options.moved && call === 3 ? {...pull,headRefOid:merge}
          : options.testMergeMoved && call === 3 ? {...pull,potentialMergeCommit:null} : pull}};
      }
      return {repository:{databaseId:17,object:{oid:variables.sha,statusCheckRollup:{contexts:{totalCount:1,
        nodes:[node],pageInfo:{hasNextPage:false,endCursor:null}}}}}};
    },
  } as unknown as Octokit;
  return {run:()=>collectReadiness(api,request,refs,options.signal?.signal ?? new AbortController().signal,options.noClassic ? undefined : api),
    reads:()=>({ruleReads,classicReads,pullReads})};
}

test("stable and reordered complete policies retain verified failed checks without promoting readiness", async () => {
  const first=fixture(), facts=await first.run();
  assert.equal(facts.checks,"failed"); assert.equal(facts.checkSha,merge); assert.equal(facts.prerequisites,"unknown");
  assert.deepEqual(first.reads(),{ruleReads:2,classicReads:2,pullReads:3});
  const reverse=fixture({rules:[[entry(),entry("test",19)],[entry("test",19),entry()]],
    classic:[{checks:[{context:"build",app_id:17},{context:"test",app_id:19}]},{checks:[{context:"test",app_id:19},{context:"build",app_id:17}]}]});
  assert.equal((await reverse.run()).checks,"failed");
});

test("policy additions, removals and source changes discard stale check blockers", async () => {
  for (const options of [
    {rules:[[entry()],[]] as [RuleEntry[],RuleEntry[]]},
    {rules:[[],[entry()]] as [RuleEntry[],RuleEntry[]]},
    {rules:[[entry()],[entry("build",19)]] as [RuleEntry[],RuleEntry[]]},
    {rules:[[entry("build",0)],[entry("build",0)]] as [RuleEntry[],RuleEntry[]]},
    {rules:[[entry("build",-1)],[entry("build",-1)]] as [RuleEntry[],RuleEntry[]]},
    {rulesStrict:[true,false] as [boolean,boolean]}, {rulesStrict:[null,null] as [null,null]},
    {classic:[{checks:[{context:"build",app_id:17}]},{checks:[]}] as [Classic,Classic]},
    {classic:[{checks:[{context:"build",app_id:17}]},{checks:[{context:"build",app_id:19}]}] as [Classic,Classic]},
    {classic:[{checks:[{context:"build",app_id:17}]},{contexts:["build"]}] as [Classic,Classic]},
    {classic:[{checks:[{context:"build",app_id:17}],strict:true},{checks:[{context:"build",app_id:17}],strict:false}] as [Classic,Classic]},
    {classic:[{checks:[{context:"build",app_id:17}]},{checks:[{context:"build",app_id:17}],strict:undefined}] as [Classic,Classic]},
    {failRules:true},{failClassic:true},{failInitialRules:true},{failInitialClassic:true},{noClassic:true},
  ]) {
    const facts=await fixture(options).run();
    assert.equal(facts.checks,"unknown"); assert.equal(facts.checkSha,null);
    assert.match(facts.limitations.join(" "),/policies changed or could not be verified/);
    assert.doesNotMatch(JSON.stringify(facts),/private diagnostic/);
    const published=reviseReadiness(assessmentFixture(refs),facts).summary;
    assert.match(published,/HOLD/); assert.doesNotMatch(published,/DO NOT MERGE|\*\*MERGE/);
  }
});

test("a stale GraphQL required failure without matching explicit policy is unknown", async () => {
  const facts=await fixture({rules:[[],[]],classic:[{checks:[]},{checks:[]}]}).run();
  assert.equal(facts.checks,"unknown");
  assert.match(facts.limitations.join(" "),/lacked compatible explicit policy/);
  assert.match(reviseReadiness(assessmentFixture(refs),facts).summary,/HOLD/);
});

test("the final PR fence rejects moved refs and regenerated test merges", async () => {
  const moved=await fixture({moved:true}).run();
  assert.equal(moved.freshness,"stale"); assert.equal(moved.checks,"unknown");
  const changed=await fixture({testMergeMoved:true}).run();
  assert.equal(changed.checks,"unknown"); assert.equal(changed.checkSha,null);
  assert.match(changed.limitations.join(" "),/test merge changed/);
});

test("cancellation during the second policy read propagates instead of producing an observation", async () => {
  const stop=new AbortController();
  await assert.rejects(fixture({signal:stop}).run(),{name:"AbortError"});
});

test("a same-SHA refresh publishes a conservative summary when policy changes", async () => {
  const previous=await fixture().run();
  const changed=fixture({rules:[[entry()],[]]});
  const assessment=assessmentFixture(refs);
  let published="", started=0, finished=0;
  const watch:ReviewWatch={request,refs,observed:null,summary:"101",findings:"102",signal:new AbortController().signal,
    assessmentSummary:"source",codeAssessment:assessment,readiness:reviseReadiness(assessment,previous),pendingReadiness:null,
    async begin(){return false;},async beginReadiness(revision){started++;this.pendingReadiness=revision;return true;},
    async finishReadiness(){finished++;this.readiness=this.pendingReadiness;this.pendingReadiness=null;}};
  const gateway={async observeReview(){return {...refs,closed:false};}, async invalidateSlot(){assert.fail("No source invalidation expected");},
    async readiness(){return changed.run();},async refreshSummary(_r:unknown,id:string,_refs:unknown,body:string){
      assert.equal(id,"101");published=body;return null;}};
  assert.equal(await checkReview(watch,gateway),false);
  assert.equal(started,1); assert.equal(finished,1);
  assert.match(published,/HOLD/); assert.doesNotMatch(published,/DO NOT MERGE|\*\*MERGE/);
  assert.match(published,/policies changed or could not be verified/);
});
