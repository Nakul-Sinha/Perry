import assert from "node:assert/strict";
import {test} from "node:test";
import {COMMENT_BUDGET_BYTES} from "@perry/review";
import {COMMENT_CONTENT_BYTES, decodeReview} from "../src/review-result.ts";
import {normalizeRemoteBody} from "../src/remote-normalization.ts";
import {remoteFixture} from "./support/assessment.ts";

const refs = {base:"a".repeat(40),head:"b".repeat(40)};
test("remote normalization matches review and answer publication rules", () => {
  const raw = remoteFixture(refs);
  assert.deepEqual(normalizeRemoteBody("review", refs, raw), decodeReview(decodeReview(raw, refs), refs));
  assert.deepEqual(normalizeRemoteBody("review", refs, raw), normalizeRemoteBody("review", refs, raw));
  const answer = {answer:"## Perry answer\n\nhello"};
  assert.deepEqual(normalizeRemoteBody("question", refs, answer), answer);
  const long = {answer:"## Perry answer\n\n" + "x".repeat(COMMENT_CONTENT_BYTES)};
  assert.ok(Buffer.byteLength(long.answer) <= COMMENT_BUDGET_BYTES);
  assert.match((normalizeRemoteBody("question", refs, long) as {answer:string}).answer, /exceeds the comment budget/);
  for (const value of [null, [], {}, {answer:2}, {answer:"unformatted"}, {...answer,extra:true}]) {
    assert.throws(() => normalizeRemoteBody("question",refs,value));
  }
  assert.throws(() => normalizeRemoteBody("review", refs, answer));
  assert.throws(() => normalizeRemoteBody("question", refs, {answer:"## Perry answer\n\n" + "x".repeat(COMMENT_BUDGET_BYTES)}));
});
