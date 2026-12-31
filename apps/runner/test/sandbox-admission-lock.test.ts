import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {once} from "node:events";
import {chmod, mkdtemp, open, readFile, rm, rmdir, stat, symlink, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {test} from "node:test";
import {SandboxAdmissionLock} from "../src/sandbox-admission-lock.ts";

const supported = process.platform === "linux" && process.getuid?.() !== 0;

test("a lock survives close until explicit recovery", {skip:!supported}, async t => {
  const root = await mkdtemp(join(tmpdir(), "perry-lock-"));
  t.after(() => rm(root, {recursive:true, force:true}));
  const lock = await SandboxAdmissionLock.acquire(root);
  await assert.rejects(SandboxAdmissionLock.acquire(root));
  await lock.close();
  await assert.rejects(SandboxAdmissionLock.acquire(root));
  await rmdir(join(root, "sandbox-admission.lock"));
  const next = await SandboxAdmissionLock.acquire(root);
  await next.releaseAfterDisposal();
  await assert.rejects(next.releaseAfterDisposal());
  const again = await SandboxAdmissionLock.acquire(root);
  await again.releaseAfterDisposal();
});

test("unsafe roots and pre-existing entries fail closed", {skip:!supported}, async t => {
  const root = await mkdtemp(join(tmpdir(), "perry-lock-"));
  t.after(() => rm(root, {recursive:true, force:true}));
  const alias = join(root, "alias"), target = join(root, "sandbox-admission.lock");
  await symlink(root, alias);
  await assert.rejects(SandboxAdmissionLock.acquire(alias));
  await chmod(root, 0o755);
  await assert.rejects(SandboxAdmissionLock.acquire(root));
  await chmod(root, 0o700);
  await writeFile(target, "untouched");
  await assert.rejects(SandboxAdmissionLock.acquire(root));
  assert.equal(await readFile(target, "utf8"), "untouched");
  await rm(target);
  await symlink(root, target);
  await assert.rejects(SandboxAdmissionLock.acquire(root));
});

test("a replaced lock cannot be released", {skip:!supported}, async t => {
  const root = await mkdtemp(join(tmpdir(), "perry-lock-"));
  t.after(() => rm(root, {recursive:true, force:true}));
  const held = await SandboxAdmissionLock.acquire(root);
  await rmdir(join(root, "sandbox-admission.lock"));
  const replacement = await SandboxAdmissionLock.acquire(root);
  await assert.rejects(held.releaseAfterDisposal());
  assert.equal((await stat(join(root, "sandbox-admission.lock"))).isDirectory(), true);
  await held.close();
  await replacement.releaseAfterDisposal();
});

test("sync failure leaves admission uncertain", {skip:!supported}, async t => {
  const root = await mkdtemp(join(tmpdir(), "perry-lock-"));
  t.after(() => rm(root, {recursive:true, force:true}));
  const handle = await open(root, "r");
  const prototype = Object.getPrototypeOf(handle) as {sync:typeof handle.sync};
  const real = prototype.sync;
  await handle.close();
  for (const failAt of [1, 2]) {
    let calls = 0;
    t.mock.method(prototype, "sync", async function(this:typeof handle) {
      if (++calls === failAt) throw new Error("synthetic sync failure");
      await real.call(this);
    });
    await assert.rejects(SandboxAdmissionLock.acquire(root));
    assert.equal((await stat(join(root, "sandbox-admission.lock"))).isDirectory(), true);
    t.mock.restoreAll();
    await rmdir(join(root, "sandbox-admission.lock"));
  }
  const held = await SandboxAdmissionLock.acquire(root);
  t.mock.method(prototype, "sync", async () => {throw new Error("synthetic sync failure");});
  await assert.rejects(held.releaseAfterDisposal());
  t.mock.restoreAll();
  // Once rmdir succeeds, another process is not fenced by a failed parent sync.
  const contender = await SandboxAdmissionLock.acquire(root);
  await held.close();
  await contender.releaseAfterDisposal();
});

test("only one process enters and a killed owner leaves a stale lock", {skip:!supported, timeout:20000}, async t => {
  const root = await mkdtemp(join(tmpdir(), "perry-lock-"));
  t.after(() => rm(root, {recursive:true, force:true}));
  const moduleUrl = new URL("../src/sandbox-admission-lock.ts", import.meta.url).href;
  const script = `import {SandboxAdmissionLock} from ${JSON.stringify(moduleUrl)};
try { await SandboxAdmissionLock.acquire(process.argv[1]); process.stdout.write("held\\n"); process.stdin.resume(); }
catch { process.stdout.write("busy\\n"); }`;
  const children = [0,1].map(() => spawn(process.execPath, ["--input-type=module", "-e", script, root], {stdio:["pipe", "pipe", "pipe"]}));
  t.after(() => {for (const child of children) child.kill("SIGKILL");});
  const answers = await Promise.all(children.map(async child => String((await once(child.stdout!, "data"))[0]).trim()));
  assert.deepEqual([...answers].sort(), ["busy", "held"]);
  const winner = children[answers.indexOf("held")]!;
  const closed = once(winner, "close");
  winner.kill("SIGKILL");
  await closed;
  await assert.rejects(SandboxAdmissionLock.acquire(root));
  await rmdir(join(root, "sandbox-admission.lock"));
  const recovered = await SandboxAdmissionLock.acquire(root);
  await recovered.releaseAfterDisposal();
});

test("unsupported hosts fail closed", {skip:supported}, async () => {
  await assert.rejects(SandboxAdmissionLock.acquire(tmpdir()));
});
