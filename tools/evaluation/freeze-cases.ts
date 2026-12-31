import {execFile} from "node:child_process";
import {closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, openSync, readSync, realpathSync, unlinkSync, writeFileSync} from "node:fs";
import {randomUUID} from "node:crypto";
import {dirname, isAbsolute, join, parse, relative, resolve, sep} from "node:path";
import {pathToFileURL} from "node:url";
import {promisify} from "node:util";
import {openSnapshot} from "../../apps/runner/src/snapshot.ts";

const execute = promisify(execFile);
const invalid = "Evaluation registry could not be created.";
const fullId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;
const caseId = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const manifestLimit = 256 * 1024;
const outputLimit = 8 * 1024 * 1024;
const record = (value:unknown): value is Record<string,unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

// Reject duplicate JSON keys rather than silently accepting the last value.
export function uniqueKeys(text:string): boolean {
  const objects: (Set<string> | null)[] = [];
  for (const token of text.matchAll(/"(?:\\.|[^"\\])*"|[{}\[\]]/g)) {
    const value = token[0];
    if (value === "{") objects.push(new Set());
    else if (value === "[") objects.push(null);
    else if (value === "}" || value === "]") objects.pop();
    else if (/^\s*:/.test(text.slice(token.index! + value.length))) {
      const current = objects[objects.length - 1];
      if (!current) return false;
      const key = JSON.parse(value) as string;
      if (current.has(key)) return false;
      current.add(key);
    }
  }
  return true;
}

function directory(path:string): string {
  const absolute = resolve(path), root = parse(absolute).root;
  let current = root;
  for (const part of relative(root, absolute).split(sep).filter(Boolean)) {
    current = join(current, part);
    const info = lstatSync(current);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error();
  }
  return realpathSync(absolute);
}

function within(root:string, target:string): boolean {
  const difference = relative(root, target);
  return difference === "" || (difference !== ".." && !difference.startsWith(".." + sep) && !isAbsolute(difference));
}

function readManifest(path:string): string {
  const parent = directory(dirname(resolve(path)));
  const file = join(parent, relative(dirname(resolve(path)), resolve(path)));
  const before = lstatSync(file);
  if (!before.isFile() || before.isSymbolicLink() || before.size > manifestLimit) throw new Error();
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.size > manifestLimit || opened.dev !== before.dev || opened.ino !== before.ino) throw new Error();
    const bytes = Buffer.allocUnsafe(manifestLimit + 1);
    let size = 0;
    while (size < bytes.length) {
      const count = readSync(fd, bytes, size, bytes.length - size, null);
      if (!count) break;
      size += count;
    }
    const after = fstatSync(fd);
    if (size > manifestLimit || after.size !== size || after.dev !== opened.dev || after.ino !== opened.ino) throw new Error();
    return new TextDecoder("utf-8", {fatal:true}).decode(bytes.subarray(0, size));
  } finally {closeSync(fd);}
}

function repository(root:string, name:string): string {
  if (name !== "." && (!name || name.length > 4096 || /[\\:\x00-\x1f\x7f\uD800-\uDFFF]/u.test(name)
    || name.split("/").some(part => !part || part === "." || part === ".." || part.toLowerCase() === ".git"))) throw new Error();
  const repo = directory(resolve(root, name));
  if (!within(root, repo)) throw new Error();
  // Repository metadata is trusted local input and must not change during this
  // operation. These checks reject common indirection, not concurrent races or
  // every possible Git metadata indirection. This is not a security sandbox.
  directory(join(repo, ".git"));
  directory(join(repo, ".git", "objects"));
  const info = join(repo, ".git", "objects", "info");
  try {directory(info);} catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  for (const name of ["alternates", "http-alternates"]) {
    try {lstatSync(join(info, name)); throw new Error();} catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return repo;
}

async function tree(repo:string, commit:string, signal:AbortSignal): Promise<string> {
  const env = {PATH:process.env.PATH, SystemRoot:process.env.SystemRoot, GIT_CONFIG_NOSYSTEM:"1",
    GIT_CONFIG_GLOBAL:"/dev/null", GIT_TERMINAL_PROMPT:"0"};
  const {stdout} = await execute("git", ["--no-pager", "--no-lazy-fetch", "--no-replace-objects", "-C", repo,
    "rev-parse", "--verify", commit + "^{tree}"], {env, signal, encoding:"utf8", maxBuffer:1024, timeout:10000, windowsHide:true});
  const result = stdout.trim();
  if (!fullId.test(result) || result.length !== commit.length) throw new Error();
  return result.toLowerCase();
}

export async function freezeCases(rootArg:string, inputArg:string, outputArg:string): Promise<number> {
  const signal = AbortSignal.timeout(20 * 60_000);
  const root = directory(rootArg);
  const text = readManifest(inputArg);
  const input:unknown = JSON.parse(text);
  if (!uniqueKeys(text) || !record(input) || Object.keys(input).length !== 2 || input.version !== 1
    || !Array.isArray(input.cases) || input.cases.length < 1 || input.cases.length > 200) throw new Error();
  const outputParent = directory(dirname(resolve(outputArg)));
  const output = join(outputParent, relative(dirname(resolve(outputArg)), resolve(outputArg)));
  const ids = new Set<string>(), refs = new Set<string>(), trees = new Set<string>(), heads = new Map<string,string>();
  let objectIdLength: number | undefined;
  const cases: {id:string; split:string; repo:string; base:string; head:string; merge_base:string; merge_base_tree:string; head_tree:string; changes:Awaited<ReturnType<typeof openSnapshot>>["changes"]}[] = [];
  for (const item of input.cases) {
    signal.throwIfAborted();
    if (!record(item) || Object.keys(item).length !== 5 || typeof item.id !== "string" || !caseId.test(item.id) || ids.has(item.id)
      || (item.split !== "dev" && item.split !== "holdout") || typeof item.repo !== "string" || typeof item.base !== "string"
      || typeof item.head !== "string" || !fullId.test(item.base) || !fullId.test(item.head)
      || item.base.toLowerCase() === item.head.toLowerCase()) throw new Error();
    ids.add(item.id);
    const repo = repository(root, item.repo);
    if (within(repo, output)) throw new Error();
    const snapshot = await openSnapshot(repo, item.base, item.head, signal);
    if (objectIdLength !== undefined && snapshot.head.length !== objectIdLength) throw new Error();
    objectIdLength = snapshot.head.length;
    const [baseTree, headTree] = await Promise.all([tree(repo, snapshot.merge_base, signal), tree(repo, snapshot.head, signal)]);
    const refPair = snapshot.merge_base + ":" + snapshot.head, treePair = baseTree + ":" + headTree;
    if (refs.has(refPair) || trees.has(treePair) || (heads.has(headTree) && heads.get(headTree) !== item.split)) throw new Error();
    refs.add(refPair); trees.add(treePair); heads.set(headTree, item.split);
    cases.push({id:item.id, split:item.split, repo:item.repo, base:snapshot.base, head:snapshot.head,
      merge_base:snapshot.merge_base, merge_base_tree:baseTree, head_tree:headTree, changes:snapshot.changes});
  }
  cases.sort((a,b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const content = JSON.stringify({version:1, cases}) + "\n";
  if (Buffer.byteLength(content) > outputLimit) throw new Error();
  signal.throwIfAborted();
  const temporary = join(outputParent, ".perry-registry-" + randomUUID() + ".tmp");
  let created = false;
  try {
    const fd = openSync(temporary, "wx", 0o600);
    created = true;
    try {writeFileSync(fd, content); fsyncSync(fd);} finally {closeSync(fd);}
    signal.throwIfAborted();
    linkSync(temporary, output);
  } finally {if (created) unlinkSync(temporary);}
  return cases.length;
}

export async function main(args:string[]): Promise<number> {
  try {
    if (args.length !== 3) throw new Error();
    const count = await freezeCases(args[0]!, args[1]!, args[2]!);
    console.log(JSON.stringify({version:1, cases:count}));
    return 0;
  } catch {console.error(invalid); return 2;}
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = await main(process.argv.slice(2));
}
