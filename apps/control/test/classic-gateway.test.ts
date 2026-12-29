import assert from "node:assert/strict";
import {generateKeyPairSync} from "node:crypto";
import {test} from "node:test";
import {GitHubGateway} from "../src/github.ts";
import type {MentionRequest} from "../src/intake.ts";

const key = generateKeyPairSync("rsa",{modulusLength:2048}).privateKey.export({type:"pkcs8",format:"pem"}).toString();
const r: MentionRequest = {installationId:"5",repoId:"17",owner:"Example",repo:"Tool",number:3,
  sender:"owner",senderId:"7",commentId:"11",kind:"review",text:"review",isPR:true};
const base="a".repeat(40), head="b".repeat(40), merge="c".repeat(40);
const pull = {id:"PR",number:3,state:"OPEN",baseRefName:"main",baseRefOid:base,headRefOid:head,isDraft:false,
  isMergeQueueEnabled:false,reviewDecision:"APPROVED",mergeable:"MERGEABLE",mergeStateStatus:"CLEAN",
  potentialMergeCommit:{oid:merge,parents:{nodes:[{oid:base},{oid:head}]}}};

function fixture(options: {denied?:boolean; pass?:boolean; wrongRepo?:boolean} = {}) {
  const calls: string[] = [];
  const gateway = new GitHubGateway({appId:"19",botId:"9",privateKey:key}, {fetch:async (input,init) => {
    const req = new Request(input,init), url = new URL(req.url), route = `${req.method} ${url.pathname}`;
    calls.push(route); assert.equal(url.origin,"https://api.github.com");
    if (route === "POST /app/installations/5/access_tokens") {
      const body = await req.json();
      assert.deepEqual(body.repository_ids,[17]); assert.equal(body.permissions,undefined);
      return Response.json({token:"synthetic-installation",expires_at:new Date(Date.now()+3600000).toISOString(),
        permissions:{metadata:"read",issues:"write"},repositories:[{id:17}],repository_selection:"selected"});
    }
    if (route === "GET /installation/repositories") return Response.json({total_count:1,repositories:[{id:options.wrongRepo ? 18 : 17}]});
    if (route === "GET /repos/Example/Tool") return Response.json({id:17,full_name:"Example/Tool"});
    if (route === "GET /repos/Example/Tool/rules/branches/main") return Response.json([]);
    if (route === "GET /repos/Example/Tool/branches/main/protection/required_status_checks") {
      return options.denied ? Response.json({message:"synthetic denial"},{status:403}) : Response.json({strict:true,checks:[{context:"build",app_id:17}]});
    }
    if (route === "POST /graphql") {
      const {query,variables} = await req.json();
      assert.equal(variables.owner,"Example"); assert.equal(variables.repo,"Tool");
      if (query.includes("PerryPull")) return Response.json({data:{repository:{databaseId:17,pullRequest:pull}}});
      const node = {id:"check",__typename:"CheckRun",isRequired:false,name:"build",status:"COMPLETED",
        conclusion:options.pass ? "SUCCESS" : "FAILURE",checkSuite:{app:{databaseId:17}}};
      return Response.json({data:{repository:{databaseId:17,object:{oid:variables.sha,statusCheckRollup:{contexts:{
        totalCount:1,nodes:[node],pageInfo:{hasNextPage:false,endCursor:null}}}}}}});
    }
    throw new Error("Unexpected synthetic route");
  }});
  return {gateway,calls};
}

test("gateway observes classic protection using its existing scoped installation", async () => {
  const observed = fixture();
  const failed = await observed.gateway.readiness(r,{base,head},new AbortController().signal);
  assert.equal(failed.checks,"failed"); assert.equal(failed.prerequisites,"unknown");
  assert.ok(observed.calls.includes("GET /repos/Example/Tool/branches/main/protection/required_status_checks"));
  const passed = await fixture({pass:true}).gateway.readiness(r,{base,head},new AbortController().signal);
  assert.equal(passed.checks,"unknown"); assert.equal(passed.prerequisites,"unknown");
  const denied = await fixture({denied:true}).gateway.readiness(r,{base,head},new AbortController().signal);
  assert.equal(denied.checks,"unknown"); assert.equal(denied.prerequisites,"unknown");
  assert.match(denied.limitations.join(" "),/Classic required checks could not be read/);
  const wrong = fixture({wrongRepo:true});
  assert.equal((await wrong.gateway.readiness(r,{base,head},new AbortController().signal)).freshness,"unknown");
  assert.ok(!wrong.calls.some(call=>call.includes("/protection/required_status_checks")));
});
