import assert from "node:assert/strict";
import {test} from "node:test";
import {AssessmentError, parseAssessment} from "../src/schema.ts";
import {describeTypeScriptCheck, parseCandidateAssessment, typeScriptCheckSchema, type TypeScriptCheck} from "../src/typescript-evidence.ts";
import {assessment, base, head} from "./fixtures.ts";

const input = (path:string, bytes = 20) => ({path, bytes, sha256:"d".repeat(64)});
function check(ref:"merge_base" | "head" = "head"):TypeScriptCheck {
  return {kind:"node_test", profile:"node-typescript-source-set-v1", ref, sha:ref === "head" ? head : base,
    path:"tests/cart.test.mts", modulePath:null, image:"docker.io/library/node@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5",
    status:"passed", detail:"A misleading assertion claim.", inputs:[input("tests/cart.test.mts"), input("src/cart.mts")]};
}
test("candidate evidence is versioned and isolated from the deployed parser", () => {
  const legacy = assessment();
  assert.deepEqual(parseAssessment(legacy), legacy);
  const current = {...legacy, schemaVersion:"1.2", checks:[check("merge_base"), check()]};
  assert.deepEqual(parseCandidateAssessment(current), current);
  assert.throws(() => parseAssessment(current), AssessmentError);
  const oldCheck = {kind:"node_test", profile:"node-single-module-v1", ref:"head", sha:head, path:"tests/old.test.mjs",
    modulePath:null, image:"docker.io/library/node@sha256:" + "a".repeat(64), status:"passed", detail:"The selected check passed."};
  const mixed = {...current, checks:[check("merge_base"), oldCheck, check()]};
  assert.deepEqual(parseCandidateAssessment(mixed), mixed);
  for (const version of ["1.0", "1.1", "2.0"]) assert.throws(() => parseCandidateAssessment({...current, schemaVersion:version}), AssessmentError);
});
test("candidate checks require bounded, safe and complete manifests", () => {
  const valid = check();
  for (const invalid of [
    {...valid, inputs:null}, {...valid, inputs:[]}, {...valid, path:"src/cart.mts"},
    {...valid, inputs:[input("src/cart.mts")]}, {...valid, inputs:[input(valid.path), input(valid.path)]},
    {...valid, inputs:[input(valid.path), input("src.mts"), input("src.mts/file.mts")]},
    {...valid, inputs:[input(valid.path), {...input("src/cart.mts"), sha256:"invalid"}]},
    ...["../cart.mts", "node_modules/cart.mts", "src/secret.mts", "src/api-key.mts", "src/file.d.mts", "src/cart.mjs"]
      .map(path => ({...valid, inputs:[input(valid.path), input(path)]})),
    {...valid, inputs:[input(valid.path), input("src/cart.mts", 128 * 1024 + 1)]},
    {...valid, inputs:[input(valid.path), ...Array.from({length:4}, (_, i) => input("src/a" + i + ".mts", 128 * 1024))]},
    {...valid, image:"docker.io/library/node@sha256:" + "a".repeat(64)}, {...valid, modulePath:"src/cart.mts"}, {...valid, extra:true},
  ]) assert.equal(typeScriptCheckSchema.safeParse(invalid).success, false);
  assert.equal(typeScriptCheckSchema.safeParse({...valid, status:"unavailable", inputs:null}).success, true);
});
test("candidate assessments enforce revision, path-set and risk consistency", () => {
  const current = {...assessment(), schemaVersion:"1.2", checks:[check("merge_base"), check()]};
  for (const checks of [
    [check("merge_base"), {...check(), sha:base}],
    [check("merge_base"), {...check(), inputs:[input("tests/cart.test.mts"), input("src/other.mts")]}],
    [check(), check()], [check("merge_base"), {...check(), status:"failed"}],
  ]) assert.throws(() => parseCandidateAssessment({...current, checks}), AssessmentError);
  assert.doesNotThrow(() => parseCandidateAssessment({...current, status:"partial", checks:[check("merge_base"), {...check(), status:"failed"}]}));
  assert.doesNotThrow(() => parseCandidateAssessment({...current, checks:[check("merge_base"), {...check(),
    inputs:[input("src/cart.mts", 40), input("tests/cart.test.mts", 25)]}]}));
});
test("candidate descriptions report process outcomes without inventing test facts", () => {
  const text = describeTypeScriptCheck(check());
  assert.match(text, /process exited successfully/);
  assert.match(text, /does not establish typechecking or that assertions ran/);
  assert.doesNotMatch(text, /misleading assertion claim/);
  assert.match(describeTypeScriptCheck({...check(), status:"failed"}), /process reported a failure/);
  assert.match(describeTypeScriptCheck({...check(), status:"unavailable", inputs:null}), /manifest is unavailable/);
});

test("the same pinned revision cannot have conflicting manifests", () => {
  const inputAssessment = assessment();
  const current = {...inputAssessment, snapshot:{...inputAssessment.snapshot!, merge_base:head}, schemaVersion:"1.2",
    checks:[{...check("merge_base"), sha:head}, check()]};
  assert.doesNotThrow(() => parseCandidateAssessment(current));
  for (const altered of [{...input("src/cart.mts"), sha256:"a".repeat(64)}, input("src/cart.mts", 21)]) {
    assert.throws(() => parseCandidateAssessment({...current, checks:[current.checks[0], {...check(),
      inputs:[input("tests/cart.test.mts"), altered]}]}), AssessmentError);
  }
});
