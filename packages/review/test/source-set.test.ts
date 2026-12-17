import assert from "node:assert/strict";
import {test} from "node:test";
import {ASSESSMENT_VERSION, AssessmentError, checkSchema, parseAssessment, type CheckEvidence} from "../src/index.ts";
import {assessment, base, head} from "./fixtures.ts";

const input = (path: string, bytes = 20) => ({path, bytes, sha256: "d".repeat(64)});
function check(ref: "merge_base" | "head" = "head"): CheckEvidence {
  return {kind: "node_test", profile: "node-source-set-v1", ref, sha: ref === "head" ? head : base,
    path: "tests/cart.test.mjs", modulePath: null, image: "docker.io/library/node@sha256:" + "e".repeat(64),
    status: "passed", detail: "The selected check passed.", inputs: [input("tests/cart.test.mjs"), input("src/cart.mjs")]};
}
test("source-set manifests retain both pinned inputs while older assessments remain unchanged", () => {
  assert.equal(ASSESSMENT_VERSION, "1.1");
  const legacy = assessment();
  assert.equal(parseAssessment(legacy).schemaVersion, "1.0");
  assert.deepEqual(parseAssessment(legacy), legacy);
  const current = {...legacy, schemaVersion: "1.1", checks: [check("merge_base"), check()]};
  assert.deepEqual(parseAssessment(JSON.parse(JSON.stringify(current))), current);
  assert.throws(() => parseAssessment({...current, schemaVersion: "1.0"}), AssessmentError);
  assert.throws(() => parseAssessment({...current, schemaVersion: "1.2"}), AssessmentError);
});
test("source-set check schemas reject incomplete execution and malformed input manifests", () => {
  const valid = check();
  for (const invalid of [
    {...valid, inputs: null}, {...valid, inputs: []}, {...valid, inputs: [input("src/cart.mjs")]},
    {...valid, inputs: [input(valid.path), input(valid.path)]},
    {...valid, inputs: [input(valid.path), input("src.mjs"), input("src.mjs/child.mjs")]},
    {...valid, inputs: [input(valid.path), {...input("src/cart.mjs"), sha256: "not-a-hash"}]},
    {...valid, inputs: [input(valid.path), input("../cart.mjs")]},
    {...valid, inputs: [input(valid.path), input("node_modules/pkg/index.mjs")]},
    {...valid, inputs: [input(valid.path), input("src/cart.mjs", 128 * 1024 + 1)]},
    {...valid, inputs: [input(valid.path), ...Array.from({length: 4}, (_, i) => input("src/a" + i + ".mjs", 128 * 1024))]},
    {...valid, modulePath: "src/cart.mjs"}, {...valid, inputs: [input(valid.path)], score: 10},
  ]) assert.equal(checkSchema.safeParse(invalid).success, false);
  assert.equal(checkSchema.safeParse({...valid, status: "unavailable", inputs: null}).success, true);
  assert.equal(checkSchema.safeParse({...valid, inputs: [input(valid.path, 0)]}).success, true);
  assert.equal(checkSchema.safeParse({...valid, profile: "node-single-module-v1"}).success, false);
});
test("source-set manifests cannot compare different input path sets or foreign revision SHAs", () => {
  const original = {...assessment(), schemaVersion: "1.1", checks: [check("merge_base"), check()]};
  assert.throws(() => parseAssessment({...original, checks: [check("merge_base"), {...check(), sha: base}]}), AssessmentError);
  assert.throws(() => parseAssessment({...original, checks: [check("merge_base"), {...check(),
    inputs: [input("tests/cart.test.mjs"), input("src/other.mjs")]}]}), AssessmentError);
  const headCheck = check();
  assert.doesNotThrow(() => parseAssessment({...original, checks: [check("merge_base"), {...headCheck,
    inputs: [input("src/cart.mjs", 40), input("tests/cart.test.mjs", 25)]}]}));
});
