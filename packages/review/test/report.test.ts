import assert from "node:assert/strict";
import {test} from "node:test";
import {AssessmentError, calculateReadiness, hasRuntimeRisk, parseAssessment, renderAssessment, renderReport, UNKNOWN_READINESS,
  type CodeAssessment, type LegacyReportInput, type Severity} from "../src/index.ts";
import {assessment, base, clear, finding, head} from "./fixtures.ts";

test("readiness is derived from immutable source and current facts rather than rendered text", () => {
  const input = parseAssessment(assessment());
  const before = JSON.stringify(input);
  assert.equal(calculateReadiness(input, clear).score, 10);
  assert.equal(calculateReadiness(input, clear).recommendation, "MERGE");
  assert.equal(calculateReadiness(input, {...clear, checks: "failed"}).recommendation, "DO NOT MERGE");
  assert.equal(calculateReadiness(input, {...clear, checks: "failed"}).score, 4);
  assert.equal(calculateReadiness(input, clear).score, 10);
  assert.equal(calculateReadiness(input, UNKNOWN_READINESS).recommendation, "HOLD");
  assert.equal(calculateReadiness(input, UNKNOWN_READINESS).score, 7);
  assert.equal(JSON.stringify(input), before);
  assert.throws(() => calculateReadiness(input, {...clear, freshness: "unsupported"} as unknown as typeof clear), AssessmentError);
});

test("source blockers survive recovered CI and severity caps remain calibrated", () => {
  for (const [severity, expected] of Object.entries({low: 9, medium: 7, high: 5, critical: 3})) {
    const input = parseAssessment({...assessment(), findings: [{...finding(), severity: severity as Severity}]});
    assert.equal(calculateReadiness(input, clear).score, expected);
    assert.equal(calculateReadiness(input, clear).recommendation, severity === "low" ? "MERGE" : "DO NOT MERGE");
    calculateReadiness(input, {...clear, checks: "failed"});
    assert.equal(calculateReadiness(input, clear).score, expected);
  }
});

test("partial and failed states never become complete because every coverage entry was checked", () => {
  const input = assessment();
  const partial = parseAssessment({...input, status: "partial"});
  assert.deepEqual(calculateReadiness(partial, clear), {score: 4, recommendation: "HOLD", provisional: true,
    reason: "incomplete coverage.", rubricVersion: "1.0"});
  for (const status of ["failed", "canceled", "stale", "unassessed"] as const) {
    const result = calculateReadiness(parseAssessment({...input, status}), {...clear, checks: "failed", mergeability: "conflicts"});
    assert.equal(result.score, 0);
    assert.equal(result.recommendation, "HOLD");
    assert.equal(result.provisional, true);
  }
  const risky = parseAssessment({...input, status: "partial", unresolvedMaterialRisk: true});
  assert.match(calculateReadiness(risky, clear).reason, /unresolved material risk/);
  assert.equal(calculateReadiness(input, {...clear, freshness: "stale"}).score, 0);
});

test("unassessed pinned summaries remain factual while failed and stale summaries suppress changes", () => {
  const input = {...assessment(), status: "unassessed" as const, changes: ["Added a new module."]};
  const report = renderAssessment(parseAssessment(input), clear);
  assert.match(report.summary, /HOLD \| 0\/10/);
  assert.match(report.summary, /Added a new module/);
  assert.match(report.findings, /No current bug assessment/);
  for (const candidate of [{...input, status: "failed"}, {...input, status: "stale"}]) {
    assert.doesNotMatch(renderAssessment(parseAssessment(candidate), clear).summary, /Added a new module/);
  }
  assert.doesNotMatch(renderAssessment(parseAssessment(input), {...clear, freshness: "stale"}).summary, /Added a new module/);
});

test("source and model text stay literal and every suggested fix remains untested", () => {
  const item = {...finding(), title: "Use @everyone <script>payload</script> [click](https://fixture.invalid)",
    fix: "Replace `broken` with ``safe``\n@someone", impact: "bad\u2028line"};
  const report = renderAssessment(parseAssessment({...assessment(), findings: [item]}), clear);
  assert.match(report.findings, /`Use @everyone <script>payload<\/script> \[click\]\(https:\/\/fixture\.invalid\)`/);
  assert.match(report.findings, /``` Replace `broken` with ``safe`` @someone ```/);
  assert.match(report.findings, /`bad line`/);
  assert.match(report.findings, /Suggested fix \(untested\)/);
  assert.ok(!report.findings.includes("\u2028"));
});

test("stored assessments render source citations without inferring the analysis method", () => {
  for (const schemaVersion of ["1.0", "1.1"] as const) {
    for (const id of ["cause-one", "model:src/total.mjs:2"]) {
      const input = {...assessment(), schemaVersion, findings: [finding(id)]};
      const parsed = parseAssessment(input);
      const before = JSON.stringify(parsed);
      const report = renderAssessment(parsed, clear);
      assert.match(report.findings, /Source evidence: `src\/total\.mjs:2`/);
      assert.doesNotMatch(report.findings, /Static evidence:/);
      assert.equal(parsed.findings[0]!.verification, "static_supported");
      assert.equal(JSON.stringify(parsed), before);
    }
  }
});

test("structured runtime outcomes display exact revision and environment without proving a fix", () => {
  const input = assessment();
  input.checks = [{kind: "node_test", ref: "head", sha: head, path: "test/cart.test.mjs", modulePath: "src/cart.mjs",
    profile: "node-single-module-v1", image: "docker.io/library/node@sha256:" + "b".repeat(64), status: "failed", detail: "The selected test failed."}];
  input.findings = [finding()];
  input.status = "partial";
  input.unresolvedMaterialRisk = true;
  const report = renderAssessment(parseAssessment(input), clear);
  assert.ok(report.findings.includes("head " + head + ": failed."));
  assert.match(report.findings, /source module: src\/cart\.mjs/);
  assert.match(report.findings, /profile: node-single-module-v1/);
  assert.match(report.findings, /Suggested fix \(untested\)/);
});

test("known head test problems cannot be hidden behind a complete flag or passing GitHub checks", () => {
  const input = assessment();
  const check = {kind: "node_test" as const, ref: "head" as const, sha: head, path: "test/cart.test.mjs", modulePath: null,
    profile: "node-single-module-v1" as const, image: "docker.io/library/node@sha256:" + "c".repeat(64), detail: "The selected check did not establish passing head behavior."};
  for (const status of ["failed", "timed_out", "unavailable"] as const) {
    const checks = [{...check, status}];
    assert.equal(hasRuntimeRisk(checks), true);
    assert.throws(() => parseAssessment({...input, checks}), AssessmentError);
    const readiness = calculateReadiness({...input, checks}, clear);
    assert.equal(readiness.score, 4);
    assert.equal(readiness.recommendation, "HOLD");
    assert.match(readiness.reason, /unresolved material risk/);
  }
  const repaired = {...input, checks: [{...check, ref: "merge_base" as const, sha: base, status: "failed" as const},
    {...check, status: "passed" as const}]};
  assert.equal(hasRuntimeRisk(repaired.checks), false);
  assert.equal(calculateReadiness(parseAssessment(repaired), clear).recommendation, "MERGE");
});

test("legacy trusted input retains scoring, deduplication and pending summary behavior", () => {
  const input: LegacyReportInput = {snapshot: {base, head, merge_base: base}, assessment: "completed", readiness: clear,
    inspection: {changes: ["Updated the calculation."], findings: [], coverage: [{path: "src/total.mjs", disposition: "checked", reason: "Checked source."}], limitations: []}};
  assert.equal(renderReport(input).score, 10);
  const original = finding();
  input.inspection.findings = [{...original, severity: "low"}, original];
  const report = renderReport(input);
  assert.equal(report.score, 7);
  assert.equal(report.findings.match(/The empty subtotal throws/g)?.length, 1);
  input.assessment = "unassessed";
  assert.match(renderReport(input).summary, /Updated the calculation/);
  assert.equal(renderReport(input).score, 0);
  input.assessment = "failed";
  assert.doesNotMatch(renderReport(input).summary, /Updated the calculation/);
  assert.match(renderReport(input).findings, /Earlier observations/);
});

test("rendering keeps excluded coverage explicit without silently adding review completeness", () => {
  const input: CodeAssessment = assessment();
  input.snapshot!.changes.push({path: "docs/notes.md", status: "modified"});
  input.coverage.push({path: "docs/notes.md", disposition: "excluded", materialGap: false, reason: "Nonmaterial fixture documentation."});
  const report = renderAssessment(parseAssessment(input), clear);
  assert.equal(report.score, 10);
  assert.match(report.findings, /Excluded paths/);
  assert.match(report.findings, /docs\/notes.md/);
  const gap = parseAssessment({...input, status: "partial", coverage: input.coverage.map(entry => ({...entry, materialGap: true}))});
  const partial = renderAssessment(gap, clear);
  assert.equal(partial.score, 4);
  assert.ok(partial.findings.includes("src/total.mjs"));
});
