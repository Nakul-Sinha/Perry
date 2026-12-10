import assert from "node:assert/strict";
import test from "node:test";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { runSandboxCheck } from "../src/sandbox.ts";

const image = "docker.io/library/node@sha256:" + "1".repeat(64);
const source = "import test from 'node:test'; test('arithmetic', () => {});";

test("cancellation kills the owned engine process and still removes its container", async t => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const uid = Object.getOwnPropertyDescriptor(process, "getuid");
  Object.defineProperty(process, "platform", {...platform, value: "linux"});
  Object.defineProperty(process, "getuid", {configurable: true, value: () => 1000});
  const stopped = new AbortController();
  const calls: string[][] = [];
  let kills = 0;
  let container: string | undefined;
  t.after(() => {
    Object.defineProperty(process, "platform", platform);
    if (uid) Object.defineProperty(process, "getuid", uid); else delete process.getuid;
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  t.mock.method(childProcess, "spawn", (_command: string, args: string[]) => {
    calls.push(args);
    const child = Object.assign(new EventEmitter(), {stdout: new PassThrough(), stdin: new PassThrough(),
      kill(signal: string) {assert.equal(signal, "SIGKILL"); kills++; queueMicrotask(() => child.emit("close", null)); return true;}});
    queueMicrotask(() => {
      if (args.includes("info")) {child.stdout.write("true v2"); child.emit("close", 0);}
      else if (args.includes("create")) {container = args[args.indexOf("--name") + 1]; child.emit("close", 0);}
      else if (args.includes("start")) stopped.abort();
      else {assert.equal(args.at(-1), container); assert.ok(args.includes("rm")); child.emit("close", 0);}
    });
    return child;
  });
  syncBuiltinESMExports();
  await assert.rejects(runSandboxCheck(source, image, 10000, undefined, stopped.signal), {name: "AbortError"});
  assert.equal(kills, 1);
  assert.deepEqual(calls.map(args => args[1]), ["info", "create", "start", "rm"]);
  assert.equal(calls.at(-1)!.at(-1), container);
});

test("rejects non-pinned or non-official images before contacting the engine", async () => {
  for (const value of ["node:24", "docker.io/library/node:24", image + "\n", image + ":24", image.replace("library", "sample")]) {
    assert.equal((await runSandboxCheck(source, value)).status, "unavailable");
  }
});

test("rejects oversized, empty and unbounded checks before starting a container", async () => {
  for (const text of ["  ", "a".repeat(128 * 1024 + 1)]) {
    assert.equal((await runSandboxCheck(text, image)).status, "unavailable");
  }
  for (const deadline of [10, NaN, Infinity, 500.5, 30001]) {
    assert.equal((await runSandboxCheck(source, image, deadline)).status, "unavailable");
  }
});

test("unsupported hosts decline checks before invoking the engine", {
  skip: process.platform === "linux" && process.getuid?.() !== 0,
}, async () => {
  const result = await runSandboxCheck(source, image);
  assert.equal(result.status, "unavailable");
  assert.match(result.detail, /non-root user on Linux/);
});
