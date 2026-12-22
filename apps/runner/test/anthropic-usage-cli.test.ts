import assert from "node:assert/strict";
import {execFileSync, spawnSync} from "node:child_process";
import {mkdtempSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {test} from "node:test";
import {fileURLToPath, pathToFileURL} from "node:url";

const cli = fileURLToPath(new URL("../src/index.ts", import.meta.url));

test("public review records observed Anthropic usage across investigation and verification", {timeout:120_000}, t => {
  const repo = mkdtempSync(join(tmpdir(), "perry-anthropic-usage-"));
  t.after(() => rmSync(repo, {recursive:true,force:true,maxRetries:3}));
  const gitEnv = {PATH:process.env.PATH, SystemRoot:process.env.SystemRoot, TEMP:process.env.TEMP, TMP:process.env.TMP,
    GIT_CONFIG_GLOBAL:"/dev/null", GIT_CONFIG_NOSYSTEM:"1"};
  const git = (...args:string[]) => execFileSync("git", ["-C",repo,...args], {env:gitEnv,encoding:"utf8",windowsHide:true}).trim();
  git("init","--template=","-q"); git("config","core.autocrlf","false");
  writeFileSync(join(repo,"cart.mjs"),"export const subtotal = prices => prices.reduce((a, b) => a + b, 0);\n");
  git("add","."); git("-c","user.name=Fixture","-c","user.email=fixture@example.invalid","commit","-qm","record initial subtotal");
  const base = git("rev-parse","HEAD");
  writeFileSync(join(repo,"cart.mjs"),"export const subtotal = prices => prices.reduce((a, b) => a + b);\n");
  git("add","."); git("-c","user.name=Fixture","-c","user.email=fixture@example.invalid","commit","-qm","change subtotal function");
  const head = git("rev-parse","HEAD");
  const transport = join(repo,"transport.mjs");
  writeFileSync(transport, `
let call=0;
globalThis.fetch=async(url,init)=>{
  if(url!=="https://api.anthropic.com/v1/messages") throw Error("unexpected endpoint");
  const req=new Request(url,init);
  if(req.headers.get("authorization")!=="Bearer synthetic-private-key") throw Error("invalid synthetic request");
  const data=await req.json(), input=JSON.parse(data.messages[0].content), files=input.files;
  call++;
  if(call>2) throw Error("unexpected extra call");
  if(call===2 && process.env.PERRY_USAGE_SCENARIO==="failure") return new Response("synthetic-private-response",{status:503});
  if(call===2 && process.env.PERRY_USAGE_SCENARIO==="cancel") await new Promise((resolve,reject)=>{
    if(init.signal.aborted) return reject(init.signal.reason);
    init.signal.addEventListener("abort",()=>reject(init.signal.reason),{once:true});
    setImmediate(()=>process.emit("SIGTERM"));
  });
  const citation=ref=>{const file=files.findIndex(x=>x.path==="cart.mjs"&&x.ref===ref);if(file<0)throw Error("missing context");return {file,line:1,quote:files[file].text.trim()};};
  const cause=citation("head"), prior=citation("merge_base");
  const result=input.claims ? {decisions:[{index:0,verdict:"accept",reason:"The initial value was removed.",cause,prior}]} :
    {candidates:[{title:"Empty cart fails",severity:"medium",trigger:"Pass an empty cart.",impact:"Reduction throws.",fix:"Restore zero initial value.",cause,prior}],incomplete:false};
  const response={stop_reason:"end_turn",model:call===2&&process.env.PERRY_USAGE_SCENARIO==="mismatch"?"synthetic-private-key":"fixture-model-2026-01-01",
    content:[{type:"text",text:JSON.stringify(result)}]};
  response.usage={input_tokens:call===1?10:20,output_tokens:call===1?3:7,cache_creation_input_tokens:2,cache_read_input_tokens:3};
  if(call===2&&process.env.PERRY_USAGE_SCENARIO==="partial") delete response.usage.cache_read_input_tokens;
  if(call===2&&process.env.PERRY_USAGE_SCENARIO==="null-cache") response.usage.cache_creation_input_tokens=null;
  return Response.json(response);
};`);
  for (const scenario of ["complete","partial","null-cache","mismatch","failure","cancel"]) {
    const result = spawnSync(process.execPath,[cli,"review","--repo",repo,"--base",base,"--head",head,"--anthropic-model","fixture-model","--json"],{
      env:{...gitEnv,NODE_OPTIONS:"--import="+pathToFileURL(transport).href,ANTHROPIC_API_KEY:"synthetic-private-key",PERRY_USAGE_SCENARIO:scenario},
      encoding:"utf8",timeout:60_000,windowsHide:true,
    });
    assert.equal(result.status,scenario==="cancel"?1:0, result.stderr);
    assert.doesNotMatch(result.stdout+result.stderr,/synthetic-private-key|synthetic-private-response/);
    const assessment = JSON.parse(result.stdout).assessment;
    if (scenario==="cancel") assert.equal(assessment.status,"canceled");
    const provenance = assessment.provenance;
    assert.equal(provenance.backend,"anthropic");
    assert.equal(provenance.requestedModel,"fixture-model");
    assert.equal(provenance.actualModel,scenario==="mismatch"||scenario==="failure"||scenario==="cancel"?null:"fixture-model-2026-01-01");
    assert.deepEqual(provenance.usage,scenario==="partial"||scenario==="null-cache"
      ? {status:"partial",inputTokens:15,outputTokens:10} : scenario==="failure"||scenario==="cancel"
      ? {status:"partial",inputTokens:15,outputTokens:3} : {status:"reported",inputTokens:40,outputTokens:10});
  }
});
