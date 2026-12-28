import {spawn} from "node:child_process";
import {tmpdir} from "node:os";
import {fileURLToPath} from "node:url";

export const typescriptSyntaxProfile = "typescript-6.0.3-syntax-v1" as const;
export const typescriptSyntaxLimits = {
  files:48, fileBytes:64 * 1024, sourceBytes:512 * 1024,
  wireBytes:4 * 1024 * 1024, replyBytes:64 * 1024, stderrBytes:64 * 1024, timeoutMs:5000,
} as const;

export type SyntaxFile = {path:string; ref:"merge_base" | "head"; sha:string; text:string};
export type SyntaxInput = {schema:1; files:SyntaxFile[]};
export type SyntaxDiagnostic = {code:number; start:number; length:number};
export type SyntaxFileResult = {path:string; ref:SyntaxFile["ref"]; sha:string; status:"valid"}
  | {path:string; ref:SyntaxFile["ref"]; sha:string; status:"invalid"; diagnostic:SyntaxDiagnostic};
export type SyntaxUnavailableReason = "invalid_input" | "source_budget" | "cancelled" | "timeout" | "worker_failure" | "invalid_worker_reply";
export type SyntaxResult = {status:"complete"; schema:1; profile:typeof typescriptSyntaxProfile; files:SyntaxFileResult[]}
  | {status:"unavailable"; reason:SyntaxUnavailableReason};

const record = (value:unknown): value is Record<string,unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const keys = (value:Record<string,unknown>, names:readonly string[]) => Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name));
const sha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

function safePath(value:unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 4096 && /\.tsx?$/.test(value) && !/\.d\.ts$/i.test(value)
    && !value.startsWith("/") && !/[\\:\x00-\x1f\x7f\uD800-\uDFFF\p{Cf}\u2028\u2029]/u.test(value)
    && value.split("/").every(part => part !== "" && part !== "." && part !== ".." && part.toLowerCase() !== ".git");
}

export function validateSyntaxRequest(value:unknown): value is SyntaxInput {
  if (!record(value) || !keys(value, ["schema", "files"]) || value.schema !== 1 || !Array.isArray(value.files)
    || !value.files.length || value.files.length > typescriptSyntaxLimits.files) return false;
  const seen = new Set<string>(), refs = new Map<string,string>();
  let bytes = 0, width = 0;
  for (const file of value.files) {
    if (!record(file) || !keys(file, ["path", "ref", "sha", "text"]) || !safePath(file.path)
      || (file.ref !== "head" && file.ref !== "merge_base") || typeof file.sha !== "string" || !sha.test(file.sha)
      || typeof file.text !== "string" || /[\uD800-\uDFFF]/u.test(file.text)) return false;
    const id = file.ref + ":" + file.path, size = Buffer.byteLength(file.text);
    bytes += size;
    if (seen.has(id) || size > typescriptSyntaxLimits.fileBytes || bytes > typescriptSyntaxLimits.sourceBytes
      || (refs.has(file.ref) && refs.get(file.ref) !== file.sha) || (width !== 0 && width !== file.sha.length)) return false;
    width = file.sha.length;
    seen.add(id);
    refs.set(file.ref, file.sha);
  }
  const head = refs.get("head"), base = refs.get("merge_base");
  return !head || !base || (head.length === base.length && head !== base);
}

export function validateSyntaxReply(value:unknown, input:SyntaxInput): value is {schema:1; profile:typeof typescriptSyntaxProfile; files:SyntaxFileResult[]} {
  if (!record(value) || !keys(value, ["schema", "profile", "files"]) || value.schema !== 1 || value.profile !== typescriptSyntaxProfile
    || !Array.isArray(value.files) || value.files.length !== input.files.length) return false;
  return value.files.every((result:unknown, index:number) => {
    const source = input.files[index]!;
    if (!record(result) || result.path !== source.path || result.ref !== source.ref || result.sha !== source.sha) return false;
    if (result.status === "valid") return keys(result, ["path", "ref", "sha", "status"]);
    if (result.status !== "invalid" || !keys(result, ["path", "ref", "sha", "status", "diagnostic"]) || !record(result.diagnostic)
      || !keys(result.diagnostic, ["code", "start", "length"])) return false;
    const {code, start, length} = result.diagnostic;
    return Number.isSafeInteger(code) && Number(code) >= 1 && Number(code) <= 999999
      && Number.isSafeInteger(start) && Number(start) >= 0 && Number(start) <= source.text.length
      && Number.isSafeInteger(length) && Number(length) >= 0 && Number(length) <= source.text.length - Number(start);
  });
}

/** Parses supplied pinned text only. A successful parse is not a project typecheck. */
export async function checkTypeScriptSyntax(input:SyntaxInput, options:{signal?:AbortSignal} = {}): Promise<SyntaxResult> {
  const unavailable = (reason:SyntaxUnavailableReason):SyntaxResult => ({status:"unavailable", reason});
  const signal = options.signal;
  if (signal?.aborted) return unavailable("cancelled");
  if (!validateSyntaxRequest(input)) return unavailable("invalid_input");
  const pinned:SyntaxInput = {schema:1, files:input.files.map(({path, ref, sha, text}) => ({path, ref, sha, text}))};
  const payload = JSON.stringify(pinned);
  if (Buffer.byteLength(payload) > typescriptSyntaxLimits.wireBytes) return unavailable("source_budget");
  const worker = fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? "./typescript-syntax-worker.ts" : "./typescript-syntax-worker.js", import.meta.url));
  const env:NodeJS.ProcessEnv = {NODE_ENV:"production", TZ:"UTC"};
  if (process.platform === "win32" && process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  return new Promise(resolve => {
    let child:ReturnType<typeof spawn>;
    try {
      child = spawn(process.execPath, ["--max-old-space-size=128", "--max-semi-space-size=8", worker, "--perry-typescript-syntax"], {
        cwd:tmpdir(), env, stdio:["pipe", "pipe", "pipe"], windowsHide:true, shell:false,
      });
    } catch {resolve(unavailable(signal?.aborted ? "cancelled" : "worker_failure")); return;}
    const chunks:Buffer[] = [];
    let stdoutBytes = 0, stderrBytes = 0, settled = false;
    let failure:SyntaxUnavailableReason | undefined;
    const stop = (reason:SyntaxUnavailableReason) => {
      failure ??= reason;
      try {child.kill("SIGKILL");} catch { /* Wait for close after a failed kill. */ }
    };
    const cancel = () => stop("cancelled");
    const timer = setTimeout(() => stop("timeout"), typescriptSyntaxLimits.timeoutMs);
    signal?.addEventListener("abort", cancel, {once:true});
    const finish = (result:SyntaxResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      resolve(result);
    };
    child.stdout!.on("data", (chunk:Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > typescriptSyntaxLimits.replyBytes) stop("invalid_worker_reply");
      else chunks.push(chunk);
    });
    child.stderr!.on("data", (chunk:Buffer) => {
      stderrBytes += chunk.length;
      if (stderrBytes > typescriptSyntaxLimits.stderrBytes) stop("worker_failure");
    });
    child.stdin!.on("error", () => stop("worker_failure"));
    child.on("error", () => {
      if (child.pid === undefined) finish(unavailable(signal?.aborted ? "cancelled" : "worker_failure"));
      else stop("worker_failure");
    });
    child.on("close", code => {
      if (signal?.aborted) return finish(unavailable("cancelled"));
      if (failure || code !== 0) return finish(unavailable(failure ?? "worker_failure"));
      try {
        const output:unknown = JSON.parse(new TextDecoder("utf-8", {fatal:true}).decode(Buffer.concat(chunks)));
        finish(validateSyntaxReply(output, pinned) ? {status:"complete", ...output} : unavailable("invalid_worker_reply"));
      } catch {finish(unavailable("invalid_worker_reply"));}
    });
    child.stdin!.end(payload);
    if (signal?.aborted) cancel();
  });
}
