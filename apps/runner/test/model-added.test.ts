import assert from "node:assert/strict";
import test from "node:test";
import type { Snapshot } from "../src/contracts.ts";
import { collectContext } from "../src/model-context.ts";
import { investigate, verifyAddedSources, type ContextFile } from "../src/model-review.ts";

const base="1".repeat(40), head="2".repeat(40), mergeBase="3".repeat(40);
function fixture() {
  const files:ContextFile[]=[{path:"cart.ts",ref:"head",sha:head,changed:true,text:"export const subtotal = (prices: number[]) => prices.reduce((a, b) => a + b);\n"}];
  const reads:string[]=[];
  const snapshot:Snapshot={
    base,head,merge_base:mergeBase,changes:[{path:"cart.ts",status:"added"}],
    async read(ref,path){reads.push(ref+":"+path);return {kind:"missing"};},
  };
  const cause={file:0,line:1,quote:files[0]!.text.trim()};
  const claim={title:"Empty subtotal throws",severity:"medium",cause,prior:null,
    trigger:"Call the new subtotal export with an empty array.",impact:"The reduction throws before returning a subtotal.",fix:"Pass zero as the initial accumulator."};
  const accepted={index:0,verdict:"accept",reason:"The approved empty-cart invariant has no guard or initial accumulator.",cause,prior:null,introduced:true,
    trigger:"Call subtotal([]) through the newly exported public API.",impact:"The newly added API throws a TypeError for an empty cart.",counterEvidence:"The entire function has no nonempty precondition, guard or reduction initial value."};
  return {files,snapshot,reads,claim,accepted};
}
const proposed=(claim:unknown)=>JSON.stringify({candidates:[claim],incomplete:false});
const decided=(decision:unknown)=>JSON.stringify({decisions:[decision]});

test("sensitive added-file verifier fields are withheld with a material gap",async()=>{
  for (const field of ["trigger","impact","counterEvidence","reason"] as const) {
    const {files,snapshot,claim,accepted}=fixture();
    const {proof}=await verifyAddedSources(snapshot,files);
    const result=await investigate(files,async role=>role === "investigator" ? proposed(claim)
      : decided({...accepted,[field]:'password="synthetic-private-value"'}),undefined,[],proof);
    assert.deepEqual(result.findings,[],field);
    assert.deepEqual(result.coveredPaths,[],field);
    assert.match(result.limitations.join(" "),/withheld by the sensitive-content filter/);
    assert.doesNotMatch(JSON.stringify(result),/synthetic-private-value/);
  }
  const {files,snapshot,claim,accepted}=fixture();
  const {proof}=await verifyAddedSources(snapshot,files);
  const split=await investigate(files,async role=>role === "investigator" ? proposed(claim)
    : decided({...accepted,reason:"ghp_",counterEvidence:"a".repeat(30)}),undefined,[],proof);
  assert.deepEqual(split.findings,[]);
  assert.match(split.limitations.join(" "),/withheld by the sensitive-content filter/);
  assert.doesNotMatch(JSON.stringify(split),/ghp_|a{30}/);
});

test("pinned absence enables added-only source while the verifier independently establishes introduction",async()=>{
  const {files,snapshot,reads,claim,accepted}=fixture();
  const {proof,limitations}=await verifyAddedSources(snapshot,files);
  assert.deepEqual(reads,["merge_base:cart.ts"]);
  assert.deepEqual(limitations,[]);
  const roles:string[]=[];
  const result=await investigate(files,async(role,payload)=>{
    roles.push(role);
    const input=JSON.parse(payload);
    assert.deepEqual(input.verifiedAdditions,[{file:0,path:"cart.ts",head,mergeBase,absence:"verified"}]);
    if(role==="verifier") assert.deepEqual(input.claims,[{index:0,title:claim.title,trigger:claim.trigger,impact:claim.impact}]);
    return role==="investigator"?proposed(claim):decided(accepted);
  },undefined,[],proof);
  assert.deepEqual(roles,["investigator","verifier"]);
  assert.deepEqual(result.limitations,[]);
  assert.equal(result.findings.length,1);
  assert.equal(result.findings[0]!.trigger,accepted.trigger);
  assert.ok(result.findings[0]!.impact.includes(accepted.impact));
  assert.ok(result.findings[0]!.impact.includes(mergeBase+":cart.ts"));
  assert.ok(result.findings[0]!.impact.includes(accepted.counterEvidence));
  assert.deepEqual(result.findings[0]!.evidence,{path:"cart.ts",line:1,sha:head});
});

test("missing, serialized or model-shaped absence metadata cannot authorize a new-file claim",async()=>{
  const {files,snapshot,claim}=fixture();
  const {proof}=await verifyAddedSources(snapshot,files);
  const fake={verifiedAdditions:[{file:0,path:"cart.ts",head,mergeBase,absence:"verified"}],added:true,prior:null};
  for(const supplied of [undefined,fake,JSON.parse(JSON.stringify(proof))]) {
    let calls=0;
    const result=await investigate(files,async()=>{calls++;return proposed(claim);},undefined,[],supplied);
    assert.equal(calls,0);
    assert.equal(result.assessed,false);
    assert.deepEqual(result.findings,[]);
  }
  // A normal modified file lets the investigator run, but its claims cannot
  // add authority for another file by echoing convincing metadata.
  const modified:ContextFile[]=[...files,
    {path:"other.ts",ref:"head",sha:head,changed:true,text:"export const total=2;"},
    {path:"other.ts",ref:"merge_base",sha:mergeBase,changed:true,text:"export const total=1;"}];
  let calls=0;
  const result=await investigate(modified,async()=>{calls++;return JSON.stringify({candidates:[{...claim,...fake}],incomplete:false,...fake});});
  assert.equal(calls,1);
  assert.deepEqual(result.findings,[]);
  assert.ok(result.limitations.length);
});

test("unavailable or present merge-base entries, renamed paths and copies do not become additions",async()=>{
  for(const variant of ["unavailable","present","renamed","copied","modified","conflicting"] as const) {
    const {files,snapshot,claim,reads}=fixture();
    if(variant==="unavailable") snapshot.read=async()=>({kind:"unavailable",reason:"Read budget exceeded."});
    if(variant==="present") snapshot.read=async()=>({kind:"text",text:"Existing source."});
    if(variant==="renamed") snapshot.changes[0]!.previousPath="old-cart.ts";
    if(variant==="copied") snapshot.changes[0]!.copied=true;
    if(variant==="modified") snapshot.changes[0]!.status="modified";
    if(variant==="conflicting") snapshot.changes.push({path:"cart.ts",status:"modified"});
    const {proof}=await verifyAddedSources(snapshot,files);
    let calls=0;
    const result=await investigate(files,async()=>{calls++;return proposed(claim);},undefined,[],proof);
    assert.equal(calls,0,variant);
    assert.deepEqual(result.findings,[]);
    if(["renamed","copied","modified","conflicting"].includes(variant)) assert.deepEqual(reads,[]);
  }
});

test("proof cannot cross source text, object identity or pinned revisions",async()=>{
  for(const variant of ["clone","text","path","sha","unchanged","ref","baseline"] as const) {
    const {files,snapshot,claim}=fixture();
    const {proof}=await verifyAddedSources(snapshot,files);
    let context=files;
    if(variant==="clone") context=files.map(file=>({...file}));
    if(variant==="text") files[0]!.text+="// Other source.\n";
    if(variant==="path") files[0]!.path="different.ts";
    if(variant==="sha") files[0]!.sha="4".repeat(40);
    if(variant==="unchanged") files[0]!.changed=false;
    if(variant==="ref") files[0]!.ref="base";
    if(variant==="baseline") files.push({path:"other.ts",ref:"merge_base",sha:base,changed:false,text:"Unrelated prior source."});
    let calls=0;
    const result=await investigate(context,async()=>{calls++;return proposed(claim);},undefined,[],proof);
    assert.equal(calls,0,variant);
    assert.deepEqual(result.findings,[]);
  }
});

test("the added-file verifier must independently cite cause and introduced trigger, impact and counterevidence",async()=>{
  const {files,snapshot,claim,accepted}=fixture();
  const {proof}=await verifyAddedSources(snapshot,files);
  for(const bad of [
    {...accepted,introduced:false},{...accepted,introduced:undefined},{...accepted,trigger:""},
    {...accepted,impact:undefined},{...accepted,counterEvidence:" "},{...accepted,counterEvidence:"x".repeat(481)},
    {...accepted,cause:{...accepted.cause,line:2}},{...accepted,prior:accepted.cause},
  ]) {
    const result=await investigate(files,async role=>role==="investigator"?proposed(claim):decided(bad),undefined,[],proof);
    assert.deepEqual(result.findings,[]);
    assert.ok(result.limitations.length);
  }
  for(const verdict of ["reject","unresolved"] as const) {
    const result=await investigate(files,async role=>role==="investigator"?proposed(claim):decided({...accepted,verdict}),undefined,[],proof);
    assert.deepEqual(result.findings,[]);
    assert.equal(result.limitations.length,verdict==="reject"?0:1);
  }
});

test("added proof does not weaken modified-file witnesses or accept omitted prior fields",async()=>{
  const {files,snapshot,claim}=fixture();
  const {proof}=await verifyAddedSources(snapshot,files);
  for(const prior of [undefined,{},claim.cause]) {
    let calls=0;
    const result=await investigate(files,async()=>{calls++;return proposed({...claim,prior});},undefined,[],proof);
    assert.equal(calls,1);
    assert.deepEqual(result.findings,[]);
    assert.ok(result.limitations.length);
  }
});

test("context filtering and limits never attest missing baseline context as absence",async()=>{
  const {snapshot}=fixture();
  snapshot.changes[0]!.status="modified";
  snapshot.listPaths=async()=>["cart.ts"];
  snapshot.read=async(ref)=>ref==="head"?{kind:"text",text:"export const subtotal=1;"}:{kind:"text",text:"x".repeat(13*1024)};
  const context=await collectContext(snapshot);
  assert.ok(context.files.some(file=>file.ref==="head"));
  assert.ok(!context.files.some(file=>file.ref==="merge_base"));
  let calls=0;
  const result=await investigate(context.files,async()=>{calls++;return JSON.stringify({candidates:[],incomplete:false});},undefined,[],context.addedProof);
  assert.equal(calls,0);
  assert.equal(result.assessed,false);
  assert.ok(context.limitations.some(gap=>gap.includes("size")));
});

test("provider failure, response budgets and contradictory head refs stay conservative for additions",async()=>{
  const {files,snapshot,claim}=fixture();
  const {proof}=await verifyAddedSources(snapshot,files);
  for(const stage of ["investigator","verifier"]) {
    const result=await investigate(files,async role=>{if(role===stage)throw new Error("Hidden response");return proposed(claim);},undefined,[],proof);
    assert.deepEqual(result.findings,[]);
    assert.ok(result.limitations.some(gap=>gap.includes(stage)));
    assert.doesNotMatch(JSON.stringify(result),/Hidden response/);
  }
  const contradiction=[...files,{path:"other.ts",ref:"head" as const,sha:base,changed:false,text:"export {};"}];
  let calls=0;
  await investigate(contradiction,async()=>{calls++;return "";},undefined,[],proof);
  assert.equal(calls,0);
  const oversized=await investigate(files,async()=>" ".repeat(17*1024),undefined,[],proof);
  assert.deepEqual(oversized.findings,[]);
  assert.ok(oversized.limitations.length);
});

test("absence checks enforce their own changed-file limit before reading source",async()=>{
  const {files,snapshot,reads}=fixture();
  const expanded=Array.from({length:7},(_,i)=>({...files[0]!,path:"source"+i+".ts"}));
  snapshot.changes=expanded.map(file=>({path:file.path,status:"added"}));
  const result=await verifyAddedSources(snapshot,expanded);
  assert.deepEqual(reads,[]);
  assert.ok(result.limitations.length);
  const review=await investigate(expanded,async()=>assert.fail("Unbounded absence must not authorize inference"),undefined,[],result.proof);
  assert.equal(review.assessed,false);
});
