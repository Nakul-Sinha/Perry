import { parseArgs } from "node:util";
import type { ReportInput, Snapshot } from "./contracts.ts";
import { inspect } from "./inspect.ts";
import { inspectModules } from "./module-syntax.ts";
import { inspectImports } from "./module-imports.ts";
import { renderReport } from "./report.ts";
import { openSnapshot } from "./snapshot.ts";
import { testEvidence } from "./test-evidence.ts";
import { collectContext } from "./model-context.ts";
import { investigate, selectModel } from "./model-review.ts";
import { answerQuestion } from "./answer.ts";
import { runPairCommand } from "./pair-cli.ts";
import { runRemote } from "./remote-runner.ts";
import { NativeClaudeUnavailable } from "./native-claude.ts";

const usage = [
  "Usage: pnpm review:local --repo <checkout-root> --base <full-commit-id> --head <full-commit-id>",
  "       pnpm ask:local --repo <checkout-root> --base <full-commit-id> --head <full-commit-id> --question <text>",
  "       pnpm runner:pair --server <origin> --code-file <file> --identity <new-file>",
  "       pnpm runner:status --identity <file>",
  "       pnpm runner:serve --identity <file> --cache <private-directory>",
  "Add --test <path.test.mjs> to run a self-contained test in rootless Podman.",
  "Add --module <path.mjs> with --test to include one committed dependency.",
  "Choose one model route: --anthropic-model <id>, --openai-model <id>, --opencode-chat-model <id> or --claude-cli-model <id>.",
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
  const stopped = new AbortController();
  try {
    if (args[0] !== "review" && args[0] !== "ask") throw new Error();
    options = parseArgs({
      args: args.slice(1), allowPositionals: false,
      options: {
        repo: { type: "string" }, base: { type: "string" }, head: { type: "string" },
        test: { type: "string" }, module: {type: "string"}, "anthropic-model": { type: "string" },
        "openai-model": {type: "string"}, "opencode-chat-model": {type: "string"},
        "claude-cli-model": {type: "string"},
        json: { type: "boolean" }, question: { type: "string" },
      },
    }).values;
    if (!options.repo || !options.base || !options.head) throw new Error();
    if (args[0] === "ask" && !options.question) throw new Error();
    if ((options.module && !options.test) || (args[0] === "ask" && options.test)) throw new Error();
    selection = selectModel(options, stopped.signal);
  } catch {
    console.error(usage);
    return 2;
  }

  let snapshot: Snapshot | null = null;
  let input: ReportInput;
  const shutdown = () => stopped.abort();
  if (selection?.preflight) {
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  }
  try {
    await selection?.preflight?.();
    stopped.signal.throwIfAborted();
    snapshot = await openSnapshot(options.repo, options.base, options.head);
    if (args[0] === "ask") {
      const answer = await answerQuestion(snapshot, options.question!, selection?.model, selection?.connect);
      stopped.signal.throwIfAborted();
      console.log(options.json ? JSON.stringify({answer}) : answer);
      return 0;
    }
    const modulePaths = snapshot.changes.filter(change => change.path.endsWith(".mjs"));
    const otherPaths = snapshot.changes.filter(change => !change.path.endsWith(".mjs"));
    const manifest = await inspect({ ...snapshot, changes: otherPaths });
    const moduleSnapshot = { ...snapshot, changes: modulePaths };
    const modules = await inspectModules(moduleSnapshot);
    const imports = await inspectImports(snapshot);
    const coverage = [...manifest.coverage, ...modules.coverage];
    const checked = coverage.some(entry => entry.disposition === "checked");
    const findings = [...manifest.findings, ...modules.findings, ...imports.findings];
    const limitations = ["Local preview. Full application behavior, repository plans and live GitHub checks were not reviewed."];
    limitations.push(...manifest.limitations, ...modules.limitations, ...imports.limitations);
    if (!coverage.length) limitations.push("The merge base and head have identical tracked trees.");
    let assessment: ReportInput["assessment"] = "unassessed";
    if (!coverage.length) assessment = "completed";
    else if (checked || findings.length) assessment = "partial";
    const checksRun = options.test ? await testEvidence(snapshot, options.test, undefined, options.module) : undefined;
    if (selection) {
      const context = await collectContext(snapshot);
      const reviewed = await investigate(context.files, selection.connect(selection.model), checksRun, imports.findings, context.addedProof);
      stopped.signal.throwIfAborted();
      limitations[0] = "Local preview with bounded source and no live GitHub prerequisites.";
      limitations.push("Requested " + selection.label + " model: " + selection.model + ".", ...context.limitations,
        ...reviewed.limitations, ...(selection.metadata?.() ?? []));
      for (const finding of reviewed.findings) {
        const confirmed = imports.findings.find(issue => issue.id === finding.id);
        if (confirmed) {
          confirmed.verifiedProvider = finding.evidence;
          continue;
        }
        if (!findings.some(other => other.evidence.path === finding.evidence.path
          && other.evidence.line === finding.evidence.line && other.title === finding.title)) {
          findings.push(finding);
        }
      }
      if (reviewed.assessed) {
        const seen = new Set(context.files.filter(file => file.ref === "head" && file.changed).map(file => file.path));
        for (const entry of coverage) {
          if (entry.disposition === "incomplete" && seen.has(entry.path)) {
            entry.disposition = "checked";
            entry.reason = "Included in the bounded model investigation.";
          }
        }
        if (seen.size) assessment = "partial";
      }
    }
    input = {
      snapshot, readiness: localReadiness,
      assessment,
      inspection: { coverage, findings, changes: [...manifest.changes, ...modules.changes], limitations },
    };
    if (checksRun) input.checksRun = checksRun;
  } catch (error) {
    if (args[0] === "ask") {
      const answer = "## Perry answer\n\n" + (stopped.signal.aborted ? "The native Claude request was cancelled."
        : error instanceof NativeClaudeUnavailable ? error.message : "The authorized source snapshot was unavailable.");
      console.log(options.json ? JSON.stringify({answer}) : answer);
      return 1;
    }
    // Diagnostics expose only source acquisition or sanitized native failures.
    const reason = stopped.signal.aborted ? "The native Claude review was cancelled."
      : error instanceof NativeClaudeUnavailable || (!snapshot && error instanceof Error) ? error.message : "Local inspection could not finish.";
    input = {
      snapshot, readiness: localReadiness, assessment: "failed",
      inspection: { changes: [], findings: [], coverage: [], limitations: [reason] },
    };
  } finally {
    if (selection?.preflight) {
      process.removeListener("SIGINT", shutdown);
      process.removeListener("SIGTERM", shutdown);
    }
  }
  const report = renderReport(input);
  console.log(options.json ? JSON.stringify(report) : report.summary + "\n\n---\n\n" + report.findings);
  return input.assessment === "failed" ? 1 : 0;
}

process.exitCode = await run(process.argv.slice(2));
