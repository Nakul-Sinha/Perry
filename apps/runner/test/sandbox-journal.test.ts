import assert from "node:assert/strict";
import {chmod, link, mkdtemp, open, readFile, rm, symlink, unlink, writeFile, type FileHandle} from "node:fs/promises";
import {execFileSync} from "node:child_process";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {test} from "node:test";
import {SandboxJournal} from "../src/sandbox-journal.ts";

const supported = process.platform === "linux" && process.getuid?.() !== 0;
test("journal records survive reopen and clear only by explicit confirmation", {skip:!supported}, async t => {
  const path = await mkdtemp(join(tmpdir(), "perry-journal-"));
  t.after(() => rm(path, {recursive:true, force:true}));
  let journal = await SandboxJournal.open(path);
  const [first, second] = await Promise.all([journal.record(), journal.record()]);
  assert.notEqual(first, second);
  assert.equal(await readFile(join(path, first), "utf8"), first + "\n");
  await journal.close();
  journal = await SandboxJournal.open(path);
  assert.deepEqual(new Set((await journal.unresolved()).names), new Set([first, second]));
  await journal.confirmDisposed(first);
  assert.deepEqual((await journal.unresolved()).names, [second]);
  await journal.close();
});
test("rejects unsafe directories and preserves malformed records", {skip:!supported}, async t => {
  const root = await mkdtemp(join(tmpdir(), "perry-journal-"));
  t.after(() => rm(root, {recursive:true, force:true}));
  const link = join(root, "link"); await symlink(root, link);
  await assert.rejects(SandboxJournal.open(link));
  await chmod(root, 0o755); await assert.rejects(SandboxJournal.open(root)); await chmod(root, 0o700);
  const journal = await SandboxJournal.open(root);
  const name = await journal.record();
  await writeFile(join(root, name), "corrupt");
  await assert.rejects(journal.confirmDisposed(name));
  assert.ok((await journal.unresolved()).names.includes(name));
  await writeFile(join(root, "unexpected"), "do not disclose");
  assert.equal((await journal.unresolved(1)).overflow, true);
  assert.ok((await journal.unresolved()).names.includes("unknown"));
  await assert.rejects(journal.confirmDisposed("../unexpected"));
  await journal.close();
  await assert.rejects(journal.record());
});
test("unsupported hosts fail closed", {skip:supported}, async () => {
  await assert.rejects(SandboxJournal.open(tmpdir()));
});

test("matching FIFOs, symlinks and hardlinks remain unresolved", {skip:!supported, timeout:5000}, async t => {
  const root = await mkdtemp(join(tmpdir(), "perry-journal-"));
  t.after(() => rm(root, {recursive:true, force:true}));
  const journal = await SandboxJournal.open(root);
  const name = await journal.record();
  const marker = join(root, name), other = join(root, "other");
  await unlink(marker);
  execFileSync("mkfifo", [marker]);
  await assert.rejects(journal.confirmDisposed(name));
  assert.ok((await journal.unresolved()).names.includes("unknown"));
  await unlink(marker);
  await writeFile(other, name + "\n", {mode:0o600});
  await symlink(other, marker);
  await assert.rejects(journal.confirmDisposed(name));
  await unlink(marker);
  await link(other, marker);
  await assert.rejects(journal.confirmDisposed(name));
  assert.equal(await readFile(marker, "utf8"), name + "\n");
  await journal.close();
});

for (const failedSync of ["file", "directory"] as const) {
  test(`record rejects when ${failedSync} sync fails`, {skip:!supported}, async t => {
    const root = await mkdtemp(join(tmpdir(), "perry-journal-"));
    t.after(() => rm(root, {recursive:true, force:true}));
    const journal = await SandboxJournal.open(root);
    t.after(() => journal.close());
    const probe = await open(join(root, "probe"), "w");
    const prototype = Object.getPrototypeOf(probe) as FileHandle;
    const sync = prototype.sync;
    await probe.close();
    await unlink(join(root, "probe"));
    let failures = 0;
    t.mock.method(prototype, "sync", async function(this:FileHandle) {
      if ((await this.stat()).isDirectory() === (failedSync === "directory")) {
        failures++;
        throw new Error("simulated sync failure");
      }
      await sync.call(this);
    });
    await assert.rejects(journal.record(), {message:"The sandbox incident journal is unavailable."});
    assert.equal(failures, 1);
    t.mock.restoreAll();
    const unresolved = await journal.unresolved();
    assert.equal(unresolved.overflow, false);
    assert.equal(unresolved.names.length, 1);
    assert.match(unresolved.names[0]!, /^perry-check-/);
    // The current entry is observable, but a failed sync does not prove persistence after a crash.
  });
}

test("confirmation rejects if directory sync fails after removal", {skip:!supported}, async t => {
  const root = await mkdtemp(join(tmpdir(), "perry-journal-"));
  t.after(() => rm(root, {recursive:true, force:true}));
  const journal = await SandboxJournal.open(root);
  t.after(() => journal.close());
  const name = await journal.record();
  const probe = await open(join(root, name), "r");
  const prototype = Object.getPrototypeOf(probe) as FileHandle;
  const sync = prototype.sync;
  await probe.close();
  let failures = 0;
  t.mock.method(prototype, "sync", async function(this:FileHandle) {
    if ((await this.stat()).isDirectory()) {
      failures++;
      throw new Error("simulated sync failure");
    }
    await sync.call(this);
  });
  await assert.rejects(journal.confirmDisposed(name), {message:"The sandbox incident journal is unavailable."});
  assert.equal(failures, 1);
  // Removal happened before the failed sync; no claim is made about state after a crash.
});
