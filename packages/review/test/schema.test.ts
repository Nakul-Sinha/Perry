import assert from "node:assert/strict";
import {test} from "node:test";
import {AssessmentError, MAX_ASSESSMENT_BYTES, MAX_FINDINGS, parseAssessment, renderAssessment} from "../src/index.ts";
import {assessment, base, clear, finding, head} from "./fixtures.ts";

test("canonical JSON retains every accepted finding and renders the final item", () => {
  const input = assessment();
  input.findings = Array.from({length: MAX_FINDINGS}, (_, index) => finding("cause-" + index));
  const encoded = JSON.stringify(input);
  assert.ok(Buffer.byteLength(encoded) < MAX_ASSESSMENT_BYTES);
  const result = parseAssessment(JSON.parse(encoded), {base, head, merge_base: base, changedPaths: ["src/total.mjs"]});
  assert.deepEqual(result, input);
  assert.equal(result.findings.length, MAX_FINDINGS);
  const report = renderAssessment(result, clear);
  assert.ok(report.findings.includes(MAX_FINDINGS + ". **MEDIUM**"));
  assert.equal(report.findings.match(/Suggested fix \(untested\)/g)?.length, MAX_FINDINGS);
});

test("path-derived IDs and two-path summaries retain valid long paths within explicit text bounds", () => {
  const input = assessment();
  const path = "dir/".repeat(150) + "total.mjs";
  assert.ok(path.length > 600);
  input.snapshot!.changes = [{path, status: "modified"}];
  input.coverage[0]!.path = path;
  input.sources[0]!.path = path;
  input.findings = [{...finding("node-esm-syntax:" + path), evidence: {...finding().evidence, path}}];
  const longPath = "a/".repeat(2047) + "ab";
  assert.equal(longPath.length, 4096);
  input.changes = ["Moved " + longPath + " to " + longPath + "."];
  assert.ok(input.changes[0]!.length > 8192);
  assert.deepEqual(parseAssessment(input), input);
  assert.doesNotThrow(() => parseAssessment({...input, findings: [{...input.findings[0], id: "x".repeat(8192)}],
    changes: ["x".repeat(16384)]}));
  assert.throws(() => parseAssessment({...input, findings: [{...input.findings[0], id: "x".repeat(8193)}]}), AssessmentError);
  assert.throws(() => parseAssessment({...input, changes: ["x".repeat(16385)]}), AssessmentError);
});

test("expected refs, unique changed inventory and exact coverage are checked together", () => {
  const input = assessment();
  for (const expected of [{base: head, head}, {base, head: base}, {base, head, merge_base: head},
    {base, head, changedPaths: []}, {base, head, changedPaths: ["other.mjs"]},
    {base, head, changedPaths: ["src/total.mjs", "src/total.mjs"]}]) {
    assert.throws(() => parseAssessment(input, expected), AssessmentError);
  }
  for (const malformed of [
    {...input, coverage: []},
    {...input, coverage: [...input.coverage, input.coverage[0]]},
    {...input, coverage: [{...input.coverage[0], path: "other.mjs"}]},
    {...input, snapshot: {...input.snapshot, changes: [...input.snapshot!.changes, input.snapshot!.changes[0]]}},
    {...input, snapshot: {...input.snapshot, head: "a".repeat(64)}},
    {...input, repositoryId: "a runner cannot select this"},
    {...input, score: 10},
    {...input, schemaVersion: "2.0"},
  ]) assert.throws(() => parseAssessment(malformed), AssessmentError);
});

test("an unchanged importer can be cited when a changed provider causes its failure", () => {
  const input = assessment();
  input.findings = [{...finding(), evidence: {ref: "head", sha: head, path: "src/caller.mjs", line: 5, endLine: 6},
    verifiedProvider: finding().evidence}];
  input.sources.push({ref: "head", sha: head, path: "src/caller.mjs", lineCount: 6});
  assert.deepEqual(parseAssessment(input).findings[0], input.findings[0]);
});

test("finding locations require current source manifests and bounded nonempty spans", () => {
  const input = {...assessment(), findings: [finding()]};
  const item = finding();
  for (const malformed of [
    {...input, sources: []},
    {...input, sources: [...input.sources, input.sources[0]]},
    {...input, sources: [{...input.sources[0], sha: base}]},
    {...input, findings: [item, item]},
    {...input, findings: [{...item, evidence: {...item.evidence, line: 0}}]},
    {...input, findings: [{...item, evidence: {...item.evidence, endLine: 1}}]},
    {...input, findings: [{...item, evidence: {...item.evidence, endLine: 4}}]},
    {...input, findings: [{...item, evidence: {...item.evidence, sha: base}}]},
    {...input, findings: [{...item, evidence: {...item.evidence, ref: "merge_base", sha: base}}]},
    {...input, findings: [{...item, evidence: {...item.evidence, path: "not-read.mjs"}}]},
    {...input, findings: [{...item, verifiedProvider: {...item.evidence, path: "not-read.mjs"}}]},
    {...input, findings: [{...item, verification: "reproduced"}]},
    {...input, findings: [{...item, fixValidation: "tested"}]},
    {...input, snapshot: {...input.snapshot, changes: []}, coverage: []},
  ]) assert.throws(() => parseAssessment(malformed), AssessmentError);
});

test("invalid paths and false origin metadata cannot enter coverage or evidence", () => {
  const input = assessment();
  for (const path of ["../total.mjs", "/src/total.mjs", "C:/total.mjs", "src\\total.mjs", ".git/config", "src/../total.mjs", "src/\0name"]) {
    assert.throws(() => parseAssessment({...input, snapshot: {...input.snapshot, changes: [{path, status: "added"}]},
      coverage: [{...input.coverage[0], path}]}), AssessmentError);
  }
  for (const change of [
    {path: "new.mjs", status: "added", copied: true},
    {path: "new.mjs", status: "modified", previousPath: "old.mjs"},
    {path: "new.mjs", status: "added", previousPath: "new.mjs"},
  ]) assert.throws(() => parseAssessment({...input, snapshot: {...input.snapshot, changes: [change]},
    coverage: [{...input.coverage[0], path: "new.mjs"}]}), AssessmentError);
  const copy = {path: "copy.mjs", status: "added", previousPath: "old.mjs", copied: true};
  assert.doesNotThrow(() => parseAssessment({...input, snapshot: {...input.snapshot, changes: [copy]},
    coverage: [{...input.coverage[0], path: "copy.mjs"}]}));
});

test("complete status cannot conceal material gaps or a wholly excluded change", () => {
  const input = assessment();
  for (const malformed of [
    {...input, unresolvedMaterialRisk: true},
    {...input, coverage: [{...input.coverage[0], materialGap: true}]},
    {...input, status: "partial", coverage: [{...input.coverage[0], disposition: "incomplete", materialGap: false}]},
    {...input, coverage: [{...input.coverage[0], disposition: "excluded"}]},
  ]) assert.throws(() => parseAssessment(malformed), AssessmentError);
  assert.equal(parseAssessment({...input, status: "partial"}).status, "partial");
});

test("failed acquisition remains an explicit empty assessment under requested refs", () => {
  const input = {...assessment(), status: "failed", snapshot: null, changes: [], coverage: [], sources: [], findings: [], checks: []};
  assert.equal(parseAssessment(input, {base, head}).status, "failed");
  assert.throws(() => parseAssessment({...input, status: "completed"}), AssessmentError);
  assert.throws(() => parseAssessment({...input, findings: [finding()]}), AssessmentError);
});

test("runtime checks and observed usage cannot assert incompatible facts", () => {
  const input = assessment();
  const check = {kind: "node_test", ref: "head", sha: head, path: "test/cart.test.mjs", modulePath: "src/cart.mjs",
    profile: "node-single-module-v1", image: "docker.io/library/node@sha256:" + "a".repeat(64), status: "failed", detail: "The selected test failed."};
  assert.doesNotThrow(() => parseAssessment({...input, status: "partial", unresolvedMaterialRisk: true, checks: [check]}));
  for (const checks of [[check, check], [{...check, sha: base}], [{...check, modulePath: check.path}], [{...check, status: "maybe"}]]) {
    assert.throws(() => parseAssessment({...input, checks}), AssessmentError);
  }
  for (const provenance of [
    {...input.provenance, requestedModel: "a model in static mode"},
    {...input.provenance, backend: "openai"},
    {...input.provenance, backend: "openai", requestedModel: "fixture", usage: {status: "reported", inputTokens: 1, outputTokens: null}},
    {...input.provenance, backend: "openai", requestedModel: "fixture", usage: {status: "partial", inputTokens: null, outputTokens: null}},
  ]) assert.throws(() => parseAssessment({...input, provenance}), AssessmentError);
  assert.equal(parseAssessment({...input, provenance: {...input.provenance, backend: "openai", requestedModel: "fixture",
    usage: {status: "partial", inputTokens: 1, outputTokens: null}}}).provenance.actualModel, null);
});

test("oversized or malformed data produces a constant diagnostic without raw values", () => {
  const marker = "private-invalid-value-do-not-repeat";
  for (const input of [{...assessment(), status: marker}, {...assessment(), limitations: [marker + "x".repeat(MAX_ASSESSMENT_BYTES)]},
    {...assessment(), reason: "invalid\0text"}, undefined, 42, {circular: undefined}]) {
    assert.throws(() => parseAssessment(input), error => error instanceof AssessmentError
      && !error.message.includes(marker) && error.message === "The assessment does not match the supported source and result contract.");
  }
});
