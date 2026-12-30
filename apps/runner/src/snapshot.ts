import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";
import type { BlobRead, Revision, Snapshot, SnapshotHistory } from "./contracts.ts";
import {credentialPath} from "./path-privacy.ts";

const execute = promisify(execFile);
const maxBytes = 1024 * 1024;
const maxFiles = 256;
const fullId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const statuses = { A: "added", M: "modified", D: "deleted", T: "type_changed" } as const;
const historyExcluded = /(?:^|\/)(?:\.|node_modules\/|dist\/|build\/|coverage\/|vendor\/|generated\/|evals?\/|evaluation\/|fixtures?\/)|(?:^|[\/._-])(?:credentials?|secrets?|private[-_]?key)(?:[\/._-]|$)/i;
const historySensitive = /-----BEGIN [^-\n]*PRIVATE KEY-----|\b(?:sk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{25,}|github_pat_[A-Za-z0-9_]{30,}|AKIA[A-Z0-9]{16})\b|\b(?:token|password|passwd|secret|(?:api|access|auth|private)[-_]?(?:key|token)|client[-_]?secret)["']?\s*[:=]\s*["'][^"'\r\n]+["']|\b(?:authorization\s*:\s*(?:basic|bearer)\s+[^\s"']+|[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@)/i;

function safePath(path: string): boolean {
  return !/[\\\x00-\x1f\x7f\uD800-\uDFFF]/u.test(path) && !/^[a-z]:/i.test(path)
    && path.split("/").every(part => part !== "" && part !== "." && part !== ".." && part.toLowerCase() !== ".git");
}

export async function openSnapshot(repo: string, base: string, head: string, signal?: AbortSignal): Promise<Snapshot> {
  signal?.throwIfAborted();
  const directory = resolve(repo);
  if (!fullId.test(base) || !fullId.test(head)) {
    throw new Error("Pass full hexadecimal base and head commit IDs.");
  }
  const env = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
  };
  async function git(args: string[], operationSignal = signal, bufferLimit = maxBytes): Promise<Buffer> {
    operationSignal?.throwIfAborted();
    const { stdout } = await execute("git", [
      "--no-pager", "--no-lazy-fetch", "--no-replace-objects", "--literal-pathspecs",
      "-C", directory, ...args,
    ], { env, signal: operationSignal, encoding: "buffer", maxBuffer: bufferLimit, timeout: 10000, windowsHide: true });
    operationSignal?.throwIfAborted();
    return stdout;
  }

  // A tag object and a short SHA in a SHA-256 repository can both resolve to a commit.
  // Require the resolved object itself to match the caller's complete identifier.
  base = base.toLowerCase();
  head = head.toLowerCase();
  try {
    const prefix = await git(["rev-parse", "--show-prefix"]);
    if (prefix.toString().trimEnd() !== "") throw new Error();
    for (const id of new Set([base, head])) {
      const resolved = await git(["rev-parse", "--verify", id + "^{commit}"]);
      if (resolved.toString().trim() !== id) throw new Error();
    }
  } catch {
    throw new Error("Select a local Git repository root with both full commit IDs available.");
  }
  if (base !== head && (await git(["rev-parse", "--is-shallow-repository"])).toString().trim() !== "false") {
    throw new Error("Select a full local history to determine the merge base.");
  }

  const ancestors = await git(["merge-base", "--all", base, head]).catch(() => Buffer.alloc(0));
  const mergeBase = ancestors.toString().trim();
  if (!fullId.test(mergeBase)) throw new Error("The commits require one locally available merge base.");
  const fields = await git([
    "diff-tree", "-r", "-z", "--no-commit-id", "--name-status", "--find-renames=50%", "-l256", "--no-ext-diff",
    "--no-textconv", "--no-relative", "--ignore-submodules=none", mergeBase, head, "--",
  ]).then(bytes => utf8.decode(bytes).split("\0")).catch(() => {
    throw new Error("Cannot read a bounded UTF-8 change list from the local commits.");
  });
  if (fields.pop() !== "") throw new Error("The Git change list is incomplete.");
  const changes: Snapshot["changes"] = [];
  for (let i = 0; i < fields.length;) {
    const code = fields[i++]!;
    const path = fields[i++];
    if (!path || !safePath(path)) throw new Error("The change list contains an unsupported path.");
    if (/^R[0-9]{1,3}$/.test(code)) {
      const destination = fields[i++];
      if (!destination || !safePath(destination)) throw new Error("The renamed path is unsupported.");
      changes.push({ path, status: "deleted" }, { path: destination, previousPath: path, status: "added" });
    } else if (Object.hasOwn(statuses, code)) {
      changes.push({ path, status: statuses[code as keyof typeof statuses] });
    } else {
      throw new Error("The change list contains an unsupported status or path.");
    }
    if (changes.length > maxFiles) throw new Error("The change list exceeds " + maxFiles + " paths.");
  }

  // Preserve the existing rename threshold. A separate exact-copy pass avoids
  // treating unchanged copied logic as proof of a newly authored source file.
  if (changes.some(change => change.status === "added" && !change.previousPath)) {
    const copies = await git([
      "diff-tree", "-r", "-z", "--no-commit-id", "--name-status", "--find-copies=100%", "--find-copies-harder", "--diff-filter=C",
      "-l256", "--no-ext-diff", "--no-textconv", "--no-relative", "--ignore-submodules=none", mergeBase, head, "--",
    ]).then(bytes => utf8.decode(bytes).split("\0")).catch(() => { throw new Error("Cannot verify a bounded exact-copy inventory."); });
    if (copies.pop() !== "" || copies.length > maxFiles * 3) throw new Error("The exact-copy inventory exceeds its budget or is incomplete.");
    for (let i = 0; i < copies.length;) {
      const status = copies[i++]!, previousPath = copies[i++], path = copies[i++];
      if (status !== "C100" || !previousPath || !path || !safePath(previousPath) || !safePath(path)) throw new Error("Unsupported exact-copy metadata.");
      const change = changes.find(change => change.path === path && change.status === "added" && !change.previousPath);
      if (change) { change.previousPath = previousPath; change.copied = true; }
    }
  }

  const refs = { base, head, merge_base: mergeBase };
  async function readBlob(sha: string, path: string, limit = maxBytes,
    run = (args: string[], byteLimit: number) => git(args, signal, byteLimit)): Promise<BlobRead> {
    try {
      const listing = utf8.decode(await run(["ls-tree", "--full-tree", "-lz", sha, "--", path], maxBytes));
      if (!listing) return { kind: "missing" };
      const [metadata, name] = listing.split("\t");
      const [mode, type, oid, size] = metadata!.trim().split(/\s+/);
      if (name !== path + "\0" || type !== "blob" || (mode !== "100644" && mode !== "100755") || !oid || !fullId.test(oid)) {
        return { kind: "unavailable", reason: "The requested entry is not a regular file." };
      }
      if (!size || !/^\d+$/.test(size) || Number(size) > limit) {
        return { kind: "unavailable", reason: limit === maxBytes ? "The source blob exceeds the 1 MiB read budget." : "Historical source exceeds its read budget." };
      }
      const content = await run(["cat-file", "blob", oid], limit);
      const text = utf8.decode(content);
      if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)) {
        return { kind: "unavailable", reason: "The source blob contains binary data." };
      }
      return { kind: "text", text };
    } catch {
      return { kind: "unavailable", reason: "The Git entry could not be read as bounded UTF-8 text." };
    }
  }
  async function read(ref: Revision, path: string): Promise<BlobRead> {
    signal?.throwIfAborted();
    if (!Object.hasOwn(refs, ref) || !safePath(path)) {
      return { kind: "unavailable", reason: "Unsafe source path or unrecognized revision." };
    }
    return readBlob(refs[ref], path);
  }
  async function listPaths(ref: Revision): Promise<string[]> {
    signal?.throwIfAborted();
    const names = utf8.decode(await git(["ls-tree", "-rz", "--full-tree", "--name-only", refs[ref]])).split("\0");
    if (names.pop() !== "" || names.length > 30_000) throw new Error("Source inventory exceeds the local limit.");
    return names.filter(safePath);
  }
  async function history(paths: readonly string[], callerSignal?: AbortSignal): Promise<SnapshotHistory> {
    signal?.throwIfAborted();
    callerSignal?.throwIfAborted();
    const active = AbortSignal.any([AbortSignal.timeout(3000), ...(signal ? [signal] : []), ...(callerSignal ? [callerSignal] : [])]);
    const limitations = new Set([
      "History is limited to eight first-parent commit edges at or before the pinned merge base, four source paths, two file changes, 8 KiB per blob and 32 KiB total source within three seconds. Merge-side commits and rename following are not included.",
    ]);
    const result: SnapshotHistory = {anchor: mergeBase, changes: [], limitations: []};
    const selected = [...new Set(paths.slice(0, 4).filter(path => {
      const allowed = typeof path === "string" && path.length <= 4096 && safePath(path)
        && /\.(?:[cm]?[jt]s|[jt]sx|py|go|rs)$/i.test(path) && !historyExcluded.test(path) && !historySensitive.test(path) && !credentialPath(path);
      if (!allowed) limitations.add("Some requested historical paths are unsupported or withheld.");
      return allowed;
    }))];
    if (paths.length > 4) limitations.add("Historical path selection exceeded the four-path limit.");
    let remaining = 32 * 1024;
    const run = async (args: string[], limit = 64 * 1024) => {
      const bytes = await git(args, active, Math.min(limit, 64 * 1024));
      if (args[0] === "cat-file") remaining -= bytes.length;
      return bytes;
    };
    try {
      if (selected.length) {
        if (utf8.decode(await run(["rev-parse", "--is-shallow-repository"])).trim() !== "false") throw new Error();
        const ids = utf8.decode(await run(["rev-list", "--first-parent", "--max-count=9", mergeBase, "--"]))
          .trim().split("\n").filter(Boolean);
        if (ids.length > 9 || ids[0] !== mergeBase || ids.some(id => !fullId.test(id)) || new Set(ids).size !== ids.length) throw new Error();
        outer: for (let i = 0; i + 1 < ids.length; i++) {
          const sha = ids[i]!, parent = ids[i + 1]!;
          const fields = utf8.decode(await run([
            "diff-tree", "-r", "-z", "--no-commit-id", "--name-status", "--no-renames", "--no-ext-diff",
            "--no-textconv", "--no-relative", "--ignore-submodules=none", parent, sha, "--", ...selected,
          ])).split("\0");
          if (fields.pop() !== "" || fields.length > selected.length * 2) throw new Error();
          for (let j = 0; j < fields.length; j += 2) {
            const status = fields[j]!, path = fields[j + 1]!;
            if (!Object.hasOwn(statuses, status) || !selected.includes(path)) throw new Error();
            if (remaining <= 0) {limitations.add("Historical source exhausted its aggregate byte budget."); break outer;}
            const before = await readBlob(parent, path, Math.min(8192, remaining), run);
            active.throwIfAborted();
            const after = await readBlob(sha, path, Math.min(8192, remaining), run);
            active.throwIfAborted();
            if ([before, after].some(blob => blob.kind === "text" && historySensitive.test(blob.text))) {
              limitations.add("Some historical source was withheld by the sensitive-content filter.");
              continue;
            }
            if ([before, after].some(blob => blob.kind === "unavailable")) limitations.add("Some historical source was unavailable as bounded regular UTF-8 text.");
            result.changes.push({sha, parent, path, before, after});
            if (result.changes.length === 2) break outer;
          }
        }
      }
    } catch {
      signal?.throwIfAborted();
      callerSignal?.throwIfAborted();
      limitations.add(active.aborted ? "Historical lookup reached its deadline." : "Bounded pre-change history was unavailable.");
    }
    result.limitations = [...limitations];
    return result;
  }
  return { ...refs, changes, read, listPaths, history };
}
