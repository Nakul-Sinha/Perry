import assert from "node:assert/strict";
import childProcess from "node:child_process";
import {randomBytes, randomUUID} from "node:crypto";
import {mkdtemp, mkdir, rm, writeFile} from "node:fs/promises";
import {syncBuiltinESMExports} from "node:module";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {test} from "node:test";
import {runRemote} from "../src/remote-runner.ts";

test("serve validates native model syntax before accessing identity", async () => {
  await assert.rejects(runRemote(["serve", "--identity", "unused", "--cache", "unused", "--claude-cli-model", "sonnet"]), /canonical Claude model/);
});

test("serve reaches the control service without launching the native CLI", {skip: process.platform === "win32"}, async t => {
  const directory = await mkdtemp(join(tmpdir(), "perry-remote-start-"));
  t.after(() => rm(directory, {recursive:true, force:true}));
  const cache = join(directory, "cache"), identity = join(directory, "identity.json");
  await mkdir(cache, {mode:0o700});
  await writeFile(identity, JSON.stringify({runnerId:randomUUID(), installationId:"51", repoId:"62",
    origin:"https://perry.example", token:randomBytes(32).toString("base64url")}), {mode:0o600});
  const spawn = t.mock.method(childProcess, "spawn", () => {throw new Error("Native CLI must not start during serve startup.");});
  syncBuiltinESMExports();
  t.after(() => {spawn.mock.restore(); syncBuiltinESMExports();});
  let claims = 0;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    assert.ok(url.endsWith("/runners/jobs/claim"));
    claims++;
    return new Response(null, {status:401});
  });
  await assert.rejects(runRemote(["serve", "--identity", identity, "--cache", cache,
    "--claude-cli-model", "claude-fixture"]), /identity was rejected/);
  assert.equal(claims, 1);
  assert.equal(spawn.mock.callCount(), 0);
});
