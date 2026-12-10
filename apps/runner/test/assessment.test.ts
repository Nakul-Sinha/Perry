import assert from "node:assert/strict";
import { test } from "node:test";
import { parseAssessment, renderAssessment } from "@perry/review";
import { createAssessment } from "../src/assessment.ts";
import type { BlobRead, Finding, ReportInput, Snapshot } from "../src/contracts.ts";
import { nodeImage } from "../src/test-evidence.ts";

const base = "a".repeat(40), head = "b".repeat(40), mergeBase = "c".repeat(40);
const path = "src/total.mjs";
const issue = (id = "one", file = path, line = 1): Finding => ({id, title: "Total is incorrect", severity: "medium",
  trigger: "Calculate an empty order.", impact: "The total calculation throws.", fix: "Keep an initial accumulator.", evidence: {sha: head, path: file, line}});

function fixture(files: Record<string, string | BlobRead> = {[path]: "export const subtotal = values => values.reduce((a, b) => a + b);\nexport const limit = 1;\n"}) {
  const reads: string[] = [];
  const snapshot: Snapshot = {base, head, merge_base: mergeBase, changes: [{path, status: "modified"}],
    async read(ref, name) {
      reads.push(ref + ":" + name);
      assert.equal(ref, "head", "Factory validates citations without inventing prior witnesses from prose.");
      const source = files[name];
      return typeof source === "string" ? {kind: "text", text: source} : source ?? {kind: "missing"};
    }};
  const input: ReportInput = {snapshot, assessment: "partial",
    inspection: {changes: ["Changed the subtotal calculation."], findings: [issue()],
      coverage: [{path, disposition: "checked", reason: "Inspected the source."}], limitations: ["Bounded source review."]},
    readiness: {freshness: "unknown", mergeability: "unknown", checks: "unknown", prerequisites: "unknown", unresolvedMaterialRisk: false}};
  return {snapshot, input, reads};
}

test("canonical assessments retain findings and actual spans without raw source or invented provenance", async () => {
  const {snapshot, input, reads} = fixture();
  input.inspection.findings.push({...issue("two", path, 2), verifiedProvider: {sha: head, path, line: 1}});
  const result = await createAssessment(snapshot, input, {connection: {backend: "openai", requestedModel: "fixture-model"}});
  assert.deepEqual(reads, ["head:" + path]);
  assert.deepEqual(result.sources, [{ref: "head", sha: head, path, lineCount: 2}]);
  assert.equal(result.findings.length, 2);
  assert.deepEqual(result.findings[1]!.verifiedProvider, {ref: "head", sha: head, path, line: 1, endLine: 1});
  assert.ok(result.findings.every(finding => finding.evidence.ref === "head" && finding.verification === "static_supported"
    && finding.fixValidation === "suggested_not_run"));
  assert.equal(result.provenance.requestedModel, "fixture-model");
  assert.equal(result.provenance.actualModel, null);
  assert.equal(result.provenance.usage, null);
  assert.equal(result.provenance.promptVersion, null);
  const roundTrip = parseAssessment(JSON.parse(JSON.stringify(result)), {base, head, merge_base: mergeBase, changedPaths: [path]});
  assert.deepEqual(roundTrip.findings, result.findings);
  assert.doesNotMatch(JSON.stringify(result), /export const subtotal/);
  input.inspection.findings[0]!.title = "Changed after assembly";
  assert.equal(result.findings[0]!.title, "Total is incorrect");
});

test("invalid or unavailable source is withheld visibly while valid findings remain accounted for", async () => {
  const {snapshot, input, reads} = fixture({[path]: "export {};\n", "unreadable.mjs": {kind: "unavailable", reason: "Fixture source unavailable."}, "empty.mjs": ""});
  input.assessment = "completed";
  input.inspection.findings = [issue("valid"), issue("past-eof", path, 2), issue("zero", path, 0),
    {...issue("wrong-ref"), evidence: {sha: base, path, line: 1}}, issue("traversal", "../escape.mjs"),
    issue("missing", "missing.mjs"), issue("unreadable", "unreadable.mjs"), issue("empty", "empty.mjs"),
    {...issue("bad-provider"), verifiedProvider: {sha: head, path: "missing.mjs", line: 1}}];
  const result = await createAssessment(snapshot, input);
  assert.deepEqual(result.findings.map(finding => finding.id), ["valid"]);
  assert.equal(result.status, "partial");
  assert.equal(result.unresolvedMaterialRisk, true);
  assert.match(result.limitations.join(" "), /8 proposed findings.*withheld/);
  assert.ok(!reads.some(read => read.includes("escape")));
  assert.equal(reads.filter(read => read === "head:" + path).length, 1);
  assert.deepEqual(result.sources, [{ref: "head", sha: head, path, lineCount: 1}]);
});

test("coverage is complete as a ledger even when inspection records are missing or ambiguous", async () => {
  const {snapshot, input} = fixture();
  snapshot.changes.push({path: "src/other.ts", status: "added"});
  input.assessment = "completed";
  input.inspection.coverage.push({...input.inspection.coverage[0]!}, {path: "not-changed.ts", disposition: "checked", reason: "Not a valid coverage record."});
  const result = await createAssessment(snapshot, input);
  assert.deepEqual(result.coverage.map(entry => entry.path), [path, "src/other.ts"]);
  assert.ok(result.coverage.every(entry => entry.disposition === "incomplete" && entry.materialGap));
  assert.equal(result.status, "partial");
  assert.equal(result.unresolvedMaterialRisk, true);
  assert.match(result.limitations.join(" "), /Coverage records did not match/);
});

test("source validation bounds unique reads and leaves an explicit unresolved gap", async () => {
  const files = Object.fromEntries(Array.from({length: 129}, (_, index) => ["callers/" + index + ".mjs", "export {};\n"]));
  const {snapshot, input, reads} = fixture(files);
  input.inspection.findings = Object.keys(files).map((file, index) => issue(String(index), file));
  const result = await createAssessment(snapshot, input);
  assert.equal(reads.length, 128);
  assert.equal(result.findings.length, 128);
  assert.equal(result.sources.length, 128);
  assert.equal(result.unresolvedMaterialRisk, true);
  assert.match(result.limitations.join(" "), /read budget/);
});

test("source validation bounds aggregate bytes and checks its deadline between reads", async () => {
  const text = "//" + "x".repeat(1024 * 1024 - 2);
  const files = Object.fromEntries(Array.from({length: 9}, (_, index) => ["large/" + index + ".mjs", text]));
  const {snapshot, input, reads} = fixture(files);
  input.inspection.findings = Object.keys(files).map((file, index) => issue(String(index), file));
  const bytes = await createAssessment(snapshot, input);
  assert.equal(reads.length, 8);
  assert.equal(bytes.findings.length, 8);
  assert.match(bytes.limitations.join(" "), /read budget/);

  const clock = Date.now;
  let elapsed = 0;
  Date.now = () => 1000 + elapsed;
  try {
    const timed = fixture({[path]: "export {};\n", "second.mjs": "export {};\n"});
    const read = timed.snapshot.read;
    timed.snapshot.read = async (ref, file) => {const source = await read(ref, file); elapsed = 15_001; return source;};
    timed.input.inspection.findings.push(issue("second", "second.mjs"));
    const result = await createAssessment(timed.snapshot, timed.input);
    assert.equal(timed.reads.length, 1);
    assert.equal(result.findings.length, 1);
    assert.match(result.limitations.join(" "), /read budget/);
  } finally {Date.now = clock;}
});

test("failed and unassessed states remain numeric provisional holds with pinned coverage", async () => {
  for (const status of ["failed", "canceled", "stale", "unassessed"] as const) {
    const {snapshot, input} = fixture();
    input.assessment = status;
    input.inspection.findings = [];
    input.inspection.coverage = [];
    const result = await createAssessment(snapshot, input);
    assert.equal(result.status, status);
    assert.equal(result.coverage.length, 1);
    assert.equal(result.coverage[0]!.disposition, "incomplete");
    const report = renderAssessment(result);
    assert.equal(report.score, 0);
    assert.equal(report.recommendation, "HOLD");
  }
  const {input} = fixture();
  const failed = await createAssessment(null, input);
  assert.equal(failed.status, "failed");
  assert.equal(failed.snapshot, null);
  assert.deepEqual(failed.findings, []);
  assert.deepEqual(failed.coverage, []);
  assert.match(failed.limitations.join(" "), /no pinned source snapshot/);
});

test("snapshot and check identity mismatches are rejected without accepting foreign evidence", async () => {
  const {snapshot, input} = fixture();
  input.snapshot = {...snapshot, head: "d".repeat(40)};
  await assert.rejects(createAssessment(snapshot, input), /did not match its pinned snapshot/);
  input.snapshot = snapshot;
  await assert.rejects(createAssessment(snapshot, input, {checks: [{kind: "node_test", ref: "head", sha: base,
    path: "test/total.test.mjs", modulePath: path, profile: "node-single-module-v1", image: nodeImage, status: "passed", detail: "Fixture passed."}]}),
  /supported source and result contract/);
});

test("selected unavailable or failing head checks prevent completed source readiness", async () => {
  for (const [ref, status] of [["merge_base", "unavailable"], ["head", "timed_out"], ["head", "failed"]] as const) {
    const {snapshot, input} = fixture();
    input.assessment = "completed";
    input.inspection.findings = [];
    const result = await createAssessment(snapshot, input, {checks: [{kind: "node_test", ref, sha: snapshot[ref],
      path: "test/total.test.mjs", modulePath: path, profile: "node-single-module-v1", image: nodeImage, status, detail: "Fixture outcome."}]});
    assert.equal(result.status, "partial");
    assert.equal(result.unresolvedMaterialRisk, true);
    assert.equal(result.findings.length, 0, "A failed check alone does not establish an introduced defect.");
  }
  const {snapshot, input} = fixture();
  input.assessment = "completed";
  input.inspection.findings = [];
  const result = await createAssessment(snapshot, input, {checks: [
    {kind: "node_test", ref: "merge_base", sha: snapshot.merge_base, path: "test/total.test.mjs", modulePath: path,
      profile: "node-single-module-v1", image: nodeImage, status: "failed", detail: "Baseline failed."},
    {kind: "node_test", ref: "head", sha: snapshot.head, path: "test/total.test.mjs", modulePath: path,
      profile: "node-single-module-v1", image: nodeImage, status: "passed", detail: "Head passed."},
  ]});
  assert.equal(result.status, "completed");
  assert.equal(result.unresolvedMaterialRisk, false);
});
