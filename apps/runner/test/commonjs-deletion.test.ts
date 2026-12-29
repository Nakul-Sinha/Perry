import assert from "node:assert/strict";
import test from "node:test";
import type {BlobRead, Snapshot} from "../src/contracts.ts";
import {inspectCommonjsDeletions} from "../src/commonjs-deletion.ts";

const base="a".repeat(40), head="b".repeat(40), provider="src/service.cjs", consumer="src/main.cjs";
function fixture() {
  const before:Record<string,BlobRead> = {[provider]:{kind:"text",text:"module.exports = 1;\n"},
    [consumer]:{kind:"text",text:"const service = require('./service.cjs');\nconsole.log(service);\n"}};
  const after:Record<string,BlobRead> = {[consumer]:before[consumer]!};
  const snapshot:Snapshot = {base,merge_base:base,head,changes:[{path:provider,status:"deleted"}],
    listPaths:async () => [consumer],read:async (ref,path) => (ref === "head" ? after : before)[path] ?? {kind:"missing"}};
  return {snapshot,before,after};
}

test("reports a pinned missing provider with unchanged first-statement CommonJS consumer", async () => {
  const f=fixture(), result=await inspectCommonjsDeletions(f.snapshot);
  assert.equal(result.findings.length,1);
  assert.equal(result.findings[0]!.id,"commonjs-deleted-module:"+provider);
  assert.deepEqual(result.findings[0]!.evidence,{sha:head,path:consumer,line:1});
  assert.match(result.findings[0]!.trigger,/clean checkout.*case-sensitive.*no preload/i);
  assert.match(result.limitations.join(" "),/remain unassessed/);
});

test("token-shaped paths and tracked symlink ancestors cannot become public findings", async () => {
  const token="ghp_" + "A".repeat(30);
  for (const side of ["provider","consumer"] as const) {
    const f=fixture(), path=`src/${token}.cjs`;
    if (side === "provider") {
      f.snapshot.changes[0]!.path=path;
      f.before[path]=f.before[provider]!; delete f.before[provider];
      f.before[consumer]={kind:"text",text:`require('./${token}.cjs');\n`}; f.after[consumer]=f.before[consumer]!;
    } else {
      f.before[path]=f.before[consumer]!; f.after[path]=f.after[consumer]!;
      f.snapshot.listPaths=async () => [path];
    }
    const result=await inspectCommonjsDeletions(f.snapshot);
    assert.deepEqual(result.findings,[]);
    assert.doesNotMatch(JSON.stringify(result),new RegExp(token));
  }
  const symlink=fixture();
  symlink.snapshot.listPaths=async () => [consumer,"src"];
  assert.deepEqual((await inspectCommonjsDeletions(symlink.snapshot)).findings,[]);
});

test("uncertain providers, consumers and Node resolution alternatives fail closed", async () => {
  for (const variant of ["shadow", "escape", "conditional", "try", "late", "rebound", "wrapper-module", "wrapper-exports", "wrapper-filename", "wrapper-dirname", "wrapper-destructure", "changed", "renamed", "restored", "missing-prior", "unavailable", "provider-complex", "fallback-js", "fallback-json", "fallback-node", "directory", "duplicate"] as const) {
    const f=fixture();
    let source="const service = require('./service.cjs');\n";
    if (variant === "shadow") source += "function require() {}\n";
    if (variant === "escape") source += String.raw`function requ\u0069re() {}`;
    if (variant === "conditional") source="if (true) require('./service.cjs');\n";
    if (variant === "try") source="try { require('./service.cjs'); } catch {}\n";
    if (variant === "late") source="console.log('start');\nrequire('./service.cjs');\n";
    if (variant === "rebound") source="require = () => 1;\nrequire('./service.cjs');\n";
    if (variant === "wrapper-module") source += "const module = 1;\n";
    if (variant === "wrapper-exports") source += "let exports;\n";
    if (variant === "wrapper-filename") source += "class __filename {}\n";
    if (variant === "wrapper-dirname") source += "const __dirname = 1;\n";
    if (variant === "wrapper-destructure") source += "const {module} = {};\n";
    f.before[consumer]={kind:"text",text:source}; f.after[consumer]={kind:"text",text:source};
    if (variant === "changed") f.snapshot.changes.push({path:consumer,status:"modified"});
    if (variant === "renamed") f.snapshot.changes.push({path:"src/new.cjs",status:"added",previousPath:provider});
    if (variant === "restored") f.after[provider]=f.before[provider]!;
    if (variant === "missing-prior") delete f.before[provider];
    if (variant === "unavailable") f.after[provider]={kind:"unavailable",reason:"private diagnostics"};
    if (variant === "provider-complex") f.before[provider]={kind:"text",text:"throw new Error('preexisting');"};
    if (variant.startsWith("fallback-")) f.after[provider+"."+variant.slice(9)]={kind:"text",text:"module.exports = 1"};
    if (variant === "directory") f.after[provider]={kind:"unavailable",reason:"directory"};
    if (variant === "duplicate") f.snapshot.changes.push({path:provider,status:"deleted"});
    const result=await inspectCommonjsDeletions(f.snapshot);
    assert.deepEqual(result.findings,[],variant);
    if (variant !== "renamed") assert.ok(result.limitations.length,variant);
    assert.doesNotMatch(JSON.stringify(result),/private diagnostics/);
  }
});

test("cancellation and mutation prevent reporting partial results", async () => {
  const f=fixture(), stopped=new AbortController(), read=f.snapshot.read;
  f.snapshot.read=async (ref,path) => {const value=await read(ref,path); stopped.abort(); return value;};
  await assert.rejects(inspectCommonjsDeletions(f.snapshot,stopped.signal),{name:"AbortError"});
  const changed=fixture(), original=changed.snapshot.read;
  changed.snapshot.read=async (ref,path) => {const value=await original(ref,path); changed.snapshot.head=base; return value;};
  assert.deepEqual((await inspectCommonjsDeletions(changed.snapshot)).findings,[]);
});

test("inspection leaves large consumer sets explicitly incomplete", async () => {
  const f=fixture();
  f.snapshot.listPaths=async () => Array.from({length:33},(_,i)=>`src/consumer${i}.cjs`);
  const result=await inspectCommonjsDeletions(f.snapshot);
  assert.deepEqual(result.findings,[]);
  assert.match(result.limitations.join(" "),/32 unchanged/);
});

test("source reads stop at the existing 64-read inspection bound", async () => {
  const f=fixture();
  f.snapshot.changes=Array.from({length:24},(_,i)=>({path:`src/provider${i}.cjs`,status:"deleted" as const}));
  for (const change of f.snapshot.changes) f.before[change.path]={kind:"text",text:"module.exports = 1;"};
  const original=f.snapshot.read;
  let reads=0;
  f.snapshot.read=async (ref,path) => {reads++; return original(ref,path);};
  const result=await inspectCommonjsDeletions(f.snapshot);
  assert.equal(reads,64);
  assert.deepEqual(result.findings,[]);
  assert.match(result.limitations.join(" "),/bounds/);
});
