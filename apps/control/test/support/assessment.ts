import { parseAssessment, type CodeAssessment } from "@perry/review";
import { renderReview } from "../../src/review-result.ts";

export function assessmentFixture(refs: {base: string; head: string}, options: {blocked?: boolean; partial?: boolean} = {}): CodeAssessment {
  const path = "source.mjs";
  return parseAssessment({schemaVersion: "1.0", status: options.partial ? "partial" : "completed", reason: "The declared fixture inspection completed.",
    snapshot: {base: refs.base, head: refs.head, merge_base: refs.base, changes: [{path, status: "modified"}]}, changes: ["Changed the source calculation."],
    findings: options.blocked ? [{id: "fixture-root", severity: "high", title: "The calculation fails", trigger: "Call the changed calculation.",
      impact: "The result is incorrect.", fix: "Restore the guarded calculation.", evidence: {ref: "head", sha: refs.head, path, line: 1, endLine: 1},
      verification: "static_supported", fixValidation: "suggested_not_run"}] : [],
    coverage: [{path, disposition: "checked", reason: "Inspected the declared fixture source.", materialGap: false}],
    sources: [{ref: "head", sha: refs.head, path, lineCount: 1}], checks: [], limitations: [], unresolvedMaterialRisk: false,
    provenance: {engineVersion: "fixture-1", profileVersion: "fixture-1", promptVersion: null, packVersion: null, backend: "static",
      requestedModel: null, actualModel: null, usage: null, tools: []}});
}

export function reviewFixture(refs: {base: string; head: string}, options: {blocked?: boolean; partial?: boolean} = {}) {
  return renderReview(assessmentFixture(refs, options));
}

export function remoteFixture(refs: {base: string; head: string}, options: {blocked?: boolean; partial?: boolean} = {}) {
  return {assessment: assessmentFixture(refs, options)};
}
