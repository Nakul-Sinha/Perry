import assert from "node:assert/strict";
import {execFileSync,spawnSync} from "node:child_process";
import {randomBytes,randomUUID} from "node:crypto";
import {once} from "node:events";
import {existsSync,mkdirSync,mkdtempSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {dirname,join} from "node:path";
import {test,type TestContext} from "node:test";
import {fileURLToPath,pathToFileURL} from "node:url";
import {runLocal} from "../../control/src/local-runner.ts";
import {runRemoteOnce} from "../src/remote-runner.ts";
import type {MentionRequest} from "../../control/src/intake.ts";

const entry=fileURLToPath(new URL("../src/index.ts",import.meta.url));
const marker="ghp_"+"A".repeat(30);
const request:MentionRequest={installationId:"51",repoId:"62",owner:"fixture",repo:"demo",number:3,commentId:"5",
  sender:"author",senderId:"4",kind:"review",text:"review",isPR:true};

function repository(t:TestContext, mode:"path"|"manifest"|"ordinary") {
  const repo=mkdtempSync(join(tmpdir(),"perry-privacy-cli-"));
  t.after(()=>rmSync(repo,{recursive:true,force:true,maxRetries:3}));
  const env={PATH:process.env.PATH,SystemRoot:process.env.SystemRoot,TEMP:process.env.TEMP,TMP:process.env.TMP,
    GIT_CONFIG_GLOBAL:"/dev/null",GIT_CONFIG_NOSYSTEM:"1"};
  const git=(...args:string[])=>execFileSync("git",["-C",repo,...args],{env,encoding:"utf8",windowsHide:true}).trim();
  const put=(path:string,text:string)=>{mkdirSync(dirname(join(repo,path)),{recursive:true});writeFileSync(join(repo,path),text);};
  git("init","--template=","-q");git("config","user.name","Fixture");git("config","user.email","fixture@example.invalid");
  put("package.json",'{"scripts":{"build":"echo old"},"dependencies":{"react":"1.0.0"}}');
  put("safe.js",mode === "manifest" ? "export function customerPassword() {}\n" : "export function handle() {}\n");
  git("add",".");git("commit","-qm","record base");const base=git("rev-parse","HEAD");
  if(mode === "path") put(`src/${marker}.txt`,"private\n");
  if(mode === "manifest") {
    put("package.json",JSON.stringify({scripts:{build:"npm run apiKey",accessKey:"npm run absent",lint:"npm run missing"},dependencies:{react:"2.0.0",[marker]:"1.0.0"}}));
    put("safe.js","export async function customerPassword() {}\n");
  }
  if(mode === "ordinary") {put(".github/workflows/check.yml","name: check\n");put("tests/fixtures/cart.txt","fixture\n");}
  git("add",".");git("commit","-qm","record update");const head=git("rev-parse","HEAD");
  return {repo,base,head,env};
}

test("public CLI and local/remote review keep credential paths out of every result",async t=>{
  const f=repository(t,"path"), refs={base:f.base,head:f.head,sameRepository:true};
  const cli=spawnSync(process.execPath,[entry,"review","--repo",f.repo,"--base",f.base,"--head",f.head,"--json"],
    {env:f.env,encoding:"utf8",windowsHide:true,timeout:60000});
  assert.equal(cli.status,1,cli.stderr);assert.doesNotMatch(cli.stdout+cli.stderr,new RegExp(marker));
  const report=JSON.parse(cli.stdout);
  assert.equal(report.assessment.status,"failed");assert.equal(report.assessment.snapshot,null);
  assert.match(report.summary,/HOLD\s*\|\s*0\/10/);assert.match(JSON.stringify(report),/1 changed path entry/);
  const bodies=await runLocal(f.repo,request,refs,new AbortController().signal);
  assert.doesNotMatch(JSON.stringify(bodies),new RegExp(marker));
  assert.match((bodies as {summary:string}).summary,/HOLD/);
  const opaque=()=>randomBytes(32).toString("base64url");
  const id={runnerId:randomUUID(),origin:"https://perry.example",token:opaque(),installationId:"51",repoId:"62"};
  const job={jobId:randomUUID(),leaseToken:opaque(),sourceToken:opaque(),request,refs,protocolVersion:3};
  let submitted="";
  t.mock.method(globalThis,"fetch",async(url:string,init:RequestInit)=>{
    if(url.endsWith("/claim")) return Response.json(job);
    submitted=String(init.body);return new Response(null,{status:204});
  });
  assert.equal(await runRemoteOnce(id,new AbortController().signal,(_job,signal)=>runLocal(f.repo,request,refs,signal),
    async(_ms,signal)=>{await once(signal,"abort");}),true);
  assert.doesNotMatch(submitted,new RegExp(marker));
  assert.equal(JSON.parse(submitted).bodies.assessment.snapshot,null);
});

test("ordinary hidden and fixture paths do not trigger privacy failure",t=>{
  const f=repository(t,"ordinary");
  const result=spawnSync(process.execPath,[entry,"review","--repo",f.repo,"--base",f.base,"--head",f.head,"--json"],
    {env:f.env,encoding:"utf8",windowsHide:true,timeout:60000});
  assert.equal(result.status,0,result.stderr);const output=JSON.parse(result.stdout);
  assert.notEqual(output.assessment.status,"failed");assert.ok(output.assessment.snapshot);
});

test("a sensitive Git rename origin cannot escape through the structured inventory",t=>{
  const repo=mkdtempSync(join(tmpdir(),"perry-private-rename-"));
  t.after(()=>rmSync(repo,{recursive:true,force:true,maxRetries:3}));
  const env={PATH:process.env.PATH,SystemRoot:process.env.SystemRoot,TEMP:process.env.TEMP,TMP:process.env.TMP,
    GIT_CONFIG_GLOBAL:"/dev/null",GIT_CONFIG_NOSYSTEM:"1"};
  const git=(...args:string[])=>execFileSync("git",["-C",repo,...args],{env,encoding:"utf8",windowsHide:true}).trim();
  git("init","--template=","-q");git("config","user.name","Fixture");git("config","user.email","fixture@example.invalid");
  writeFileSync(join(repo,marker+".txt"),"unchanged fixture content\n");git("add",".");git("commit","-qm","record base");const base=git("rev-parse","HEAD");
  git("mv",marker+".txt","renamed.txt");git("commit","-qm","rename fixture");const head=git("rev-parse","HEAD");
  const result=spawnSync(process.execPath,[entry,"review","--repo",repo,"--base",base,"--head",head,"--json"],
    {env,encoding:"utf8",windowsHide:true,timeout:60000});
  assert.equal(result.status,1,result.stderr);assert.doesNotMatch(result.stdout+result.stderr,new RegExp(marker));
  assert.equal(JSON.parse(result.stdout).assessment.snapshot,null);
});

test("no-model public review withholds manifest identifiers from assessment and comments",t=>{
  const f=repository(t,"manifest");
  const result=spawnSync(process.execPath,[entry,"review","--repo",f.repo,"--base",f.base,"--head",f.head,"--json"],
    {env:f.env,encoding:"utf8",windowsHide:true,timeout:60000});
  assert.equal(result.status,0,result.stderr);
  assert.doesNotMatch(result.stdout+result.stderr,/apiKey|accessKey|customerPassword|ghp_A{30}/);
  const output=JSON.parse(result.stdout);
  assert.ok(output.assessment.changes.some((line:string)=>line.includes("react")));
  assert.match(JSON.stringify(output.assessment.limitations),/withheld/);
  assert.ok(output.assessment.findings.some((item:{title:string})=>item.title.includes("missing")));
});

test("public review skips the provider when a changed peer contains a private assignment",t=>{
  const repo=mkdtempSync(join(tmpdir(),"perry-private-peer-"));
  t.after(()=>rmSync(repo,{recursive:true,force:true,maxRetries:3}));
  const env={PATH:process.env.PATH,SystemRoot:process.env.SystemRoot,TEMP:process.env.TEMP,TMP:process.env.TMP,
    GIT_CONFIG_GLOBAL:"/dev/null",GIT_CONFIG_NOSYSTEM:"1"};
  const git=(...args:string[])=>execFileSync("git",["-C",repo,...args],{env,encoding:"utf8",windowsHide:true}).trim();
  git("init","--template=","-q");git("config","user.name","Fixture");git("config","user.email","fixture@example.invalid");
  writeFileSync(join(repo,"selected.js"),"export const total = 1;\n");
  writeFileSync(join(repo,"peer.ts"),"export const label = 'before';\n");
  git("add",".");git("commit","-qm","record base");const base=git("rev-parse","HEAD");
  writeFileSync(join(repo,"selected.js"),"export const total = 2;\n");
  writeFileSync(join(repo,"peer.ts"),'const customerPassword: string = `synthetic-private-value`;\n');
  git("add",".");git("commit","-qm","record update");const head=git("rev-parse","HEAD");
  const spy=join(repo,"provider-spy.mjs"), calls=join(repo,"provider-calls.txt");
  writeFileSync(spy,`import {writeFileSync} from "node:fs";
import http from "node:http"; import https from "node:https"; import net from "node:net"; import tls from "node:tls";
import {syncBuiltinESMExports} from "node:module";
const blocked=()=>{throw new Error("Unexpected network access");};
http.request=http.get=https.request=https.get=net.connect=net.createConnection=tls.connect=net.Socket.prototype.connect=blocked; syncBuiltinESMExports();
globalThis.fetch=async()=>{writeFileSync(process.env.PERRY_SPY_PATH,"called");return Response.json({stop_reason:"end_turn",model:"fixture",content:[{type:"text",text:JSON.stringify({candidates:[],incomplete:false})}]});};`);
  const run=(revision:string)=>spawnSync(process.execPath,[entry,"review","--repo",repo,"--base",base,"--head",revision,"--anthropic-model","fixture-model","--json"],
    {env:{...env,NODE_OPTIONS:"--import="+pathToFileURL(spy).href,ANTHROPIC_API_KEY:"fixture-access",PERRY_SPY_PATH:calls},encoding:"utf8",windowsHide:true,timeout:60000});
  const withheld=run(head);
  assert.equal(withheld.status,0,withheld.stderr);assert.equal(existsSync(calls),false);
  assert.doesNotMatch(withheld.stdout+withheld.stderr,/synthetic-private-value|customerPassword/);
  assert.match(JSON.stringify(JSON.parse(withheld.stdout).assessment.limitations),/peer|context|withheld/i);
  writeFileSync(join(repo,"peer.ts"),"export const label = 'after';\n");git("add","peer.ts");git("commit","-qm","replace peer");
  const clean=run(git("rev-parse","HEAD"));assert.equal(clean.status,0,clean.stderr);assert.equal(existsSync(calls),true);
});
