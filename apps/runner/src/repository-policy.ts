import { posix } from "node:path";
import { isAlias, isNode, parseAllDocuments, visit } from "yaml";
import type { Snapshot } from "./contracts.ts";

export interface RepositoryPolicy {
  version: 1;
  review: {profile: string | null; planningPaths: string[] | null; maxMinutes: number};
  sync: {reconcileIntervalSeconds: number; localCommitHints: boolean};
  execution: {profile: string | null; checks: string[]; experiments: string[]; networkPolicy: "none" | "private-fixture-only"};
}
export interface PolicyHostLimits {maxReviewMinutes?: number; minReconcileIntervalSeconds?: number; maxReconcileIntervalSeconds?: number}
export interface RepositoryPolicyResult {
  state: "default" | "approved" | "invalid";
  source: {ref: "base"; sha: string | null; path: ".perry.yml"};
  proposedChange: boolean;
  policy: RepositoryPolicy | null;
  limitations: string[];
}

const legacyPlan = /^(?:docs\/(?:plans?\/|adr\/)[^/]+|docs\/(?:plan|project idea)|(?:plan|project idea))\.md$/i;
const excluded = /(?:^|\/)(?:\.|node_modules\/|dist\/|build\/|coverage\/|vendor\/|generated\/)|(?:^|[\/._-])(?:credentials?|secrets?|private[-_]?key)(?:[\/._-]|$)/i;
const sensitive = /\b(?:sk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{25,}|github_pat_[A-Za-z0-9_]{30,}|AKIA[A-Z0-9]{16})\b/;
const identifier = /^[a-z][a-z0-9-]{0,63}$/;
const sha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const invalid = () => {throw new Error("Invalid repository policy.");};

function map(value: unknown, keys: string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(key => !keys.includes(key))) invalid();
  return value as Record<string, unknown>;
}
function integer(value: unknown, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) invalid();
  return value as number;
}
function selector(value: unknown): string | null {
  if (value === undefined) return null;
  if (typeof value !== "string" || !identifier.test(value)) invalid();
  return value as string;
}
function selectors(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 8 || value.some(item => typeof item !== "string" || !identifier.test(item))
    || new Set(value).size !== value.length) invalid();
  return value as string[];
}
function safePlanningPath(path: string, pattern: boolean): boolean {
  if (!path || path.length > 200 || !/\.md$/i.test(path) || /[\\\x00-\x1f\x7f\uD800-\uDFFF]/u.test(path)
    || /^[a-z]:/i.test(path) || posix.isAbsolute(path) || excluded.test(path) || sensitive.test(path)) return false;
  const parts = path.split("/");
  if (pattern && (/[:?![\]{}()]/.test(path) || parts.filter(part => part === "**").length > 1)) return false;
  return parts.every(part => part !== "" && part !== "." && part !== ".."
    && (!pattern || part === "**" || part.split("*").length <= 2));
}

// These selectors request capabilities. Callers must still authorize execution,
// resolve fixed host profiles and account for capabilities that are unavailable.
export async function readRepositoryPolicy(snapshot: Snapshot, limits: PolicyHostLimits = {}): Promise<RepositoryPolicyResult> {
  const maxMinutes = limits.maxReviewMinutes ?? 20;
  const minInterval = limits.minReconcileIntervalSeconds ?? 300;
  const maxInterval = limits.maxReconcileIntervalSeconds ?? minInterval;
  if (!Number.isSafeInteger(maxMinutes) || maxMinutes < 1 || maxMinutes > 20
    || !Number.isSafeInteger(minInterval) || minInterval < 300 || minInterval > 86400
    || !Number.isSafeInteger(maxInterval) || maxInterval < minInterval || maxInterval > 86400) throw new Error("Invalid host policy limits.");
  const source: RepositoryPolicyResult["source"] = {ref: "base", sha: sha.test(snapshot.base) ? snapshot.base : null, path: ".perry.yml"};
  const proposedChange = snapshot.changes.some(change => change.path === source.path || (!change.copied && change.previousPath === source.path));
  const defaults = (): RepositoryPolicy => ({version: 1,
    review: {profile: null, planningPaths: null, maxMinutes}, sync: {reconcileIntervalSeconds: minInterval, localCommitHints: false},
    execution: {profile: null, checks: [], experiments: [], networkPolicy: "none"}});
  const result = (state: RepositoryPolicyResult["state"], policy: RepositoryPolicy | null, limitations: string[] = []): RepositoryPolicyResult =>
    ({state, source, proposedChange, policy, limitations});
  if (!source.sha) return result("invalid", null, ["Repository policy requires a pinned approved base commit."]);
  let blob;
  try {blob = await snapshot.read("base", source.path);}
  catch {return result("invalid", null, ["The approved repository policy could not be read."]);}
  if (blob.kind === "missing") return result("default", defaults());
  if (blob.kind !== "text") return result("invalid", null, ["The approved repository policy is unavailable as regular text."]);
  if (Buffer.byteLength(blob.text) > 16 * 1024) return result("invalid", null, ["The approved repository policy exceeds the 16 KiB limit."]);
  try {
    const documents = parseAllDocuments(blob.text, {version: "1.2", schema: "core", strict: true, uniqueKeys: true,
      stringKeys: true, prettyErrors: false, logLevel: "silent"});
    if (documents.length !== 1) invalid();
    const doc = documents[0]!;
    if (doc.errors.length || doc.warnings.length || doc.directives?.yaml.version !== "1.2") invalid();
    let nodes = 0;
    visit(doc, (_key, node, path) => {
      if (++nodes > 512 || path.length > 8 || isAlias(node) || (isNode(node) && "anchor" in node && node.anchor)) invalid();
    });
    const root = map(doc.toJS({maxAliasCount: 0}), ["version", "review", "sync", "execution"]);
    if (root.version !== 1) invalid();
    const review = root.review === undefined ? {} : map(root.review, ["profile", "planning_paths", "max_minutes"]);
    const sync = root.sync === undefined ? {} : map(root.sync, ["reconcile_interval_seconds", "local_commit_hints"]);
    const execution = root.execution === undefined ? {} : map(root.execution, ["profile", "checks", "experiments", "network_policy"]);
    const policy = defaults();
    policy.review.profile = selector(review.profile);
    policy.review.maxMinutes = integer(review.max_minutes, maxMinutes, 1, maxMinutes);
    if (review.planning_paths !== undefined) {
      const paths = review.planning_paths;
      if (!Array.isArray(paths) || !paths.length || paths.length > 16 || new Set(paths).size !== paths.length
        || paths.some(path => typeof path !== "string" || !safePlanningPath(path, true))) invalid();
      policy.review.planningPaths = paths as string[];
    }
    policy.sync.reconcileIntervalSeconds = integer(sync.reconcile_interval_seconds, minInterval, minInterval, maxInterval);
    if (sync.local_commit_hints !== undefined && typeof sync.local_commit_hints !== "boolean") invalid();
    policy.sync.localCommitHints = sync.local_commit_hints === true;
    policy.execution.profile = selector(execution.profile);
    policy.execution.checks = selectors(execution.checks);
    policy.execution.experiments = selectors(execution.experiments);
    if (execution.network_policy !== undefined && execution.network_policy !== "none" && execution.network_policy !== "private-fixture-only") invalid();
    policy.execution.networkPolicy = execution.network_policy === "private-fixture-only" ? "private-fixture-only" : "none";
    const limitations: string[] = [];
    if (policy.review.profile && policy.review.profile !== "typescript-web") limitations.push("The approved policy requests an unavailable review profile.");
    if (policy.execution.profile && !["perry-node-web-v1", "node-single-module-v1", "node-source-set-v1"].includes(policy.execution.profile)) limitations.push("The approved policy requests an unavailable execution profile.");
    if (policy.execution.checks.some(check => !["typecheck", "unit"].includes(check))) limitations.push("The approved policy requests an unavailable check selector.");
    if (policy.execution.experiments.some(experiment => !["api", "browser"].includes(experiment))) limitations.push("The approved policy requests an unavailable experiment selector.");
    return result("approved", policy, limitations);
  } catch {return result("invalid", null, ["The approved repository policy is invalid or exceeds the installed policy limits."]);}
}

export function isPlanningPath(path: string, policy: RepositoryPolicy): boolean {
  if (!safePlanningPath(path, false)) return false;
  const patterns = policy.review.planningPaths;
  if (patterns === null) return legacyPlan.test(path);
  return patterns.length <= 16 && patterns.every(pattern => safePlanningPath(pattern, true))
    && patterns.some(pattern => posix.matchesGlob(path, pattern));
}

// Requests never become commands or grant capabilities. Only the existing
// host-selected, networkless Node check can satisfy the unit selector.
export function policyNotices(result: RepositoryPolicyResult, hasHostTest = false,
  hostProfile: "node-single-module-v1" | "node-source-set-v1" = "node-single-module-v1"): {notes: string[]; materialGap: boolean} {
  const notes = [...result.limitations];
  let materialGap = result.state === "invalid" || result.limitations.length > 0;
  const gap = (note: string) => {notes.push(note); materialGap = true;};
  if (result.state !== "default") notes.push("Repository policy: base " + result.source.sha + " .perry.yml (" + result.state + ").");
  if (result.proposedChange) notes.push("Head changes to repository policy are proposed only and do not change this run's approved policy.");
  const policy = result.policy;
  if (policy && result.state === "approved") {
    if (policy.review.profile) gap("The requested review profile is not implemented; the bounded default review is used.");
    if (policy.execution.profile && (policy.execution.profile !== hostProfile || !hasHostTest)) {
      gap("The requested execution profile is unavailable. Repository configuration cannot select host commands.");
    }
    if (policy.execution.checks.some(check => check !== "unit" || !hasHostTest)) gap("Some requested checks are unavailable in the host-selected Node check.");
    if (policy.execution.experiments.length) gap("Requested repository experiments are not implemented.");
    if (policy.execution.networkPolicy !== "none") gap("The requested network policy is unavailable; execution remains networkless.");
    if (policy.sync.localCommitHints || policy.sync.reconcileIntervalSeconds !== 300) gap("Requested repository synchronization settings are not implemented by this runner.");
  }
  return {notes: [...new Set(notes)], materialGap};
}

export function startPolicyDeadline(result: RepositoryPolicyResult, controller: AbortController, startedAt: number): () => void {
  if (result.state !== "approved" || !result.policy) return () => {};
  const remaining = result.policy.review.maxMinutes * 60_000 - (Date.now() - startedAt);
  const cancel = () => controller.abort(new Error("The approved repository deadline was reached."));
  if (remaining <= 0) {cancel(); return () => {};}
  const timer = setTimeout(cancel, remaining);
  return () => clearTimeout(timer);
}
