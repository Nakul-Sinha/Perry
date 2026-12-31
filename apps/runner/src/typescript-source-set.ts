import {spawn} from "node:child_process";
import {tmpdir} from "node:os";
import {fileURLToPath} from "node:url";
import {credentialPath} from "./path-privacy.ts";

export type TypeScriptSourceSet = {testPath:string; files:{path:string; source:string}[]};
const reserved = new Set(["node_modules", "generated", "vendor", "dist", "build", "coverage", "cache", "__pycache__"]);
const invalid = {ok:false, detail:"The TypeScript source set is invalid or unsupported."} as const;
export const admissionProfile = "typescript-6.0.3-source-set-v1";

function record(value:unknown, keys:string[]):Record<string,unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return;
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (Reflect.ownKeys(descriptors).length !== keys.length) return;
  const result:Record<string,unknown> = Object.create(null);
  for (const key of keys) {
    const descriptor = descriptors[key];
    if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) return;
    result[key] = descriptor.value;
  }
  return result;
}

export function safeTypeScriptPath(value:unknown):value is string {
  return typeof value === "string" && value.length <= 200 && value.endsWith(".mts")
    && !credentialPath(value) && !/\.(?:d|min|generated|bundle)\.mts$/i.test(value) && !/[^a-zA-Z0-9_./-]/.test(value)
    && value.split("/").every(part => /^[a-zA-Z0-9_]/.test(part) && !reserved.has(part.toLowerCase()));
}

/** Copy only bounded own data properties. No repository configuration is read. */
export function copyTypeScriptSourceSet(value:unknown):TypeScriptSourceSet | undefined {
  try {
    const root = record(value, ["testPath", "files"]);
    if (!root || !safeTypeScriptPath(root.testPath) || !root.testPath.endsWith(".test.mts") || !Array.isArray(root.files)) return;
    const descriptors = Object.getOwnPropertyDescriptors(root.files);
    const length = Object.getOwnPropertyDescriptor(root.files, "length")?.value;
    if (!Number.isSafeInteger(length) || length < 1 || length > 8 || Reflect.ownKeys(descriptors).length !== length + 1) return;
    const files:TypeScriptSourceSet["files"] = [], seen = new Set<string>();
    let total = 0;
    for (let index = 0; index < length; index++) {
      const descriptor = descriptors[String(index)];
      if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) return;
      const file = record(descriptor.value, ["path", "source"]);
      if (!file || !safeTypeScriptPath(file.path) || typeof file.source !== "string" || seen.has(file.path)) return;
      const bytes = Buffer.byteLength(file.source);
      total += bytes;
      if (bytes > 128 * 1024 || total > 512 * 1024) return;
      seen.add(file.path);
      files.push({path:file.path, source:file.source});
    }
    if (!seen.has(root.testPath) || files.some(file => files.some(other => other.path.startsWith(file.path + "/")))) return;
    return {testPath:root.testPath, files};
  } catch {return;}
}

/** Static admission alone does not establish runtime safety. This primitive is not connected to execution. */
export async function validateTypeScriptSourceSet(value:unknown, options:{signal?:AbortSignal} = {}):Promise<{ok:true; value:TypeScriptSourceSet} | typeof invalid> {
  const input = copyTypeScriptSourceSet(value);
  if (!input || options.signal?.aborted) return invalid;
  const payload = JSON.stringify(input);
  if (Buffer.byteLength(payload) > 4 * 1024 * 1024) return invalid;
  const worker = fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? "./typescript-source-set-worker.ts" : "./typescript-source-set-worker.js", import.meta.url));
  const env:NodeJS.ProcessEnv = {NODE_ENV:"production", TZ:"UTC"};
  if (process.platform === "win32" && process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  return new Promise(resolve => {
    let child:ReturnType<typeof spawn>;
    try {child = spawn(process.execPath, ["--max-old-space-size=128", "--max-semi-space-size=8", worker, "--perry-typescript-source-set"],
      {cwd:tmpdir(), env, stdio:["pipe", "pipe", "pipe"], windowsHide:true, shell:false});}
    catch {resolve(invalid); return;}
    let failed = false, settled = false, stdout = 0, stderr = 0;
    const chunks:Buffer[] = [];
    const stop = () => {failed = true; try {child.kill("SIGKILL");} catch { /* Wait for close. */ }};
    const timer = setTimeout(stop, 5000);
    const signal = options.signal;
    signal?.addEventListener("abort", stop, {once:true});
    const finish = (result:{ok:true; value:TypeScriptSourceSet} | typeof invalid) => {
      if (settled) return;
      settled = true; clearTimeout(timer); signal?.removeEventListener("abort", stop); resolve(result);
    };
    child.stdout!.on("data", (chunk:Buffer) => {stdout += chunk.length; if (stdout > 1024) stop(); else chunks.push(chunk);});
    child.stderr!.on("data", (chunk:Buffer) => {stderr += chunk.length; if (stderr > 8192) stop();});
    child.stdin!.on("error", stop);
    child.on("error", () => {if (child.pid === undefined) finish(invalid); else stop();});
    child.on("close", code => {
      if (failed || signal?.aborted || code !== 0) return finish(invalid);
      try {
        const reply:unknown = JSON.parse(new TextDecoder("utf-8", {fatal:true}).decode(Buffer.concat(chunks)));
        const checked = record(reply, ["schema", "profile", "ok"]);
        finish(checked?.schema === 1 && checked.profile === admissionProfile && checked.ok === true ? {ok:true, value:input} : invalid);
      } catch {finish(invalid);}
    });
    child.stdin!.end(payload);
    if (signal?.aborted) stop();
  });
}
