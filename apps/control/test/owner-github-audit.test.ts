import assert from "node:assert/strict";
import {test} from "node:test";
import {OwnerGitHub, OwnerGitHubError} from "../src/owner-github.ts";

const options = {clientId: "synthetic-client", callbackUrl: "https://perry.example/callback"};
const verifier = "v".repeat(43);
const flush = async () => {for (let index = 0; index < 10; index++) await Promise.resolve();};

test("the exchange deadline includes an unavailable runtime credential supplier", async t => {
  t.mock.timers.enable({apis: ["setTimeout"]});
  let fetches = 0, state = "pending", failure: unknown;
  const github = new OwnerGitHub({...options, clientSecret: async () => new Promise<string>(() => {}),
    fetch: async () => {fetches++; throw new Error("Unexpected request");}});
  void github.exchangeCode("synthetic-code", verifier).then(() => {state = "resolved";}, error => {state = "rejected"; failure = error;});
  await flush();
  t.mock.timers.tick(10_001);
  await flush();
  assert.equal(state, "rejected");
  assert.ok(failure instanceof OwnerGitHubError);
  assert.equal(failure.kind, "unavailable");
  assert.equal(failure.message, "GitHub owner authentication failed.");
  assert.equal(fetches, 0);
});

test("a credential arriving after the exchange deadline cannot start a request", async t => {
  t.mock.timers.enable({apis: ["setTimeout"]});
  let deliver!: (value: string) => void;
  let fetches = 0, state = "pending";
  const github = new OwnerGitHub({...options, clientSecret: () => new Promise<string>(resolve => {deliver = resolve;}),
    fetch: async () => {fetches++; return Response.json({access_token: "synthetic-token", token_type: "bearer", expires_in: 28800});}});
  void github.exchangeCode("synthetic-code", verifier).then(() => {state = "resolved";}, () => {state = "rejected";});
  await flush();
  t.mock.timers.tick(10_001);
  await flush();
  deliver("synthetic-secret");
  await flush();
  assert.equal(state, "rejected");
  assert.equal(fetches, 0);
});

test("the identity request retains its own bounded HTTP deadline", async t => {
  t.mock.timers.enable({apis: ["setTimeout"]});
  let signal: AbortSignal | undefined, failure: unknown;
  const github = new OwnerGitHub({...options, clientSecret: async () => "synthetic-secret",
    fetch: async (_url, init) => {signal = init?.signal as AbortSignal; return new Promise<Response>(() => {});}});
  void github.authenticatedUser("synthetic-token").catch(error => {failure = error;});
  await flush();
  t.mock.timers.tick(10_001);
  await flush();
  assert.equal(signal?.aborted, true);
  assert.ok(failure instanceof OwnerGitHubError);
  assert.equal(failure.kind, "unavailable");
});

test("credential loading and HTTP share one exchange deadline", async t => {
  t.mock.timers.enable({apis: ["setTimeout"]});
  let deliver!: (value: string) => void;
  let signal: AbortSignal | undefined, state = "pending";
  const github = new OwnerGitHub({...options, clientSecret: () => new Promise<string>(resolve => {deliver = resolve;}),
    fetch: async (_url, init) => {signal = init?.signal as AbortSignal; return new Promise<Response>(() => {});}});
  void github.exchangeCode("synthetic-code", verifier).then(() => {state = "resolved";}, () => {state = "rejected";});
  await flush();
  t.mock.timers.tick(9_000);
  deliver("synthetic-secret");
  await flush();
  assert.equal(state, "pending");
  assert.ok(signal);
  t.mock.timers.tick(1_001);
  await flush();
  assert.equal(state, "rejected");
  assert.equal(signal.aborted, true);
});
