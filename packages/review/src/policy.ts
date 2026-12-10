import { AssessmentError, hasRuntimeRisk, readinessFactsSchema, type CodeAssessment, type Finding, type ReadinessFacts, type Severity } from "./schema.ts";

export const UNKNOWN_READINESS: ReadinessFacts = Object.freeze({
  freshness: "unknown", mergeability: "unknown", checks: "unknown", prerequisites: "unknown", unresolvedMaterialRisk: false,
});

export type Recommendation = "MERGE" | "HOLD" | "DO NOT MERGE";
export type Readiness = {score: number; recommendation: Recommendation; provisional: boolean; reason: string; rubricVersion: "1.0"};
export type LegacySourceLocation = Pick<Finding["evidence"], "sha" | "path" | "line">;
export type LegacyFinding = Omit<Finding, "evidence" | "verifiedProvider" | "verification" | "fixValidation"> & {
  evidence: LegacySourceLocation; verifiedProvider?: LegacySourceLocation | undefined;
};

export interface LegacyReportInput {
  checksRun?: string[];
  snapshot: {base: string; head: string; merge_base: string} | null;
  inspection: {
    changes: string[]; findings: LegacyFinding[]; limitations: string[];
    coverage: {path: string; disposition: "checked" | "incomplete"; reason: string}[];
  };
  assessment: CodeAssessment["status"];
  readiness: ReadinessFacts;
}

const deductions: Record<Severity, number> = {low: 0.25, medium: 1, high: 3, critical: 6};
const caps: Record<Severity, number> = {low: 10, medium: 7, high: 5, critical: 3};

export function distinctFindings<T extends Pick<Finding, "id" | "severity">>(findings: readonly T[]): T[] {
  const byCause = new Map<string, T>();
  for (const finding of findings) {
    const previous = byCause.get(finding.id);
    if (!previous || deductions[finding.severity] > deductions[previous.severity]) byCause.set(finding.id, finding);
  }
  return [...byCause.values()];
}

export function checkedReadiness(value: unknown): ReadinessFacts {
  const result = readinessFactsSchema.safeParse(value);
  if (!result.success) throw new AssessmentError("The readiness facts do not match the supported result contract.");
  return result.data;
}

function calculate(status: CodeAssessment["status"], hasSnapshot: boolean, findings: readonly Pick<Finding, "severity">[],
  partial: boolean, facts: ReadinessFacts): Readiness {
  const result = (score: number, recommendation: Recommendation, provisional: boolean, reason: string): Readiness =>
    ({score, recommendation, provisional, reason, rubricVersion: "1.0"});
  if (status === "stale" || facts.freshness === "stale") return result(0, "HOLD", true, "The assessment is stale.");
  if (status !== "completed" && status !== "partial") {
    return result(0, "HOLD", true, status === "unassessed" ? "No changed path could be assessed." : "Assessment " + status + ".");
  }
  if (!hasSnapshot) return result(0, "HOLD", true, "No commit snapshot was available.");
  let points = 10, cap = 10;
  for (const finding of findings) {
    points -= deductions[finding.severity];
    cap = Math.min(cap, caps[finding.severity]);
  }
  const materialCount = findings.filter(finding => finding.severity !== "low").length;
  const blockers: string[] = [];
  if (materialCount) blockers.push(materialCount + " material finding" + (materialCount === 1 ? "" : "s"));
  if (facts.checks === "failed") blockers.push("required checks failed");
  if (facts.mergeability === "conflicts") blockers.push("merge conflict");
  const gaps: string[] = [];
  if (facts.freshness === "unknown") gaps.push("freshness unknown");
  if (facts.mergeability === "unknown") gaps.push("GitHub mergeability unknown");
  if (facts.checks === "unknown" || facts.checks === "pending") gaps.push("required checks " + facts.checks);
  if (facts.prerequisites !== "satisfied") gaps.push("merge prerequisites " + facts.prerequisites);
  if (gaps.length) cap = Math.min(cap, 7);
  if (partial) gaps.push("incomplete coverage");
  if (facts.unresolvedMaterialRisk) gaps.push("unresolved material risk");
  if (facts.checks === "failed" || facts.mergeability === "conflicts" || partial || facts.unresolvedMaterialRisk) cap = Math.min(cap, 4);
  const recommendation: Recommendation = blockers.length ? "DO NOT MERGE" : gaps.length ? "HOLD" : "MERGE";
  const reasons = [...blockers, ...gaps];
  return result(Math.max(0, Math.min(cap, Math.floor(points))), recommendation, gaps.length > 0,
    reasons.length ? reasons.join(", ") + "." : "Reviewed scope and GitHub prerequisites are clear.");
}

export function calculateReadiness(assessment: CodeAssessment, facts: ReadinessFacts = UNKNOWN_READINESS): Readiness {
  const checked = checkedReadiness(facts);
  checked.unresolvedMaterialRisk ||= assessment.unresolvedMaterialRisk || hasRuntimeRisk(assessment.checks);
  const partial = assessment.status === "partial" || assessment.coverage.some(entry => entry.materialGap || entry.disposition === "incomplete");
  return calculate(assessment.status, assessment.snapshot !== null, assessment.findings, partial, checked);
}

export function calculateLegacyReadiness(input: LegacyReportInput): Readiness {
  const partial = input.assessment === "partial" || input.inspection.coverage.some(entry => entry.disposition !== "checked");
  return calculate(input.assessment, input.snapshot !== null, distinctFindings(input.inspection.findings), partial, checkedReadiness(input.readiness));
}
