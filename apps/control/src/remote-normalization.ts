import {COMMENT_BUDGET_BYTES} from "@perry/review";
import {COMMENT_CONTENT_BYTES, decodeReview} from "./review-result.ts";
import type {Bodies, Refs} from "./worker.ts";

// Reproduce the two review decode passes and the worker's answer budget rule.
// This checks already-completed remote results, not provider failures.
export function normalizeRemoteBody(kind: "review" | "question", refs: Refs, raw: unknown): Bodies {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Invalid remote result.");
  const value = raw as Record<string, unknown>;
  if (kind === "review") {
    if (Object.keys(value).length !== 1 || !Object.hasOwn(value, "assessment")) throw new Error("Invalid remote result.");
    return decodeReview(decodeReview(value, refs), refs);
  }
  if (kind !== "question" || Object.keys(value).length !== 1 || typeof value.answer !== "string"
    || !value.answer.startsWith("## Perry answer\n\n") || Buffer.byteLength(value.answer) > COMMENT_BUDGET_BYTES
    || /[\u0000\uD800-\uDFFF]/u.test(value.answer)) throw new Error("Invalid remote result.");
  return Buffer.byteLength(value.answer) > COMMENT_CONTENT_BYTES
    ? {answer: "## Perry answer\n\nThe answer exceeds the comment budget. Please narrow the question."}
    : {answer: value.answer};
}
