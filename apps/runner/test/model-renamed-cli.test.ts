import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseAssessment } from "@perry/review";

const entry = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const transport = new URL("./support/renamed-model-transport.mjs", import.meta.url).href;
type Scenario = "regression" | "unchanged" | "copy" | "forged" | "unavailable";

function repository(t: TestContext, mode: Scenario) {
  const parent = resolve(tmpdir());
  const root = mkdtempSync(join(parent, "perry-renamed-cli-"));
  t.after(() => {assert.equal(dirname(root), parent); rmSync(root, {recursive: true, force: true, maxRetries: 3});});
  const env = {PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP,
    GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1"};
  const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], {env, encoding: "utf8", windowsHide: true}).trim();
  git("init", "--template=", "-q"); git("config", "user.name", "Perry Fixture"); git("config", "user.email", "fixture@example.invalid");
  git("config", "core.autocrlf", "false");
  const put = (path: string, text: string) => {mkdirSync(dirname(join(root, path)), {recursive: true}); writeFileSync(join(root, path), text);};
  const commit = (message: string) => {git("add", "."); git("commit", "-qm", message); return git("rev-parse", "HEAD");};
  const padding = Array.from({length: 12}, (_, i) => "export const cartFlag" + i + " = " + i + ";\n").join("")
    + (mode === "unavailable" ? "// " + "x".repeat(13 * 1024) + "\n" : "");
  const source = (valid: boolean) => "export const subtotal = prices => prices.reduce((sum, price) => sum + price" + (valid ? ", 0);\n" : ");\n") + padding;
  const preexisting = mode === "unchanged" || mode === "copy";
  put("legacy/cart.mjs", source(!preexisting));
  put("checkout.mjs", "import {subtotal} from './legacy/cart.mjs';\nexport const checkout = () => subtotal([]);\n");
  put("docs/plan.md", "An empty cart must return a zero subtotal.\n");
  const base = commit("record original cart behavior");
  if (mode === "copy") put("src/cart.mjs", source(false));
  else {mkdirSync(join(root, "src")); git("mv", "legacy/cart.mjs", "src/cart.mjs"); put("src/cart.mjs", source(false));}
  put("checkout.mjs", "import {subtotal} from './src/cart.mjs';\nexport const checkout = () => subtotal([]);\n");
  const head = commit("move cart calculation module");
  if (mode !== "copy") {
    const diff = git("diff", "--name-status", "--find-renames=50%", base, head);
    const renamed = /^R(\d+)\tlegacy\/cart.mjs\tsrc\/cart.mjs$/m.exec(diff);
    assert.ok(renamed, diff); assert.ok(Number(renamed[1]) >= 50);
  }
  put("src/cart.mjs", "export const subtotal = () => 0; // LATER_FIX_NOT_CONTEXT\n" + padding);
  const later = commit("repair later cart calculation");
  git("replace", head, later);
  git("switch", "--quiet", "--detach", base);
  put("legacy/cart.mjs", "export const subtotal = () => 99; // DIRTY_SOURCE_NOT_CONTEXT\n");
  put("src/cart.mjs", "export const subtotal = () => 100; // DIRTY_SOURCE_NOT_CONTEXT\n");
  const wrapper = join(root, "fixture-transport.mjs");
  writeFileSync(wrapper, `import ${JSON.stringify(transport)};\nconst invoke = globalThis.fetch;\nglobalThis.fetch = (...args) => { process.stderr.write("Fixture entered rename transport.\\n"); return invoke(...args); };\n`);
  const result = spawnSync(process.execPath, [entry, "review", "--repo", root, "--base", base, "--head", head,
    "--json", "--anthropic-model", "fixture-model"], {env: {...env, NODE_OPTIONS: "--import=" + pathToFileURL(wrapper).href,
      ANTHROPIC_API_KEY: "synthetic-fixture", PERRY_RENAME_CASE: mode, PERRY_RENAME_BASE: base, PERRY_RENAME_HEAD: head},
    encoding: "utf8", timeout: 60_000, maxBuffer: 10 * 1024 * 1024, windowsHide: true});
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  return {base, head, output, stderr: result.stderr, stdout: result.stdout};
}

for (const mode of ["regression", "unchanged", "copy", "forged", "unavailable"] as const) {
  test("public review verifies old-path evidence for " + mode + " source", t => {
    const {base, head, output, stderr, stdout} = repository(t, mode);
    const assessment = parseAssessment(output.assessment, {base, head});
    const changed = assessment.snapshot!.changes.find(change => change.path === "src/cart.mjs")!;
    assert.equal(changed.previousPath, "legacy/cart.mjs");
    assert.equal(changed.copied, mode === "copy" ? true : undefined);
    assert.doesNotMatch(stdout, /DIRTY_SOURCE_NOT_CONTEXT|LATER_FIX_NOT_CONTEXT/);
    if (mode === "unavailable" || mode === "copy") {
      assert.doesNotMatch(stderr, /Fixture entered rename transport/);
      assert.match(assessment.limitations.join(" "), /peer source could not be represented/i);
    } else {
      assert.match(stderr, /Fixture entered rename transport/);
      assert.match(stderr, /Fixture validated rename investigator context/);
    }
    if (mode === "regression") {
      assert.match(stderr, /Fixture validated rename verifier context/);
      assert.equal(assessment.findings.length, 1);
      assert.equal(assessment.findings[0]!.evidence.path, "src/cart.mjs");
      assert.equal(assessment.findings[0]!.evidence.sha, head);
      assert.match(output.findings, /Renamed empty-cart API throws/);
      assert.ok(output.findings.includes("Previous behavior at " + base + ":legacy/cart.mjs:1."));
      assert.equal(output.recommendation, "DO NOT MERGE");
    } else {
      assert.deepEqual(assessment.findings, []);
      assert.doesNotMatch(stderr, /Fixture validated rename verifier context/);
      assert.equal(output.recommendation, "HOLD");
      if (mode === "unavailable" || mode === "copy") assert.equal(assessment.unresolvedMaterialRisk, true);
    }
  });
}
