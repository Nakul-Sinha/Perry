import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { parseAssessment } from "@perry/review";

const entry = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const transport = new URL("./support/history-transport.mjs", import.meta.url).href;

function repository(t: TestContext, clean = false) {
  const parent = resolve(tmpdir());
  const root = mkdtempSync(join(parent, "perry-history-cli-"));
  t.after(() => {assert.equal(dirname(root), parent); rmSync(root, {recursive: true, force: true, maxRetries: 3});});
  const env = {PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP,
    GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1"};
  const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], {env, encoding: "utf8", windowsHide: true}).trim();
  git("init", "--template=", "-q");
  git("config", "user.name", "FixtureAuthorNotContext");
  git("config", "user.email", "fixture@example.invalid");
  git("config", "core.autocrlf", "false");
  const put = (body: string) => writeFileSync(join(root, "tax.mjs"), body + "\n");
  const commit = (message: string) => {git("add", "."); git("commit", "-qm", message); return git("rev-parse", "HEAD");};
  put("export const tax = subtotal => subtotal * 0.04;");
  writeFileSync(join(root, "invoice.mjs"), "import {tax} from './tax.mjs';\nexport const invoice = subtotal => subtotal + tax(subtotal);\n");
  commit("record historical tax behavior");
  put("export const tax = subtotal => subtotal * 0.05;");
  const base = commit("record approved tax behavior");
  put(clean ? "export const tax = subtotal => subtotal / 20;" : "export const tax = subtotal => subtotal * 0.5;");
  const head = commit("update proposed tax calculation");
  put("export const tax = subtotal => subtotal * 0.05; // FUTURE_FIX_NOT_CONTEXT");
  commit("record later tax recovery");
  put("export const tax = () => 1; // DIRTY_SOURCE_NOT_CONTEXT");
  const run = (kind: "review" | "ask", question?: string) => {
    const result = spawnSync(process.execPath, [entry, kind, "--repo", root, "--base", base, "--head", head,
      "--json", "--anthropic-model", "fixture-model", ...(question ? ["--question", question] : [])], {
      env: {...env, NODE_OPTIONS: "--import=" + transport, ANTHROPIC_API_KEY: "synthetic-fixture",
        PERRY_HISTORY_BASE: base, PERRY_HISTORY_HEAD: head, PERRY_HISTORY_CASE: clean ? "clean" : "bug"},
      encoding: "utf8", windowsHide: true, timeout: 60_000, maxBuffer: 10 * 1024 * 1024,
    });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    return {body: JSON.parse(result.stdout), stderr: result.stderr};
  };
  return {base, head, run};
}

for (const clean of [false, true]) test("public review uses only pre-change history with independent verification: " + (clean ? "clean" : "regression"), t => {
  const repo = repository(t, clean);
  const result = repo.run("review");
  const assessment = parseAssessment(result.body.assessment, {base: repo.base, head: repo.head});
  assert.match(result.stderr, /Fixture historical investigation/);
  assert.match(result.stderr, /Fixture independent historical verification/);
  assert.equal(assessment.findings.length, clean ? 0 : 1);
  if (!clean) {
    assert.equal(assessment.findings[0]!.evidence.sha, repo.head);
    assert.equal(assessment.findings[0]!.evidence.path, "tax.mjs");
    assert.equal(result.body.recommendation, "DO NOT MERGE");
  }
  assert.doesNotMatch(JSON.stringify(result.body), /FUTURE_FIX_NOT_CONTEXT|DIRTY_SOURCE_NOT_CONTEXT|FixtureAuthorNotContext/);
});

test("historical questions cite actual historical source while current questions retain head evidence", t => {
  const repo = repository(t);
  const historical = repo.run("ask", "What was tax before this PR?");
  assert.match(historical.body.answer, /Before this PR, tax multiplied the subtotal by 0\.05/);
  assert.match(historical.body.answer, /tax\.mjs:1/);
  assert.ok(historical.body.answer.includes(repo.base));
  assert.match(historical.stderr, /Fixture historical question/);
  const current = repo.run("ask", "Where is tax calculated?");
  assert.match(current.body.answer, /Current tax multiplies the subtotal by 0\.5/);
  assert.ok(current.body.answer.includes(repo.head));
  assert.match(current.stderr, /Fixture current question without history/);
  assert.doesNotMatch(current.body.answer, /FUTURE_FIX_NOT_CONTEXT|DIRTY_SOURCE_NOT_CONTEXT/);
});
