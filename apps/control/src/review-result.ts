import { ASSESSMENT_VERSION, COMMENT_BUDGET_BYTES, MAX_ASSESSMENT_BYTES, parseAssessment, renderAssessment, UNKNOWN_READINESS,
  type CodeAssessment, type ReadinessFacts } from "@perry/review";
import type { Refs } from "./worker.ts";

export const RESULT_BYTES = MAX_ASSESSMENT_BYTES + COMMENT_BUDGET_BYTES * 4 + 65536;
export const REMOTE_BYTES = MAX_ASSESSMENT_BYTES + 4096;
export type ReviewBodies = {summary: string; findings: string; assessment?: CodeAssessment};
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const hold = (reason: string) => "## Perry review\n\n**HOLD | 0/10 merge readiness (provisional)**\n\n" + reason;

export function renderReview(assessment: CodeAssessment, facts: ReadinessFacts = UNKNOWN_READINESS): ReviewBodies {
  const rendered = renderAssessment(assessment, facts);
  if ([rendered.summary, rendered.findings].some(body => Buffer.byteLength(body) > COMMENT_BUDGET_BYTES)) {
    return {assessment, summary: hold("The complete assessment is stored, but its comment output exceeds the publication budget. Publication is incomplete."),
      findings: "## Bugs and suggested fixes\n\n" + assessment.findings.length
        + " accepted findings are retained in the complete assessment. Run the local review on these commits to inspect them while protected report access is being built."};
  }
  return {assessment, summary: rendered.summary, findings: rendered.findings};
}

export function decodeReview(value: unknown, refs: Refs): ReviewBodies {
  if (!record(value)) throw new Error("Invalid review result.");
  if (value.assessment !== undefined) return renderReview(parseAssessment(value.assessment, refs));
  if (typeof value.summary === "string" && typeof value.findings === "string") return {summary: value.summary, findings: value.findings};
  throw new Error("Invalid review result.");
}

export function failedReview(reason: string): ReviewBodies {
  return renderReview(parseAssessment({schemaVersion: ASSESSMENT_VERSION, status: "failed", reason, snapshot: null,
    changes: [], findings: [], coverage: [], sources: [], checks: [], limitations: [reason], unresolvedMaterialRisk: true,
    provenance: {engineVersion: "0.0.0", profileVersion: "control-unassessed-1", promptVersion: null, packVersion: null,
      backend: "static", requestedModel: null, actualModel: null, usage: null, tools: [{name: "node", version: process.versions.node}]}}));
}

export function legacySummary() {
  return hold("This stored review has no validated structured source assessment. Its historical findings remain available. Request a new review for a current assessment.");
}

export function publicationFindings(bodies: ReviewBodies): string {
  return Buffer.byteLength(bodies.findings) <= COMMENT_BUDGET_BYTES ? bodies.findings
    : "## Bugs and suggested fixes\n\nThe historical findings exceed the comment budget and remain in the stored result. Publication is incomplete. Request a new review or inspect the stored assessment.";
}
