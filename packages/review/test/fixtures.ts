import type { CodeAssessment, Finding, ReadinessFacts } from "../src/index.ts";

export const base = "2".repeat(40), head = "1".repeat(40);
export const clear: ReadinessFacts = {freshness: "current", mergeability: "clean", checks: "passed", prerequisites: "satisfied", unresolvedMaterialRisk: false};

export function assessment(): CodeAssessment {
  return {
    schemaVersion: "1.0", status: "completed", reason: "The declared fixture checks completed.",
    snapshot: {base, head, merge_base: base, changes: [{path: "src/total.mjs", status: "modified"}]},
    changes: ["Changed the subtotal calculation."], findings: [],
    coverage: [{path: "src/total.mjs", disposition: "checked", reason: "Inspected the changed calculation.", materialGap: false}],
    sources: [{ref: "head", sha: head, path: "src/total.mjs", lineCount: 3}], checks: [], limitations: [], unresolvedMaterialRisk: false,
    provenance: {engineVersion: "fixture/1", profileVersion: "node-source-fixture/1", promptVersion: null, packVersion: null,
      backend: "static", requestedModel: null, actualModel: null, usage: null, tools: [{name: "node", version: "24.fixture"}]},
  };
}

export function finding(id = "cause-one"): Finding {
  return {id, severity: "medium", title: "The empty subtotal throws", trigger: "Calculate the subtotal of an empty cart.",
    impact: "Checkout fails before an invoice is produced.", fix: "Restore the zero initial accumulator.",
    evidence: {ref: "head", sha: head, path: "src/total.mjs", line: 2, endLine: 2},
    verification: "static_supported", fixValidation: "suggested_not_run"};
}
