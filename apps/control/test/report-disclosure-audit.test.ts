import assert from "node:assert/strict";
import {test} from "node:test";
import {decodeDisclosableAssessment} from "../src/report-disclosure.ts";
import {assessmentFixture} from "./support/assessment.ts";

const make = () => assessmentFixture({base:"a".repeat(40),head:"b".repeat(40)},{blocked:true});
const header = Buffer.from(JSON.stringify({alg:"HS256",typ:"JWT"})).toString("base64url");
const payload = Buffer.from(JSON.stringify({synthetic:true})).toString("base64url");
const syntheticInstallation = "ghs_12345_" + header + "." + payload + "." + "x".repeat(43);

test("the documented App-ID JWT token family cannot enter a nested finding", () => {
  const input = make(); input.findings[0]!.fix = syntheticInstallation;
  const original = structuredClone(input);
  assert.equal(decodeDisclosableAssessment(input), null);
  assert.deepEqual(input, original);
});

test("the App-ID JWT token family cannot enter source paths or disclosure keys", () => {
  const input = make();
  input.snapshot!.changes[0]!.path = "src/" + syntheticInstallation + ".mjs";
  input.coverage[0]!.path = input.snapshot!.changes[0]!.path;
  input.sources[0]!.path = input.snapshot!.changes[0]!.path;
  input.findings[0]!.evidence.path = input.snapshot!.changes[0]!.path;
  assert.equal(decodeDisclosableAssessment(input), null);
});

test("ordinary provider labels remain disclosable without a token-shaped value", () => {
  const input = make(); input.findings[0]!.fix = "The ghs installation token belongs in the runtime broker.";
  assert.deepEqual(decodeDisclosableAssessment(input), input);
});
