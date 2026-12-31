import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {mkdtempSync, rmSync, writeFileSync} from "node:fs";
import {createServer} from "node:http";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {randomUUID} from "node:crypto";
import {setTimeout as pause} from "node:timers/promises";
import {runTypeScriptSourceSetCheck} from "../../apps/runner/src/sandbox.ts";
import {nodeImage} from "../../apps/runner/src/node-image.ts";

assert.equal(process.platform,"linux");
assert.notEqual(process.getuid?.(),0);
assert.equal(process.argv[2],nodeImage);
const podman = (...args:string[]) => execFileSync("podman", ["--remote=false",...args], {encoding:"utf8",timeout:10_000,maxBuffer:64*1024}).trim();
const containers = () => new Set(podman("ps","--all","--filter","name=perry-check-","--format","{{.Names}}").split("\n").filter(Boolean));
const before = containers();
const testPath = "test/cart.test.mts";
const source = 'import test from "node:test"; import assert from "node:assert/strict"; import {total} from "../src/cart.mts"; test("sum", () => { const value:string = total([1, 2]); console.log("PERRY_SYNTHETIC_TEST_OUTPUT"); assert.equal(value, 3); });';
const check = (moduleSource:string) => ({testPath, files:[{path:testPath,source}, {path:"src/cart.mts",source:moduleSource}]});
const passing = "export function total(values:number[]):number { return values.reduce((a,b) => a+b, 0); }";
const failing = "export function total(values:number[]):number { return values.reduce((a,b) => a+b, 1); }";
const result = await runTypeScriptSourceSetCheck(check(passing));
assert.equal(result.status,"passed");
assert.doesNotMatch(JSON.stringify(result),/PERRY_SYNTHETIC_TEST_OUTPUT/);
assert.equal((await runTypeScriptSourceSetCheck(check(failing))).status,"failed");
assert.equal((await runTypeScriptSourceSetCheck(check("export enum A { B }"))).status,"unavailable");
assert.equal((await runTypeScriptSourceSetCheck({testPath,files:[{path:testPath,source:'import "node:fs";'}]})).status,"unavailable");
// Synthetic host data and a loopback listener check isolation without using credentials.
const directory = mkdtempSync(join(tmpdir(),"perry-ts-isolation-"));
const sentinelPath = join(directory,"host-sentinel");
const sentinel = randomUUID();
const server = createServer((_req,res) => {res.end(sentinel);});
const previous = process.env.PERRY_SYNTHETIC_CREDENTIAL;
try {
  writeFileSync(sentinelPath,sentinel);
  process.env.PERRY_SYNTHETIC_CREDENTIAL = sentinel;
  await new Promise<void>((resolve,reject) => {server.once("error",reject); server.listen(0,"127.0.0.1",resolve);});
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const isolation = `import assert from "node:assert/strict";
import test from "node:test";
test("isolated host resources", async () => {
  const fs = Reflect.get(process, "get" + "BuiltinModule")("node:fs");
  assert.throws(() => fs.readFileSync(${JSON.stringify(sentinelPath)}));
  assert.equal(process.env.PERRY_SYNTHETIC_CREDENTIAL, undefined);
  let connected = false;
  try { await fetch("http://127.0.0.1:${address.port}/", {signal:AbortSignal.timeout(1200)}); connected = true; } catch {}
  assert.equal(connected, false);
});`;
  assert.equal((await runTypeScriptSourceSetCheck({testPath,files:[{path:testPath,source:isolation}]})).status,"passed");
} finally {
  if (previous === undefined) delete process.env.PERRY_SYNTHETIC_CREDENTIAL; else process.env.PERRY_SYNTHETIC_CREDENTIAL = previous;
  await new Promise<void>((resolve,reject) => server.close(error => error ? reject(error) : resolve()));
  rmSync(directory,{recursive:true,force:true});
}
const hanging = {testPath,files:[{path:testPath,source:"setInterval(() => {}, 1000);"}]};
assert.equal((await runTypeScriptSourceSetCheck(hanging,500)).status,"timed_out");
const existing = containers(), stopped = new AbortController();
let done = false;
const running = runTypeScriptSourceSetCheck(hanging,10_000,stopped.signal)
  .then(value => ({value,error:undefined}),error => ({value:undefined,error})).finally(() => {done = true;});
try {
  let observed = false;
  const deadline = Date.now() + 15_000;
  while (!done && Date.now() < deadline) {
    const names = podman("ps","--filter","name=perry-check-","--format","{{.Names}}").split("\n");
    if (names.some(name => name && !existing.has(name))) {observed = true; break;}
    await pause(100);
  }
  assert.ok(observed,"The test container must be running before cancellation.");
  stopped.abort();
  assert.equal((await running).error?.name,"AbortError");
} finally {stopped.abort(); await running;}
assert.deepEqual([...containers()].filter(name => !before.has(name)),[]);
console.log("TypeScript source set process, admission, deadline and disposal checks passed.");
