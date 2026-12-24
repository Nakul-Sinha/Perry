import type { CommentSlot, GitHubGateway } from "./github.ts";
import type { MentionRequest } from "./intake.ts";
import type { Job } from "./store.ts";
import { receiptForRemoteBody, type RemoteReceipt } from "./remote-receipt.ts";
import { reviseReadiness, unavailableReadiness, type ReadinessRevision } from "./readiness.ts";
import { COMMENT_CONTENT_BYTES, decodeReview, failedReview, needsProtectedReport, protectedFindings, publicationFindings, type ReviewBodies } from "./review-result.ts";
import { COMMENT_BUDGET_BYTES, type CodeAssessment } from "@perry/review";

export interface Refs { base: string; head: string; sameRepository?: boolean }
export interface Observation extends Refs { closed: boolean }
export type Bodies = ReviewBodies | { answer: string };
type Assessment = { refs: Refs; bodies: Bodies };
type Gateway = Pick<GitHubGateway, "authorize" | "refs" | "writeSlot"> & Partial<Pick<GitHubGateway, "readiness">>;
export interface PublishedReview extends Refs { readiness?: ReadinessRevision }
type Evaluate = (request: MentionRequest, refs: Refs, signal: AbortSignal) => Promise<Bodies>;
const hold = (reason: string) => "## Perry review\n\n**HOLD | 0/10 merge readiness (provisional)**\n\n" + reason;
const stale = "The pull request changed during this review. Request a new review for the current commits.";

export async function processMention(r: MentionRequest, job: Job, github: Gateway, evaluate: Evaluate): Promise<PublishedReview | void> {
  async function write(slot: CommentSlot, body: string) {
    job.signal.throwIfAborted();
    const name = slot === "answer" ? "answer-" + r.commentId : slot;
    const marker = `<!-- perry:${r.installationId}:${r.repoId}:${r.number}:${name} -->`;
    if (Buffer.byteLength(body.trimEnd() + "\n\n" + marker) > COMMENT_BUDGET_BYTES) throw new Error("Comment exceeds the publication budget.");
    const saved = await job.getSlot(slot);
    job.signal.throwIfAborted();
    const reserve = saved === null ? () => job.markCreating(slot) : undefined;
    const id = await github.writeSlot(r, slot, body, saved && saved !== "creating" ? saved : undefined, saved === null, job.signal, reserve);
    await job.saveSlot(slot, id);
  }
  job.signal.throwIfAborted();
  if (!await github.authorize(r, job.signal)) return;
  if (r.kind === "clarification") {
    await write("answer", "Mention Perry in the pull request you want reviewed. You can ask repository questions in this issue.");
    return;
  }
  const current = await github.refs(r, job.signal);
  if (!current) return;
  if (r.kind === "review") await write("summary", hold("Perry is checking the requested commits."));
  let assessment = await job.loadResult<Assessment>();
  if (!assessment) {
    let bodies: Bodies;
    let receipt: RemoteReceipt | undefined;
    try {
      const result = await evaluate(r, current, job.signal);
      bodies = r.kind === "review" ? decodeReview(result, current) : result;
      receipt = receiptForRemoteBody(result);
    } catch {
      job.signal.throwIfAborted();
      bodies = r.kind === "review" ? failedReview("Source acquisition or assessment failed. Request another review to retry.")
        : { answer: "## Perry answer\n\nThe requested source could not be assessed. Ask again to retry." };
    }
    if ("answer" in bodies && Buffer.byteLength(bodies.answer) > COMMENT_CONTENT_BYTES) bodies = {answer: "## Perry answer\n\nThe answer exceeds the comment budget. Please narrow the question."};
    assessment = {refs: current, bodies};
    await job.saveResult(assessment, receipt, job.signal);
  }
  if ("answer" in assessment.bodies) {
    const now = await github.refs(r, job.signal);
    const moved = now?.base !== assessment.refs.base || now?.head !== assessment.refs.head;
    const stamp = "\n\nRequested base `" + assessment.refs.base + "`, head `" + assessment.refs.head + "`.";
    await write("answer", assessment.bodies.answer + stamp + (moved ? "\n\nThe source changed or became unavailable before publication. Ask again for the current revision." : ""));
    return;
  }
  const {refs, bodies} = assessment;
  const stamp = "\n\nRequested base `" + refs.base + "`, head `" + refs.head + "`.";
  const fresh = async () => {
    job.signal.throwIfAborted();
    const now = await github.refs(r, job.signal);
    return now?.head === refs.head && now.base === refs.base;
  };
  if (!await fresh()) {
    await write("findings", "## Bugs and suggested fixes\n\n" + stale + stamp);
    await write("summary", hold(stale) + stamp);
    return refs;
  }
  const review = decodeReview(bodies, refs);
  let findings = publicationFindings(review);
  if (review.assessment && needsProtectedReport(review.assessment) && job.createProtectedReport) {
    let link: string | null = null;
    try { link = await job.createProtectedReport(refs, review.assessment); }
    catch { job.signal.throwIfAborted(); }
    if (link) findings = protectedFindings(review.assessment, link);
    if (!await fresh()) {
      await write("findings", "## Bugs and suggested fixes\n\n" + stale + stamp);
      await write("summary", hold(stale) + stamp);
      return refs;
    }
  }
  await write("findings", findings + stamp);
  const facts = github.readiness ? await github.readiness(r, refs, job.signal) : unavailableReadiness(refs);
  const revision = reviseReadiness(review.assessment ?? null, facts);
  if (facts.freshness === "stale" || !await fresh()) {
    await write("summary", hold(stale) + stamp);
    return refs;
  }
  await write("summary", revision.summary + stamp);
  return {...refs, readiness: revision};
}

export type ReviewWatch = {
  request: MentionRequest;
  refs: Refs;
  observed: Observation | null;
  summary: string;
  findings: string;
  signal: AbortSignal;
  assessmentSummary: string;
  codeAssessment?: CodeAssessment | null;
  readiness: ReadinessRevision | null;
  pendingReadiness: ReadinessRevision | null;
  begin(observed: Observation): Promise<boolean>;
  beginReadiness(revision: ReadinessRevision): Promise<boolean>;
  finishReadiness(): Promise<void>;
};

export async function checkReview(watch: ReviewWatch, github: Pick<GitHubGateway, "observeReview" | "invalidateSlot"> & Partial<Pick<GitHubGateway, "readiness" | "refreshSummary">>) {
  const { request, refs, signal } = watch;
  signal.throwIfAborted();
  const observed = watch.observed ?? await github.observeReview(request, signal);
  async function invalidate(now: Observation) {
    // Persist the first observation before touching either slot. On restart we
    // finish that pair even if refs have since moved back to the original SHA.
    if (!watch.observed && !await watch.begin(now)) return false;
    await github.invalidateSlot(request, "summary", watch.summary, refs, now, signal);
    signal.throwIfAborted();
    await github.invalidateSlot(request, "findings", watch.findings, refs, now, signal);
    return true;
  }
  if (watch.observed || observed.closed || observed.head !== refs.head || observed.base !== refs.base) return invalidate(observed);
  if (!github.refreshSummary || !github.readiness) return false;
  let published = watch.readiness;
  async function publish(revision: ReadinessRevision) {
    signal.throwIfAborted();
    const stamp = "\n\nRequested base `" + refs.base + "`, head `" + refs.head + "`.";
    const moved = await github.refreshSummary!(request, watch.summary, refs, revision.summary + stamp, signal);
    if (moved) return moved;
    signal.throwIfAborted();
    await watch.finishReadiness();
    published = revision;
    return null;
  }
  // A persisted uncertain update fences newer review jobs. Confirm it before
  // publishing newer facts, using the same ID and exact body on retry.
  if (watch.pendingReadiness) {
    const moved = await publish(watch.pendingReadiness);
    if (moved) return invalidate(moved);
  }
  const facts = await github.readiness(request, refs, signal);
  if (facts.freshness === "stale") return invalidate(await github.observeReview(request, signal));
  const sourceVersion = watch.codeAssessment ? "1.0" : "legacy";
  if (facts.fingerprint === published?.facts.fingerprint && published.sourceVersion === sourceVersion) return false;
  const revision = reviseReadiness(watch.codeAssessment ?? null, facts);
  if (!await watch.beginReadiness(revision)) return false;
  const moved = await publish(revision);
  return moved ? invalidate(moved) : false;
}
