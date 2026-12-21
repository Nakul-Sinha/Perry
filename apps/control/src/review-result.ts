import { ASSESSMENT_VERSION, COMMENT_BUDGET_BYTES, MAX_ASSESSMENT_BYTES, parseAssessment, renderAssessment, UNKNOWN_READINESS,
  type CodeAssessment, type ReadinessFacts } from "@perry/review";
import type { Refs } from "./worker.ts";

export const RESULT_BYTES = MAX_ASSESSMENT_BYTES + COMMENT_BUDGET_BYTES * 4 + 65536;
export const REMOTE_BYTES = MAX_ASSESSMENT_BYTES + 4096;
// Reserve space for the immutable revision stamp and GitHub's ownership marker.
export const COMMENT_CONTENT_BYTES = COMMENT_BUDGET_BYTES - 1000;
export type ReviewBodies = {summary: string; findings: string; assessment?: CodeAssessment};
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const hold = (reason: string) => "## Perry review\n\n**HOLD | 0/10 merge readiness (provisional)**\n\n" + reason;

export function renderReview(assessment: CodeAssessment, facts: ReadinessFacts = UNKNOWN_READINESS): ReviewBodies {
  const rendered = renderAssessment(assessment, facts);
  if ([rendered.summary, rendered.findings].some(body => Buffer.byteLength(body) > COMMENT_CONTENT_BYTES)) {
    return {assessment, summary: hold("The complete assessment is stored, but its comment output exceeds the publication budget. Publication is incomplete."),
      findings: "## Bugs and suggested fixes\n\n" + assessment.findings.length
        + " accepted findings are retained in the complete assessment. Protected report publication is unavailable or incomplete. Run the local review on these commits to inspect them."};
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
  return Buffer.byteLength(bodies.findings) <= COMMENT_CONTENT_BYTES ? bodies.findings
    : "## Bugs and suggested fixes\n\nThe historical findings exceed the comment budget and remain in the stored result. Publication is incomplete. Request a new review or inspect the stored assessment.";
}

export function needsProtectedReport(assessment: CodeAssessment): boolean {
  const rendered = renderAssessment(assessment);
  return [rendered.summary, rendered.findings].some(body => Buffer.byteLength(body) > COMMENT_CONTENT_BYTES);
}

// Every indexed field is rendered as a literal code span, including Markdown
// metacharacters and backticks supplied by the repository or model.
function literal(value: string): string {
  const text = value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").trim() || "(empty)";
  let width = 1;
  for (const match of text.matchAll(/`+/g)) width = Math.max(width, match[0].length + 1);
  const fence = "`".repeat(width);
  return text.includes("`") ? `${fence} ${text} ${fence}` : `${fence}${text}${fence}`;
}

export function protectedFindings(assessment: CodeAssessment, url: string): string {
  const prefix = "## Bugs and suggested fixes\n\nThe comment is an incomplete index. Open the [complete protected assessment](" + url
    + ") for all findings, evidence, suggested fixes, coverage and limitations. Repository access is required.\n\n";
  const lines: string[] = [];
  for (const [index, finding] of assessment.findings.entries()) {
    const line = `${index + 1}. **${finding.severity.toUpperCase()}** ${literal(finding.title)} - ${literal(finding.evidence.path + ":" + finding.evidence.line)}`;
    if (Buffer.byteLength(prefix + lines.join("\n") + "\n" + line) > COMMENT_CONTENT_BYTES - 200) break;
    lines.push(line);
  }
  return prefix + `${assessment.findings.length} accepted findings; showing ${lines.length} in this index.`
    + (lines.length ? "\n\n" + lines.join("\n") : "");
}
