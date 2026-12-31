import assert from "node:assert/strict";
import childProcess, { type SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { PassThrough } from "node:stream";
import test, { type TestContext } from "node:test";
import { checkProfile, runSandboxCheck, runSourceSetCheck, type SourceSetCheck } from "../src/sandbox.ts";

const image = "docker.io/library/node@sha256:" + "1".repeat(64);
const fixture = (): SourceSetCheck => ({testPath: "test/cart.test.mjs", files: [
  {path: "test/cart.test.mjs", source: "import test from 'node:test'; import {total} from '../src/cart.mjs'; test('total', () => total());"},
  {path: "src/cart.mjs", source: "export {total} from './sum.mjs';"},
  {path: "src/sum.mjs", source: "export const total = () => 1; // $(do-not-execute)"},
]});

interface EngineCall { command: string; args: string[]; options: SpawnOptions; input: string }
function engine(t: TestContext, settings: {
  info?: string; createCode?: number; runCode?: number; cleanupCode?: number;
  onInfo?: () => void; onCreate?: () => void; onStart?: () => void; waitForKill?: boolean;
} = {}) {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const uid = Object.getOwnPropertyDescriptor(process, "getuid");
  Object.defineProperty(process, "platform", {...platform, value: "linux"});
  Object.defineProperty(process, "getuid", {configurable: true, value: () => 1000});
  const calls: EngineCall[] = [];
  let kills = 0;
  t.after(() => {
    Object.defineProperty(process, "platform", platform);
    if (uid) Object.defineProperty(process, "getuid", uid); else delete process.getuid;
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  t.mock.method(childProcess, "spawn", (command: string, args: string[], options: SpawnOptions) => {
    const call = {command, args, options, input: ""};
    calls.push(call);
    const child = Object.assign(new EventEmitter(), {stdout: new PassThrough(), stdin: new PassThrough(),
      kill(signal: string) {assert.equal(signal, "SIGKILL"); kills++; queueMicrotask(() => child.emit("close", null)); return true;}});
    child.stdin.on("data", chunk => {call.input += chunk.toString();});
    queueMicrotask(() => {
      if (args.includes("info")) {settings.onInfo?.(); child.stdout.write(settings.info ?? "true v2"); child.emit("close", 0);}
      else if (args.includes("create")) {settings.onCreate?.(); child.emit("close", settings.createCode ?? 0);}
      else if (args.includes("start")) {settings.onStart?.(); if (!settings.waitForKill) child.emit("close", settings.runCode ?? 0);}
      else {assert.ok(args.includes("rm")); child.emit("close", settings.cleanupCode ?? 0);}
    });
    return child;
  });
  syncBuiltinESMExports();
  return {calls, get kills() {return kills;}};
}

test("source sets stage copied files as stdin under the existing isolated profile", async t => {
  const selected = fixture();
  const expected = structuredClone(selected);
  const fake = engine(t, {onInfo: () => {
    selected.testPath = "other.test.mjs";
    selected.files[0]!.path = "other.test.mjs";
    selected.files[2]!.source = "throw new Error('mutated');";
    selected.files.push({path: "extra.mjs", source: "export {};"});
  }});
  assert.equal((await runSourceSetCheck(selected, image)).status, "passed");
  assert.deepEqual(fake.calls.map(call => call.args[1]), ["info", "create", "start", "rm"]);
  const create = fake.calls[1]!;
  const name = create.args[create.args.indexOf("--name") + 1]!;
  const legacy = checkProfile(name, image, 10000);
  assert.deepEqual(create.args.slice(1, create.args.indexOf("-ec") + 1), legacy.slice(0, legacy.indexOf("-ec") + 1));
  for (const required of ["--pull=never", "--network=none", "--pid=private", "--ipc=private", "--cgroupns=private",
    "--user=65534:65534", "--read-only", "--read-only-tmpfs=false", "--cap-drop=all", "--security-opt=no-new-privileges",
    "--memory=256m", "--memory-swap=256m", "--cpus=1", "--pids-limit=48", "--http-proxy=false", "--unsetenv-all", "--log-driver=none"]) {
    assert.ok(create.args.includes(required), required);
  }
  assert.ok(create.args.includes("/tmp/source/" + expected.testPath));
  assert.match(create.args[create.args.indexOf("-ec") + 1]!, /cd \/tmp\/source \|\| exit 78; exec/);
  assert.ok(create.args.some(arg => arg.includes('writeFileSync(target, source, {flag: "wx"})')));
  assert.ok(!create.args.some(arg => arg.includes("do-not-execute")));
  assert.deepEqual(JSON.parse(fake.calls[2]!.input), expected.files);
  assert.deepEqual(fake.calls[2]!.options.stdio, ["pipe", "ignore", "ignore"]);
  assert.ok(fake.calls.every(call => call.command === "podman" && call.args[0] === "--remote=false" && call.options.cwd === "/"));
  assert.ok(fake.calls.every(call => Object.keys(call.options.env!).every(name => ["PATH", "HOME", "USER", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"].includes(name))));
  assert.deepEqual(fake.calls[3]!.args, ["--remote=false", "rm", "--force", "--ignore", "--time=0", name]);
});

test("legacy single-module inputs and create arguments remain unchanged", async t => {
  const fake = engine(t);
  const source = "import {value} from './value.mjs';";
  const module = {testPath: "value.test.mjs", modulePath: "value.mjs", moduleSource: "export const value = 1;"};
  assert.equal((await runSandboxCheck(source, image, 10000, module)).status, "passed");
  const create = fake.calls[1]!;
  const name = create.args[create.args.indexOf("--name") + 1]!;
  assert.deepEqual(create.args, ["--remote=false", ...checkProfile(name, image, 10000, module)]);
  assert.deepEqual(JSON.parse(fake.calls[2]!.input), [source, module.moduleSource]);
  assert.ok(!create.args.some(arg => arg.includes("cd /tmp/source")));
});

test("invalid source sets, images and deadlines never contact the engine", async t => {
  const fake = engine(t);
  const omitted = fixture();
  omitted.files.pop();
  const oversized = fixture();
  oversized.files[2]!.source = "a".repeat(128 * 1024 + 1);
  for (const selected of [null, {}, omitted, oversized]) {
    assert.equal((await runSourceSetCheck(selected as SourceSetCheck, image)).status, "unavailable");
  }
  for (const selectedImage of ["node:24", image + "\n", image.replace("library", "other")]) {
    assert.equal((await runSourceSetCheck(fixture(), selectedImage)).status, "unavailable");
  }
  for (const timeout of [499, 30001, NaN, 500.5]) {
    assert.equal((await runSourceSetCheck(fixture(), image, timeout)).status, "unavailable");
  }
  assert.deepEqual(fake.calls, []);
});

test("source sets decline unsupported hosts without engine access", async t => {
  const fake = engine(t);
  Object.defineProperty(process, "platform", {configurable: true, value: "win32"});
  assert.match((await runSourceSetCheck(fixture(), image)).detail, /non-root user on Linux/);
  assert.deepEqual(fake.calls, []);
});

for (const [code, status] of [[0, "passed"], [1, "failed"], [78, "unavailable"], [125, "unavailable"]] as const) {
  test("source-set runtime exit " + code + " stays " + status + " and removes the container", async t => {
    const fake = engine(t, {runCode: code});
    assert.equal((await runSourceSetCheck(fixture(), image)).status, status);
    assert.equal(fake.calls.at(-1)!.args[1], "rm");
  });
}

test("an unavailable engine stops before creating a source-set container", async t => {
  const fake = engine(t, {info: "false v2"});
  assert.equal((await runSourceSetCheck(fixture(), image)).status, "unavailable");
  assert.deepEqual(fake.calls.map(call => call.args[1]), ["info"]);
});

test("failed creation still cleans up and never starts source-set code", async t => {
  const fake = engine(t, {createCode: 125});
  assert.equal((await runSourceSetCheck(fixture(), image)).status, "unavailable");
  assert.deepEqual(fake.calls.map(call => call.args[1]), ["info", "create", "rm"]);
});

test("cleanup failure cannot leave a successful source-set result", async t => {
  const fake = engine(t, {cleanupCode: 125});
  // A failed disposal intentionally latches for the lifetime of its module.
  // Use a separate instance so later tests keep their independent baseline.
  const module = new URL("../src/sandbox.ts", import.meta.url);
  module.searchParams.set("case", "cleanup-failure");
  const {runSourceSetCheck: runWithFailedCleanup} = await import(module.href);
  const result = await runWithFailedCleanup(fixture(), image);
  assert.equal(result.status, "unavailable");
  assert.match(result.detail, /confirm disposal/);
  assert.equal(fake.calls.at(-1)!.args[1], "rm");
});

test("source-set deadline kills the owned engine and still removes its container", async t => {
  const fake = engine(t, {waitForKill: true});
  assert.equal((await runSourceSetCheck(fixture(), image, 500)).status, "timed_out");
  assert.equal(fake.kills, 1);
  assert.equal(fake.calls.at(-1)!.args[1], "rm");
});

test("source-set cancellation rejects after killing the owned engine and cleaning up", async t => {
  const stopped = new AbortController();
  const fake = engine(t, {onStart: () => stopped.abort(), waitForKill: true});
  await assert.rejects(runSourceSetCheck(fixture(), image, 10000, stopped.signal), {name: "AbortError"});
  assert.equal(fake.kills, 1);
  assert.deepEqual(fake.calls.map(call => call.args[1]), ["info", "create", "start", "rm"]);
  const count = fake.calls.length;
  await assert.rejects(runSourceSetCheck(fixture(), image, 10000, stopped.signal), {name: "AbortError"});
  assert.equal(fake.calls.length, count);
});

test("cancellation during creation removes the owned container without starting source", async t => {
  const stopped = new AbortController();
  const fake = engine(t, {onCreate: () => stopped.abort()});
  await assert.rejects(runSourceSetCheck(fixture(), image, 10000, stopped.signal), {name: "AbortError"});
  assert.deepEqual(fake.calls.map(call => call.args[1]), ["info", "create", "rm"]);
  assert.equal(fake.kills, 1);
});
