import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeReview, failedReview, renderReview, RESULT_BYTES } from "../src/review-result.ts";
import { reviseReadiness, unavailableReadiness } from "../src/readiness.ts";
import { assessmentFixture } from "./support/assessment.ts";

const refs = {base: "a".repeat(40), head: "b".repeat(40)};

test("structured source facts determine readiness despite forged display fields", () => {
  const source = assessmentFixture(refs, {blocked: true, partial: true});
  const decoded = decodeReview({assessment: source, summary: "MERGE | 10/10", findings: "Nothing", score: 10, recommendation: "MERGE"}, refs);
  assert.match(decoded.summary, /DO NOT MERGE \| 4\/10/);
  assert.match(decoded.findings, /The calculation fails/);
  assert.equal(decoded.assessment!.findings.length, 1);
  assert.throws(() => decodeReview({assessment: source}, {...refs, head: "c".repeat(40)}), /supported source and result contract/);
});

test("legacy display text cannot supply a current score or coverage", () => {
  const legacy = {summary: "## Perry review\n\n**MERGE | 10/10 merge readiness**", findings: "Historical finding and suggested repair."};
  const source = decodeReview(legacy, refs);
  const revision = reviseReadiness(source.assessment ?? null, {...unavailableReadiness(refs), freshness: "current", checks: "passed", prerequisites: "satisfied", mergeability: "clean"});
  assert.match(revision.summary, /HOLD \| 0\/10/);
  assert.match(revision.summary, /no validated structured source assessment/);
  assert.equal(source.findings, legacy.findings);
  assert.equal(revision.sourceVersion, "legacy");
});

test("comment overflow retains every accepted finding in canonical storage", () => {
  const source = assessmentFixture(refs, {blocked: true});
  const finding = source.findings[0]!;
  source.findings = Array.from({length: 8192}, (_, id) => ({...finding, id: "cause-" + id}));
  const result = renderReview(source);
  assert.equal(result.assessment!.findings.length, 8192);
  assert.match(result.summary, /HOLD \| 0\/10/);
  assert.match(result.findings, /8192 accepted findings/);
  assert.ok(Buffer.byteLength(JSON.stringify({refs, bodies: result})) <= RESULT_BYTES);
});

test("host-side admission and acquisition failures preserve their concrete reason", () => {
  const result = failedReview("The daily assessment allowance has been reached. No assessment ran.");
  assert.match(result.summary, /HOLD \| 0\/10/);
  assert.match(result.summary, /daily assessment allowance/);
  assert.equal(result.assessment!.snapshot, null);
  assert.equal(result.assessment!.status, "failed");
});
