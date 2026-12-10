import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";

if (process.env.PERRY_POLICY_SCENARIO === "forbidden") {
  childProcess.spawn = () => {assert.fail("Invalid policy must prevent native CLI preflight.");};
  syncBuiltinESMExports();
}

// Simulated responses and policy clock advancement are outside reviewed source.
let advanceDeadline;
const timeout = globalThis.setTimeout;
if (process.env.PERRY_POLICY_SCENARIO === "deadline") {
  globalThis.setTimeout = (fn, delay, ...args) => {
    if (delay > 50_000 && delay <= 60_000) {
      advanceDeadline = () => fn(...args);
      return timeout(advanceDeadline, 30_000);
    }
    return timeout(fn, delay, ...args);
  };
}
globalThis.fetch = async (_url, init) => {
  if (process.env.PERRY_POLICY_SCENARIO === "forbidden") assert.fail("Invalid policy must prevent model calls.");
  if (process.env.PERRY_POLICY_SCENARIO === "deadline") {
    assert.equal(typeof advanceDeadline, "function", "The approved policy deadline must be armed.");
    return await new Promise((_resolve, reject) => {
      const abort = () => {process.stderr.write("Fixture observed in-flight model cancellation.\n"); reject(init.signal.reason);};
      if (init.signal.aborted) abort();
      else init.signal.addEventListener("abort", abort, {once: true});
      timeout(advanceDeadline, 10);
    });
  }
  const request = JSON.parse(init.body);
  const payload = JSON.parse(request.messages.at(-1).content);
  if (process.env.PERRY_POLICY_SCENARIO === "empty") {
    return Response.json({stop_reason: "end_turn", content: [{type: "text", text: JSON.stringify({candidates: [], incomplete: false})}]});
  }
  const files = payload.files ?? payload.excerpts;
  const plan = files.find(file => file.path === "architecture/intent.md");
  assert.ok(plan, "The approved custom plan must reach the public model route.");
  assert.equal(plan.ref, "base");
  assert.equal(plan.sha, process.env.PERRY_POLICY_BASE);
  assert.match(plan.text, /idempotent reservations/);
  assert.doesNotMatch(init.body, /head-only instruction|proposed\/intent|\.perry.yml/);
  const value = payload.question
    ? {answer: "Approved intent requires idempotent reservations.", citations: [files.indexOf(plan)]}
    : {candidates: [], incomplete: false};
  return Response.json({stop_reason: "end_turn", content: [{type: "text", text: JSON.stringify(value)}]});
};
