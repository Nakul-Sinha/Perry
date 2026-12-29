import assert from "node:assert/strict";
import {test} from "node:test";
import type {Octokit} from "@octokit/rest";
import {collectReadiness} from "../src/readiness.ts";
import type {MentionRequest} from "../src/intake.ts";

const r: MentionRequest = {installationId:"5",repoId:"17",owner:"example",repo:"repo",number:3,
  sender:"owner",senderId:"7",commentId:"8",kind:"review",text:"review",isPR:true};
const base = "a".repeat(40), head = "b".repeat(40), merge = "c".repeat(40);
const pull = {id:"PR",number:3,state:"OPEN",baseRefName:"main",baseRefOid:base,headRefOid:head,
  isDraft:false,isMergeQueueEnabled:false,reviewDecision:"APPROVED",mergeable:"MERGEABLE",mergeStateStatus:"CLEAN",
  potentialMergeCommit:{oid:merge,parents:{nodes:[{oid:base},{oid:head}]}}};
const node = {id:"run",__typename:"CheckRun",isRequired:true,name:"build",status:"COMPLETED",conclusion:"FAILURE",checkSuite:{app:{databaseId:17}}};

async function observe(input: {classic?: unknown; error?: boolean; nodes?: object[]; moved?: boolean} = {}) {
  let reads = 0;
  const calls: string[] = [];
  const api = {
    async request(route: string, args: {branch:string; request:{signal:AbortSignal}}) {
      calls.push(route); assert.equal(args.branch,"main"); assert.ok(args.request.signal instanceof AbortSignal);
      if (route.includes("/rules/branches/")) return {data:[],headers:{}};
      if (input.error) throw new Error("synthetic private diagnostic");
      return {data:{strict:true,...(input.classic ?? {checks:[{context:"build",app_id:17}]}) as object},headers:{}};
    },
    async graphql(query: string, vars: {sha:string}) {
      if (query.includes("PerryPull")) return {repository:{databaseId:17,pullRequest:input.moved && ++reads===2 ? {...pull,headRefOid:merge} : pull}};
      return {repository:{databaseId:17,object:{oid:vars.sha,statusCheckRollup:{contexts:{totalCount:(input.nodes ?? [node]).length,
        nodes:input.nodes ?? [node],pageInfo:{hasNextPage:false,endCursor:null}}}}}};
    },
  } as unknown as Octokit;
  const result = await collectReadiness(api,r,{base,head},new AbortController().signal,api);
  assert.ok(calls.some(call=>call.includes("/protection/required_status_checks")));
  return result;
}

test("classic required checks add blockers without establishing full readiness", async () => {
  const failed = await observe();
  assert.equal(failed.checks,"failed"); assert.equal(failed.prerequisites,"unknown");
  assert.equal((await observe({nodes:[{...node,isRequired:false}]})).checks,"failed");
  const missing = await observe({nodes:[{...node,checkSuite:{app:{databaseId:19}}}]});
  assert.equal(missing.checks,"pending"); assert.equal(missing.prerequisites,"unknown");
  assert.equal((await observe({nodes:[{...node,isRequired:false,checkSuite:{app:{databaseId:19}}}]})).checks,"pending");
  assert.equal((await observe({nodes:[{id:"status",__typename:"StatusContext",isRequired:false,context:"build",state:"FAILURE"}]})).checks,"unknown");
  const passing = await observe({nodes:[{...node,conclusion:"SUCCESS"}]});
  assert.equal(passing.checks,"unknown"); assert.equal(passing.prerequisites,"unknown");
});

test("unavailable or malformed classic protection remains unknown without leaking details", async () => {
  for (const fixture of [{error:true},{classic:{checks:"synthetic private diagnostic"}},{classic:{checks:[{context:"build",app_id:"bad"}]}}]) {
    const result = await observe(fixture);
    assert.equal(result.prerequisites,"unknown");
    assert.match(result.limitations.join(" "),/Classic required checks could not be read/);
    assert.doesNotMatch(JSON.stringify(result),/synthetic private diagnostic/);
  }
  const stale = await observe({moved:true});
  assert.equal(stale.freshness,"stale"); assert.equal(stale.checks,"unknown");
});

test("documented contexts-only response does not assume a required App", async () => {
  const classic = {strict:true,contexts:["build"]};
  const ambiguous = await observe({classic,nodes:[{...node,isRequired:false,checkSuite:{app:{databaseId:19}}}]});
  assert.equal(ambiguous.checks,"unknown");
  assert.match(ambiguous.limitations.join(" "),/source of classic required checks could not be verified/);
  const missing = await observe({classic,nodes:[{...node,name:"other",isRequired:false}]});
  assert.equal(missing.checks,"pending");
  assert.equal((await observe({classic,nodes:[{...node,isRequired:true}]})).checks,"unknown");
  assert.equal((await observe({classic,nodes:[{...node,isRequired:false,conclusion:"SUCCESS"}]})).checks,"unknown");
});

test("classic contexts and detailed checks must agree when both are supplied", async () => {
  const checks = [{context:"build",app_id:17}];
  assert.equal((await observe({classic:{contexts:["build"],checks},nodes:[{...node,isRequired:false}]})).checks,"failed");
  for (const contexts of [["build","deploy"],[],["other"]]) {
    const result = await observe({classic:{contexts,checks},nodes:[{...node,isRequired:false}]});
    assert.equal(result.checks,"unknown");
    assert.match(result.limitations.join(" "),/Classic required checks could not be read/);
  }
});

test("any-App requirements with multiple sources do not make an old failure decisive", async () => {
  const classic = {checks:[{context:"build",app_id:-1}]};
  const failure = {...node,isRequired:false,checkSuite:{app:{databaseId:17}}};
  const success = {...node,id:"other-app",isRequired:false,conclusion:"SUCCESS",checkSuite:{app:{databaseId:19}}};
  for (const nodes of [[failure,success],[success,failure]]) {
    const result = await observe({classic,nodes});
    assert.equal(result.checks,"unknown");
    assert.match(result.limitations.join(" "),/ambiguous/);
  }
  const otherFailure = {...node,id:"separate",name:"test",isRequired:true};
  assert.equal((await observe({classic,nodes:[failure,success,otherFailure]})).checks,"unknown");
  const withTest = {checks:[{context:"build",app_id:-1},{context:"test",app_id:17}]};
  assert.equal((await observe({classic:withTest,nodes:[failure,success,otherFailure]})).checks,"failed");
  const specific = {checks:[{context:"build",app_id:17}]};
  assert.equal((await observe({classic:specific,nodes:[failure,success]})).checks,"failed");
});
