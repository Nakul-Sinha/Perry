import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {test} from "node:test";
import {fileURLToPath, pathToFileURL} from "node:url";

const script = fileURLToPath(new URL("../../../tools/evaluation/freeze-cases.ts", import.meta.url));
const env = {PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP,
  GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null", GIT_TERMINAL_PROMPT: "0",
  GIT_AUTHOR_NAME: "Perry Test", GIT_AUTHOR_EMAIL: "test@example.invalid", GIT_COMMITTER_NAME: "Perry Test",
  GIT_COMMITTER_EMAIL: "test@example.invalid", GIT_AUTHOR_DATE: "2020-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2020-01-01T00:00:00Z"};
const marker = "synthetic-private-source-marker";

function git(dir: string, ...args: string[]): string {
  const result = spawnSync("git", ["-C", dir, ...args], {env, encoding: "utf8", windowsHide: true});
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function makeRepo(dir: string, initial = "base", objectFormat?: string) {
  mkdirSync(dir, {recursive: true});
  git(dir, "init", "-q", "--template=", "-b", "main", ...(objectFormat ? [`--object-format=${objectFormat}`] : []));
  git(dir, "config", "core.autocrlf", "false");
  writeFileSync(join(dir, "source.txt"), `${initial}\n`);
  git(dir, "add", "source.txt");
  git(dir, "commit", "-q", "-m", "base");
  const base = git(dir, "rev-parse", "HEAD");
  writeFileSync(join(dir, "source.txt"), `${marker}\n`);
  git(dir, "commit", "-q", "-am", "change");
  const head = git(dir, "rev-parse", "HEAD");
  git(dir, "commit", "-q", "--allow-empty", "-m", "same tree");
  const sameTree = git(dir, "rev-parse", "HEAD");
  git(dir, "checkout", "-q", "-b", "side", base);
  writeFileSync(join(dir, "source.txt"), "side\n");
  git(dir, "commit", "-q", "-am", "side");
  const side = git(dir, "rev-parse", "HEAD");
  git(dir, "checkout", "-q", "main");
  return {base, head, sameTree, side};
}

test("source-only case registry validates and isolates snapshots", {timeout: 180000}, async t => {
  const temporary = mkdtempSync(join(tmpdir(), "perry-registry-"));
  t.after(() => rmSync(temporary, {recursive: true, force: true, maxRetries: 3}));
  const approved = join(temporary, "approved");
  const repo = join(approved, "repository");
  const refs = makeRepo(repo);
  const otherRepo = join(approved, "other");
  const otherRefs = makeRepo(otherRepo, "different base");
  writeFileSync(join(otherRepo, "source.txt"), "independent change\n");
  git(otherRepo, "commit", "-q", "-am", "independent change");
  const otherHead = git(otherRepo, "rev-parse", "HEAD");
  const manifest = join(temporary, "input.json");
  const output = join(temporary, "output.json");
  const first = {id: "alpha", split: "dev", repo: "repository", base: refs.base, head: refs.head};
  const run = (cases: unknown, destination = output) => {
    writeFileSync(manifest, JSON.stringify({version: 1, cases}));
    return spawnSync(process.execPath, [script, approved, manifest, destination], {env, encoding: "utf8", windowsHide: true, timeout: 30000});
  };
  const rejected = (cases: unknown, destination = output) => {
    const result = run(cases, destination);
    assert.notEqual(result.status, 0);
    assert.doesNotMatch(result.stdout + result.stderr, /synthetic-private-source-marker|perry-registry-|source\.txt/);
    return result;
  };

  await t.test("freezes deterministic sorted snapshots without source or labels", () => {
    const second = {...first, id: "beta", split: "holdout", repo: "other", base: otherRefs.base, head: otherHead};
    const result = run([second, first]);
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stdout + result.stderr, /synthetic-private-source-marker|perry-registry-|source\.txt/);
    const registry = readFileSync(output, "utf8");
    const parsed = JSON.parse(registry);
    assert.equal(parsed.version, 1);
    assert.deepEqual(parsed.cases.map((item: {id: string}) => item.id), ["alpha", "beta"]);
    assert.equal(parsed.cases[0].merge_base, refs.base);
    assert.doesNotMatch(registry, /synthetic-private-source-marker|"label"|"fix"/);
    rmSync(output);
    const repeat = run([first, second]);
    assert.equal(repeat.status, 0, repeat.stderr);
    assert.equal(readFileSync(output, "utf8"), registry);
    rmSync(output);
  });

  await t.test("records the common ancestor tree for a diverged base", () => {
    const result = run([{...first, base: refs.side}]);
    assert.equal(result.status, 0, result.stderr);
    const entry = JSON.parse(readFileSync(output, "utf8")).cases[0];
    assert.equal(entry.base, refs.side);
    assert.equal(entry.merge_base, refs.base);
    assert.equal(entry.merge_base_tree, git(repo, "rev-parse", `${refs.base}^{tree}`));
    assert.notEqual(entry.merge_base_tree, git(repo, "rev-parse", `${refs.side}^{tree}`));
    assert.equal(Object.hasOwn(entry, "base_tree"), false);
    rmSync(output);
  });

  await t.test("rejects duplicate identities and normalized snapshot pairs", () => {
    rejected([first, {...first}]);
    rejected([first, {...first, id: "beta", split: "holdout"}]);
    rejected([first, {...first, id: "beta", split: "holdout", base: refs.side}]);
    rejected([first, {...first, id: "beta", split: "holdout", head: refs.sameTree}]);
    rejected([first, {...first, id: "beta", split: "holdout", repo: "other", base: otherRefs.base, head: otherRefs.head}]);
    assert.equal(existsSync(output), false);
  });

  await t.test("compares separately frozen registry snapshots", () => {
    const comparison = fileURLToPath(new URL("../../../tools/evaluation/compare-registries.ts", import.meta.url));
    const other = join(temporary, "other-registry.json");
    assert.equal(run([first]).status, 0);
    assert.equal(run([{...first, id:"other", split:"holdout"}], other).status, 0);
    const result = spawnSync(process.execPath, [comparison, output, other], {env, encoding:"utf8", windowsHide:true, timeout:30000});
    assert.equal(result.status, 1, result.stderr);
    const counts = JSON.parse(result.stdout);
    assert.equal(counts.duplicateRevisions, 1);
    assert.equal(counts.duplicateTreePairs, 1);
    assert.equal(counts.crossSplitHeadTrees, 1);
    assert.doesNotMatch(result.stdout + result.stderr, /synthetic-private-source-marker|perry-registry-|source\.txt/);
    rmSync(output); rmSync(other);
  });

  await t.test("rejects mixed Git object formats", t => {
    const sha256Repo = join(approved, "sha256");
    const probe = spawnSync("git", ["init", "-q", "--template=", "-b", "main", "--object-format=sha256", sha256Repo],
      {env, encoding: "utf8", windowsHide: true});
    if (probe.status !== 0 && /unknown (option|hash)|unsupported|not support/i.test(probe.stderr)) {
      t.skip("Installed Git does not support SHA-256 repositories");
      return;
    }
    assert.equal(probe.status, 0, probe.stderr);
    const sha256 = makeRepo(sha256Repo, "sha256 base", "sha256");
    assert.equal(sha256.head.length, 64);
    rejected([first, {...first, id: "beta", repo: "sha256", base: sha256.base, head: sha256.head}]);
    assert.equal(existsSync(output), false);
  });

  await t.test("rejects malformed, oversized, or labeled cases", () => {
    for (const bad of [
      {...first, id: ""}, {...first, split: "test"}, {...first, base: "HEAD"},
      {...first, head: refs.base}, {...first, repo: "../repository"}, {...first, label: "bug"},
      {...first, fix: "change it"}, {...first, comments: []}, {...first, unexpected: true},
    ]) rejected([bad]);
    rejected(Array.from({length: 201}, (_, index) => ({...first, id: `case-${index}`})));
    rejected([]);
    for (const raw of [
      JSON.stringify({version: 2, cases: [first]}),
      JSON.stringify({version: 1, cases: [first], labels: []}),
      `{"version":1,"version":1,"cases":[${JSON.stringify(first)}]}`,
      " ".repeat(256 * 1024 + 1),
    ]) {
      writeFileSync(manifest, raw);
      const result = spawnSync(process.execPath, [script, approved, manifest, output], {env, encoding: "utf8", windowsHide: true});
      assert.notEqual(result.status, 0);
      assert.doesNotMatch(result.stdout + result.stderr, /synthetic-private-source-marker|perry-registry-|source\.txt/);
    }
    assert.equal(existsSync(output), false);
  });

  await t.test("does not replace existing files or write inside a repository", () => {
    writeFileSync(output, "existing");
    rejected([first]);
    assert.equal(readFileSync(output, "utf8"), "existing");
    rmSync(output);
    const inner = join(repo, "registry.json");
    rejected([first], inner);
    assert.equal(existsSync(inner), false);
    assert.deepEqual(readdirSync(temporary).sort(), ["approved", "input.json"]);
  });

  await t.test("freezing does not call a provider", () => {
    const hook = join(temporary, "network-hook.mjs");
    const called = join(temporary, "network-called");
    writeFileSync(hook, `import {writeFileSync} from "node:fs";
import http from "node:http";
import https from "node:https";
import {syncBuiltinESMExports} from "node:module";
const blocked = () => { writeFileSync(${JSON.stringify(called)}, "called"); throw new Error("network disabled"); };
globalThis.fetch = blocked;
http.request = http.get = https.request = https.get = blocked;
syncBuiltinESMExports();\n`);
    writeFileSync(manifest, JSON.stringify({version: 1, cases: [first]}));
    const result = spawnSync(process.execPath, ["--import", pathToFileURL(hook).href, script, approved, manifest, output], {env, encoding: "utf8", windowsHide: true, timeout: 30000});
    assert.equal(result.status, 0, result.stderr);
    assert.equal(existsSync(called), false);
    rmSync(output);
    rmSync(hook);
  });

  await t.test("rejects git directory pointers and alternates", () => {
    const pointer = join(approved, "pointer");
    mkdirSync(pointer);
    writeFileSync(join(pointer, ".git"), `gitdir: ${join(repo, ".git")}\n`);
    rejected([{...first, repo: "pointer"}]);
    const alternates = join(repo, ".git", "objects", "info", "alternates");
    writeFileSync(alternates, join(repo, ".git", "objects"));
    try { rejected([first]); } finally { rmSync(alternates); }
  });

  await t.test("rejects symlinked repositories", t => {
    const link = join(approved, "link");
    try { symlinkSync(repo, link, "dir"); } catch (error) {
      if (["EPERM", "EACCES", "ENOSYS"].includes((error as NodeJS.ErrnoException).code ?? "")) { t.skip("Creating symlinks is unavailable"); return; }
      throw error;
    }
    rejected([{...first, repo: "link"}]);
    const objects = join(repo, ".git", "objects");
    const saved = join(repo, ".git", "saved-objects");
    renameSync(objects, saved);
    try {
      symlinkSync(saved, objects, "dir");
      rejected([first]);
    } finally {
      rmSync(objects, {force: true});
      renameSync(saved, objects);
    }
  });
});
