import assert from "node:assert/strict";
import {execFileSync, spawnSync} from "node:child_process";
import {mkdtempSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {dirname, join, resolve} from "node:path";
import {test, type TestContext} from "node:test";
import {fileURLToPath, pathToFileURL} from "node:url";
import {parseAssessment} from "@perry/review";

const cli = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const transport = new URL("./support/coverage-model-transport.mjs", import.meta.url).href;
type Mode = "clean" | "addition" | "incomplete" | "malformed" | "verifier-failure" | "unresolved" | "mixed" | "copy" | "syntax-gap" | "related-gap";

function review(t: TestContext, mode: Mode) {
  const parent = resolve(tmpdir());
  const repo = mkdtempSync(join(parent, "perry-model-coverage-"));
  t.after(() => {assert.equal(dirname(repo), parent); rmSync(repo, {recursive: true, force: true, maxRetries: 3});});
  const env = {PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP,
    GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1"};
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], {env, encoding: "utf8", windowsHide: true}).trim();
  const put = (path: string, contents: string) => writeFileSync(join(repo, path), contents);
  const commit = (preserveRelated = false) => {if (preserveRelated) git("add", "--", "alpha.ts", "beta.ts"); else git("add", ".");
    git("commit", "-qm", "record source fixture"); return git("rev-parse", "HEAD");};
  git("init", "--template=", "-q");
  git("config", "user.name", "Perry Fixture"); git("config", "user.email", "fixture@example.invalid");
  git("config", "core.autocrlf", "false");
  put("alpha.ts", "export const alpha = (value: number) => value + 1;\n");
  put("beta.ts", "export const beta = (value: number) => value + 1;\n");
  if (mode === "copy") put("original.ts", "export const original = () => 42;\n");
  const padding = Array.from({length: 30}, (_, i) => `export const marker${i} = ${i};\n`).join("");
  if (mode === "syntax-gap") put("legacy.ts", padding);
  let base: string;
  if (mode === "related-gap") {
    git("add", ".");
    const object = execFileSync("git", ["-C", repo, "hash-object", "-w", "--stdin"],
      {env, input: "other.ts", encoding: "utf8", windowsHide: true}).trim();
    git("update-index", "--add", "--cacheinfo", "120000," + object + ",related.ts");
    git("commit", "-qm", "record source fixture");
    base = git("rev-parse", "HEAD");
  } else base = commit();
  put("alpha.ts", "export const alpha = (value: number) => value + 2;\n");
  put("beta.ts", "export const beta = (value: number) => value + 3;\n");
  if (mode === "copy" || mode === "addition") {
    if (mode === "copy") put("copied.ts", "export const original = () => 42;\n");
    put("fresh.ts", "export const fresh = () => 10;\n");
  }
  if (mode === "syntax-gap") {
    git("mv", "legacy.ts", "renamed.mjs");
    put("renamed.mjs", padding + "export const broken = (\n");
  }
  const head = commit(mode === "related-gap");
  put("alpha.ts", "// DIRTY_FIXTURE_NOT_CONTEXT\n");
  const wrapper = join(repo, "fixture-transport.mjs");
  writeFileSync(wrapper, `import ${JSON.stringify(transport)};\nconst invoke = globalThis.fetch;\nglobalThis.fetch = (...args) => { process.stderr.write("Coverage transport entered\\n"); return invoke(...args); };\n`);
  const run = spawnSync(process.execPath, [cli, "review", "--repo", repo, "--base", base, "--head", head,
    "--anthropic-model", "fixture-model", "--json"], {env: {...env, NODE_OPTIONS: "--import=" + pathToFileURL(wrapper).href,
      ANTHROPIC_API_KEY: "synthetic-fixture", PERRY_COVERAGE_CASE: mode, PERRY_COVERAGE_BASE: base, PERRY_COVERAGE_HEAD: head},
    encoding: "utf8", timeout: 60_000, maxBuffer: 10 * 1024 * 1024, windowsHide: true});
  assert.equal(run.status, 0, run.stderr);
  if (mode === "copy" || mode === "syntax-gap") assert.doesNotMatch(run.stderr, /Coverage transport entered/);
  else {
    assert.match(run.stderr, /Coverage transport entered/);
    assert.match(run.stderr, /Coverage fixture investigator/);
    assert.ok(run.stderr.includes("Coverage fixture returned investigator " + mode));
  }
  assert.doesNotMatch(run.stderr, /Unexpected network access/);
  const output = JSON.parse(run.stdout);
  const assessment = parseAssessment(output.assessment, {base, head});
  const path = (name: string) => {
    const entry = assessment.coverage.find(item => item.path === name);
    assert.ok(entry, "Missing coverage for " + name);
    return entry;
  };
  return {assessment, output, path, stderr: run.stderr, base, head};
}

test("unverified copy context keeps the whole model batch incomplete", t => {
  const {assessment, path, stderr} = review(t, "copy");
  assert.equal(path("alpha.ts").disposition, "incomplete");
  assert.equal(path("beta.ts").disposition, "incomplete");
  assert.equal(path("fresh.ts").disposition, "incomplete");
  assert.equal(path("copied.ts").disposition, "incomplete");
  assert.equal(assessment.snapshot!.changes.find(change => change.path === "copied.ts")?.copied, true);
  assert.notEqual(assessment.status, "completed");
  assert.match(assessment.limitations.join(" "), /Changed peer source could not be represented safely/i);
  assert.doesNotMatch(stderr, /Coverage fixture verifier/);
});

test("a host-verified added source can be covered with paired modified files", t => {
  const {assessment, path, stderr} = review(t, "addition");
  assert.equal(path("alpha.ts").disposition, "checked");
  assert.equal(path("beta.ts").disposition, "checked");
  assert.equal(path("fresh.ts").disposition, "checked");
  assert.equal(assessment.status, "partial");
  assert.doesNotMatch(stderr, /Coverage fixture verifier/);
});

test("unavailable pinned related source keeps the model batch incomplete", t => {
  const {assessment, path} = review(t, "related-gap");
  assert.equal(path("alpha.ts").disposition, "incomplete");
  assert.equal(path("beta.ts").disposition, "incomplete");
  assert.ok(assessment.limitations.some(item => item.includes("source context was unavailable")));
  assert.notEqual(assessment.status, "completed");
});

test("a clean completed investigator pass covers matched revisions without claiming a full application review", t => {
  const {assessment, output, path, stderr} = review(t, "clean");
  assert.equal(path("alpha.ts").disposition, "checked");
  assert.equal(path("beta.ts").disposition, "checked");
  assert.deepEqual(assessment.findings, []);
  assert.equal(assessment.status, "partial");
  assert.equal(output.recommendation, "HOLD");
  assert.doesNotMatch(stderr, /Coverage fixture verifier/);
});

for (const mode of ["incomplete", "malformed", "verifier-failure", "unresolved", "mixed"] as const) {
  test("an unresolved model pass retains incomplete coverage: " + mode, t => {
    const {assessment, output, path, stderr, head} = review(t, mode);
    assert.equal(path("alpha.ts").disposition, "incomplete");
    assert.equal(path("beta.ts").disposition, "incomplete");
    assert.notEqual(assessment.status, "completed");
    assert.notEqual(output.recommendation, "MERGE");
    if (["verifier-failure", "unresolved", "mixed"].includes(mode)) assert.match(stderr, /Coverage fixture verifier/);
    else assert.doesNotMatch(stderr, /Coverage fixture verifier/);
    if (mode === "verifier-failure") assert.match(stderr, /Coverage fixture simulated verifier failure/);
    if (mode === "unresolved" || mode === "mixed") assert.ok(stderr.includes("Coverage fixture returned verifier " + mode));
    if (mode === "mixed") {
      assert.equal(assessment.findings.length, 1);
      assert.equal(assessment.findings[0]!.evidence.path, "alpha.ts");
      assert.equal(assessment.findings[0]!.evidence.sha, head);
    } else assert.deepEqual(assessment.findings, []);
  });
}

test("the peer gate preserves a deterministic module inspection gap", t => {
  const {assessment, path, stderr} = review(t, "syntax-gap");
  assert.doesNotMatch(stderr, /Coverage transport entered/);
  assert.equal(path("renamed.mjs").disposition, "incomplete");
  assert.match(path("renamed.mjs").reason, /previous path had a different module type/i);
  assert.match(assessment.limitations.join(" "), /Changed peer source could not be represented safely/i);
  assert.notEqual(assessment.status, "completed");
});
