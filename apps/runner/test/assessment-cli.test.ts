import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { parseAssessment, renderAssessment } from "@perry/review";

const entry = fileURLToPath(new URL("../src/index.ts", import.meta.url));
function repository(t: TestContext) {
  const parent = resolve(tmpdir());
  const repo = mkdtempSync(join(parent, "perry-assessment-cli-"));
  t.after(() => {assert.equal(dirname(repo), parent); rmSync(repo, {recursive: true, force: true, maxRetries: 3});});
  const env = {PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1"};
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], {env, encoding: "utf8", windowsHide: true}).trim();
  git("init", "--template=", "-q");
  git("config", "user.name", "Perry Fixture");
  git("config", "user.email", "fixture@example.invalid");
  git("config", "core.autocrlf", "false");
  const put = (path: string, text: string) => {mkdirSync(dirname(join(repo, path)), {recursive: true}); writeFileSync(join(repo, path), text);};
  const commit = () => {git("add", "."); git("commit", "-qm", "record source assessment"); return git("rev-parse", "HEAD");};
  const run = (base: string, head: string, ...args: string[]) => spawnSync(process.execPath,
    [entry, "review", "--repo", repo, "--base", base, "--head", head, ...args], {env, encoding: "utf8", maxBuffer: 10 * 1024 * 1024, windowsHide: true});
  return {repo, env, git, put, commit, run};
}
const manifest = (scripts: Record<string, string>) => JSON.stringify({scripts}, null, 2);

for (const mode of ["bug", "clean", "unsupported", "missing"] as const) {
  test("public CLI returns a canonical pinned assessment: " + mode, t => {
    const fixture = repository(t);
    fixture.put("package.json", manifest({check: "npm run compile", compile: "node --version"}));
    const base = fixture.commit();
    if (mode === "unsupported") fixture.put("design.md", "An unsupported source change.\n");
    else fixture.put("package.json", manifest(mode === "clean" ? {check: "npm run build", build: "node --version"} : {check: "npm run compile"}));
    const head = mode === "missing" ? "0".repeat(40) : fixture.commit();
    const run = fixture.run(base, head, "--json");
    assert.equal(run.status, mode === "missing" ? 1 : 0, run.stderr);
    const output = JSON.parse(run.stdout);
    const assessment = parseAssessment(output.assessment, {base, head});
    assert.equal(assessment.schemaVersion, "1.0");
    assert.equal(assessment.provenance.backend, "static");
    assert.equal(assessment.provenance.requestedModel, null);
    assert.equal(assessment.provenance.actualModel, null);
    assert.equal(assessment.provenance.usage, null);
    const rendered = renderAssessment(assessment);
    assert.equal(output.summary, rendered.summary);
    assert.equal(output.findings, rendered.findings);
    assert.equal(output.score, rendered.score);
    assert.equal(output.recommendation, rendered.recommendation);
    if (mode === "missing") {
      assert.equal(assessment.status, "failed");
      assert.equal(assessment.snapshot, null);
      assert.equal(output.score, 0);
    } else {
      assert.equal(assessment.snapshot!.head, head);
      assert.deepEqual(assessment.coverage.map(entry => entry.path), assessment.snapshot!.changes.map(change => change.path));
      assert.equal(assessment.findings.length, mode === "bug" ? 1 : 0);
      if (mode === "bug") {
        assert.equal(assessment.findings[0]!.evidence.sha, head);
        assert.equal(assessment.findings[0]!.evidence.path, "package.json");
        assert.equal(assessment.findings[0]!.fixValidation, "suggested_not_run");
      }
      if (mode === "unsupported") {assert.equal(assessment.status, "unassessed"); assert.equal(output.score, 0);}
    }
  });
}

test("unavailable runtime source remains structured and cannot create completed readiness", t => {
  const fixture = repository(t);
  fixture.put("package.json", manifest({}));
  const base = fixture.commit();
  fixture.put("package.json", manifest({check: "node --version"}));
  const head = fixture.commit();
  const run = fixture.run(base, head, "--test", "test/missing.test.mjs", "--json");
  assert.equal(run.status, 0, run.stderr);
  const assessment = parseAssessment(JSON.parse(run.stdout).assessment, {base, head});
  assert.deepEqual(assessment.checks.map(check => [check.ref, check.sha, check.status]), [
    ["merge_base", base, "unavailable"], ["head", head, "unavailable"],
  ]);
  assert.equal(assessment.unresolvedMaterialRisk, true);
  assert.equal(assessment.status, "partial");
});

test("oversized display keeps every canonical finding and plaintext output remains complete", t => {
  const fixture = repository(t);
  fixture.put("README.md", "A source fixture.\n");
  const base = fixture.commit();
  for (let group = 0; group < 3; group++) fixture.put("packages/p" + group + "/package.json", manifest(
    Object.fromEntries(Array.from({length: 64}, (_, index) => ["check" + index, "npm run absent" + group + "_" + index]))));
  const head = fixture.commit();
  const run = fixture.run(base, head, "--json");
  assert.equal(run.status, 0, run.stderr);
  const output = JSON.parse(run.stdout);
  const assessment = parseAssessment(output.assessment, {base, head});
  assert.equal(assessment.findings.length, 192);
  assert.equal(new Set(assessment.findings.map(finding => finding.id)).size, 192);
  assert.equal(output.score, 0);
  assert.equal(output.recommendation, "HOLD");
  assert.match(output.summary, /Publication is incomplete/);
  assert.match(output.findings, /assessment\.findings/);
  assert.ok(Buffer.byteLength(output.summary) <= 58_000 && Buffer.byteLength(output.findings) <= 58_000);
  const complete = fixture.run(base, head);
  assert.equal(complete.status, 0, complete.stderr);
  assert.equal(complete.stdout.match(/^\d+\. \*\*MEDIUM\*\*/gm)?.length, 192);
});

test("an unsupported Git path fails acquisition with numeric canonical output", t => {
  const fixture = repository(t);
  fixture.put("README.md", "A source fixture.\n");
  const base = fixture.commit();
  const object = execFileSync("git", ["-C", fixture.repo, "hash-object", "-w", "--stdin"], {
    env: fixture.env, input: "A distinct unrepresentable entry.\n", encoding: "utf8", windowsHide: true}).trim();
  const tree = execFileSync("git", ["-C", fixture.repo, "mktree"], {env: fixture.env,
    input: "100644 blob " + object + "\t" + "x".repeat(4097) + ".md\n", encoding: "utf8", windowsHide: true}).trim();
  const head = fixture.git("commit-tree", tree, "-p", base, "-m", "record unsupported inventory");
  const run = fixture.run(base, head, "--json");
  assert.equal(run.status, 1, run.stderr);
  const output = JSON.parse(run.stdout);
  const assessment = parseAssessment(output.assessment, {base, head});
  assert.equal(assessment.status, "failed");
  assert.equal(assessment.snapshot, null);
  assert.equal(output.score, 0);
  assert.equal(output.recommendation, "HOLD");
  assert.match(assessment.reason, /supported assessment inventory limits/);
  assert.doesNotMatch(run.stdout, /x{128}/);
});
