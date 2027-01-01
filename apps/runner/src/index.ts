import { parseArgs } from "node:util";
import { AssessmentError, COMMENT_BUDGET_BYTES, renderAssessment, snapshotSchema, type CheckEvidence, type CodeAssessment } from "@perry/review";
import type { ReportInput, Snapshot } from "./contracts.ts";
import { inspect } from "./inspect.ts";
import { inspectModules } from "./module-syntax.ts";
import { inspectImports } from "./module-imports.ts";
import { inspectCommonjsDeletions } from "./commonjs-deletion.ts";
import { summarizeSourceChanges } from "./source-summary.ts";
import { inspectTypeScriptSyntax } from "./typescript-syntax-inspect.ts";

import { createAssessment } from "./assessment.ts";
import { openSnapshot } from "./snapshot.ts";
import { collectTestEvidence } from "./test-evidence.ts";
import { collectSourceSetEvidence } from "./source-set-evidence.ts";
import { validateSourceSet } from "./source-set.ts";
import { collectContext } from "./model-context.ts";
import { collectChangedPeers } from "./changed-peers.ts";
import { investigate, selectModel } from "./model-review.ts";
import { answerQuestion } from "./answer.ts";
import { runPairCommand } from "./pair-cli.ts";
import { runRemote } from "./remote-runner.ts";
import { NativeClaudeUnavailable } from "./native-claude.ts";
import { policyNotices, readRepositoryPolicy, startPolicyDeadline } from "./repository-policy.ts";
import { ProviderUsage } from "./provider-usage.ts";
import { privateReviewPath } from "./summary-privacy.ts";
import {mergeCorroboration, mergeFinding} from "./finding-merge.ts";

// Keep all original facts while giving a bounded number of verified details
// room in the six visible summary bullets.
function orderChanges(manifest:string[], modules:string[], technical:string[], packageDetail?:string):string[] {
  const remaining=[...manifest,...modules,...technical], selected:string[]=[];
  for (const fact of technical.slice(0,2)) {
    const index=remaining.indexOf(fact);
    if (index >= 0) selected.push(...remaining.splice(index,1));
  }
  if (packageDetail) {
    const index=remaining.indexOf(packageDetail);
    if (index >= 0) selected.push(...remaining.splice(index,1));
    else selected.push(packageDetail+" This package is included in the additional file count.");
  }
  if (selected.length) {
    const count=manifest.find(fact=>/^Changed [1-9]\d* additional files\.$/.test(fact));
    if (count) {
      const index=remaining.indexOf(count);
      if (index >= 0) selected.push(...remaining.splice(index,1));
    }
  }
  return [...selected,...remaining];
}

const usage = [
  "Usage: pnpm review:local --repo <checkout-root> --base <full-commit-id> --head <full-commit-id>",
  "       pnpm ask:local --repo <checkout-root> --base <full-commit-id> --head <full-commit-id> --question <text>",
  "       pnpm runner:pair --server <origin> --code-file <file> --identity <new-file>",
  "       pnpm runner:status --identity <file>",
  "       pnpm runner:serve --identity <file> --cache <private-directory>",
  "Add --test <path.test.mjs> to run a self-contained test in rootless Podman.",
  "Add --module <path.mjs> with --test to include one committed dependency.",
  "Use repeated --source <path.mjs> with --test for a bounded committed source set; do not combine it with --module.",
  "Choose one model route: --anthropic-model <id>, --openai-model <id>, --opencode-chat-model <id> or --claude-cli-model <id>.",
  "Add --usage with ask --json to include observed model token usage.",
].join("\n");

// A local Git object proves which bytes were inspected. It cannot establish
// that these are the latest commits on GitHub or that branch rules passed.
const localReadiness: ReportInput["readiness"] = {
  freshness: "unknown", mergeability: "unknown", checks: "unknown",
  prerequisites: "unknown", unresolvedMaterialRisk: false,
};

async function run(args: string[]) {
  if (!args.length || (args.length === 1 && ["--help", "-h"].includes(args[0]!))) {
    console.log(usage);
    return 0;
  }
  if (args[0] === "pair" || args[0] === "pair-status" || args[0] === "serve") {
    try {
      if (args[0] === "serve") await runRemote(args);
      else await runPairCommand(args);
      return 0;
    }
    catch (error) {
      console.error(error instanceof Error ? error.message : "Runner enrollment request failed.");
      return 1;
    }
  }
  let options;
  let selection;
  const providerUsage = new ProviderUsage();
  const stopped = new AbortController();
  const startedAt = Date.now();
  let clearDeadline = () => {};
  try {
    if (args[0] !== "review" && args[0] !== "ask") throw new Error();
    options = parseArgs({
      args: args.slice(1), allowPositionals: false,
      options: {
        repo: { type: "string" }, base: { type: "string" }, head: { type: "string" },
        test: { type: "string" }, module: {type: "string"}, source: {type: "string", multiple: true}, "anthropic-model": { type: "string" },
        "openai-model": {type: "string"}, "opencode-chat-model": {type: "string"},
        "claude-cli-model": {type: "string"},
        json: { type: "boolean" }, usage: {type: "boolean"}, question: { type: "string" }, "issue-context": {type:"boolean"},
      },
    }).values;
    if (!options.repo || !options.base || !options.head) throw new Error();
    if (args[0] === "ask" && !options.question) throw new Error();
    if (options.usage && (args[0] !== "ask" || !options.json)) throw new Error();
    if (args[0] !== "ask" && options["issue-context"]) throw new Error();
    if ((options.module && !options.test) || (args[0] === "ask" && options.test)) throw new Error();
    if (options.source && (!options.test || options.module || !validateSourceSet({testPath: options.test,
      files: [options.test, ...options.source].map(path => ({path, source: ""}))}).ok)) throw new Error();
    selection = selectModel(options, stopped.signal, args[0] === "review" || options.usage ? providerUsage : undefined);
  } catch {
    console.error(usage);
    return 2;
  }

  let snapshot: Snapshot | null = null;
  const questionResult = (answer: string) => {
    if (!options.usage) return {answer};
    const observed = providerUsage.snapshot();
    return {answer, usageVersion: 1, actualModel: observed.actualModel, usage: observed.usage ?? {status: "unavailable"}};
  };
  let input: ReportInput;
  let checks: CheckEvidence[] = [];
  const shutdown = () => stopped.abort();
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  try {
    stopped.signal.throwIfAborted();
    const acquired = await openSnapshot(options.repo, options.base, options.head, stopped.signal);
    if (args[0] === "review") {
      const withheld = acquired.changes.filter(change => privateReviewPath(change.path)
        || (change.previousPath !== undefined && privateReviewPath(change.previousPath))).length;
      if (withheld) throw new Error("The review withheld " + withheld + " changed path " + (withheld === 1 ? "entry" : "entries")
        + " under the privacy filter. No source assessment was published.");
    }
    if (args[0] === "review" && (!snapshotSchema.safeParse({base: acquired.base, head: acquired.head, merge_base: acquired.merge_base, changes: acquired.changes}).success
      || new Set(acquired.changes.map(change => change.path)).size !== acquired.changes.length)) {
      throw new AssessmentError("Source acquisition exceeded the supported assessment inventory limits.");
    }
    snapshot = acquired;
    const policy = await readRepositoryPolicy(snapshot, {maxReconcileIntervalSeconds: 86400});
    const policyStatus = policyNotices(policy, !!options.test, options.source ? "node-source-set-v1" : "node-single-module-v1");
    let policyGap = policyStatus.materialGap;
    clearDeadline = startPolicyDeadline(policy, stopped, startedAt);
    stopped.signal.throwIfAborted();
    if (args[0] !== "ask" && policy.state !== "invalid") await selection?.preflight?.();
    stopped.signal.throwIfAborted();
    if (args[0] === "ask") {
      let answer = policy.policy ? await answerQuestion(snapshot, options.question!, selection?.model, selection?.connect, policy.policy, stopped.signal,
        options["issue-context"] === true ? "issue" : "comparison")
        : "## Perry answer\n\nThe approved repository policy is unavailable. No source or model answer was attempted.";
      if (policyStatus.notes.length) answer += "\n\n" + policyStatus.notes.join("\n\n");
      stopped.signal.throwIfAborted();
      console.log(options.json ? JSON.stringify(questionResult(answer)) : answer);
      return 0;
    }
    const modulePaths = snapshot.changes.filter(change => change.path.endsWith(".mjs"));
    const otherPaths = snapshot.changes.filter(change => !change.path.endsWith(".mjs"));
    const manifest = await inspect({ ...snapshot, changes: otherPaths });
    stopped.signal.throwIfAborted();
    const moduleSnapshot = { ...snapshot, changes: modulePaths };
    const modules = await inspectModules(moduleSnapshot);
    stopped.signal.throwIfAborted();
    const imports = await inspectImports(snapshot);
    stopped.signal.throwIfAborted();
    const commonjs = await inspectCommonjsDeletions(snapshot, stopped.signal);
    stopped.signal.throwIfAborted();
    const technical = await summarizeSourceChanges(snapshot, stopped.signal);
    stopped.signal.throwIfAborted();
    const coverage = [...manifest.coverage, ...modules.coverage];
    const checked = coverage.some(entry => entry.disposition === "checked");
    const findings = [...manifest.findings, ...modules.findings, ...imports.findings, ...commonjs.findings];
    const limitations = ["Local preview. Full application behavior, repository plans and live GitHub checks were not reviewed."];
    limitations.push(...manifest.limitations, ...modules.limitations, ...imports.limitations, ...commonjs.limitations, ...technical.limitations);
    limitations.push(...policyStatus.notes);
    const syntax = await inspectTypeScriptSyntax(snapshot, stopped.signal);
    stopped.signal.throwIfAborted();
    limitations.push(...syntax.limitations);
    for (const item of syntax.coverage) {
      const entry = coverage.find(record => record.path === item.path && record.disposition === "incomplete"
        && record.reason === "Outside the package manifest checks.");
      if (entry) entry.reason = item.reason;
    }
    if (policy.policy?.review.planningPaths && !selection) {
      policyGap = true;
      limitations.push("The approved custom planning context was not assessed by this source-only review.");
    }
    if (!coverage.length) limitations.push("The merge base and head have identical tracked trees.");
    let assessment: ReportInput["assessment"] = "unassessed";
    if (!coverage.length) assessment = "completed";
    else if (checked || findings.length) assessment = "partial";
    const runtime = options.test && policy.state !== "invalid" ? options.source
      ? await collectSourceSetEvidence(snapshot, options.test, options.source, undefined, stopped.signal)
      : await collectTestEvidence(snapshot, options.test, undefined, options.module, stopped.signal) : undefined;
    stopped.signal.throwIfAborted();
    const checksRun = runtime?.notes;
    checks = runtime?.checks ?? [];
    if (runtime && !checks.length) limitations.push(...runtime.notes);
    if (selection && policy.policy) {
      const notes = new Set<string>();
      const corroborations: typeof findings = [];
      limitations[0] = "Local preview with bounded source and no live GitHub prerequisites.";
      const call = selection.connect(selection.model);
      for (let offset = 0; offset < 12; offset += 6) {
        const context = await collectContext(snapshot, policy.policy, stopped.signal, offset);
        policyGap ||= context.materialGap;
        const selectedPaths = new Set(context.files.filter(file => file.changed).map(file => file.path));
        const needsPeers = context.materialGap || snapshot.changes.some(change => !selectedPaths.has(change.path));
        const peers = needsPeers ? await collectChangedPeers(snapshot, context.files, stopped.signal, policy.policy) : undefined;
        if (peers && !peers.proof) {
          policyGap = true;
          for (const note of [...context.limitations, ...peers.limitations]) notes.add(note);
          if (!context.hasMoreChanged) break;
          if (offset === 6) notes.add("Some changed paths exceeded the two-batch model review limit.");
          continue;
        }
        const reviewed = await investigate(context.files, call, checksRun, imports.findings, context.addedProof, context.history, context.renamedProof,
          peers?.proof ? {snapshot, proof:peers.proof} : undefined);
        stopped.signal.throwIfAborted();
        for (const note of [...context.limitations, ...reviewed.limitations]) notes.add(note);
        const modelFindings = reviewed.findings;
        for (const finding of modelFindings) {
          const confirmed = imports.findings.find(issue => issue.id === finding.id);
          if (confirmed) {
            if (mergeCorroboration(confirmed, corroborations, finding) === "collapsed") {
              policyGap = true;
              notes.add("Multiple verified claims were grouped under one finding; distinct issues may be omitted.");
            }
            continue;
          }
          if (mergeFinding(findings, finding) === "collapsed") {
            policyGap = true;
            notes.add("Multiple verified claims were grouped under one finding; distinct issues may be omitted.");
          }
        }
        if (reviewed.coveredPaths.length || modelFindings.length) {
          const changes = snapshot.changes;
          const seen = new Set(reviewed.coveredPaths.filter(path => {
            const matching = changes.filter(change => change.path === path);
            const change = matching[0];
            return !context.materialGap && matching.length === 1 && !change?.copied
              && (change?.status === "added" || (change?.status === "modified" && !change.previousPath));
          }));
          for (const entry of coverage) {
            if (entry.disposition === "incomplete" && entry.reason === "Outside the package manifest checks." && seen.has(entry.path)) {
              entry.disposition = "checked";
              entry.reason = "Included in the bounded model investigation.";
            }
          }
          if (seen.size || modelFindings.length) assessment = "partial";
        }
        if (!context.hasMoreChanged) break;
        if (offset === 6) notes.add("Some changed paths exceeded the two-batch model review limit.");
      }
      limitations.push("Requested " + selection.label + " model: " + selection.model + ".", ...notes, ...(selection.metadata?.() ?? []));
    }
    input = {
      snapshot, readiness: {...localReadiness, unresolvedMaterialRisk: policyGap || (!!runtime && !checks.length)},
      assessment: policyGap && assessment === "completed" ? "partial" : assessment,
      inspection: { coverage, findings, changes: orderChanges(manifest.changes, modules.changes, technical.changes, manifest.packageDetail), limitations },
    };
    if (checksRun) input.checksRun = checksRun;
  } catch (error) {
    if (args[0] === "ask") {
      const answer = "## Perry answer\n\n" + (stopped.signal.aborted ? "The request was cancelled or reached its approved deadline."
        : error instanceof NativeClaudeUnavailable ? error.message : "The authorized source snapshot was unavailable.");
      console.log(options.json ? JSON.stringify(questionResult(answer)) : answer);
      return 1;
    }
    // Diagnostics expose only source acquisition or sanitized native failures.
    const reason = stopped.signal.aborted ? "The review was cancelled or reached its approved deadline."
      : error instanceof NativeClaudeUnavailable || (!snapshot && error instanceof Error) ? error.message : "Local inspection could not finish.";
    input = {
      snapshot, readiness: localReadiness, assessment: stopped.signal.aborted ? "canceled" : "failed",
      inspection: { changes: [], findings: [], coverage: [], limitations: [reason] },
    };
  } finally {
    if (args[0] === "ask") {
      clearDeadline();
      process.removeListener("SIGINT", shutdown);
      process.removeListener("SIGTERM", shutdown);
    }
  }
  const backend = options["anthropic-model"] !== undefined ? "anthropic" : options["openai-model"] !== undefined ? "openai"
    : options["opencode-chat-model"] !== undefined ? "opencode-chat" : options["claude-cli-model"] !== undefined ? "claude-cli" : "static";
  const connection = {backend, requestedModel: selection?.model ?? null} as const;
  const observedUsage = providerUsage.snapshot();
  let assessment: CodeAssessment;
  try { assessment = await createAssessment(snapshot, input, {checks, connection, observedUsage}); }
  catch {
    input = {snapshot, readiness: localReadiness, assessment: "failed", inspection: {changes: [], findings: [], coverage: [],
      limitations: ["Source evidence could not be assembled into the supported assessment contract. No current bug assessment is available."]}};
    assessment = await createAssessment(snapshot, input, {connection, observedUsage});
  }
  if (stopped.signal.aborted && assessment.status !== "canceled") {
    input = {snapshot, readiness: localReadiness, assessment: "canceled", inspection: {changes: [], findings: [], coverage: [],
      limitations: ["The review was cancelled or reached its approved deadline."]}};
    assessment = await createAssessment(snapshot, input, {connection, observedUsage});
  }
  clearDeadline();
  process.removeListener("SIGINT", shutdown);
  process.removeListener("SIGTERM", shutdown);
  const report = renderAssessment(assessment, input.readiness);
  const oversized = Buffer.byteLength(report.summary) > COMMENT_BUDGET_BYTES || Buffer.byteLength(report.findings) > COMMENT_BUDGET_BYTES;
  const display = oversized ? {
    summary: "## Perry review\n\n**HOLD | 0/10 merge readiness (provisional)**\n\nThe rendered review exceeds the comment budget. Publication is incomplete. The complete structured assessment is retained in the JSON assessment field.",
    findings: "## Bugs and suggested fixes\n\nThe full finding list exceeds the comment budget. Inspect assessment.findings in this JSON result for all accepted findings and suggested fixes.",
    score: 0, recommendation: "HOLD" as const,
  } : report;
  console.log(options.json ? JSON.stringify({...display, assessment}) : report.summary + "\n\n---\n\n" + report.findings);
  return assessment.status === "failed" || assessment.status === "canceled" ? 1 : 0;
}

process.exitCode = await run(process.argv.slice(2));
