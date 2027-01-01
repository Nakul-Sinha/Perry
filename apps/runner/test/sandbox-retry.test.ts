import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {fileURLToPath} from "node:url";
import {test} from "node:test";

const sandbox = new URL("../src/sandbox.ts", import.meta.url).href;
const script = `
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import {syncBuiltinESMExports} from "node:module";
import {EventEmitter} from "node:events";
import {PassThrough} from "node:stream";
import {runSandboxCheck, runSourceSetCheck} from ${JSON.stringify(sandbox)};
Object.defineProperty(process, "platform", {value:"linux"});
Object.defineProperty(process, "getuid", {value:() => 1000});
const scenario = process.argv[1], calls = [], stopped = new AbortController();
const image = "docker.io/library/node@sha256:" + "1".repeat(64);
const source = "import test from 'node:test'; test('ok', () => {});";
let removes = 0, infoCalls = 0, blockedInfo;
const realTimer = globalThis.setTimeout;
globalThis.setTimeout = (callback, delay, ...args) => realTimer(callback,
  scenario === "timeout" && calls.at(-1) === "rm" ? 0 : delay, ...args);
childProcess.spawn = (_command, args) => {
  calls.push(args[1]);
  if (args.includes("rm") && scenario === "throw" && removes++ === 0) throw new Error("synthetic engine error");
  const child = Object.assign(new EventEmitter(), {stdout:new PassThrough(), stdin:new PassThrough(),
    kill() {queueMicrotask(() => child.emit("close", scenario === "timeout" ? 0 : null)); return true;}});
  queueMicrotask(() => {
    if (args.includes("info") && scenario === "concurrent" && ++infoCalls === 2) {blockedInfo = child;}
    else if (args.includes("info")) {child.stdout.write("true v2"); child.emit("close", 0);}
    else if (args.includes("create")) child.emit("close", 0);
    else if (args.includes("start") && scenario === "cancel" && removes === 0) stopped.abort();
    else if (args.includes("rm") && scenario === "concurrent") {
      child.emit("close", 1);
      queueMicrotask(() => {blockedInfo.stdout.write("true v2"); blockedInfo.emit("close", 0);});
    }
    else if (args.includes("rm") && scenario === "timeout") return;
    else if (args.includes("rm")) child.emit("close", scenario !== "clean" && removes++ === 0 ? 1 : 0);
    else child.emit("close", 0);
  });
  return child;
};
syncBuiltinESMExports();
if (scenario === "concurrent") {
  const first = runSandboxCheck(source, image);
  const second = runSandboxCheck(source, image);
  const results = await Promise.all([first, second]);
  assert.equal(results[0].status, "unavailable");
  assert.equal(results[1].status, "unavailable");
  assert.match(results[1].detail, /previous check container/);
  assert.deepEqual(calls, ["info", "info", "create", "start", "rm"]);
} else {
if (scenario === "cancel") await assert.rejects(runSandboxCheck(source, image, 10000, undefined, stopped.signal), {name:"AbortError"});
else if (scenario === "throw") await assert.rejects(runSandboxCheck(source, image), /synthetic engine error/);
else {
  const first = await runSandboxCheck(source, image);
  assert.equal(first.status, scenario === "clean" ? "passed" : "unavailable");
}
const second = await runSourceSetCheck({testPath:"test/check.test.mjs", files:[{path:"test/check.test.mjs", source}]}, image);
if (scenario === "clean") {
  assert.equal(second.status, "passed");
  assert.deepEqual(calls, ["info", "create", "start", "rm", "info", "create", "start", "rm"]);
} else {
  assert.equal(second.status, "unavailable");
  assert.match(second.detail, /previous check container/);
  assert.deepEqual(calls, ["info", "create", "start", "rm"]);
}
}
`;

for (const scenario of ["failed", "cancel", "throw", "timeout", "clean", "concurrent"]) {
  test(`sandbox cleanup ${scenario} controls later checks in the same process`, () => {
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", script, scenario],
      {cwd:fileURLToPath(new URL("../../../", import.meta.url)), encoding:"utf8", timeout:15000, windowsHide:true});
    assert.equal(child.status, 0, child.stderr);
    const warning = "Perry could not confirm sandbox container disposal. Stop sandbox work and reconcile the local Podman state.\n";
    assert.equal(child.stderr, scenario === "clean" ? "" : warning);
  });
}
