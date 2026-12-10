import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import type { BlobRead, Snapshot } from "../src/contracts.ts";
import { isPlanningPath, policyNotices, readRepositoryPolicy, startPolicyDeadline } from "../src/repository-policy.ts";
import { openSnapshot } from "../src/snapshot.ts";

const base = "1".repeat(40), head = "2".repeat(40);
function fixture(content: string | BlobRead, changed = false) {
  const reads: string[] = [];
  const snapshot: Snapshot = {base, head, merge_base: base,
    changes: changed ? [{path: ".perry.yml", status: "modified"}] : [],
    async read(ref, path) {
      reads.push(ref + ":" + path);
      assert.equal(ref, "base"); assert.equal(path, ".perry.yml");
      return typeof content === "string" ? {kind: "text", text: content} : content;
    }};
  return {snapshot, reads};
}

test("capability requests are material gaps unless the fixed check is host-selected", async () => {
  const fixed = await readRepositoryPolicy(fixture("version: 1\nexecution: {profile: node-single-module-v1, checks: [unit]}\n").snapshot);
  assert.equal(policyNotices(fixed, true).materialGap, false);
  assert.equal(policyNotices(fixed, false).materialGap, true);
  const broad = await readRepositoryPolicy(fixture("version: 1\nreview: {profile: typescript-web}\nexecution: {profile: perry-node-web-v1, checks: [typecheck], experiments: [api], network_policy: private-fixture-only}\nsync: {reconcile_interval_seconds: 600, local_commit_hints: true}\n").snapshot,
    {maxReconcileIntervalSeconds: 86400});
  assert.equal(broad.state, "approved");
  const status = policyNotices(broad, true);
  assert.equal(status.materialGap, true);
  for (const expected of [/review profile/, /execution profile/, /requested checks/, /experiments/, /networkless/, /synchronization/]) {
    assert.match(status.notes.join(" "), expected);
  }
  assert.deepEqual(policyNotices(await readRepositoryPolicy(fixture({kind: "missing"}).snapshot)), {notes: [], materialGap: false});
});

test("the approved deadline includes elapsed work, cancels once and disposes its timer", async t => {
  const result = await readRepositoryPolicy(fixture("version: 1\nreview: {max_minutes: 1}\n").snapshot);
  t.mock.timers.enable({apis: ["Date", "setTimeout"], now: 100_000});
  const stopped = new AbortController();
  const dispose = startPolicyDeadline(result, stopped, 80_000);
  t.mock.timers.tick(39_999);
  assert.equal(stopped.signal.aborted, false);
  t.mock.timers.tick(1);
  assert.equal(stopped.signal.aborted, true);
  dispose();
  const clean = new AbortController();
  const cancelTimer = startPolicyDeadline(result, clean, Date.now());
  cancelTimer();
  t.mock.timers.tick(60_001);
  assert.equal(clean.signal.aborted, false);
  const expired = new AbortController();
  startPolicyDeadline(result, expired, Date.now() - 60_001);
  assert.equal(expired.signal.aborted, true);
  const defaultResult = await readRepositoryPolicy(fixture({kind: "missing"}).snapshot);
  startPolicyDeadline(defaultResult, clean, 0);
  t.mock.timers.tick(1_200_001);
  assert.equal(clean.signal.aborted, false);
});

test("missing policy preserves approved planning defaults and the installed limits", async () => {
  const {snapshot, reads} = fixture({kind: "missing"});
  const result = await readRepositoryPolicy(snapshot);
  assert.deepEqual(reads, ["base:.perry.yml"]);
  assert.equal(result.state, "default");
  assert.deepEqual(result.source, {ref: "base", sha: base, path: ".perry.yml"});
  assert.equal(result.proposedChange, false);
  assert.deepEqual(result.limitations, []);
  assert.equal(result.policy!.review.maxMinutes, 20);
  assert.equal(result.policy!.sync.reconcileIntervalSeconds, 300);
  assert.equal(result.policy!.execution.networkPolicy, "none");
  for (const path of ["plan.md", "project idea.md", "docs/plan.md", "docs/plans/a.md", "docs/adr/a.md", "PLAN.MD", "docs/adr/a[b].md"]) {
    assert.ok(isPlanningPath(path, result.policy!), path);
  }
  for (const path of ["docs/plans/nested/a.md", "docs/README.md", ".local/plan.md", "docs/adr/credentials.md", "docs/adr/ghp_" + "a".repeat(30) + ".md"]) {
    assert.equal(isPlanningPath(path, result.policy!), false, path);
  }
});

test("copying the policy preserves its activation while renaming or replacing it is proposed", async () => {
  const cases: {change: Snapshot["changes"][number]; proposed: boolean}[] = [
    {change: {path: "backup.yml", previousPath: ".perry.yml", copied: true, status: "added"}, proposed: false},
    {change: {path: "backup.yml", previousPath: ".perry.yml", status: "added"}, proposed: true},
    {change: {path: ".perry.yml", previousPath: "backup.yml", copied: true, status: "added"}, proposed: true},
  ];
  for (const {change, proposed} of cases) {
    const {snapshot} = fixture("version: 1\n");
    snapshot.changes = [change];
    const result = await readRepositoryPolicy(snapshot);
    assert.equal(result.state, "approved");
    assert.equal(result.proposedChange, proposed);
  }
});

test("only approved base policy can select plans, tighter budgets and capability requests", async () => {
  const {snapshot, reads} = fixture(`version: 1
review:
  profile: typescript-web
  planning_paths: ["architecture/**/*.md", "specs/*.md"]
  max_minutes: 5
sync:
  reconcile_interval_seconds: 600
  local_commit_hints: true
execution:
  profile: perry-node-web-v1
  checks: [typecheck, unit]
  experiments: [api, browser]
  network_policy: private-fixture-only
`, true);
  const result = await readRepositoryPolicy(snapshot, {maxReviewMinutes: 10, minReconcileIntervalSeconds: 600});
  assert.equal(result.state, "approved");
  assert.equal(result.proposedChange, true);
  assert.deepEqual(reads, ["base:.perry.yml"]);
  assert.equal(result.policy!.review.maxMinutes, 5);
  assert.equal(result.policy!.sync.reconcileIntervalSeconds, 600);
  assert.equal(result.policy!.sync.localCommitHints, true);
  assert.deepEqual(result.policy!.execution.checks, ["typecheck", "unit"]);
  assert.deepEqual(result.policy!.execution.experiments, ["api", "browser"]);
  assert.ok(isPlanningPath("architecture/a.md", result.policy!));
  assert.ok(isPlanningPath("architecture/nested/a.md", result.policy!));
  assert.ok(isPlanningPath("specs/test.md", result.policy!));
  assert.equal(isPlanningPath("docs/plan.md", result.policy!), false);
  for (const path of ["architecture/.private/a.md", "architecture/secrets.md", "architecture/node_modules/a.md", "architecture/generated/a.md"]) {
    assert.equal(isPlanningPath(path, result.policy!), false, path);
  }
});

test("unknown named capabilities stay requests with unavailable diagnostics and no command authority", async () => {
  const result = await readRepositoryPolicy(fixture(`version: 1
review: {profile: other-stack}
execution: {profile: other-runtime, checks: [custom-check], experiments: [custom-experiment]}
`).snapshot);
  assert.equal(result.state, "approved");
  assert.equal(result.policy!.review.profile, "other-stack");
  assert.deepEqual(result.policy!.execution.checks, ["custom-check"]);
  assert.equal(result.limitations.length, 4);
  assert.match(result.limitations.join(" "), /unavailable review profile/);
  assert.equal(result.policy!.execution.networkPolicy, "none");
  assert.doesNotMatch(result.limitations.join(" "), /other-stack|other-runtime|custom-check/);
  result.policy!.review.planningPaths = ["**/**/plan.md"];
  assert.equal(isPlanningPath("plan.md", result.policy!), false);
  result.policy!.review.planningPaths = Array.from({length: 17}, () => "plan.md");
  assert.equal(isPlanningPath("plan.md", result.policy!), false);
});

test("unavailable or unpinned policy source does not silently use defaults", async () => {
  for (const blob of [{kind: "unavailable", reason: "private source diagnostic"}, {kind: "text", text: "x".repeat(16 * 1024 + 1)}] as BlobRead[]) {
    const result = await readRepositoryPolicy(fixture(blob).snapshot);
    assert.equal(result.state, "invalid"); assert.equal(result.policy, null);
    assert.ok(result.limitations.length);
    assert.doesNotMatch(result.limitations.join(" "), /private source diagnostic/);
  }
  const denied = fixture({kind: "missing"});
  denied.snapshot.read = async () => {throw new Error("private exception text");};
  assert.equal((await readRepositoryPolicy(denied.snapshot)).state, "invalid");
  denied.snapshot.base = "main";
  assert.equal((await readRepositoryPolicy(denied.snapshot)).source.sha, null);
});

test("invalid schema, unsafe paths and authority changes fail closed with redacted diagnostics", async () => {
  const policies = ["", "# empty", "[]", "version: 2", "version: '1'", "version: 1\nversion: 1", "version: 1\nignore_findings: true",
    "version: 1\nreview: {max_minutes: 21}", "version: 1\nreview: {max_minutes: 0}", "version: 1\nreview: {max_minutes: 2.5}",
    "version: 1\nsync: {reconcile_interval_seconds: 1}", "version: 1\nsync: {local_commit_hints: 'true'}",
    "version: 1\nexecution: {commands: ['curl http://127.0.0.1/private']}", "version: 1\nexecution: {checks: ['npm run test']}",
    "version: 1\nexecution: {network_policy: host}", "version: 1\nexecution: {provider: private-account}",
    "version: 1\nexecution: {checks: [unit, unit]}", "version: 1\nreview: {__proto__: {polluted: true}}",
    "version: 1\nconstructor: {prototype: {polluted: true}}", "version: 1\nreview: {planning_paths: ['../plan.md']}",
    "version: 1\nreview: {planning_paths: ['/private/plan.md']}", "version: 1\nreview: {planning_paths: ['C:/private/plan.md']}",
    "version: 1\nreview: {planning_paths: ['docs/../plan.md']}", "version: 1\nreview: {planning_paths: ['.local/plan.md']}",
    "version: 1\nreview: {planning_paths: ['docs/secrets.md']}", "version: 1\nreview: {planning_paths: ['docs/plan.json']}",
    "version: 1\nreview: {planning_paths: ['docs/{one,two}.md']}", "version: 1\nreview: {planning_paths: []}",
    "version: 1\nreview: {planning_paths: ['docs/**/**/plan.md']}", "version: 1\nreview: {planning_paths: ['docs/a*b*c.md']}",
    "version: 1\nsync: {reconcile_interval_seconds: 600}",
    "version: 1\nreview: {planning_paths: ['plan.md', 'plan.md']}", "version: 1\n---\nversion: 1",
    "%YAML 1.1\n---\nversion: 1", "version: !!js/function private-executable-text", "version: 1\nreview: null",
  ];
  for (const content of policies) {
    const result = await readRepositoryPolicy(fixture(content).snapshot);
    assert.equal(result.state, "invalid", content); assert.equal(result.policy, null, content);
    assert.deepEqual(result.limitations, ["The approved repository policy is invalid or exceeds the installed policy limits."]);
  }
  assert.equal(Object.hasOwn(Object.prototype, "polluted"), false);
});

test("aliases, anchors, nesting, pattern count and configured limits cannot expand work", async () => {
  for (const content of ["version: 1\nreview: &request {max_minutes: 5}", "version: 1\nreview: &request {max_minutes: 5}\nsync: *request",
    "version: 1\nreview: &a [one, two]\nsync: &b [*a, *a, *a]\nexecution: [*b, *b, *b]",
    "version: 1\nreview: " + "[".repeat(20) + "0" + "]".repeat(20),
    JSON.stringify({version: 1, review: {planning_paths: Array.from({length: 17}, (_, i) => "docs/plan" + i + ".md")}}),
    "version: 1\nreview: {max_minutes: 10}", "version: 1\nsync: {reconcile_interval_seconds: 300}",
  ]) {
    const result = await readRepositoryPolicy(fixture(content).snapshot, {maxReviewMinutes: 5, minReconcileIntervalSeconds: 600});
    assert.equal(result.state, "invalid", content); assert.equal(result.policy, null);
  }
  await assert.rejects(readRepositoryPolicy(fixture({kind: "missing"}).snapshot, {maxReviewMinutes: 21}), /Invalid host policy limits/);
  await assert.rejects(readRepositoryPolicy(fixture({kind: "missing"}).snapshot, {minReconcileIntervalSeconds: 1}), /Invalid host policy limits/);
  await assert.rejects(readRepositoryPolicy(fixture({kind: "missing"}).snapshot, {maxReconcileIntervalSeconds: 100}), /Invalid host policy limits/);
  const permitted = await readRepositoryPolicy(fixture("version: 1\nsync: {reconcile_interval_seconds: 600}").snapshot,
    {minReconcileIntervalSeconds: 300, maxReconcileIntervalSeconds: 900});
  assert.equal(permitted.policy!.sync.reconcileIntervalSeconds, 600);
});

test("a diverged target branch supplies approved policy despite PR and dirty policy edits", async t => {
  const parent = resolve(tmpdir());
  const repo = mkdtempSync(join(parent, "perry-policy-"));
  t.after(() => {assert.equal(dirname(repo), parent); rmSync(repo, {recursive: true, force: true});});
  const env = {PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1"};
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], {env, encoding: "utf8", windowsHide: true}).trim();
  git("init", "--template=", "-q", "-b", "main");
  git("config", "user.name", "Perry Fixture"); git("config", "user.email", "fixture@example.invalid");
  const put = (max: number, directory: string) => writeFileSync(join(repo, ".perry.yml"),
    `version: 1\nreview: {max_minutes: ${max}, planning_paths: ["${directory}/*.md"]}\n`);
  const commit = (message: string) => {git("add", "."); git("commit", "-qm", message); return git("rev-parse", "HEAD");};
  put(10, "initial"); const initial = commit("record initial policy");
  git("checkout", "-qb", "feature"); put(20, "unapproved"); const proposed = commit("propose wider policy");
  git("checkout", "-q", "main"); put(5, "approved"); const approved = commit("tighten approved policy");
  put(1, "dirty");
  const snapshot = await openSnapshot(repo, approved, proposed);
  assert.equal(snapshot.merge_base, initial);
  const result = await readRepositoryPolicy(snapshot);
  assert.equal(result.state, "approved");
  assert.equal(result.source.sha, approved);
  assert.equal(result.policy!.review.maxMinutes, 5);
  assert.deepEqual(result.policy!.review.planningPaths, ["approved/*.md"]);
  assert.equal(result.proposedChange, true);
});
