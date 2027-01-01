import assert from "node:assert/strict";
import {execFile, type ExecFileOptions} from "node:child_process";
import {randomBytes, randomUUID} from "node:crypto";
import {test} from "node:test";
import {approvedCheck, runLocal} from "../../control/src/local-runner.ts";
import {runRemoteOnce} from "../src/remote-runner.ts";

test("lease loss waits for a checked child warning and never uploads a result", {skip:process.platform !== "linux", timeout:15000}, async t => {
  const opaque = () => randomBytes(32).toString("base64url");
  const id = {runnerId:randomUUID(), origin:"https://perry.example", token:opaque(), installationId:"51", repoId:"62"};
  const request = {installationId:id.installationId, repoId:id.repoId, owner:"sample", repo:"app", number:3,
    isPR:true, kind:"review" as const, text:"review", sender:"author", senderId:"4", commentId:"5"};
  const refs = {base:"a".repeat(40), head:"b".repeat(40), sameRepository:true};
  const job = {jobId:randomUUID(), leaseToken:opaque(), sourceToken:opaque(), request, refs, protocolVersion:3};
  const warning = "Perry could not confirm sandbox container disposal. Stop sandbox work and reconcile the local Podman state.";
  const logs:string[] = [], routes:string[] = [];
  t.mock.method(console, "error", (message:unknown) => {logs.push(String(message));});
  t.mock.method(globalThis, "fetch", async (url:string) => {
    const path = new URL(url).pathname; routes.push(path);
    if (path.endsWith("/claim")) return Response.json(job);
    assert.ok(path.endsWith("/heartbeat"));
    return new Response(null, {status:409});
  });
  let ready!:() => void;
  const started = new Promise<void>(resolve => {ready = resolve;});
  const script = `process.on("SIGTERM", () => setTimeout(() => {process.stderr.write(${JSON.stringify(warning)} + "\\n"); process.exit(1);}, 150)); process.stdout.write("ready\\n"); setInterval(() => {}, 1000);`;
  const execute = ((_file:string, _args:string[], options:ExecFileOptions, callback:Parameters<typeof execFile>[3]) => {
    const child = execFile(process.execPath, ["-e", script], options, callback);
    child.stdout!.once("data", ready);
    return child;
  }) as typeof execFile;
  const running = runRemoteOnce(id, new AbortController().signal, async (_job, signal) =>
    runLocal("repo", request, refs, signal, undefined, approvedCheck("tests/total.test.mjs"), {env:{PATH:process.env.PATH}, execute}),
  async () => {await started;});
  await assert.rejects(running, /aborted/i);
  assert.deepEqual(routes, ["/runners/jobs/claim", "/runners/jobs/" + job.jobId + "/heartbeat"]);
  assert.deepEqual(logs, [warning]);
});
