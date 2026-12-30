import assert from "node:assert/strict";
import {execFileSync, spawnSync} from "node:child_process";
import {existsSync, mkdtempSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import test from "node:test";
import type {Snapshot} from "../src/contracts.ts";
import {openSnapshot} from "../src/snapshot.ts";
import {summarizeSourceChanges} from "../src/source-summary.ts";

const base="1".repeat(40), head="2".repeat(40);
function fixture(before:Record<string,string>, after:Record<string,string>) {
  const snapshot:Snapshot={base,head,merge_base:base,changes:Object.keys(after).map(path=>({path,status:"modified"})),
    read:async (ref,path)=>{const text=(ref === "head" ? after : before)[path]; return text === undefined ? {kind:"missing"} : {kind:"text",text};}};
  return snapshot;
}

test("TypeScript facts describe only matched simple declaration syntax", async () => {
  const before={"handler.ts":"export function handler(value: number): number { return value; }\n",
    "view.tsx":"export function view(value: string) { return <div>{value}</div>; }\n",
    "body.ts":"export function same(value: number) { return value; }\n"};
  const after={"handler.ts":"export async function handler(value: number, extra: string) { return value; }\n",
    "view.tsx":"export async function view(value: string) { return <div>{value}</div>; }\n",
    "body.ts":"export function same(value: number) { return value + 1; }\n"};
  const result=await summarizeSourceChanges(fixture(before,after));
  assert.deepEqual(result.changes,["Changed declaration of handler in handler.ts from sync to async.",
    "Changed declaration of handler in handler.ts parameter count from 1 to 2.","Changed declaration of view in view.tsx from sync to async."]);
  assert.match(result.limitations.join(" "),/Runtime behavior, project compiler compatibility/);
});

test("overloads, defaults, ambient, generators, collisions and malformed syntax do not produce claims", async () => {
  const cases:[string,string][]=[
    ["function f(x: string): string; function f(x: string) { return x; }", "function f(x: string): Promise<string>; async function f(x: string) { return x; }"],
    ["export default function f(x: string) {}", "export default async function f(x: string) {}"],
    ["function f(x: string) {} export { f as default };", "async function f(x: string) {} export { f as default };"],
    ["declare function f(x: string): string;", "declare function f(x: string): Promise<string>;"],
    ["function* f(x: string) {}", "async function* f(x: string) {}"],
    ["function f(x?: string) {}", "async function f(x?: string) {}"],
    ["function f(x: string) {} const f = 1;", "async function f(x: string) {} const f = 1;"],
    ["function f(x: string) {}", "async function f(x: string) { const x = ; }"],
    ["function f(x: string) {}", "async function f(x: string) {} const {x} = value;"],
  ];
  const before:Record<string,string>={}, after:Record<string,string>={};
  cases.forEach(([old,current],index)=>{const path=`case${index}.ts`; before[path]=old; after[path]=current;});
  const result=await summarizeSourceChanges(fixture(before,after));
  assert.deepEqual(result.changes,[]);
  assert.match(result.limitations.join(" "),/unsupported or ambiguous/);
});

test("source safety, cancellation and snapshot mutation suppress TypeScript facts", async () => {
  for (const text of ['const password = "synthetic-private-value"; async function f() {}',
    'const url = "https://user:synthetic-private-value@example.test"; async function f() {}']) {
    const result=await summarizeSourceChanges(fixture({"file.ts":"function f() {}"},{"file.ts":text}));
    assert.deepEqual(result.changes,[]);
    assert.doesNotMatch(JSON.stringify(result),/synthetic-private-value/);
  }
  const changed=fixture({"file.ts":"function f() {}"},{"file.ts":"async function f() {}"});
  const read=changed.read;
  changed.read=async (ref,path)=>{const value=await read(ref,path); changed.head=base; return value;};
  assert.deepEqual((await summarizeSourceChanges(changed)).changes,[]);
  const stop=new AbortController(); stop.abort();
  await assert.rejects(summarizeSourceChanges(fixture({"file.ts":"function f() {}"},{"file.ts":"async function f() {}"}),stop.signal),{name:"AbortError"});
});

test("TypeScript facts retain the shared six-fact bound and withhold sensitive names", async () => {
  const old:Record<string,string>={}, current:Record<string,string>={};
  for (let index=0;index<4;index++) {
    const path=`case${index}.ts`;
    old[path]=`function f${index}(value: number) { return value; }`;
    current[path]=`async function f${index}(value: number, other: number) { return value; }`;
  }
  old["private.ts"]="function secretValue() {}";
  current["private.ts"]="async function secretValue() {}";
  const result=await summarizeSourceChanges(fixture(old,current));
  assert.equal(result.changes.length,6);
  assert.match(result.limitations.join(" "),/six-fact limit/);
  assert.match(result.limitations.join(" "),/withheld/);
  assert.doesNotMatch(JSON.stringify(result),/secretValue/);
});

test("real Git TypeScript declarations use pinned commits and never execute source", async t => {
  const root=mkdtempSync(join(tmpdir(),"perry-ts-summary-"));
  t.after(()=>rmSync(root,{recursive:true,force:true,maxRetries:3}));
  const env={PATH:process.env.PATH,SystemRoot:process.env.SystemRoot,GIT_CONFIG_GLOBAL:"/dev/null",GIT_CONFIG_NOSYSTEM:"1"};
  const git=(...args:string[])=>execFileSync("git",["-C",root,...args],{env,encoding:"utf8",windowsHide:true}).trim();
  git("init","--template=","-q"); git("config","user.name","Perry Fixture"); git("config","user.email","fixture@example.invalid");
  const file=join(root,"handler.ts");
  writeFileSync(file,"import {writeFileSync} from 'node:fs';\nwriteFileSync('EXECUTED_MARKER', 'yes');\nexport function handler(value: number) { return value; }\n");
  git("add","."); git("commit","-qm","record baseline"); const old=git("rev-parse","HEAD");
  writeFileSync(file,"import {writeFileSync} from 'node:fs';\nwriteFileSync('EXECUTED_MARKER', 'yes');\nexport async function handler(value: number) { return value; }\n");
  git("add","."); git("commit","-qm","record changes"); const current=git("rev-parse","HEAD");
  writeFileSync(file,"export function handler() {}\n");
  const result=await summarizeSourceChanges(await openSnapshot(root,old,current));
  assert.deepEqual(result.changes,["Changed declaration of handler in handler.ts from sync to async."]);
  assert.equal(existsSync(join(root,"EXECUTED_MARKER")),false);
  const cli=fileURLToPath(new URL("../src/index.ts",import.meta.url));
  const run=spawnSync(process.execPath,[cli,"review","--repo",root,"--base",old,"--head",current,"--json"],
    {env:{...env,TEMP:process.env.TEMP,TMP:process.env.TMP},encoding:"utf8",timeout:60000,maxBuffer:2*1024*1024,windowsHide:true});
  assert.equal(run.status,0,run.stderr);
  const report=JSON.parse(run.stdout);
  assert.ok(report.assessment.changes.includes("Changed declaration of handler in handler.ts from sync to async."),
    JSON.stringify({status:report.assessment.status,changes:report.assessment.changes,limitations:report.assessment.limitations}));
  assert.equal(report.recommendation,"HOLD");
  assert.equal(existsSync(join(root,"EXECUTED_MARKER")),false);
});
