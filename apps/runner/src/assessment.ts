import { ASSESSMENT_VERSION, AssessmentError, parseAssessment, type CheckEvidence, type CodeAssessment, type Finding as AssessedFinding,
  type Provenance, type SourceRecord } from "@perry/review";
import type { Finding, ReportInput, Snapshot } from "./contracts.ts";

const sourceLimit = 128;
const byteLimit = 8 * 1024 * 1024;
const timeLimit = 15_000;
const severity = {low: 1, medium: 2, high: 3, critical: 4};
const safePath = (path: string) => path.length <= 4096 && !/[\\\x00-\x1f\x7f\uD800-\uDFFF]/u.test(path)
  && !/^[a-z]:/i.test(path) && path.split("/").every(part => !!part && part !== "." && part !== ".." && part.toLowerCase() !== ".git");

export interface AssessmentDetails {
  checks?: CheckEvidence[];
  connection?: Pick<Provenance, "backend" | "requestedModel">;
  observedUsage?: Pick<Provenance, "actualModel" | "usage">;
}

export async function createAssessment(snapshot: Snapshot | null, input: ReportInput, details: AssessmentDetails = {}): Promise<CodeAssessment> {
  const connection = details.connection ?? {backend: "static", requestedModel: null};
  const provenance: Provenance = {
    engineVersion: "0.0.0", profileVersion: "local-preview-1", promptVersion: null, packVersion: null,
    ...connection, actualModel: details.observedUsage?.actualModel ?? null, usage: details.observedUsage?.usage ?? null,
    tools: [{name: "node", version: process.versions.node}],
  };
  const limitations = [...input.inspection.limitations];
  if (!snapshot) {
    if (input.inspection.findings.length) limitations.push("Proposed findings could not be validated because no pinned source snapshot was acquired.");
    return parseAssessment({schemaVersion: ASSESSMENT_VERSION, status: input.assessment === "canceled" ? "canceled" : "failed",
      reason: limitations[0] ?? "Source acquisition did not finish.", snapshot: null, changes: [], findings: [], coverage: [], sources: [], checks: [],
      limitations, unresolvedMaterialRisk: true, provenance});
  }
  if (!input.snapshot || input.snapshot.base !== snapshot.base || input.snapshot.head !== snapshot.head || input.snapshot.merge_base !== snapshot.merge_base) {
    throw new AssessmentError("The inspected source did not match its pinned snapshot.");
  }

  let status = input.assessment;
  let unresolvedMaterialRisk = input.readiness.unresolvedMaterialRisk || !!details.checks?.some(check => check.status === "unavailable"
    || check.status === "timed_out" || check.ref === "head" && check.status === "failed");
  const changed = new Set(snapshot.changes.map(change => change.path));
  const recorded = new Map<string, ReportInput["inspection"]["coverage"]>();
  let invalidCoverage = input.inspection.coverage.some(entry => !changed.has(entry.path));
  for (const entry of input.inspection.coverage) {
    const entries = recorded.get(entry.path) ?? [];
    entries.push(entry); recorded.set(entry.path, entries);
  }
  const coverage = snapshot.changes.map(change => {
    const entries = recorded.get(change.path) ?? [];
    if (entries.length === 1) {
      const entry = entries[0]!;
      return {...entry, materialGap: entry.disposition === "incomplete"};
    }
    invalidCoverage = true;
    return {path: change.path, disposition: "incomplete" as const,
      reason: "This changed path did not have one unambiguous inspection record.", materialGap: true};
  });
  if (invalidCoverage) {
    limitations.push("Coverage records did not match the pinned change inventory. Missing or ambiguous paths remain incomplete.");
    unresolvedMaterialRisk = true;
  }

  const sources = new Map<string, SourceRecord | null>();
  const started = Date.now();
  let reads = 0, bytes = 0, reachedLimit = false;
  async function source(path: string): Promise<SourceRecord | null> {
    if (sources.has(path)) return sources.get(path)!;
    sources.set(path, null);
    if (!safePath(path)) return null;
    if (reads >= sourceLimit || bytes >= byteLimit || Date.now() - started >= timeLimit) {reachedLimit = true; return null;}
    reads++;
    try {
      const blob = await snapshot!.read("head", path);
      if (blob.kind !== "text") return null;
      bytes += Buffer.byteLength(blob.text);
      if (bytes > byteLimit) {reachedLimit = true; return null;}
      const lineCount = blob.text ? blob.text.split("\n").length - (blob.text.endsWith("\n") ? 1 : 0) : 0;
      if (!lineCount) return null;
      const record: SourceRecord = {ref: "head", sha: snapshot!.head, path, lineCount};
      sources.set(path, record);
      return record;
    } catch {return null;}
  }
  async function span(location: Finding["evidence"]): Promise<AssessedFinding["evidence"] | null> {
    if (location.sha !== snapshot!.head || !Number.isSafeInteger(location.line) || location.line < 1) return null;
    const record = await source(location.path);
    return record && location.line <= record.lineCount ? {...location, ref: "head", endLine: location.line} : null;
  }
  const accepted = new Map<string, AssessedFinding>();
  let withheld = 0;
  for (const finding of input.inspection.findings) {
    const evidence = await span(finding.evidence);
    const provider = finding.verifiedProvider ? await span(finding.verifiedProvider) : undefined;
    if (!evidence || provider === null) {withheld++; continue;}
    const canonical: AssessedFinding = {id: finding.id, title: finding.title, severity: finding.severity, trigger: finding.trigger,
      impact: finding.impact, fix: finding.fix, evidence, verification: "static_supported", fixValidation: "suggested_not_run"};
    if (provider) canonical.verifiedProvider = provider;
    else delete canonical.verifiedProvider;
    const old = accepted.get(canonical.id);
    if (!old || severity[canonical.severity] > severity[old.severity]) accepted.set(canonical.id, canonical);
  }
  if (withheld) {
    limitations.push(withheld + " proposed findings could not be validated against bounded pinned source and were withheld.");
    unresolvedMaterialRisk = true;
  }
  if (reachedLimit) limitations.push("Source evidence validation reached its 128-file, 8 MiB or 15-second read budget.");
  if (status === "completed" && (unresolvedMaterialRisk || coverage.some(entry => entry.materialGap))) status = "partial";

  const findings = [...accepted.values()];
  const referenced = new Set(findings.flatMap(finding => [finding.evidence.path, ...(finding.verifiedProvider ? [finding.verifiedProvider.path] : [])]));
  const sourceRecords = [...sources.values()].filter((record): record is SourceRecord => record !== null && referenced.has(record.path));
  const reasons: Record<CodeAssessment["status"], string> = {
    completed: "The declared source assessment completed.", partial: "The declared source assessment has incomplete application coverage or unresolved evidence.",
    failed: "Source inspection did not finish.", canceled: "The source assessment was canceled.", stale: "The source assessment is stale.", unassessed: "No changed path could be assessed.",
  };
  return parseAssessment({schemaVersion: ASSESSMENT_VERSION, status, reason: reasons[status],
    snapshot: {base: snapshot.base, head: snapshot.head, merge_base: snapshot.merge_base, changes: snapshot.changes.map(change => ({...change}))},
    changes: [...input.inspection.changes], findings, coverage, sources: sourceRecords, checks: details.checks ?? [], limitations,
    unresolvedMaterialRisk, provenance}, {base: snapshot.base, head: snapshot.head, merge_base: snapshot.merge_base, changedPaths: [...changed]});
}
