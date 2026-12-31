import assert from "node:assert/strict";
import {mkdtemp, readFile, rename, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {test, type TestContext} from "node:test";
import {pathToFileURL} from "node:url";
import {checkTypeScriptSyntax, typescriptSyntaxLimits, typescriptSyntaxProfile, validateSyntaxReply, validateSyntaxRequest,
  type SyntaxInput} from "../src/typescript-syntax.ts";

const base = "1".repeat(40), head = "2".repeat(40);
const request = ():SyntaxInput => ({schema:1, files:[
  {path:"src/entry.ts", ref:"merge_base", sha:base, text:"export const value = 1;"},
  {path:"src/entry.ts", ref:"head", sha:head, text:"export const value = ;"},
]});

async function supervisor(t:TestContext, worker:string) {
  const directory = await mkdtemp(join(tmpdir(), "perry-syntax-worker-"));
  t.after(() => rm(directory, {recursive:true, force:true, maxRetries:3}));
  await writeFile(join(directory, "package.json"), '{"type":"module"}');
  await writeFile(join(directory, "typescript-syntax.ts"), await readFile(new URL("../src/typescript-syntax.ts", import.meta.url)));
  await writeFile(join(directory, "typescript-syntax-worker.ts"), worker);
  const module:typeof import("../src/typescript-syntax.ts") = await import(pathToFileURL(join(directory, "typescript-syntax.ts")).href);
  return {directory, check:module.checkTypeScriptSyntax, declarations:module.checkTypeScriptDeclarations};
}

async function waitForPid(path:string):Promise<number> {
  const end = Date.now() + 10_000;
  while (Date.now() < end) {
    try {
      const text = await readFile(path, "utf8");
      const pid = Number(text);
      if (/^[1-9]\d*$/.test(text) && Number.isSafeInteger(pid) && pid > 1) return pid;
    } catch { /* Retry until the complete PID file is visible. */ }
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error("Synthetic worker did not start.");
}

test("waits for a complete, safe worker PID", async t => {
  const directory = await mkdtemp(join(tmpdir(), "perry-pid-"));
  t.after(() => rm(directory, {recursive:true, force:true, maxRetries:3}));
  const path = join(directory, "worker.pid");
  await writeFile(path, "");
  let resolved = false;
  const pending = waitForPid(path).then(pid => {resolved = true; return pid;});
  await new Promise(resolve => setTimeout(resolve, 75));
  assert.equal(resolved, false);
  await writeFile(path, "12x");
  await new Promise(resolve => setTimeout(resolve, 75));
  assert.equal(resolved, false);
  const temporary = join(directory, "worker.pid.tmp");
  await writeFile(temporary, "12345");
  await rename(temporary, path);
  assert.equal(await pending, 12345);
});

test("validates exact request identity, supported paths and source bounds", () => {
  const valid = request();
  assert.equal(validateSyntaxRequest(valid), true);
  const invalid:unknown[] = [null, {...valid, extra:true}, {schema:1,files:[]},
    {...valid,files:[valid.files[0],valid.files[0]]},
    {...valid,files:[{...valid.files[0],path:"../private.ts"}]},
    {...valid,files:[{...valid.files[0],path:"src/ambient.d.ts"}]},
    {...valid,files:[{...valid.files[0],path:"src/entry.mts"}]},
    {...valid,files:[{...valid.files[0],path:"src/entry.ts",extra:true}]},
    {...valid,files:[{...valid.files[0],text:"x".repeat(typescriptSyntaxLimits.fileBytes + 1)}]},
    {...valid,files:[{...valid.files[0],text:"\ud800"}]},
    {...valid,files:[valid.files[0],{...valid.files[1],sha:base}]},
    {...valid,files:[valid.files[0],{...valid.files[1],sha:"2".repeat(64)}]},
    {...valid,files:Array.from({length:49}, (_, i) => ({...valid.files[0],path:`src/${i}.ts`}))},
    {...valid,files:Array.from({length:9}, (_, i) => ({...valid.files[0],path:`src/${i}.ts`,text:"x".repeat(typescriptSyntaxLimits.fileBytes)}))},
  ];
  for (const value of invalid) assert.equal(validateSyntaxRequest(value), false);
  assert.equal(validateSyntaxRequest({...valid,files:[{...valid.files[0],text:'const symbol = "😀";'}]}), true);
});

test("validates reply shape, ordering, identity and diagnostic UTF-16 bounds", () => {
  const input = request();
  const valid = {schema:1, profile:typescriptSyntaxProfile, files:[
    {path:input.files[0]!.path,ref:"merge_base",sha:base,status:"valid"},
    {path:input.files[1]!.path,ref:"head",sha:head,status:"invalid",diagnostic:{code:1109,start:21,length:1}},
  ]};
  assert.equal(validateSyntaxReply(valid,input), true);
  const invalid:unknown[] = [null, {...valid,extra:true}, {...valid,profile:"foreign"}, {...valid,files:[...valid.files].reverse()},
    {...valid,files:[valid.files[0]]},
    {...valid,files:[{...valid.files[0],diagnostic:{}},valid.files[1]]},
    {...valid,files:[valid.files[0],{...valid.files[1],sha:base}]},
    {...valid,files:[valid.files[0],{...valid.files[1],diagnostic:{code:0,start:0,length:0}}]},
    {...valid,files:[valid.files[0],{...valid.files[1],diagnostic:{code:1109,start:-1,length:1}}]},
    {...valid,files:[valid.files[0],{...valid.files[1],diagnostic:{code:1109,start:input.files[1]!.text.length,length:1}}]},
    {...valid,files:[valid.files[0],{...valid.files[1],diagnostic:{code:1109,start:0,length:0,message:"private"}}]},
  ];
  for (const value of invalid) assert.equal(validateSyntaxReply(value,input), false);
  const eof = {...valid,files:[valid.files[0],{...valid.files[1],diagnostic:{code:1005,start:input.files[1]!.text.length,length:0}}]};
  assert.equal(validateSyntaxReply(eof,input), true);
});

test("captures input identity before spawning the pinned parser", async () => {
  const input = request();
  const pending = checkTypeScriptSyntax(input);
  input.files[1]!.text = "export const value = 1;";
  input.files[1]!.sha = "3".repeat(40);
  const result = await pending;
  assert.equal(result.status,"complete");
  if (result.status !== "complete") return;
  assert.equal(result.files[1]!.sha,head);
  assert.equal(result.files[1]!.status,"invalid");
  assert.doesNotMatch(JSON.stringify(result),/export const/);
});

test("cancels the worker before launch and while it is running", async t => {
  const f = await supervisor(t, `import {writeFileSync,renameSync} from 'node:fs'; writeFileSync(new URL('./worker.pid.tmp',import.meta.url),String(process.pid)); renameSync(new URL('./worker.pid.tmp',import.meta.url),new URL('./worker.pid',import.meta.url)); setInterval(()=>{},1000);`);
  const canceled = new AbortController();
  canceled.abort();
  assert.deepEqual(await f.check(request(),{signal:canceled.signal}),{status:"unavailable",reason:"cancelled"});
  const active = new AbortController();
  const pending = f.check(request(),{signal:active.signal});
  const pid = await waitForPid(join(f.directory,"worker.pid"));
  active.abort();
  assert.deepEqual(await pending,{status:"unavailable",reason:"cancelled"});
  assert.throws(() => process.kill(pid,0),{code:"ESRCH"});
});

test("declaration mode cancels its worker and rejects malformed or foreign replies", async t => {
  const stuck=await supervisor(t, `import {writeFileSync,renameSync} from 'node:fs'; writeFileSync(new URL('./worker.pid.tmp',import.meta.url),String(process.pid)); renameSync(new URL('./worker.pid.tmp',import.meta.url),new URL('./worker.pid',import.meta.url)); setInterval(()=>{},1000);`);
  const stop=new AbortController();
  const pending=stuck.declarations(request(),{signal:stop.signal});
  const pid=await waitForPid(join(stuck.directory,"worker.pid"));
  stop.abort();
  assert.deepEqual(await pending,{status:"unavailable",reason:"cancelled"});
  assert.throws(()=>process.kill(pid,0),{code:"ESRCH"});
  const invalid=await supervisor(t, `process.stdin.on('end',()=>process.stdout.write('{"private-source-marker":')); process.stdin.resume();`);
  const result=await invalid.declarations(request());
  assert.deepEqual(result,{status:"unavailable",reason:"invalid_worker_reply"});
  assert.doesNotMatch(JSON.stringify(result),/private-source-marker/);
});

test("cancellation takes priority when a worker cannot be spawned", async t => {
  const f = await supervisor(t, "process.exit(0);");
  const original = Object.getOwnPropertyDescriptor(process,"execPath")!;
  Object.defineProperty(process,"execPath",{...original,value:join(f.directory,"missing-node")});
  try {
    assert.deepEqual(await f.check(request()),{status:"unavailable",reason:"worker_failure"});
    const active = new AbortController();
    const pending = f.check(request(),{signal:active.signal});
    active.abort();
    assert.deepEqual(await pending,{status:"unavailable",reason:"cancelled"});
  } finally {Object.defineProperty(process,"execPath",original);}
});

test("times out and waits for a stuck worker to exit", async t => {
  const f = await supervisor(t, `import {writeFileSync,renameSync} from 'node:fs'; writeFileSync(new URL('./worker.pid.tmp',import.meta.url),String(process.pid)); renameSync(new URL('./worker.pid.tmp',import.meta.url),new URL('./worker.pid',import.meta.url)); setInterval(()=>{},1000);`);
  const pending = f.check(request());
  const pid = await waitForPid(join(f.directory,"worker.pid"));
  assert.deepEqual(await pending,{status:"unavailable",reason:"timeout"});
  assert.throws(() => process.kill(pid,0),{code:"ESRCH"});
});

test("redacts malformed, non-UTF8 and excessive worker output", async t => {
  for (const [worker, reason] of [
    [`process.stdin.on('end',()=>process.stdout.write('{"private-source-marker":')); process.stdin.resume();`, "invalid_worker_reply"],
    [`process.stdin.on('end',()=>process.stdout.write(Buffer.from([0xff]))); process.stdin.resume();`, "invalid_worker_reply"],
    [`process.stdin.on('end',()=>{process.stdout.write('x'.repeat(${typescriptSyntaxLimits.replyBytes + 1})); setInterval(()=>{},1000);}); process.stdin.resume();`, "invalid_worker_reply"],
    [`process.stdin.on('end',()=>{process.stderr.write('x'.repeat(${typescriptSyntaxLimits.stderrBytes + 1})); setInterval(()=>{},1000);}); process.stdin.resume();`, "worker_failure"],
  ] as const) {
    const f = await supervisor(t,worker);
    const result = await f.check(request());
    assert.deepEqual(result,{status:"unavailable",reason});
    assert.doesNotMatch(JSON.stringify(result),/private-source-marker/);
  }
});
