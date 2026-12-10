import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { postModelJson } from "../src/provider-http.ts";
import { selectModel } from "../src/model-review.ts";

const endpoint = "https://api.openai.com/v1/responses";

test("model transport bounds streamed output and declines error pages without returning their body", async t => {
  const out = [new Response("private fixture error body", {status: 403}), new Response("ok"),
    new Response(new Uint8Array(270_000), {headers: {"content-type": "application/json"}})];
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    assert.equal(options.redirect, "error");
    assert.ok(options.signal instanceof AbortSignal);
    return out[calls++];
  });
  for (const expected of [/usable response/, /usable response/, /transport budget/]) {
    await assert.rejects(postModelJson(endpoint, "fixture", {}), expected);
  }
  await assert.rejects(postModelJson(endpoint, "fixture", {input: "x".repeat(270_000)}), /Invalid model request/);
  assert.equal(calls, 3);
});

test("an ambiguous provider choice or invalid model ID fails before a request", () => {
  assert.equal(selectModel({}), undefined);
  assert.throws(() => selectModel({"openai-model": "fixture", "anthropic-model": "fixture"}));
  for (const bad of ["", "bad id", "suffix\n"]) assert.throws(() => selectModel({"opencode-chat-model": bad}));
});

test("an already canceled review never sends a model request", async t => {
  const send = t.mock.method(globalThis, "fetch", async () => assert.fail("Canceled work sent a request."));
  await assert.rejects(postModelJson(endpoint, "fixture", {}, AbortSignal.abort()), {name: "AbortError"});
  assert.equal(send.mock.callCount(), 0);
});

for (const phase of ["headers", "body"]) {
  test("operation cancellation closes an actual HTTP request while awaiting " + phase, {timeout: 5000}, async t => {
    const arrived = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<void>();
    const server = createServer((req, res) => {
      req.resume();
      res.once("close", () => closed.resolve());
      if (phase === "body") {
        res.writeHead(200, {"content-type": "application/json"});
        res.write('{"pending":');
      }
      arrived.resolve();
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    t.after(() => new Promise<void>(resolve => {
      server.close(() => resolve());
      server.closeAllConnections();
    }));
    const originalFetch = globalThis.fetch;
    const local = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
    // The production endpoint remains fixed. Only this test forwards to a local server.
    t.mock.method(globalThis, "fetch", async (url: RequestInfo | URL, init?: RequestInit) => {
      assert.equal(url, endpoint);
      return originalFetch(local, init);
    });
    const stopped = new AbortController();
    const pending = postModelJson(endpoint, "fixture", {}, stopped.signal);
    const rejected = assert.rejects(pending, {name: "AbortError"});
    await arrived.promise;
    stopped.abort();
    await rejected;
    await closed.promise;
  });
}

test("every API selection forwards operation cancellation before either review pass", async t => {
  for (const [flag, key] of [["anthropic-model", "ANTHROPIC_API_KEY"], ["openai-model", "OPENAI_API_KEY"],
    ["opencode-chat-model", "OPENCODE_API_KEY"]] as const) {
    const previous = process.env[key];
    process.env[key] = "synthetic-fixture";
    t.after(() => {if (previous === undefined) delete process.env[key]; else process.env[key] = previous;});
    const stopped = new AbortController();
    const selected = selectModel({[flag]: "fixture-model"}, stopped.signal)!;
    let forwarded: AbortSignal | undefined;
    const send = t.mock.method(globalThis, "fetch", async (_url: RequestInfo | URL, init?: RequestInit) => {
      forwarded = init?.signal ?? undefined;
      assert.ok(forwarded);
      return new Promise<Response>((_resolve, reject) => forwarded!.addEventListener("abort", () => reject(forwarded!.reason), {once: true}));
    });
    const pending = selected.connect(selected.model)("investigator", "{}");
    const rejected = assert.rejects(pending, {name: "AbortError"});
    assert.ok(forwarded && !forwarded.aborted);
    stopped.abort();
    await rejected;
    await assert.rejects(selected.connect(selected.model)("verifier", "{}"), {name: "AbortError"});
    assert.equal(send.mock.callCount(), 1);
    send.mock.restore();
  }
});
