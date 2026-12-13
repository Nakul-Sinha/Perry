import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { parseAssessment } from "@perry/review";

const entry = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const provider = "src/prices.mjs", invoice = "src/invoice.mjs", receipt = "src/receipt.mjs";
const exports = "export const price = 10, discount = 2;\n";
type Scenario = "bug" | "updated" | "removed" | "preexisting" | "ambiguous" | "unavailable";

function repository(t: TestContext, scenario: Scenario) {
  const parent = resolve(tmpdir());
  const repo = mkdtempSync(join(parent, "perry-deleted-cli-"));
  t.after(() => {assert.equal(dirname(repo), parent); rmSync(repo, {recursive: true, force: true, maxRetries: 3});});
  const env = {PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP,
    GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1"};
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], {
    env, encoding: "utf8", timeout: 10_000, windowsHide: true,
  }).trimEnd();
  git("init", "--template=", "-q", "-b", "main");
  git("config", "user.name", "Perry Fixture");
  git("config", "user.email", "fixture@example.invalid");
  git("config", "core.autocrlf", "false");
  const put = (path: string, text: string) => {mkdirSync(dirname(join(repo, path)), {recursive: true}); writeFileSync(join(repo, path), text);};
  const commit = (message: string) => {git("add", "--all"); git("commit", "-qm", message); return git("rev-parse", "HEAD");};
  const caller = (name: string, target = "prices.mjs") => "import {price, discount} from './" + target + "';\nexport const " + name + " = price - discount;\n";
  const source = scenario === "preexisting" ? "export const price = 10;\n"
    : scenario === "ambiguous" ? "export * from './replacement.mjs';\n"
    : scenario === "unavailable" ? exports + "/*" + "x".repeat(64 * 1024) + "*/\n" : exports;
  put(provider, source);
  put("src/replacement.mjs", "export const price = 20, discount = 3;\n");
  put(invoice, "\n" + caller("invoice"));
  put(receipt, caller("receipt"));
  const base = commit("Introduce pricing sources");
  git("rm", "--", provider);
  if (scenario === "updated") {
    put(invoice, "\n" + caller("invoice", "replacement.mjs"));
    put(receipt, caller("receipt", "replacement.mjs"));
  } else if (scenario === "removed") git("rm", "--", invoice, receipt);
  const head = commit("Delete original provider");
  const run = () => {
    const result = spawnSync(process.execPath, [entry, "review", "--repo", repo, "--base", base, "--head", head, "--json"], {
      env, encoding: "utf8", timeout: 30_000, maxBuffer: 2 * 1024 * 1024, windowsHide: true,
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const report = JSON.parse(result.stdout);
    const assessment = parseAssessment(report.assessment, {base, head});
    assert.equal(assessment.provenance.backend, "static");
    assert.equal(assessment.provenance.requestedModel, null);
    assert.equal(assessment.provenance.actualModel, null);
    assert.equal(assessment.provenance.usage, null);
    assert.ok(Number.isInteger(report.score) && report.score >= 0 && report.score <= 10);
    assert.notEqual(report.recommendation, "MERGE");
    return {report, assessment, stdout: result.stdout};
  };
  return {repo, git, put, commit, base, head, run};
}

test("public review blocks a deleted provider once using real pinned unchanged-consumer evidence", t => {
  const f = repository(t, "bug");
  f.put(provider, exports);
  const repaired = f.commit("Restore deleted provider");
  f.git("switch", "-qc", "owner-work", f.base);
  f.put(invoice, "export const invoice = 'dirty-only-value';\n");
  f.put(provider, "export const price = 999, discount = 0;\n");
  f.git("replace", f.head, repaired);
  const {report, assessment, stdout} = f.run();
  assert.equal(assessment.status, "partial");
  assert.equal(assessment.findings.length, 1);
  const finding = assessment.findings[0]!;
  assert.equal(finding.id, "esm-deleted-module:" + provider);
  assert.deepEqual(finding.evidence, {ref: "head", sha: f.head, path: invoice, line: 2, endLine: 2});
  assert.equal(finding.verifiedProvider, undefined);
  assert.equal(finding.verification, "static_supported");
  assert.equal(finding.fixValidation, "suggested_not_run");
  assert.equal(assessment.snapshot!.merge_base, f.base);
  assert.deepEqual(assessment.snapshot!.changes, [{path: provider, status: "deleted"}]);
  assert.deepEqual(assessment.sources.map(source => source.path), [invoice]);
  assert.match(f.git("--no-replace-objects", "show", f.head + ":" + invoice).split("\n")[1]!, /^import \{price, discount\}/);
  assert.equal(report.recommendation, "DO NOT MERGE");
  assert.equal(report.score, 4);
  assert.match(report.findings, /invoice\.mjs:2/);
  assert.match(report.findings, /Restore|restore/);
  assert.doesNotMatch(stdout, /dirty-only-value/);
  assert.ok(!stdout.includes(repaired));
});

for (const scenario of ["updated", "removed"] as const) {
  test("public review keeps a deleted-provider cleanup conservative when consumers are " + scenario, t => {
    const f = repository(t, scenario);
    const {report, assessment} = f.run();
    assert.deepEqual(assessment.findings, []);
    assert.equal(report.recommendation, "HOLD");
    assert.equal(assessment.status, scenario === "updated" ? "partial" : "unassessed");
    assert.equal(report.score, scenario === "updated" ? 4 : 0);
    assert.ok(assessment.coverage.some(entry => entry.path === provider && entry.materialGap));
  });
}

for (const scenario of ["preexisting", "ambiguous", "unavailable"] as const) {
  test("public review does not invent a deleted-provider regression for " + scenario + " baseline evidence", t => {
    const f = repository(t, scenario);
    const {report, assessment} = f.run();
    assert.deepEqual(assessment.findings, []);
    assert.equal(assessment.status, "unassessed");
    assert.equal(report.score, 0);
    assert.equal(report.recommendation, "HOLD");
    if (scenario !== "preexisting") assert.ok(assessment.limitations.some(note => /unavailable|limit/.test(note)));
    assert.ok(!assessment.sources.some(source => source.path === provider));
  });
}
