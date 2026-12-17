import * as z from "zod";

export const ASSESSMENT_VERSION = "1.1" as const;
export const RUNNER_PROTOCOL_VERSION = 3 as const;
export const MAX_ASSESSMENT_BYTES = 8 * 1024 * 1024;
export const MAX_FINDINGS = 8192;
export const MAX_CHANGED_PATHS = 256;
export const MAX_SOURCE_RECORDS = 8192;
export const COMMENT_BUDGET_BYTES = 58_000;

const sha = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
const text = (limit: number) => z.string().max(limit).refine(value => !!value.trim() && !/[\x00\uD800-\uDFFF]/u.test(value));
const path = text(4096).refine(value => !/[\\\x00-\x1f\x7f]/.test(value) && !/^[a-z]:/i.test(value)
  && value.split("/").every(part => part !== "" && part !== "." && part !== ".." && part.toLowerCase() !== ".git"));
const line = z.number().int().safe().positive();
const revision = z.enum(["base", "head", "merge_base"]);

export const sourceSpanSchema = z.strictObject({ref: revision, sha, path, line, endLine: line});
export type SourceSpan = z.infer<typeof sourceSpanSchema>;
const headSpanSchema = sourceSpanSchema.extend({ref: z.literal("head")});

export const findingSchema = z.strictObject({
  id: text(8192), title: text(1024), severity: z.enum(["low", "medium", "high", "critical"]),
  trigger: text(8192), impact: text(8192), fix: text(8192), evidence: headSpanSchema,
  verifiedProvider: headSpanSchema.optional(),
  verification: z.literal("static_supported"), fixValidation: z.literal("suggested_not_run"),
});
export type Finding = z.infer<typeof findingSchema>;
export type Severity = Finding["severity"];

const changeSchema = z.strictObject({
  path, status: z.enum(["added", "modified", "deleted", "type_changed"]),
  previousPath: path.optional(), copied: z.literal(true).optional(),
});
export const snapshotSchema = z.strictObject({
  base: sha, head: sha, merge_base: sha, changes: z.array(changeSchema).max(MAX_CHANGED_PATHS),
});
export type AssessmentSnapshot = z.infer<typeof snapshotSchema>;

export const coverageSchema = z.strictObject({
  path, disposition: z.enum(["reviewed", "checked", "excluded", "incomplete"]),
  reason: text(8192), materialGap: z.boolean(),
});
export type Coverage = z.infer<typeof coverageSchema>;

export const sourceRecordSchema = z.strictObject({ref: revision, sha, path, lineCount: line});
export type SourceRecord = z.infer<typeof sourceRecordSchema>;

const checkFields = {
  kind: z.literal("node_test"), ref: z.enum(["merge_base", "head"]), sha, path,
  image: z.string().regex(/^docker\.io\/library\/node@sha256:[0-9a-f]{64}$/),
  status: z.enum(["passed", "failed", "timed_out", "unavailable"]), detail: text(8192),
};
const inputPath = path.refine(value => value.length <= 200 && value.endsWith(".mjs") && !/[^a-zA-Z0-9_./-]/.test(value)
  && value.split("/").every(part => /^[a-zA-Z0-9_]/.test(part)
    && !["node_modules", "generated", "vendor", "dist", "build", "coverage", "cache", "__pycache__"].includes(part.toLowerCase()))
  && !/\.(?:min|generated|bundle)\.mjs$/i.test(value));
const inputManifest = z.array(z.strictObject({path: inputPath, sha256: z.string().regex(/^[a-f0-9]{64}$/),
  bytes: z.number().int().safe().min(0).max(128 * 1024)})).min(1).max(8);
export const checkSchema = z.discriminatedUnion("profile", [
  z.strictObject({...checkFields, modulePath: path.nullable(), profile: z.literal("node-single-module-v1")}),
  z.strictObject({...checkFields, modulePath: z.null(), profile: z.literal("node-source-set-v1"), inputs: inputManifest.nullable()}),
]).superRefine((check, ctx) => {
  if (check.profile !== "node-source-set-v1") return;
  if (check.inputs === null) {
    if (check.status !== "unavailable") ctx.addIssue({code: "custom", message: "Executed source-set checks require a complete input manifest."});
    return;
  }
  const paths = new Set<string>();
  let bytes = 0;
  for (const file of check.inputs) {
    if (paths.has(file.path) || [...paths].some(other => file.path.startsWith(other + "/") || other.startsWith(file.path + "/"))) {
      ctx.addIssue({code: "custom", message: "Source-set inputs must be unique non-overlapping files."});
    }
    paths.add(file.path); bytes += file.bytes;
  }
  if (!check.path.endsWith(".test.mjs") || !paths.has(check.path) || bytes > 512 * 1024) {
    ctx.addIssue({code: "custom", message: "Source-set inputs must include the test and stay within the source budget."});
  }
});
export type CheckEvidence = z.infer<typeof checkSchema>;

export function hasRuntimeRisk(checks: readonly CheckEvidence[]): boolean {
  return checks.some(check => check.ref === "head" && check.status !== "passed");
}

const count = z.number().int().safe().nonnegative();
export const provenanceSchema = z.strictObject({
  engineVersion: text(128), profileVersion: text(128), promptVersion: text(128).nullable(), packVersion: text(128).nullable(),
  backend: z.enum(["static", "anthropic", "openai", "opencode-chat", "claude-cli"]),
  requestedModel: text(128).nullable(), actualModel: text(128).nullable(),
  usage: z.strictObject({status: z.enum(["reported", "partial"]), inputTokens: count.nullable(), outputTokens: count.nullable()}).nullable(),
  tools: z.array(z.strictObject({name: text(128), version: text(128).nullable()})).max(64),
});
export type Provenance = z.infer<typeof provenanceSchema>;

export const assessmentSchema = z.strictObject({
  schemaVersion: z.enum(["1.0", "1.1"]),
  status: z.enum(["completed", "partial", "failed", "canceled", "stale", "unassessed"]),
  reason: text(8192), snapshot: snapshotSchema.nullable(),
  changes: z.array(text(16384)).max(1024), findings: z.array(findingSchema).max(MAX_FINDINGS),
  coverage: z.array(coverageSchema).max(MAX_CHANGED_PATHS), sources: z.array(sourceRecordSchema).max(MAX_SOURCE_RECORDS),
  checks: z.array(checkSchema).max(256), limitations: z.array(text(8192)).max(1024),
  unresolvedMaterialRisk: z.boolean(), provenance: provenanceSchema,
}).superRefine((assessment, ctx) => {
  if (assessment.schemaVersion === "1.0" && assessment.checks.some(check => check.profile !== "node-single-module-v1")) {
    ctx.addIssue({code: "custom", message: "Source-set checks require assessment version 1.1."});
  }
});
export type CodeAssessment = z.infer<typeof assessmentSchema>;

export const readinessFactsSchema = z.strictObject({
  freshness: z.enum(["current", "stale", "unknown"]), mergeability: z.enum(["clean", "conflicts", "unknown"]),
  checks: z.enum(["passed", "failed", "pending", "not_required", "unknown"]),
  prerequisites: z.enum(["satisfied", "unsatisfied", "unknown"]), unresolvedMaterialRisk: z.boolean(),
});
export type ReadinessFacts = z.infer<typeof readinessFactsSchema>;
export type ExpectedSource = {base: string; head: string; merge_base?: string; changedPaths?: readonly string[]};

export class AssessmentError extends Error {}

const invalid = (): never => { throw new AssessmentError("The assessment does not match the supported source and result contract."); };
const sourceKey = (ref: SourceRecord["ref"], path: string) => JSON.stringify([ref, path]);

export function parseAssessment(value: unknown, expected?: ExpectedSource): CodeAssessment {
  let parsed: CodeAssessment;
  try {
    const encoded = JSON.stringify(value);
    if (!encoded || Buffer.byteLength(encoded) > MAX_ASSESSMENT_BYTES) return invalid();
    parsed = assessmentSchema.parse(value);
  } catch { return invalid(); }
  const {snapshot} = parsed;
  if (!snapshot) {
    if (["completed", "partial"].includes(parsed.status) || parsed.changes.length || parsed.findings.length
      || parsed.coverage.length || parsed.sources.length || parsed.checks.length) return invalid();
    return validateProvenance(parsed);
  }
  if (new Set([snapshot.base.length, snapshot.head.length, snapshot.merge_base.length]).size !== 1) return invalid();
  if (expected && (snapshot.base !== expected.base || snapshot.head !== expected.head
    || (expected.merge_base !== undefined && snapshot.merge_base !== expected.merge_base))) return invalid();
  const changed = new Set<string>();
  for (const entry of snapshot.changes) {
    if (changed.has(entry.path) || (entry.previousPath && (entry.previousPath === entry.path || entry.status !== "added"))
      || (entry.copied && !entry.previousPath)) return invalid();
    changed.add(entry.path);
  }
  if (expected?.changedPaths && (new Set(expected.changedPaths).size !== expected.changedPaths.length
    || expected.changedPaths.length !== changed.size || expected.changedPaths.some(path => !changed.has(path)))) return invalid();
  const covered = new Set<string>();
  for (const entry of parsed.coverage) {
    if (!changed.has(entry.path) || covered.has(entry.path) || (entry.disposition === "incomplete" && !entry.materialGap)) return invalid();
    covered.add(entry.path);
  }
  if (covered.size !== changed.size) return invalid();
  if (changed.size === 0 && parsed.findings.length) return invalid();
  if (parsed.status === "completed" && (parsed.unresolvedMaterialRisk || hasRuntimeRisk(parsed.checks)
    || parsed.coverage.some(entry => entry.materialGap))) return invalid();
  if (parsed.status === "completed" && changed.size && !parsed.coverage.some(entry => ["checked", "reviewed"].includes(entry.disposition))) return invalid();
  const sources = new Map<string, SourceRecord>();
  for (const entry of parsed.sources) {
    const key = sourceKey(entry.ref, entry.path);
    if (sources.has(key) || entry.sha !== snapshot[entry.ref]) return invalid();
    sources.set(key, entry);
  }
  const ids = new Set<string>();
  for (const finding of parsed.findings) {
    if (ids.has(finding.id)) return invalid();
    ids.add(finding.id);
    for (const span of [finding.evidence, finding.verifiedProvider].filter((entry): entry is Finding["evidence"] => entry !== undefined)) {
      const source = sources.get(sourceKey(span.ref, span.path));
      if (!source || span.sha !== source.sha || span.endLine < span.line || span.endLine > source.lineCount) return invalid();
    }
  }
  const checks = new Set<string>();
  const inputSets = new Map<string, string>();
  for (const check of parsed.checks) {
    const key = JSON.stringify([check.ref, check.path, check.modulePath]);
    if (check.sha !== snapshot[check.ref] || checks.has(key) || check.modulePath === check.path) return invalid();
    checks.add(key);
    if (check.profile === "node-source-set-v1" && check.inputs) {
      const group = JSON.stringify([check.profile, check.path]);
      const paths = JSON.stringify(check.inputs.map(file => file.path).sort());
      if (inputSets.has(group) && inputSets.get(group) !== paths) return invalid();
      inputSets.set(group, paths);
    }
  }
  return validateProvenance(parsed);
}

function validateProvenance(assessment: CodeAssessment): CodeAssessment {
  const p = assessment.provenance;
  if (p.backend === "static" && (p.requestedModel !== null || p.actualModel !== null || p.usage !== null)) return invalid();
  if (p.backend !== "static" && p.requestedModel === null) return invalid();
  if (p.usage && ((p.usage.inputTokens === null && p.usage.outputTokens === null)
    || (p.usage.status === "reported" && (p.usage.inputTokens === null || p.usage.outputTokens === null)))) return invalid();
  return assessment;
}
