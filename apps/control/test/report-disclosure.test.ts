import assert from "node:assert/strict";
import {test} from "node:test";
import {decodeDisclosableAssessment} from "../src/report-disclosure.ts";
import {assessmentFixture} from "./support/assessment.ts";

const make = () => assessmentFixture({base:"a".repeat(40), head:"b".repeat(40)}, {blocked:true});
const sample = "sk-" + "x".repeat(24);

test("returns an independent valid assessment without mutating input", () => {
  const input = make(), output = decodeDisclosableAssessment(input);
  assert.deepEqual(output, input);
  assert.notEqual(output, input);
  assert.notEqual(output?.findings, input.findings);
});

test("rejects known sensitive material throughout parsed report data", () => {
  for (const mutate of [
    (x: any) => {x.findings[0].fix = sample;},
    (x: any) => {x.limitations = ['password="synthetic-value"'];},
    (x: any) => {x.provenance.engineVersion = "https://name:synthetic-value@example.test/path";},
    (x: any) => {x.snapshot.changes[0].path = `src/${sample}.js`;},
    (x: any) => {x.changes = [JSON.parse('"authorization: Bearer synthetic\\u002dvalue"')];},
    (x: any) => {x[sample] = "value";},
    (x: any) => {x.checks = [{output: sample}];}
  ]) {
    const input = make(); mutate(input);
    assert.equal(decodeDisclosableAssessment(input), null);
  }
});

test("fails closed on malformed, cyclic, oversized, and hostile objects", () => {
  const cyclic: any = make(); cyclic.extra = cyclic;
  const getter: any = make(); Object.defineProperty(getter, "extra", {enumerable:true, get() {throw new Error("private");}});
  const hostile: any = make(); hostile.toJSON = () => {throw new Error("private");};
  const prototype = Object.assign(Object.create({hidden:"value"}), make());
  for (const input of [null, {}, cyclic, getter, hostile, prototype, {...make(), reason:"x".repeat(2_000_000)}]) {
    assert.equal(decodeDisclosableAssessment(input), null);
  }
});
