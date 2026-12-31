import assert from "node:assert/strict";
import {test} from "node:test";
import {runTypeScriptSourceSetCheck} from "../src/sandbox.ts";

const input = {testPath:"checks/cart.test.mts", files:[{path:"checks/cart.test.mts", source:'import test from "node:test"; test("ok", () => {});'}]};

test("TypeScript execution fails closed on unsupported input and cancellation", async () => {
  assert.equal((await runTypeScriptSourceSetCheck({testPath:input.testPath, files:[{path:input.testPath, source:'import("node:fs")'}]})).status, "unavailable");
  assert.equal((await runTypeScriptSourceSetCheck(input, 99)).status, "unavailable");
  const controller = new AbortController(); controller.abort();
  await assert.rejects(runTypeScriptSourceSetCheck(input, 10000, controller.signal), {name:"AbortError"});
});

test("TypeScript execution fails closed on unsupported hosts", {skip:process.platform === "linux" && process.getuid?.() !== 0}, async () => {
  const result = await runTypeScriptSourceSetCheck(input);
  assert.equal(result.status, "unavailable");
  assert.match(result.detail, /non-root user on Linux/);
});

test("the source set is copied before asynchronous admission", {skip:process.platform === "linux" && process.getuid?.() !== 0}, async () => {
  const value = {testPath:input.testPath, files:input.files.map(file => ({...file}))};
  const pending = runTypeScriptSourceSetCheck(value);
  value.files[0]!.source = 'import("node:fs")';
  const result = await pending;
  assert.equal(result.status,"unavailable");
  assert.match(result.detail,/non-root user on Linux/);
});
