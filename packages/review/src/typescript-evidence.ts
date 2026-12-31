import * as z from "zod";
import {AssessmentError, MAX_ASSESSMENT_BYTES, parseAssessment, type CheckEvidence, type CodeAssessment, type ExpectedSource} from "./schema.ts";

// This candidate contract is intentionally not exported from the package or
// accepted by the production parser until runner capability negotiation exists.
const image = "docker.io/library/node@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5";
const credential = /(?:^|[._-])(?:credentials?|secrets?|passwords?|passwd|(?:api|access|auth|private)[_-]?(?:keys?|tokens?))(?=$|[._-])/i;
const inputPath = z.string().max(200).refine(value => value.endsWith(".mts")
  && !/[^a-zA-Z0-9_./-]/.test(value) && !/\.(?:d|min|generated|bundle)\.mts$/i.test(value)
  && value.split("/").every(part => /^[a-zA-Z0-9_]/.test(part) && !credential.test(part)
    && !["node_modules", "generated", "vendor", "dist", "build", "coverage", "cache", "__pycache__"].includes(part.toLowerCase())));
const manifest = z.array(z.strictObject({path: inputPath, sha256: z.string().regex(/^[a-f0-9]{64}$/),
  bytes: z.number().int().safe().min(0).max(128 * 1024)})).min(1).max(8);
export const typeScriptCheckSchema = z.strictObject({kind: z.literal("node_test"), profile: z.literal("node-typescript-source-set-v1"),
  ref: z.enum(["merge_base", "head"]), sha: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/),
  path: inputPath, modulePath: z.null(), image: z.literal(image), status: z.enum(["passed", "failed", "timed_out", "unavailable"]),
  detail: z.string().max(8192).refine(value => !!value.trim() && !/[\x00\uD800-\uDFFF]/u.test(value)), inputs: manifest.nullable(),
}).superRefine((check, ctx) => {
  if (!check.path.endsWith(".test.mts")) ctx.addIssue({code:"custom", message:"A selected TypeScript test is required."});
  if (!check.inputs) {
    if (check.status !== "unavailable") ctx.addIssue({code:"custom", message:"A complete input manifest is required."});
    return;
  }
  const paths = new Set<string>();
  let bytes = 0;
  for (const file of check.inputs) {
    if (paths.has(file.path) || [...paths].some(other => file.path.startsWith(other + "/") || other.startsWith(file.path + "/")))
      ctx.addIssue({code:"custom", message:"Inputs must be unique non-overlapping files."});
    paths.add(file.path); bytes += file.bytes;
  }
  if (!paths.has(check.path) || bytes > 512 * 1024) ctx.addIssue({code:"custom", message:"Inputs must include the test within budget."});
});
export type TypeScriptCheck = z.infer<typeof typeScriptCheckSchema>;
export type CandidateAssessment = Omit<CodeAssessment, "schemaVersion" | "checks"> & {
  schemaVersion: "1.2"; checks: (CheckEvidence | TypeScriptCheck)[];
};

/** Validate the proposed 1.2 contract without changing the deployed parser. */
export function parseCandidateAssessment(value: unknown, expected?: ExpectedSource): CandidateAssessment {
  const invalid = ():never => {throw new AssessmentError("The assessment does not match the supported source and result contract.");};
  try {
    const encoded = JSON.stringify(value);
    if (!encoded || Buffer.byteLength(encoded) > MAX_ASSESSMENT_BYTES) return invalid();
    const raw:unknown = JSON.parse(encoded);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return invalid();
    const candidate = raw as Record<string, unknown>;
    if (candidate.schemaVersion !== "1.2" || !Array.isArray(candidate.checks) || candidate.checks.length > 256) return invalid();
    const tsChecks:TypeScriptCheck[] = [], oldChecks:unknown[] = [];
    for (const check of candidate.checks) {
      if (check && typeof check === "object" && !Array.isArray(check) && (check as Record<string,unknown>).profile === "node-typescript-source-set-v1")
        tsChecks.push(typeScriptCheckSchema.parse(check));
      else oldChecks.push(check);
    }
    const base = parseAssessment({...candidate, schemaVersion:"1.1", checks:oldChecks}, expected);
    if (tsChecks.length && !base.snapshot) return invalid();
    const keys = new Set(base.checks.map(check => JSON.stringify([check.ref, check.path, check.modulePath])));
    const paths = new Map<string,string>();
    const manifests = new Map<string,string>();
    for (const check of tsChecks) {
      const key = JSON.stringify([check.ref, check.path, check.modulePath]);
      if (keys.has(key) || check.sha !== base.snapshot![check.ref] || (base.status === "completed" && check.ref === "head" && check.status !== "passed")) return invalid();
      keys.add(key);
      if (check.inputs) {
        const set = JSON.stringify(check.inputs.map(input => input.path).sort());
        if (paths.has(check.path) && paths.get(check.path) !== set) return invalid();
        paths.set(check.path, set);
        const revision = JSON.stringify([check.path, check.sha]);
        const content = JSON.stringify([...check.inputs].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
          .map(input => [input.path, input.sha256, input.bytes]));
        if (manifests.has(revision) && manifests.get(revision) !== content) return invalid();
        manifests.set(revision, content);
      }
    }
    let oldIndex = 0, tsIndex = 0;
    const checks = candidate.checks.map(check => check && typeof check === "object" && !Array.isArray(check)
      && (check as Record<string,unknown>).profile === "node-typescript-source-set-v1" ? tsChecks[tsIndex++]! : base.checks[oldIndex++]!);
    return {...base, schemaVersion:"1.2", checks};
  } catch {return invalid();}
}

/** Describe process results without treating them as typechecking or assertion proof. */
export function describeTypeScriptCheck(check:TypeScriptCheck):string {
  const outcome = {passed:"The process exited successfully.", failed:"The process reported a failure.",
    timed_out:"The process timed out.", unavailable:"The process result is unavailable."}[check.status];
  return check.ref + " " + check.sha + ": " + outcome + " Test: " + check.path + "; profile: " + check.profile + "; image: " + check.image + "."
    + (check.inputs ? " Inputs: " + check.inputs.map(file => file.path + " sha256:" + file.sha256 + " (" + file.bytes + " bytes)").join("; ") + "."
      : " The complete input manifest is unavailable.")
    + " This result does not establish typechecking or that assertions ran.";
}
