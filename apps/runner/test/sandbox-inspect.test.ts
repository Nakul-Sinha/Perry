import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {randomUUID} from "node:crypto";
import {mkdir, mkdtemp, readFile, rm, symlink, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {test} from "node:test";
import {fileURLToPath} from "node:url";
import {SandboxJournal} from "../src/sandbox-journal.ts";

const supported = process.platform === "linux" && process.getuid?.() !== 0;
const script = fileURLToPath(new URL("../src/sandbox-inspect.ts", import.meta.url));

test("observes bounded private journal and local container counts without changing them", {skip:!supported}, async t => {
  const root = await mkdtemp(join(tmpdir(), "perry-inspect-"));
  t.after(() => rm(root, {recursive:true, force:true}));
  const directory = join(root, "journal"), bin = join(root, "bin");
  await mkdir(directory, {mode:0o700}); await mkdir(bin, {mode:0o700});
  const journal = await SandboxJournal.open(directory);
  const marker = await journal.record();
  await writeFile(join(directory,"unrecognized-private-name"), "private journal contents");
  await journal.close();
  const podman = join(bin,"podman");
  const fixture = async (info:string, output:string, code = 0) => writeFile(podman,
    `#!/bin/sh\ncase "$2" in\ninfo) printf '%s' '${info}';;\nps) printf '%s' '${output}'; exit ${code};;\n*) exit 2;;\nesac\n`, {mode:0o700});
  const run = (path:string) => spawnSync(process.execPath, [script,path], {encoding:"utf8", timeout:30_000,
    env:{PATH:bin, HOME:root, USER:"fixture"}});
  await fixture("true v2",marker + "\n");
  let result = run(directory);
  assert.equal(result.status,0,result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {version:1,status:"observed",journalEntries:2,unrecognizedNames:1,containers:1});
  assert.doesNotMatch(result.stdout + result.stderr,/private|perry-check-|perry-inspect-/);
  assert.equal(await readFile(join(directory,marker),"utf8"),marker + "\n");
  assert.equal(await readFile(join(directory,"unrecognized-private-name"),"utf8"),"private journal contents");
  // A recognizable file name is not proof of valid marker content.
  await writeFile(join(directory,marker),"private corrupt marker");
  result = run(directory);
  assert.deepEqual(JSON.parse(result.stdout), {version:1,status:"observed",journalEntries:2,unrecognizedNames:1,containers:1});
  assert.doesNotMatch(result.stdout + result.stderr,/private|perry-check-|perry-inspect-/);
  assert.equal(await readFile(join(directory,marker),"utf8"),"private corrupt marker");
  await fixture("true v2", "");
  result = run(directory);
  assert.deepEqual(JSON.parse(result.stdout), {version:1,status:"observed",journalEntries:2,unrecognizedNames:1,containers:0});

  // A changed journal during inspection is unavailable, not an incomplete count.
  const changedPath = join(directory,"changed-during-inspection");
  await writeFile(podman, `#!/bin/sh\ncase "$2" in\ninfo) printf 'true v2';;\nps) printf 'changed' > '${changedPath}';;\nesac\n`, {mode:0o700});
  result = run(directory);
  assert.equal(result.status,1);
  assert.deepEqual(JSON.parse(result.stdout),{version:1,status:"unavailable"});
  await rm(changedPath);

  for (const [info, output, code] of [["false v2", "",0], ["true v2", "private-output\n",0],
    ["true v2", marker + "\n" + marker + "\n",0], ["true v2", "",1], ["true v2", "x".repeat(17000),0],
    ["true v2", Array.from({length:101}, () => "perry-check-" + randomUUID()).join("\n") + "\n",0]] as const) {
    await fixture(info,output,code);
    result = run(directory);
    assert.equal(result.status,1);
    assert.deepEqual(JSON.parse(result.stdout),{version:1,status:"unavailable"});
    assert.doesNotMatch(result.stdout + result.stderr,/private|perry-check-|perry-inspect-/);
  }
  await writeFile(podman,"#!/bin/sh\ncase \"$2\" in info) printf 'true v2';; ps) printf 'private-engine-error' >&2; exit 1;; esac\n",{mode:0o700});
  result = run(directory);
  assert.equal(result.status,1);
  assert.deepEqual(JSON.parse(result.stdout),{version:1,status:"unavailable"});
  assert.doesNotMatch(result.stdout + result.stderr,/private-engine-error/);
  const alias = join(root,"alias"); await symlink(directory,alias);
  result = run(alias);
  assert.equal(result.status,1);
  assert.deepEqual(JSON.parse(result.stdout),{version:1,status:"unavailable"});
});

test("excess journal entries never produce a complete observation", {skip:!supported}, async t => {
  const root = await mkdtemp(join(tmpdir(),"perry-inspect-"));
  t.after(() => rm(root,{recursive:true,force:true}));
  const directory = join(root,"journal"), bin = join(root,"bin");
  await mkdir(directory,{mode:0o700}); await mkdir(bin,{mode:0o700});
  for (let i = 0; i < 101; i++) await writeFile(join(directory,`entry-${i}`),"");
  const called = join(root,"engine-called");
  await writeFile(join(bin,"podman"),`#!/bin/sh\nprintf called > '${called}'\n`,{mode:0o700});
  const result = spawnSync(process.execPath,[script,directory],{encoding:"utf8",timeout:30_000,env:{PATH:bin}});
  assert.equal(result.status,1);
  assert.deepEqual(JSON.parse(result.stdout),{version:1,status:"unavailable"});
  await assert.rejects(readFile(called));
});

test("unsupported hosts fail closed", {skip:supported}, async () => {
  const result = spawnSync(process.execPath,[script,tmpdir()],{encoding:"utf8",timeout:30_000,windowsHide:true});
  assert.equal(result.status,1);
  assert.deepEqual(JSON.parse(result.stdout),{version:1,status:"unavailable"});
});
