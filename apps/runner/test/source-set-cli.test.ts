import assert from "node:assert/strict";
import {execFileSync, spawnSync} from "node:child_process";
import {createHash} from "node:crypto";
import {chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {dirname, join, resolve} from "node:path";
import {test, type TestContext} from "node:test";
import {fileURLToPath} from "node:url";
import {parseAssessment, type CodeAssessment} from "@perry/review";

const entry = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const unavailable = new URL("./support/source-set-unavailable.mjs", import.meta.url).href;
const cleanupWarning = new URL("./support/sandbox-cleanup-warning.mjs", import.meta.url).href;
const testPath = "test/cart.test.mjs", barrelPath = "src/barrel.mjs", totalPath = "src/total.mjs";
const sources = [barrelPath, totalPath];
const selected = ["--test", testPath, ...sources.flatMap(path => ["--source", path])];
const policy = "version: 1\nexecution: {profile: node-source-set-v1, checks: [unit]}\n";
const files: Record<string, string> = {
  [testPath]: "import {test} from 'node:test';\nimport {strictEqual} from 'node:assert';\nimport {total} from '../src/barrel.mjs';\ntest('empty cart', () => strictEqual(total([]), 0));\n",
  [barrelPath]: "export {total} from './total.mjs';\n",
  [totalPath]: "// caf\u00e9 cart\r\nexport const total = values => values.reduce((sum, value) => sum + value, 0);\r\n",
};
const broken = "export const total = values => values.reduce((sum, value) => sum + value);\n";
const clean = "export const total = values => { let sum = 0; for (const value of values) sum += value; return sum; };\n";

function repository(t: TestContext) {
  const parent = resolve(tmpdir()), repo = mkdtempSync(join(parent, "perry-source-set-cli-"));
  t.after(() => {assert.equal(dirname(repo), parent); rmSync(repo, {recursive: true, force: true, maxRetries: 3});});
  const env = {PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP,
    GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1"};
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], {env, encoding: "utf8", windowsHide: true}).trim();
  git("init", "--template=", "-q");
  git("config", "user.name", "Perry Fixture"); git("config", "user.email", "fixture@example.invalid");
  git("config", "core.autocrlf", "false");
  const put = (path: string, source: string | Buffer) => {
    mkdirSync(dirname(join(repo, path)), {recursive: true}); writeFileSync(join(repo, path), source);
  };
  for (const [path, source] of Object.entries(files)) put(path, source);
  const commit = () => {git("add", "."); git("commit", "-qm", "record source fixture"); return git("rev-parse", "HEAD");};
  const runArgs = (args: string[]) => spawnSync(process.execPath, [entry, "review", ...args], {
    env: {...env, NODE_OPTIONS: "--import=" + unavailable}, encoding: "utf8", timeout: 60_000,
    maxBuffer: 10 * 1024 * 1024, windowsHide: true,
  });
  const run = (base: string, head: string, ...args: string[]) => {
    const result = runArgs(["--repo", repo, "--base", base, "--head", head, "--json", ...args]);
    assert.equal(result.error, undefined); assert.equal(result.status, 0, result.stderr || result.stdout);
    const output = JSON.parse(result.stdout);
    const assessment = parseAssessment(output.assessment, {base, head});
    assert.equal(assessment.schemaVersion, "1.1");
    assert.equal(assessment.provenance.backend, "static");
    assert.equal(assessment.provenance.requestedModel, null);
    return {output, assessment};
  };
  return {repo, git, put, commit, runArgs, run};
}

function manifest(expected: Record<string, string>) {
  return Object.entries(expected).sort(([left], [right]) => left.localeCompare(right)).map(([path, source]) => ({
    path, sha256: createHash("sha256").update(source, "utf8").digest("hex"), bytes: Buffer.byteLength(source),
  }));
}
function checks(assessment: CodeAssessment, mergeBase: string, head: string,
  before: Record<string, string> | null, after: Record<string, string> | null) {
  assert.deepEqual(assessment.checks.map(check => [check.kind, check.profile, check.ref, check.sha, check.path, check.modulePath, check.status]), [
    ["node_test", "node-source-set-v1", "merge_base", mergeBase, testPath, null, "unavailable"],
    ["node_test", "node-source-set-v1", "head", head, testPath, null, "unavailable"],
  ]);
  for (const [index, expected] of [before, after].entries()) {
    const check = assessment.checks[index]!;
    assert.equal(check.profile, "node-source-set-v1");
    if (check.profile === "node-source-set-v1") assert.deepEqual(check.inputs, expected === null ? null : manifest(expected));
  }
  assert.equal(assessment.unresolvedMaterialRisk, true);
}

test("public source-set checks pin merge-base and head bytes despite repairs and replacements", t => {
  const fixture = repository(t), mergeBase = fixture.commit();
  fixture.put(totalPath, "export const total = () => 999;\n");
  const base = fixture.commit();
  fixture.git("checkout", "--detach", "-q", mergeBase);
  fixture.put(totalPath, broken);
  const head = fixture.commit();
  fixture.put(totalPath, clean);
  const later = fixture.commit();
  fixture.put(totalPath, "export const total = () => 456;\n");
  fixture.put(barrelPath, "export const dirty = true;\n");
  fixture.git("replace", head, later);
  const {assessment, output} = fixture.run(base, head, ...selected);
  assert.equal(assessment.snapshot!.base, base); assert.equal(assessment.snapshot!.merge_base, mergeBase);
  assert.equal(assessment.snapshot!.head, head);
  checks(assessment, mergeBase, head, files, {...files, [totalPath]: broken});
  assert.deepEqual(assessment.findings, []);
  assert.equal(output.recommendation, "HOLD");
  assert.equal(assessment.status, "partial");
});

test("public source-set clean control retains exact manifests without claiming runtime success", t => {
  const fixture = repository(t), base = fixture.commit();
  fixture.put(totalPath, clean);
  const head = fixture.commit(), {assessment, output} = fixture.run(base, head, ...selected);
  checks(assessment, base, head, files, {...files, [totalPath]: clean});
  assert.deepEqual(assessment.findings, []);
  assert.equal(assessment.status, "partial"); assert.equal(output.recommendation, "HOLD");
  assert.equal(output.score, 4);
});

for (const mode of ["missing", "unreadable", "oversized"] as const) {
  test("public source-set " + mode + " input retains only the complete revision manifest", t => {
    const fixture = repository(t), base = fixture.commit();
    if (mode === "missing") fixture.git("rm", "-q", totalPath);
    else fixture.put(totalPath, mode === "unreadable" ? Buffer.from([0xff, 0x00]) : " ".repeat(128 * 1024 + 1));
    const head = fixture.commit(), {assessment, output} = fixture.run(base, head, ...selected);
    checks(assessment, base, head, files, null);
    assert.deepEqual(assessment.findings, []);
    assert.equal(output.recommendation, "HOLD");
    assert.match(assessment.checks[1]!.detail, /complete pinned source set was unavailable|read bounds/);
  });
}

test("public source-set unclosed imports retain collected hashes without a synthetic dependency bug", t => {
  const fixture = repository(t), base = fixture.commit();
  fixture.put(totalPath, broken);
  const head = fixture.commit(), {assessment, output} = fixture.run(base, head, "--test", testPath, "--source", barrelPath);
  const partial = {[testPath]: files[testPath]!, [barrelPath]: files[barrelPath]!};
  checks(assessment, base, head, partial, partial);
  assert.ok(assessment.checks.every(check => /closed static relative/.test(check.detail)));
  assert.deepEqual(assessment.findings, []);
  assert.equal(output.recommendation, "HOLD");
});

test("public source-set selector errors precede repository acquisition", t => {
  const fixture = repository(t), missingRepo = join(fixture.repo, "not-a-repository");
  for (const args of [
    ["--source", totalPath],
    ["--test", "test/cart.mjs", "--source", totalPath],
    ["--test", testPath, "--source", "../total.mjs"],
    ["--test", testPath, "--source", "node_modules/total.mjs"],
    ["--test", testPath, "--source", testPath],
    ["--test", testPath, "--source", totalPath, "--source", totalPath],
    ["--test", testPath, "--source", totalPath, "--module", barrelPath],
    ["--test", testPath, ...Array.from({length: 8}, (_, index) => ["--source", "src/file" + index + ".mjs"]).flat()],
  ]) {
    const result = fixture.runArgs(["--repo", missingRepo, "--base", "a".repeat(40), "--head", "b".repeat(40), "--json", ...args]);
    assert.equal(result.error, undefined); assert.equal(result.status, 2, result.stderr);
    assert.equal(result.stdout, ""); assert.match(result.stderr, /Usage:.*--repo/);
    assert.doesNotMatch(result.stderr, /both full commit IDs available/);
  }
});

test("proposed head source-set policy cannot enable execution", t => {
  const fixture = repository(t), base = fixture.commit();
  fixture.put(".perry.yml", policy);
  const head = fixture.commit(), {assessment, output} = fixture.run(base, head);
  assert.deepEqual(assessment.checks, []);
  assert.match(assessment.limitations.join(" "), /proposed only/);
  assert.doesNotMatch(assessment.limitations.join(" "), /requested execution profile/);
  assert.equal(assessment.status, "unassessed"); assert.equal(output.score, 0); assert.equal(output.recommendation, "HOLD");
});

test("approved source-set policy requires matching explicit host selection", t => {
  const fixture = repository(t);
  fixture.put(".perry.yml", policy);
  const sha = fixture.commit();
  const absent = fixture.run(sha, sha).assessment;
  assert.deepEqual(absent.checks, []); assert.equal(absent.status, "partial");
  assert.match(absent.limitations.join(" "), /requested execution profile is unavailable/);
  const legacy = fixture.run(sha, sha, "--test", testPath, "--module", totalPath).assessment;
  assert.ok(legacy.checks.every(check => check.profile === "node-single-module-v1"));
  assert.match(legacy.limitations.join(" "), /requested execution profile is unavailable/);
  const matching = fixture.run(sha, sha, ...selected);
  checks(matching.assessment, sha, sha, files, files);
  assert.doesNotMatch(matching.assessment.limitations.join(" "), /requested execution profile is unavailable|requested checks are unavailable/);
  assert.equal(matching.output.recommendation, "HOLD");
});

test("source-set selection cannot grant unsupported source coverage or readiness", t => {
  const fixture = repository(t);
  fixture.put(".perry.yml", policy);
  const base = fixture.commit();
  fixture.put("design.md", "An unsupported application design change.\n");
  const head = fixture.commit(), {assessment, output} = fixture.run(base, head, ...selected);
  checks(assessment, base, head, files, files);
  assert.deepEqual(assessment.coverage.map(entry => [entry.path, entry.disposition]), [["design.md", "incomplete"]]);
  assert.equal(assessment.status, "unassessed"); assert.equal(output.score, 0); assert.equal(output.recommendation, "HOLD");
  assert.deepEqual(assessment.findings, []);
});

test("direct review warns on unconfirmed cleanup after cancellation", {skip:process.platform !== "linux" || process.getuid?.() === 0}, t => {
  const fixture = repository(t), sha = fixture.commit();
  // This fixture has a full local history. Older WSL Git can run the fixture
  // but does not recognize the no-lazy-fetch flag used by source acquisition.
  let path = process.env.PATH ?? "";
  if (spawnSync("git", ["--no-lazy-fetch", "--version"]).status !== 0) {
    const bin = mkdtempSync(join(tmpdir(), "perry-git-test-"));
    t.after(() => rmSync(bin, {recursive:true, force:true}));
    const git = join(bin, "git");
    writeFileSync(git, '#!/bin/sh\nif [ "$1" = "--no-pager" ] && [ "$2" = "--no-lazy-fetch" ]; then shift 2; exec /usr/bin/git --no-pager "$@"; fi\nexec /usr/bin/git "$@"\n');
    chmodSync(git, 0o700);
    path = bin + ":" + path;
  }
  const run = spawnSync(process.execPath, ["--import", cleanupWarning, entry, "review", "--repo", fixture.repo,
    "--base", sha, "--head", sha, "--test", testPath, "--json"], {
    env: {PATH:path, GIT_CONFIG_GLOBAL:"/dev/null", GIT_CONFIG_NOSYSTEM:"1"},
    encoding:"utf8", timeout:120_000, maxBuffer:10 * 1024 * 1024,
  });
  assert.equal(run.status, 1, run.stderr);
  assert.equal(run.stderr, "Perry could not confirm sandbox container disposal. Stop sandbox work and reconcile the local Podman state.\n", run.stdout);
  const result = JSON.parse(run.stdout);
  assert.equal(result.assessment.status, "canceled");
  assert.doesNotMatch(run.stderr, /cart|source|perry-source-set-cli/);
});
