import assert from "node:assert/strict";
import {execFile, type ExecFileOptions} from "node:child_process";
import {EventEmitter} from "node:events";
import {test} from "node:test";
import type {MentionRequest} from "../src/intake.ts";
import {approvedCheck, runLocal} from "../src/local-runner.ts";

const request:MentionRequest = {installationId:"101", repoId:"202", owner:"example", repo:"demo", number:1,
  commentId:"55", sender:"developer", senderId:"7", kind:"review", text:"review", isPR:true};
const refs = {base:"a".repeat(40), head:"b".repeat(40), sameRepository:true};
const check = approvedCheck("tests/total.test.mjs")!;
const warning = "Perry could not confirm sandbox container disposal. Stop sandbox work and reconcile the local Podman state.";

test("cancellation waits for close and forwards only the fixed cleanup warning", async t => {
  const stopped = new AbortController(), reason = new Error("cancelled");
  const logs:string[] = [];
  t.mock.method(console, "error", (message:unknown) => {logs.push(String(message));});
  let callback:((error:Error | null, stdout:string, stderr:string) => void) | undefined;
  let options:ExecFileOptions | undefined;
  const signals:string[] = [];
  const child = Object.assign(new EventEmitter(), {pid:12345, kill(signal:string) {signals.push(signal); return true;}});
  const execute = ((_file:string, _args:string[], input:ExecFileOptions, done:typeof callback) => {
    options = input; callback = done; return child;
  }) as typeof execFile;
  const pending = runLocal("repo", request, refs, stopped.signal, undefined, check, {env:{}, execute});
  assert.ok(callback);
  assert.equal(options?.signal, undefined);
  assert.equal(options?.timeout, undefined);
  let finished = false;
  void pending.catch(() => {}).finally(() => {finished = true;});
  stopped.abort(reason);
  assert.deepEqual(signals, ["SIGTERM"]);
  callback!(Object.assign(new Error("child error"), {code:1}), "private stdout", "private stderr\n" + warning + "\n");
  await Promise.resolve();
  assert.equal(finished, false);
  child.emit("close", 1);
  await assert.rejects(pending, error => error === reason);
  assert.deepEqual(logs, [warning]);
});

test("an already cancelled request never starts a checked child", async () => {
  const stopped = new AbortController(); stopped.abort();
  let called = false;
  const execute = (() => {called = true; throw new Error();}) as unknown as typeof execFile;
  await assert.rejects(runLocal("repo", request, refs, stopped.signal, undefined, check, {env:{}, execute}), {name:"AbortError"});
  assert.equal(called, false);
});

test("a checked child that does not exit is killed and cleanup remains unconfirmed", async t => {
  t.mock.timers.enable({apis:["setTimeout"]});
  const stopped = new AbortController(), logs:string[] = [], signals:string[] = [];
  t.mock.method(console, "error", (message:unknown) => {logs.push(String(message));});
  const pipe = {destroy() {}};
  const child = Object.assign(new EventEmitter(), {pid:12345, stdout:pipe, stderr:pipe,
    kill(signal:string) {signals.push(signal); return true;}, unref() {}});
  const execute = (() => child) as unknown as typeof execFile;
  const pending = runLocal("repo", request, refs, stopped.signal, undefined, check, {env:{}, execute});
  stopped.abort();
  t.mock.timers.tick(15000);
  assert.deepEqual(signals, ["SIGTERM", "SIGKILL"]);
  t.mock.timers.tick(5000);
  await assert.rejects(pending, {name:"AbortError"});
  assert.equal(logs.length, 1);
  assert.match(logs[0]!, /could not confirm sandbox cleanup/);
});

test("the checked child deadline escalates even if it ignores termination", async t => {
  t.mock.timers.enable({apis:["setTimeout"]});
  const logs:string[] = [], signals:string[] = [];
  t.mock.method(console, "error", (message:unknown) => {logs.push(String(message));});
  const pipe = {destroy() {}};
  const child = Object.assign(new EventEmitter(), {pid:12345, stdout:pipe, stderr:pipe,
    kill(signal:string) {signals.push(signal); return true;}, unref() {}});
  const execute = (() => child) as unknown as typeof execFile;
  const pending = runLocal("repo", request, refs, new AbortController().signal, undefined, check, {env:{}, execute});
  t.mock.timers.tick(250_000);
  assert.deepEqual(signals, ["SIGTERM"]);
  t.mock.timers.tick(15_000);
  assert.deepEqual(signals, ["SIGTERM", "SIGKILL"]);
  t.mock.timers.tick(5_000);
  await assert.rejects(pending, {message:"Local runner unavailable."});
  assert.equal(logs.length, 1);
  assert.match(logs[0]!, /could not confirm sandbox cleanup after runner termination/);
});

test("the checked child deadline sends one termination and waits for cleanup", async t => {
  t.mock.timers.enable({apis:["setTimeout"]});
  const logs:string[] = [], signals:string[] = [];
  t.mock.method(console, "error", (message:unknown) => {logs.push(String(message));});
  let callback:((error:Error | null, stdout:string, stderr:string) => void) | undefined;
  const child = Object.assign(new EventEmitter(), {pid:12345, kill(signal:string) {signals.push(signal); return true;}});
  const execute = ((_file:string, _args:string[], options:ExecFileOptions, done:typeof callback) => {
    assert.equal(options.timeout, undefined);
    callback = done; return child;
  }) as typeof execFile;
  const pending = runLocal("repo", request, refs, new AbortController().signal, undefined, check, {env:{}, execute});
  t.mock.timers.tick(250_000);
  assert.deepEqual(signals, ["SIGTERM"]);
  callback!(Object.assign(new Error("deadline"), {code:1}), "", "");
  child.emit("close", 1);
  await assert.rejects(pending, {message:"Local runner unavailable."});
  t.mock.timers.tick(20_000);
  assert.deepEqual(signals, ["SIGTERM"]);
  assert.equal(logs.length, 1);
  assert.match(logs[0]!, /could not confirm sandbox cleanup after runner termination/);
});

for (const failure of [{signal:"SIGKILL", code:null}, {signal:null, code:"ERR_CHILD_PROCESS_STDIO_MAXBUFFER"}]) {
  test(`abnormal checked child termination reports only a fixed warning: ${failure.code ?? failure.signal}`, async t => {
    const logs:string[] = [];
    t.mock.method(console, "error", (message:unknown) => {logs.push(String(message));});
    let callback:((error:Error | null, stdout:string, stderr:string) => void) | undefined;
    const child = Object.assign(new EventEmitter(), {pid:12345});
    const execute = ((_file:string, _args:string[], _options:ExecFileOptions, done:typeof callback) => {
      callback = done; return child;
    }) as typeof execFile;
    const pending = runLocal("repo", request, refs, new AbortController().signal, undefined, check, {env:{}, execute});
    callback!(Object.assign(new Error("private error"), failure), "private stdout", "private stderr");
    child.emit("close", null);
    await assert.rejects(pending, {message:"Local runner unavailable."});
    assert.equal(logs.length, 1);
    assert.match(logs[0]!, /could not confirm sandbox cleanup after runner termination/);
    assert.doesNotMatch(logs.join("\n"), /private/);
  });
}

test("a real Linux child can report failed cleanup after SIGTERM", {skip:process.platform !== "linux", timeout:10000}, async t => {
  const stopped = new AbortController(), logs:string[] = [];
  t.mock.method(console, "error", (message:unknown) => {logs.push(String(message));});
  let ready!:() => void;
  const started = new Promise<void>(resolve => {ready = resolve;});
  const script = `process.on("SIGTERM", () => setTimeout(() => {process.stderr.write(${JSON.stringify(warning)} + "\\n"); process.exit(1);}, 150)); process.stdout.write("ready\\n"); setInterval(() => {}, 1000);`;
  const execute = ((_file:string, _args:string[], options:ExecFileOptions, callback:Parameters<typeof execFile>[3]) => {
    const child = execFile(process.execPath, ["-e", script], options, callback);
    child.stdout!.once("data", ready);
    return child;
  }) as typeof execFile;
  const pending = runLocal("repo", request, refs, stopped.signal, undefined, check, {env:{PATH:process.env.PATH}, execute});
  await started;
  stopped.abort();
  await assert.rejects(pending, {name:"AbortError"});
  assert.deepEqual(logs, [warning]);
});

test("a real Linux child killed by a signal reports uncertain cleanup", {skip:process.platform !== "linux", timeout:10000}, async t => {
  const logs:string[] = [];
  t.mock.method(console, "error", (message:unknown) => {logs.push(String(message));});
  const execute = ((_file:string, _args:string[], options:ExecFileOptions, callback:Parameters<typeof execFile>[3]) =>
    execFile(process.execPath, ["-e", 'process.kill(process.pid, "SIGKILL")'], options, callback)) as typeof execFile;
  await assert.rejects(runLocal("repo", request, refs, new AbortController().signal, undefined, check, {env:{PATH:process.env.PATH}, execute}),
    {message:"Local runner unavailable."});
  assert.equal(logs.length, 1);
  assert.match(logs[0]!, /could not confirm sandbox cleanup after runner termination/);
});

test("output overflow during cancellation reports uncertain cleanup", {skip:process.platform !== "linux", timeout:10000}, async t => {
  const stopped = new AbortController(), logs:string[] = [];
  t.mock.method(console, "error", (message:unknown) => {logs.push(String(message));});
  let ready!:() => void;
  const started = new Promise<void>(resolve => {ready = resolve;});
  const script = `process.once("SIGTERM", () => {process.stdout.write("private-marker".repeat(100));}); process.stdout.write("ready\\n"); setInterval(() => {}, 1000);`;
  const execute = ((_file:string, _args:string[], options:ExecFileOptions, callback:Parameters<typeof execFile>[3]) => {
    const child = execFile(process.execPath, ["-e", script], {...options, maxBuffer:128}, callback);
    child.stdout!.once("data", ready);
    return child;
  }) as typeof execFile;
  const pending = runLocal("repo", request, refs, stopped.signal, undefined, check, {env:{PATH:process.env.PATH}, execute});
  await started;
  stopped.abort();
  await assert.rejects(pending, {name:"AbortError"});
  assert.equal(logs.length, 1);
  assert.match(logs[0]!, /could not confirm sandbox cleanup/);
  assert.doesNotMatch(logs.join("\n"), /private-marker/);
});
