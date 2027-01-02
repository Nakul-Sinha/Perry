import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const fixture = fileURLToPath(new URL("../../../tools/fixtures/review.ts", import.meta.url));
const cli = fileURLToPath(new URL("../src/index.ts", import.meta.url));

for (const scenario of ["broken", "clean", "unsupported", "missing"]) {
  test("local review command: " + scenario, () => {
    const proc = spawnSync(process.execPath, [fixture, scenario], { encoding: "utf8", windowsHide: true });
    assert.equal(proc.status, scenario === "missing" ? 1 : 0, proc.stderr || proc.stdout);
    assert.equal(proc.stdout.match(/^## /gm)?.length, 2);
    assert.match(proc.stdout, /^## Perry review/m);
    assert.match(proc.stdout, /^## Bugs and suggested fixes/m);
    if (scenario === "broken") {
      assert.match(proc.stdout, /DO NOT MERGE \| 4\/10/);
      assert.match(proc.stdout, /Missing npm script lint/);
      assert.match(proc.stdout, /Module fails to parse/);
      assert.match(proc.stdout, /package\.json:4/);
      assert.match(proc.stdout, /index\.mjs:1/);
      assert.match(proc.stdout, /consumer\.mjs:1/);
      assert.match(proc.stdout, /subtotal/);
      assert.match(proc.stdout, /Source evidence: `package\.json:4`/);
      assert.doesNotMatch(proc.stdout, /Static evidence:/);
    } else if (scenario === "clean") {
      assert.match(proc.stdout, /HOLD \| 4\/10/);
      assert.match(proc.stdout, /No verified bugs found within the reviewed scope/);
    } else if (scenario === "unsupported") {
      assert.match(proc.stdout, /HOLD \| 0\/10/);
      assert.match(proc.stdout, /design\.md/);
    } else {
      assert.match(proc.stdout, /HOLD \| 0\/10/);
      assert.match(proc.stdout, /both full commit IDs/);
    }
  });
}

test("invalid arguments explain the CLI and exit with a usage error", () => {
  const proc = spawnSync(process.execPath, [cli, "review", "--repo", "."], { encoding: "utf8" });
  assert.equal(proc.status, 2);
  assert.match(proc.stderr, /--base.*--head/);
});

test("public review summarizes pinned package versions while ignoring a dirty working tree", t => {
  const parent = resolve(tmpdir());
  const repo = mkdtempSync(join(parent, "perry-package-summary-"));
  t.after(() => { assert.equal(dirname(repo), parent); rmSync(repo, {recursive: true, force: true}); });
  const env = {PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1"};
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], {env, encoding: "utf8", windowsHide: true}).trim();
  git("init", "--template=", "-q", "-b", "main");
  git("config", "user.name", "Perry Fixture");
  git("config", "user.email", "fixture@example.invalid");
  const manifest = (version: string) => writeFileSync(join(repo, "package.json"), JSON.stringify({dependencies: {acorn: version}}));
  manifest("8.0.0"); git("add", "."); git("commit", "-qm", "initialize package manifest");
  const base = git("rev-parse", "HEAD");
  manifest("9.0.0"); git("add", "."); git("commit", "-qm", "upgrade runtime dependency");
  const head = git("rev-parse", "HEAD");
  manifest("10.0.0");
  const run = spawnSync(process.execPath, [cli, "review", "--repo", repo, "--base", base, "--head", head, "--json"], {encoding: "utf8", env, windowsHide: true});
  assert.equal(run.status, 0, run.stderr);
  const report = JSON.parse(run.stdout);
  assert.match(report.summary, /dependencies acorn from 8\.0\.0 to 9\.0\.0/);
  assert.doesNotMatch(report.summary, /10\.0\.0/);
  assert.match(report.findings, /No verified bugs found/);
  assert.ok(report.summary.includes(head));
});
