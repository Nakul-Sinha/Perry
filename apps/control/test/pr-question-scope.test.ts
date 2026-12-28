import assert from "node:assert/strict";
import {execFile} from "node:child_process";
import {randomBytes, randomUUID} from "node:crypto";
import {once} from "node:events";
import {test} from "node:test";
import {runLocal} from "../src/local-runner.ts";
import type {MentionRequest} from "../src/intake.ts";
import {answerQuestion} from "../../runner/src/answer.ts";
import type {Snapshot} from "../../runner/src/contracts.ts";
import {runRemoteOnce} from "../../runner/src/remote-runner.ts";

const sha = "a".repeat(40);
const refs = {base:sha, head:sha};
const question: MentionRequest = {installationId:"51", repoId:"62", owner:"sample", repo:"app", number:3,
  isPR:true, kind:"question", text:"Which files changed in this PR?", sender:"author", senderId:"4", commentId:"5"};

function capture() {
  let args: string[] = [];
  const execute = ((_file: string, value: string[], _options: unknown, callback: (error: null, output: string) => void) => {
    args = value;
    callback(null, JSON.stringify({answer:"fixture answer"}));
  }) as typeof execFile;
  return {runtime:{env:{}, execute}, args:() => args};
}

test("local questions pass explicit issue scope without inferring it from equal refs", async () => {
  for (const isPR of [false, true]) {
    const child = capture();
    await runLocal("fixture-repo", {...question, isPR}, refs, new AbortController().signal, undefined, undefined, child.runtime);
    assert.ok(child.args().includes("--question=" + question.text));
    assert.equal(child.args().includes("--issue-context"), !isPR);
  }
});

test("remote jobs preserve question scope through the local runner", async t => {
  const opaque = () => randomBytes(32).toString("base64url");
  const id = {runnerId:randomUUID(), origin:"https://perry.example", token:opaque(), installationId:"51", repoId:"62"};
  for (const isPR of [false, true]) {
    const job = {jobId:randomUUID(), leaseToken:opaque(), sourceToken:opaque(), request:{...question, isPR}, refs, protocolVersion:3};
    const send = t.mock.method(globalThis, "fetch", async (url: string) => url.endsWith("/claim")
      ? Response.json(job) : new Response(null, {status:204}));
    const child = capture();
    const worked = await runRemoteOnce(id, new AbortController().signal, (received, signal) =>
      runLocal("fixture-repo", received.request, received.refs, signal, undefined, undefined, child.runtime),
    async (_ms, signal) => {await once(signal, "abort");});
    assert.equal(worked, true);
    assert.equal(child.args().includes("--issue-context"), !isPR);
    send.mock.restore();
  }
});

test("issue inventory is unavailable while an equal-ref PR is an empty comparison", async () => {
  const snapshot: Snapshot = {...refs, merge_base:sha, changes:[],
    read:async () => {throw new Error("unexpected read");},
    listPaths:async () => {throw new Error("unexpected listing");}};
  const issue = await answerQuestion(snapshot, question.text, undefined, undefined, undefined, undefined, "issue");
  assert.match(issue, /unavailable for an issue/i);
  const pr = await answerQuestion(snapshot, question.text, undefined, undefined, undefined, undefined, "comparison");
  assert.doesNotMatch(pr, /unavailable for an issue/i);
  assert.match(pr, /\b0\b/);
  assert.ok(pr.includes(sha));
});
