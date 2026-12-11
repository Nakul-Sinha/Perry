import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

export const typescriptIndexProfile = "typescript-6.0.3-context-v1" as const;
export const typescriptIndexLimits = {
  files: 64, sourceBytes: 1024 * 1024, fileBytes: 64 * 1024, queries: 32,
  spans: 256, nodes: 150_000, wireBytes: 8 * 1024 * 1024, replyBytes: 256 * 1024, timeoutMs: 5000,
} as const;
const gapNames = [
  "type_libraries_omitted", "invalid_input", "source_budget", "reference_budget", "node_budget",
  "unsupported_syntax", "unsupported_reference", "script_globals_unsupported", "unresolved_module", "unresolved_symbol", "dynamic_import",
  "timeout", "cancelled", "worker_failure", "invalid_worker_reply",
] as const;
export type TypeScriptIndexGap = typeof gapNames[number];
export interface TypeScriptIndexInput {
  schema: 1;
  ref: "head" | "merge_base";
  sha: string;
  files: readonly {path: string; text: string}[];
  queries: readonly {id: string; path: string; offset: number}[];
  aliases?: readonly {pattern: string; targets: readonly string[]}[];
}
export interface TypeScriptIndexSpan { path: string; start: number; end: number }
export interface TypeScriptIndexResult {
  schema: 1;
  profile: typeof typescriptIndexProfile;
  ref: TypeScriptIndexInput["ref"];
  sha: string;
  status: "complete" | "partial" | "unavailable";
  indexedPaths: string[];
  imports: (TypeScriptIndexSpan & {targetPath: string})[];
  relations: (TypeScriptIndexSpan & {queryId: string; kind: "declaration" | "reference" | "alias"})[];
  gaps: TypeScriptIndexGap[];
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function keys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every(key => allowed.includes(key));
}
function relativePath(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 4096
    && !/[\\\x00-\x1f\x7f:]/.test(value) && !value.startsWith("/")
    && value.split("/").every(part => part !== "" && part !== "." && part !== "..");
}
function aliasPath(value: unknown): value is string {
  return relativePath(value) && (value.match(/\*/g)?.length ?? 0) <= 1;
}
function sourceIdentity(value: unknown): value is Record<string, unknown> & Pick<TypeScriptIndexInput, "ref" | "sha"> {
  return record(value) && (value.ref === "head" || value.ref === "merge_base")
    && typeof value.sha === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value.sha);
}

// Accept only source data. No compiler options, host paths or callbacks cross this boundary.
export function validateTypeScriptIndexInput(value: unknown): value is TypeScriptIndexInput {
  if (!record(value) || !keys(value, ["schema", "ref", "sha", "files", "queries", "aliases"])
    || value.schema !== 1 || !sourceIdentity(value)
    || !Array.isArray(value.files) || value.files.length > typescriptIndexLimits.files
    || !Array.isArray(value.queries) || value.queries.length > typescriptIndexLimits.queries) return false;
  const paths = new Map<string, string>();
  let bytes = 0;
  for (const file of value.files) {
    if (!record(file) || !keys(file, ["path", "text"]) || !relativePath(file.path) || !/\.(?:[cm]?[jt]s|[jt]sx)$/.test(file.path)
      || paths.has(file.path) || typeof file.text !== "string") return false;
    const size = Buffer.byteLength(file.text);
    bytes += size;
    if (size > typescriptIndexLimits.fileBytes || bytes > typescriptIndexLimits.sourceBytes) return false;
    paths.set(file.path, file.text);
  }
  const ids = new Set<string>();
  for (const query of value.queries) {
    if (!record(query) || !keys(query, ["id", "path", "offset"]) || typeof query.id !== "string" || !/^[A-Za-z0-9_.:-]{1,128}$/.test(query.id)
      || ids.has(query.id) || typeof query.path !== "string" || !paths.has(query.path)
      || !Number.isSafeInteger(query.offset) || Number(query.offset) < 0
      || Number(query.offset) >= paths.get(query.path)!.length) return false;
    ids.add(query.id);
  }
  if (value.aliases !== undefined) {
    if (!Array.isArray(value.aliases) || value.aliases.length > 32) return false;
    const patterns = new Set<string>();
    for (const alias of value.aliases) {
      if (!record(alias) || !keys(alias, ["pattern", "targets"]) || !aliasPath(alias.pattern) || patterns.has(alias.pattern)
        || !Array.isArray(alias.targets) || alias.targets.length < 1 || alias.targets.length > 8
        || !alias.targets.every(target => aliasPath(target) && (!target.includes("*")
          || (typeof alias.pattern === "string" && alias.pattern.includes("*"))))) return false;
      patterns.add(alias.pattern);
    }
  }
  return true;
}

export function unavailableTypeScriptIndex(input: Pick<TypeScriptIndexInput, "ref" | "sha">, gap: TypeScriptIndexGap): TypeScriptIndexResult {
  return {schema: 1, profile: typescriptIndexProfile, ref: input.ref, sha: input.sha,
    status: "unavailable", indexedPaths: [], imports: [], relations: [], gaps: [gap]};
}

export function validateTypeScriptIndexResult(value: unknown, input: TypeScriptIndexInput): value is TypeScriptIndexResult {
  if (!record(value) || !keys(value, ["schema", "profile", "ref", "sha", "status", "indexedPaths", "imports", "relations", "gaps"])
    || value.schema !== 1 || value.profile !== typescriptIndexProfile
    || value.ref !== input.ref || value.sha !== input.sha
    || (value.status !== "complete" && value.status !== "partial" && value.status !== "unavailable")
    || !Array.isArray(value.indexedPaths) || !Array.isArray(value.imports) || !Array.isArray(value.relations)
    || !Array.isArray(value.gaps) || value.gaps.length > gapNames.length
    || !value.gaps.every(gap => gapNames.includes(gap as TypeScriptIndexGap))
    || new Set(value.gaps).size !== value.gaps.length
    || value.imports.length + value.relations.length > typescriptIndexLimits.spans) return false;
  const files = new Map(input.files.map(file => [file.path, file.text]));
  const queries = new Set(input.queries.map(query => query.id));
  const span = (item: unknown): item is Record<string, unknown> => record(item)
    && typeof item.path === "string" && files.has(item.path) && Number.isSafeInteger(item.start)
    && Number.isSafeInteger(item.end) && Number(item.start) >= 0 && Number(item.end) > Number(item.start)
    && Number(item.end) <= files.get(item.path)!.length;
  if (value.indexedPaths.length > files.size || new Set(value.indexedPaths).size !== value.indexedPaths.length
    || !value.indexedPaths.every(path => typeof path === "string" && files.has(path))) return false;
  const indexed = new Set(value.indexedPaths);
  if (!value.imports.every(item => span(item) && keys(item, ["path", "start", "end", "targetPath"])
    && indexed.has(item.path) && typeof item.targetPath === "string" && indexed.has(item.targetPath))) return false;
  if (!value.relations.every(item => span(item) && keys(item, ["path", "start", "end", "queryId", "kind"])
    && indexed.has(item.path) && typeof item.queryId === "string" && queries.has(item.queryId)
    && (item.kind === "declaration" || item.kind === "reference" || item.kind === "alias"))) return false;
  if (value.status === "unavailable" && (value.indexedPaths.length || value.imports.length || value.relations.length)) return false;
  if (value.status === "unavailable") return value.gaps.length > 0;
  if (!value.gaps.includes("type_libraries_omitted")) return false;
  return value.status === "complete" ? value.indexedPaths.length === files.size && value.gaps.length === 1 : value.gaps.length > 1;
}

/** Complete means requested relations in this source set, never full repository or typechecking coverage. */
export async function indexTypeScript(input: TypeScriptIndexInput, options: {signal?: AbortSignal} = {}): Promise<TypeScriptIndexResult> {
  if (!sourceIdentity(input)) throw new TypeError("Invalid TypeScript index source identity.");
  if (!validateTypeScriptIndexInput(input)) return unavailableTypeScriptIndex(input, "invalid_input");
  const signal = options.signal;
  if (signal?.aborted) return unavailableTypeScriptIndex(input, "cancelled");
  const pinned: TypeScriptIndexInput = {schema: input.schema, ref: input.ref, sha: input.sha,
    files: input.files.map(({path, text}) => ({path, text})),
    queries: input.queries.map(({id, path, offset}) => ({id, path, offset})),
    ...(input.aliases ? {aliases: input.aliases.map(({pattern, targets}) => ({pattern, targets: [...targets]}))} : {})};
  const payload = JSON.stringify(pinned);
  if (Buffer.byteLength(payload) > typescriptIndexLimits.wireBytes) return unavailableTypeScriptIndex(pinned, "source_budget");
  const worker = fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? "./typescript-index-worker.ts" : "./typescript-index-worker.js", import.meta.url));
  const env: NodeJS.ProcessEnv = {NODE_ENV: "production", TZ: "UTC"};
  if (process.platform === "win32" && process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  return new Promise(resolve => {
    const child = spawn(process.execPath, ["--max-old-space-size=128", "--max-semi-space-size=8", worker, "--perry-typescript-index"], {
      cwd: tmpdir(), env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, shell: false,
    });
    const chunks: Buffer[] = [];
    let bytes = 0;
    let failure: TypeScriptIndexGap | undefined;
    let settled = false;
    const stop = (gap: TypeScriptIndexGap) => {
      failure ??= gap;
      child.kill("SIGKILL");
    };
    const cancel = () => stop("cancelled");
    const timer = setTimeout(() => stop("timeout"), typescriptIndexLimits.timeoutMs);
    signal?.addEventListener("abort", cancel, {once: true});
    const finish = (result: TypeScriptIndexResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      resolve(result);
    };
    child.stdout.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > typescriptIndexLimits.replyBytes) stop("invalid_worker_reply");
      else chunks.push(chunk);
    });
    // Never forward compiler diagnostics or a fatal heap dump to the caller's logs.
    child.stderr.on("data", () => {});
    child.stdin.on("error", () => stop("worker_failure"));
    child.on("error", () => finish(unavailableTypeScriptIndex(pinned, "worker_failure")));
    child.on("close", code => {
      if (failure || code !== 0) return finish(unavailableTypeScriptIndex(pinned, failure ?? "worker_failure"));
      try {
        const result: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        finish(validateTypeScriptIndexResult(result, pinned) ? result : unavailableTypeScriptIndex(pinned, "invalid_worker_reply"));
      } catch { finish(unavailableTypeScriptIndex(pinned, "invalid_worker_reply")); }
    });
    child.stdin.end(payload);
    if (signal?.aborted) cancel();
  });
}
