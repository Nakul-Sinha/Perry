import assert from "node:assert/strict";
import {execFileSync, spawnSync} from "node:child_process";
import {mkdtempSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {test} from "node:test";
import {fileURLToPath, pathToFileURL} from "node:url";

const cli = fileURLToPath(new URL("../src/index.ts", import.meta.url));

test("opt-in question usage preserves default output and reports only observed counts", {timeout:120_000}, t => {
  const repo = mkdtempSync(join(tmpdir(), "perry-question-usage-"));
  t.after(() => rmSync(repo, {recursive:true,force:true,maxRetries:3}));
  const env = {PATH:process.env.PATH, SystemRoot:process.env.SystemRoot, TEMP:process.env.TEMP, TMP:process.env.TMP,
    GIT_CONFIG_GLOBAL:"/dev/null", GIT_CONFIG_NOSYSTEM:"1"};
  const git = (...args:string[]) => execFileSync("git", ["-C",repo,...args], {env,encoding:"utf8",windowsHide:true}).trim();
  git("init","--template=","-q");
  writeFileSync(join(repo,"cart.mjs"),"export const subtotal = prices => prices.reduce((a, b) => a + b, 0);\n");
  git("add","."); git("-c","user.name=Fixture","-c","user.email=fixture@example.invalid","commit","-qm","record initial subtotal");
  const head = git("rev-parse","HEAD");
  const transport = join(repo,"transport.mjs");
  writeFileSync(transport, `
globalThis.fetch=async(url,init)=>{
  if(url!=="https://api.openai.com/v1/responses") throw Error("unexpected endpoint");
  if(process.env.SCENARIO==="cancel") await new Promise((resolve,reject)=>{
    init.signal.addEventListener("abort",()=>reject(init.signal.reason),{once:true});
    setImmediate(()=>process.emit("SIGTERM"));
  });
  const result={status:process.env.SCENARIO==="incomplete"?"incomplete":"completed",model:process.env.SCENARIO==="mismatch"?"synthetic-private-key":"fixture-model-2026-01-01",
    output:[{type:"message",status:"completed",role:"assistant",content:[{type:"output_text",text:JSON.stringify({answer:"It sums prices.",citations:[0]})}]}]};
  if(process.env.SCENARIO!=="missing") result.usage={input_tokens:10,output_tokens:process.env.SCENARIO==="partial"?-1:3};
  return Response.json(result);
};`);
  const run = (scenario:string, extra:string[] = ["--usage"], model = true) => spawnSync(process.execPath,
    [cli,"ask","--repo",repo,"--base",head,"--head",head,"--question","Where is subtotal computed?","--json",
      ...(model ? ["--openai-model","fixture-model"] : []),...extra],
    {env:{...env,NODE_OPTIONS:"--import="+pathToFileURL(transport).href,OPENAI_API_KEY:"synthetic-private-key",SCENARIO:scenario},
      encoding:"utf8",timeout:60_000,windowsHide:true});
  for (const scenario of ["complete","partial","missing","mismatch","incomplete","cancel","no-model","default"]) {
    const result = run(scenario,scenario === "default" ? [] : ["--usage"],scenario !== "no-model");
    assert.equal(result.status,scenario === "cancel" ? 1 : 0,result.stderr);
    assert.doesNotMatch(result.stdout + result.stderr,/synthetic-private-key/);
    const value = JSON.parse(result.stdout);
    if (scenario === "default") { assert.deepEqual(Object.keys(value),["answer"]); continue; }
    assert.equal(value.usageVersion,1);
    assert.equal(value.actualModel,["complete","partial","missing","incomplete"].includes(scenario) ? "fixture-model-2026-01-01" : null);
    assert.deepEqual(value.usage,scenario === "partial" ? {status:"partial",inputTokens:10,outputTokens:null}
      : ["complete","mismatch","incomplete"].includes(scenario) ? {status:"reported",inputTokens:10,outputTokens:3} : {status:"unavailable"});
    if (scenario === "incomplete") assert.match(value.answer,/model answer was unavailable/);
    if (scenario === "cancel") assert.match(value.answer,/cancelled/);
  }
});
