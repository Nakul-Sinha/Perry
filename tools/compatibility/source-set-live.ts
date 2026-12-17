import assert from "node:assert/strict";
import {execFileSync, spawnSync} from "node:child_process";
import {createHash} from "node:crypto";
import {mkdtempSync, mkdirSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {dirname, join, resolve} from "node:path";
import {setTimeout as pause} from "node:timers/promises";
import {fileURLToPath} from "node:url";
import {parseAssessment} from "../../packages/review/dist/index.js";
import {runSourceSetCheck} from "../../apps/runner/src/sandbox.ts";
import {nodeImage} from "../../apps/runner/src/test-evidence.ts";

assert.equal(process.platform, "linux", "The live source-set check requires Linux.");
assert.notEqual(process.getuid?.(), 0, "The live source-set check requires a non-root user.");
assert.equal(process.argv[2], nodeImage, "Use the installed pinned Node image.");
const podman = (...args: string[]) => execFileSync("podman", ["--remote=false", ...args], {
  encoding: "utf8", timeout: 10_000, maxBuffer: 64 * 1024,
}).trim();
const containers = () => new Set(podman("ps", "--all", "--filter", "name=perry-check-", "--format", "{{.Names}}").split("\n").filter(Boolean));
const beforeContainers = containers();
const parent = resolve(tmpdir()), repo = mkdtempSync(join(parent, "perry-live-source-set-"));
const entry = fileURLToPath(new URL("../../apps/runner/src/index.ts", import.meta.url));
const testPath = "tests/cart.test.mjs", barrel = "src/barrel.mjs", implementation = "src/total.mjs";
const testSource = "import test from 'node:test';\nimport assert from 'node:assert/strict';\n"
  + "import {total} from '../src/barrel.mjs';\ntest('empty values return zero', () => assert.equal(total([]), 0));\n";
const barrelSource = "export {total} from './total.mjs';\n";
const baselineSource = "export const total = values => values.reduce((sum, value) => sum + value, 0);\n";
const brokenSource = baselineSource.replace(", 0)", ")");
const cleanSource = "export const total = items => items.reduce((sum, value) => sum + value, 0);\n";
const hash = (source: string) => createHash("sha256").update(source, "utf8").digest("hex");
const env: NodeJS.ProcessEnv = {PATH: process.env.PATH, HOME: process.env.HOME, USER: process.env.USER,
  XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR, DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS,
  GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null"};
try {
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], {env, encoding: "utf8", timeout: 10_000}).trim();
  const put = (path: string, source: string) => {mkdirSync(dirname(join(repo, path)), {recursive: true}); writeFileSync(join(repo, path), source);};
  const commit = (message: string) => {git("add", "."); git("commit", "-qm", message); return git("rev-parse", "HEAD");};
  git("init", "--template=", "-q"); git("config", "user.name", "Perry Fixture"); git("config", "user.email", "fixture@example.invalid");
  put(testPath, testSource); put(barrel, barrelSource); put(implementation, baselineSource);
  put(".perry.yml", "version: 1\nexecution:\n  profile: node-source-set-v1\n  checks: [unit]\n");
  const base = commit("Record source set baseline");
  put(implementation, brokenSource); const broken = commit("Remove empty input guard");
  put(implementation, cleanSource); const clean = commit("Preserve empty input behavior");
  git("replace", broken, clean); git("switch", "--quiet", "--detach", base);
  put(implementation, "throw new Error('DIRTY_SOURCE_MUST_NOT_RUN');\n");
  for (const [head, source, expected] of [[broken, brokenSource, "failed"], [clean, cleanSource, "passed"]] as const) {
    const result = spawnSync(process.execPath, [entry, "review", "--repo", repo, "--base", base, "--head", head,
      "--test", testPath, "--source", barrel, "--source", implementation, "--json"], {
      env, encoding: "utf8", timeout: 120_000, maxBuffer: 2 * 1024 * 1024,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stdout, /DIRTY_SOURCE_MUST_NOT_RUN/);
    const report = JSON.parse(result.stdout), assessment = parseAssessment(report.assessment, {base, head});
    assert.equal(assessment.schemaVersion, "1.1");
    assert.deepEqual(assessment.checks.map(check => [check.ref, check.sha, check.status]), [
      ["merge_base", base, "passed"], ["head", head, expected],
    ]);
    for (const check of assessment.checks) {
      assert.equal(check.profile, "node-source-set-v1");
      if (check.profile !== "node-source-set-v1") assert.fail("Unexpected runtime profile.");
      assert.equal(check.modulePath, null); assert.equal(check.image, nodeImage);
      assert.deepEqual(check.inputs, [
        {path: barrel, sha256: hash(barrelSource), bytes: Buffer.byteLength(barrelSource)},
        {path: implementation, sha256: hash(check.ref === "head" ? source : baselineSource), bytes: Buffer.byteLength(check.ref === "head" ? source : baselineSource)},
        {path: testPath, sha256: hash(testSource), bytes: Buffer.byteLength(testSource)},
      ]);
    }
    assert.deepEqual(assessment.findings, []);
    assert.equal(report.recommendation, "HOLD");
    assert.equal(assessment.unresolvedMaterialRisk, expected === "failed");
    assert.equal(assessment.status, "partial");
    console.log("Live source-set CLI: merge base passed, head " + expected + ", exact manifests retained.");
  }

  const hanging = {testPath: "tests/hang.test.mjs", files: [{path: "tests/hang.test.mjs", source: "setInterval(() => {}, 1000);\n"}]};
  const deadline = await runSourceSetCheck(hanging, nodeImage, 500);
  assert.equal(deadline.status, "timed_out");
  const existing = containers(), stopped = new AbortController();
  let done = false;
  const running = runSourceSetCheck(hanging, nodeImage, 10_000, stopped.signal)
    .then(value => ({value, error: undefined}), error => ({value: undefined, error})).finally(() => {done = true;});
  try {
    const until = Date.now() + 10_000;
    let observed = false;
    while (!done && Date.now() < until) {
      const names = podman("ps", "--filter", "name=perry-check-", "--format", "{{.Names}}").split("\n");
      if (names.some(name => name && !existing.has(name))) {observed = true; break;}
      await pause(100);
    }
    assert.ok(observed, "A source-set container must actually be running before cancellation.");
    stopped.abort();
    assert.equal((await running).error?.name, "AbortError");
  } finally {stopped.abort(); await running;}
  assert.deepEqual([...containers()].filter(name => !beforeContainers.has(name)), []);
  console.log("Live source-set deadline, running-container cancellation and disposal passed.");
} finally {
  assert.equal(dirname(repo), parent);
  rmSync(repo, {recursive: true, force: true, maxRetries: 3});
}
