import assert from "node:assert/strict";
import {execFileSync, spawnSync} from "node:child_process";
import {chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {delimiter, join} from "node:path";
import test from "node:test";
import {fileURLToPath} from "node:url";

test("inventory questions do not require a native model login", t => {
  const root = mkdtempSync(join(tmpdir(), "perry-inventory-native-"));
  t.after(() => rmSync(root, {recursive:true, force:true, maxRetries:3}));
  const repo = join(root, "repo"), bin = join(root, "bin");
  mkdirSync(repo); mkdirSync(bin);
  const fake = join(bin, "claude");
  writeFileSync(fake, "#!/bin/sh\nexit 1\n");
  if (process.platform !== "win32") chmodSync(fake, 0o700);
  const env = {PATH:bin + delimiter + process.env.PATH, SystemRoot:process.env.SystemRoot,
    TEMP:process.env.TEMP, TMP:process.env.TMP, GIT_CONFIG_GLOBAL:"/dev/null", GIT_CONFIG_NOSYSTEM:"1"};
  const git = (...args:string[]) => execFileSync("git", ["-C", repo, ...args], {env, encoding:"utf8", windowsHide:true}).trim();
  git("init", "--template=", "-q"); git("config", "user.name", "Fixture"); git("config", "user.email", "fixture@example.invalid");
  writeFileSync(join(repo, "price.py"), "def subtotal(): return 1\n");
  git("add", "."); git("commit", "-qm", "record baseline"); const base = git("rev-parse", "HEAD");
  writeFileSync(join(repo, "price.py"), "def subtotal(): return 2\n");
  git("add", "."); git("commit", "-qm", "record update"); const head = git("rev-parse", "HEAD");
  const entry = fileURLToPath(new URL("../src/index.ts", import.meta.url));
  const ask = (question:string) => spawnSync(process.execPath, [entry, "ask", "--repo", repo, "--base", base,
    "--head", head, "--question", question, "--claude-cli-model", "claude-fixture", "--json"],
  {env, encoding:"utf8", timeout:60000, windowsHide:true});
  const files = ask("Which files changed in this PR?");
  assert.equal(files.status, 0, files.stderr);
  assert.match(JSON.parse(files.stdout).answer, /price\.py/);
  const question = ask("How does subtotal work?");
  assert.equal(question.status, 0, question.stderr);
  const answer = JSON.parse(question.stdout).answer as string;
  assert.match(answer, /native Claude/i);
  assert.match(answer, /price\.py/);
});
