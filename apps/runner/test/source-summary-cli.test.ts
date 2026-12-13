import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseAssessment } from "@perry/review";

const entry = fileURLToPath(new URL("../src/index.ts", import.meta.url));
for (const mode of ["signature", "body", "default", "sensitive"] as const) {
  test("public review grounds technical source summaries for " + mode + " changes", t => {
    const parent = resolve(tmpdir()), repo = mkdtempSync(join(parent, "perry-source-summary-cli-"));
    t.after(() => {assert.equal(dirname(repo), parent); rmSync(repo, {recursive: true, force: true, maxRetries: 3});});
    const env = {PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP,
      GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null"};
    const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], {env, encoding: "utf8", windowsHide: true}).trim();
    git("init", "--template=", "-q"); git("config", "user.name", "Perry Fixture"); git("config", "user.email", "fixture@example.invalid");
    git("config", "core.autocrlf", "false");
    const put = (source: string) => writeFileSync(join(repo, "handler.mjs"), source);
    const commit = () => {git("add", "."); git("commit", "-qm", "Record handler source changes"); return git("rev-parse", "HEAD");};
    const prefix = mode === "default" ? "export default " : "export ";
    const sensitive = mode === "sensitive" ? "const password = 'synthetic-summary-sentinel';\n" : "";
    put(sensitive + prefix + "function handleRequest(request) { return request; }\n");
    const base = commit();
    put(sensitive + prefix + (mode === "body" ? "function handleRequest(request) { return null; }\n"
      : "async function handleRequest(request, options) { return request; }\n"));
    const head = commit();
    put("export const repair = 'later-summary-sentinel';\n");
    const later = commit(); git("replace", head, later); git("switch", "--quiet", "--detach", base);
    put("export const dirty = 'dirty-summary-sentinel';\n");
    const result = spawnSync(process.execPath, [entry, "review", "--repo", repo, "--base", base, "--head", head, "--json"],
      {env, encoding: "utf8", timeout: 30_000, maxBuffer: 2 * 1024 * 1024, windowsHide: true});
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(result.stdout), assessment = parseAssessment(report.assessment, {base, head});
    const facts = assessment.changes.filter(fact => fact.includes("handleRequest"));
    assert.deepEqual(assessment.findings, []);
    assert.equal(assessment.status, "partial");
    assert.equal(report.recommendation, "HOLD");
    assert.equal(report.score, 4);
    if (mode === "signature") {
      assert.deepEqual(facts, ["Changed handleRequest in handler.mjs from sync to async.",
        "Changed handleRequest in handler.mjs parameter count from 1 to 2."]);
      for (const fact of facts) assert.ok(report.summary.includes(fact));
    } else assert.deepEqual(facts, []);
    assert.doesNotMatch(result.stdout, /later-summary-sentinel|dirty-summary-sentinel|synthetic-summary-sentinel/);
    assert.ok(assessment.limitations.some(note => note.includes("source summary") || note.includes("Source summaries")));
  });
}
