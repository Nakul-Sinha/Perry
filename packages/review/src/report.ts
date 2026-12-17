import type { CheckEvidence, CodeAssessment, Coverage, ReadinessFacts } from "./schema.ts";
import { calculateLegacyReadiness, calculateReadiness, distinctFindings, UNKNOWN_READINESS,
  type LegacyFinding, type LegacyReportInput, type Readiness } from "./policy.ts";

function literal(value: string): string {
  const line = value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").trim();
  if (!line) return "(empty)";
  let width = 1;
  for (const match of line.matchAll(/`+/g)) width = Math.max(width, match[0].length + 1);
  const fence = "`".repeat(width);
  return line.includes("`") ? `${fence} ${line} ${fence}` : `${fence}${line}${fence}`;
}

function prose(value: string): string {
  const simpleSentence = /^[a-z0-9][a-z0-9 ,'-]*[.!?]?$/i;
  return simpleSentence.test(value) && !/\b[a-f0-9]{7,64}\b/i.test(value) ? value : literal(value);
}

type RenderInput = {
  snapshot: LegacyReportInput["snapshot"]; status: CodeAssessment["status"]; changes: readonly string[];
  findings: readonly LegacyFinding[];
  coverage: readonly (Pick<Coverage, "path" | "disposition" | "reason"> & {materialGap?: boolean})[];
  limitations: readonly string[]; partial: boolean; checks: readonly string[]; diagnostic?: string;
};

function render(input: RenderInput, result: Readiness, facts: ReadinessFacts) {
  const {snapshot, findings} = input;
  const checked = input.coverage.filter(entry => entry.disposition === "checked" || entry.disposition === "reviewed").length;
  const current = snapshot !== null && facts.freshness !== "stale" && (input.status === "completed" || input.status === "partial");
  const sourceSummary = snapshot !== null && facts.freshness !== "stale" && ["completed", "partial", "unassessed"].includes(input.status);
  const summary = ["## Perry review",
    `**${result.recommendation} | ${result.score}/10 merge readiness${result.provisional ? " (provisional)" : ""}**`, result.reason];
  if (snapshot) {
    const refs = [`Head ${literal(snapshot.head)}`, `Base ${literal(snapshot.base)}`];
    if (snapshot.merge_base !== snapshot.base) refs.push(`Merge base ${literal(snapshot.merge_base)}`);
    summary.push(refs.join(" | "));
  }
  if (!current && input.diagnostic) summary.push(prose(input.diagnostic));
  if (sourceSummary && input.changes.length) {
    const bullets = input.changes.slice(0, 6).map(change => "- " + prose(change));
    if (input.changes.length > bullets.length) bullets.push("- " + (input.changes.length - bullets.length) + " additional summary items.");
    summary.push(bullets.join("\n"));
  }
  if (current) summary.push(`Coverage: ${checked}/${input.coverage.length} changed paths checked. GitHub required checks: ${facts.checks.replace("_", " ")}.`);
  const bugs = ["## Bugs and suggested fixes"];
  if (snapshot) bugs.push("Head " + literal(snapshot.head));
  if (!current) bugs.push(result.reason + " No current bug assessment is available.");
  else if (!findings.length) bugs.push("No verified bugs found within the reviewed scope.");
  if (findings.length && !current) bugs.push("Earlier observations at their recorded revisions:");
  for (const [index, finding] of findings.entries()) {
    const {path, line, sha} = finding.evidence;
    bugs.push([
      `${index + 1}. **${finding.severity.toUpperCase()}** ${prose(finding.title)}`,
      "   - Trigger: " + prose(finding.trigger), "   - Impact: " + prose(finding.impact),
      `   - Static evidence: ${literal(`${path}:${line}`)} at ${literal(sha)}`,
      ...(finding.verifiedProvider ? ["   - Independently verified provider: "
        + literal(finding.verifiedProvider.path + ":" + finding.verifiedProvider.line) + " at " + literal(finding.verifiedProvider.sha)] : []),
      "   - Suggested fix (untested): " + prose(finding.fix),
    ].join("\n"));
  }
  if (input.partial) {
    const missing = input.coverage.filter(entry => entry.materialGap || entry.disposition === "incomplete" || entry.disposition === "excluded")
      .map(entry => "- " + literal(entry.path) + ": " + prose(entry.reason));
    bugs.push(missing.length ? `Coverage is partial: ${checked}/${input.coverage.length} changed paths checked.`
      : "Coverage is partial. Every changed path received a scoped check. See the limitations below.");
    if (missing.length) bugs.push(missing.join("\n"));
  }
  const excluded = input.coverage.filter(entry => entry.disposition === "excluded");
  if (!input.partial && excluded.length) bugs.push("Excluded paths\n\n" + excluded
    .map(entry => "- " + literal(entry.path) + ": " + prose(entry.reason)).join("\n"));
  if (input.limitations.length) bugs.push("Limitations\n\n" + input.limitations.map(item => "- " + prose(item)).join("\n"));
  if (input.checks.length) bugs.push("Runtime evidence\n\n" + input.checks.map(item => "- " + prose(item)).join("\n"));
  return {summary: summary.join("\n\n"), findings: bugs.join("\n\n"), score: result.score, recommendation: result.recommendation};
}

export function describeCheck(check: CheckEvidence): string {
  return check.ref + " " + check.sha + ": " + check.status + ". " + check.detail + " Test: " + check.path
    + (check.modulePath ? "; source module: " + check.modulePath : "") + "; profile: " + check.profile + "; image: " + check.image + "."
    + (check.profile === "node-source-set-v1" ? check.inputs
      ? " Inputs: " + check.inputs.map(file => file.path + " sha256:" + file.sha256 + " (" + file.bytes + " bytes)").join("; ") + "."
      : " The complete input manifest is unavailable." : "");
}

export function renderAssessment(assessment: CodeAssessment, facts: ReadinessFacts = UNKNOWN_READINESS) {
  const result = calculateReadiness(assessment, facts);
  return render({snapshot: assessment.snapshot, status: assessment.status, changes: assessment.changes, findings: assessment.findings,
    coverage: assessment.coverage, limitations: assessment.limitations,
    partial: assessment.status === "partial" || assessment.coverage.some(entry => entry.materialGap || entry.disposition === "incomplete"),
    checks: assessment.checks.map(describeCheck), diagnostic: assessment.reason}, result, facts);
}

// This bridge preserves the trusted local preview API. It does not recover a
// structured assessment or current readiness from historical Markdown.
export function renderReport(input: LegacyReportInput) {
  const args: RenderInput = {snapshot: input.snapshot, status: input.assessment, changes: input.inspection.changes,
    findings: distinctFindings(input.inspection.findings), coverage: input.inspection.coverage,
    limitations: input.inspection.limitations,
    partial: input.assessment === "partial" || input.inspection.coverage.some(entry => entry.disposition !== "checked"),
    checks: input.checksRun ?? []};
  if (input.inspection.limitations[0]) args.diagnostic = input.inspection.limitations[0];
  return render(args, calculateLegacyReadiness(input), input.readiness);
}
