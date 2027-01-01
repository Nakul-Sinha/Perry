import { execFile, type ExecFileException } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { MentionRequest } from "./intake.ts";
import type { Bodies, Refs } from "./worker.ts";
import { parseAssessment } from "@perry/review";
import { renderReview, RESULT_BYTES } from "./review-result.ts";

// Both workspace packages are distributed together. Use the matching source
// or built entry point, always outside the repository being reviewed.
const runner = fileURLToPath(new URL(import.meta.url.endsWith(".ts")
  ? "../../runner/src/index.ts" : "../../runner/dist/index.js", import.meta.url));

const providers = {
  anthropic: {setting: "PERRY_ANTHROPIC_MODEL", flag: "--anthropic-model", key: "ANTHROPIC_API_KEY"},
  openai: {setting: "PERRY_OPENAI_MODEL", flag: "--openai-model", key: "OPENAI_API_KEY"},
  "opencode-chat": {setting: "PERRY_OPENCODE_CHAT_MODEL", flag: "--opencode-chat-model", key: "OPENCODE_API_KEY"},
  "claude-cli": {setting: "PERRY_CLAUDE_CLI_MODEL", flag: "--claude-cli-model", key: undefined},
} as const;

const disposalWarning = "Perry could not confirm sandbox container disposal. Stop sandbox work and reconcile the local Podman state.";
const cancellationWarning = "Perry could not confirm sandbox cleanup after runner cancellation. Stop sandbox work and reconcile the local Podman state.";
const terminationWarning = "Perry could not confirm sandbox cleanup after runner termination. Stop sandbox work and reconcile the local Podman state.";

// Abortable execFile reports its error before the child has finished its
// cancellation cleanup. Keep the pipe open and wait for close when a sandbox
// was selected. This is not a cross-process or durable cleanup fence.
function runCheckedChild(args:string[], env:NodeJS.ProcessEnv, signal:AbortSignal, execute:typeof execFile):Promise<string> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    let child:ReturnType<typeof execFile> | undefined;
    let closed = false, settled = false, stopped:"cancelled" | "deadline" | undefined, warned = false;
    let deadline:ReturnType<typeof setTimeout> | undefined, grace:ReturnType<typeof setTimeout> | undefined, hardWait:ReturnType<typeof setTimeout> | undefined;
    let response:{error:ExecFileException | null; stdout:string; stderr:string} | undefined;
    const warn = (message:string) => {if (!warned) {warned = true; console.error(message);}};
    const finish = () => {
      if (settled || !response || (!closed && child?.pid !== undefined)) return;
      settled = true;
      if (deadline) clearTimeout(deadline);
      if (grace) clearTimeout(grace);
      if (hardWait) clearTimeout(hardWait);
      signal.removeEventListener("abort", abort);
      if (response.stderr.split(/\r?\n/).includes(disposalWarning)) warn(disposalWarning);
      if (stopped === "deadline" || response.error && child?.pid !== undefined && response.error.code !== 1) warn(terminationWarning);
      if (stopped === "cancelled" || signal.aborted) {
        if (response.error?.signal) warn(cancellationWarning);
        reject(signal.reason);
      } else if (stopped === "deadline") {
        reject(new Error("Local runner unavailable."));
      } else if (response.error && response.error.code !== 1) reject(new Error("Local runner unavailable."));
      else resolve(response.stdout);
    };
    const stop = (reason:"cancelled" | "deadline") => {
      if (settled || stopped) return;
      stopped = reason;
      if (reason === "deadline") warn(terminationWarning);
      try {
        if (child?.killed) warn(reason === "deadline" ? terminationWarning : cancellationWarning);
        else child?.kill("SIGTERM");
      } catch { /* The bounded wait still applies. */ }
      grace = setTimeout(() => {
        warn(reason === "deadline" ? terminationWarning : cancellationWarning);
        try {child?.kill("SIGKILL");} catch { /* Disposal remains unconfirmed. */ }
        hardWait = setTimeout(() => {
          if (settled) return;
          settled = true;
          if (deadline) clearTimeout(deadline);
          signal.removeEventListener("abort", abort);
          child?.stdout?.destroy(); child?.stderr?.destroy(); child?.unref();
          reject(stopped === "cancelled" || signal.aborted ? signal.reason : new Error("Local runner unavailable."));
        }, 5000);
      }, 15000);
    };
    const abort = () => stop("cancelled");
    try {
      // execFile's own timeout sends SIGTERM but cannot bound a child that
      // handles or ignores it, so enforce the same deadline independently.
      deadline = setTimeout(() => stop("deadline"), 250_000);
      child = execute(process.execPath, args, {env, maxBuffer:RESULT_BYTES, windowsHide:true},
        (error, stdout, stderr) => {response = {error, stdout, stderr:stderr ?? ""}; finish();});
      child?.once("close", () => {closed = true; finish();});
      if (!settled) {
        signal.addEventListener("abort", abort, {once:true});
        if (signal.aborted) abort();
        finish();
      }
    } catch {if (deadline) clearTimeout(deadline); signal.removeEventListener("abort", abort); reject(new Error("Local runner unavailable."));}
  });
}

export interface ApprovedModel {provider: keyof typeof providers; model: string}

export function approvedModel(env: NodeJS.ProcessEnv): ApprovedModel | undefined {
  const selected = (Object.keys(providers) as ApprovedModel["provider"][])
    .filter(provider => env[providers[provider].setting] !== undefined);
  if (!selected.length) return;
  if (selected.length !== 1) {
    throw new Error("Configure PERRY_ANTHROPIC_MODEL, PERRY_OPENAI_MODEL, PERRY_OPENCODE_CHAT_MODEL or PERRY_CLAUDE_CLI_MODEL with exactly one model.");
  }
  const provider = selected[0]!;
  const model = env[providers[provider].setting]!;
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(model) || model.trim() !== model) {
    throw new Error("Configure " + providers[provider].setting + " with an explicit model ID.");
  }
  return {provider, model};
}

export interface ApprovedCheck {testPath: string; modulePath?: string; sourcePaths?: string[]}

export function approvedCheck(testPath?: string, modulePath?: string, sourcePaths?: readonly string[]): ApprovedCheck | undefined {
  if (testPath === undefined && modulePath === undefined && sourcePaths === undefined) return;
  const valid = (path: string) => path.length <= 200 && !/[^a-zA-Z0-9_./-]/.test(path)
    && path.split("/").every(part => /^[a-zA-Z0-9_]/.test(part));
  if (sourcePaths !== undefined) {
    const paths = [testPath, ...sourcePaths];
    const reserved = new Set(["node_modules", "generated", "vendor", "dist", "build", "coverage", "cache", "__pycache__"]);
    if (modulePath !== undefined || !testPath?.endsWith(".test.mjs") || !Array.isArray(sourcePaths)
      || !sourcePaths.length || sourcePaths.length > 7 || paths.some(path => typeof path !== "string" || !valid(path)
        || !path.endsWith(".mjs") || /\.(?:min|generated|bundle)\.mjs$/i.test(path)
        || path.split("/").some(part => reserved.has(part.toLowerCase())))
      || new Set(paths).size !== paths.length || paths.some(path => paths.some(other => path !== other && path!.startsWith(other + "/")))) {
      throw new Error("Configure one test and at most seven distinct source paths without PERRY_TEST_MODULE for the source-set check.");
    }
    return {testPath, sourcePaths: [...sourcePaths]};
  }
  if (!testPath?.endsWith(".test.mjs") || !valid(testPath) || (modulePath !== undefined
    && (!valid(modulePath) || !modulePath.endsWith(".mjs") || modulePath === testPath
      || modulePath.startsWith(testPath + "/") || testPath.startsWith(modulePath + "/")))) {
    throw new Error("Configure PERRY_TEST_PATH and optional PERRY_TEST_MODULE with distinct repository-relative ES module paths.");
  }
  return modulePath ? {testPath, modulePath} : {testPath};
}

export async function runLocal(repo: string, r: MentionRequest, refs: Refs, signal: AbortSignal,
  model?: string | ApprovedModel, check?: ApprovedCheck,
  runtime: {env: NodeJS.ProcessEnv; execute: typeof execFile} = {env: process.env, execute: execFile}): Promise<Bodies> {
  const args = [runner, r.kind === "review" ? "review" : "ask", "--json", "--repo", repo, "--base", refs.base, "--head", refs.head];
  const connection = typeof model === "string" ? approvedModel({PERRY_ANTHROPIC_MODEL: model}) : model;
  if (r.kind === "question") {
    args.push("--question=" + r.text);
    if (!r.isPR) args.push("--issue-context");
  }
  const env: NodeJS.ProcessEnv = { PATH: runtime.env.PATH, SystemRoot: runtime.env.SystemRoot };
  const selected = r.kind === "review" && refs.sameRepository === true ? check : undefined;
  if (selected) {
    args.push("--test=" + selected.testPath);
    if (selected.modulePath) args.push("--module=" + selected.modulePath);
    for (const path of selected.sourcePaths ?? []) args.push("--source=" + path);
    // Rootless Podman locates the user's local engine through these directories.
    // The container gets its own empty environment and no host mounts.
    for (const name of ["HOME", "USER", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"]) {
      if (runtime.env[name]) env[name] = runtime.env[name];
    }
  }
  if (connection) {
    const selectedModel = connection;
    const provider = providers[selectedModel.provider];
    args.push(provider.flag, selectedModel.model);
    if (provider.key && runtime.env[provider.key]) env[provider.key] = runtime.env[provider.key];
    if (selectedModel.provider === "claude-cli") {
      for (const name of ["HOME", "USER", "LOGNAME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"]) {
        if (runtime.env[name]) env[name] = runtime.env[name];
      }
    }
  }
  const body = selected ? await runCheckedChild(args, env, signal, runtime.execute) : await new Promise<string>((resolve, reject) => {
    runtime.execute(process.execPath, args, { env, signal, timeout: 150_000, maxBuffer: RESULT_BYTES, windowsHide: true },
      (error, stdout) => {
        if (error && error.code !== 1) reject(new Error("Local runner unavailable."));
        else resolve(stdout);
      });
  });
  signal.throwIfAborted();
  const report = JSON.parse(body);
  if (r.kind === "question" && typeof report?.answer === "string") return { answer: report.answer };
  if (r.kind === "review" && report?.assessment) {
    const assessment = parseAssessment(report.assessment, refs);
    if (assessment.provenance.backend !== (connection?.provider ?? "static")
      || assessment.provenance.requestedModel !== (connection?.model ?? null)) throw new Error("The local result used a different model connection.");
    if (check && !selected) {
      assessment.limitations.push("The configured runtime check was skipped because the PR head could not be verified as belonging to this repository.");
      assessment.unresolvedMaterialRisk = true;
      if (assessment.status === "completed") assessment.status = "partial";
    }
    return renderReview(parseAssessment(assessment, refs));
  }
  throw new Error("Invalid local result.");
}
