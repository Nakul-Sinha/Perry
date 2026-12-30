import type {BlobRead, Revision, Snapshot} from "./contracts.ts";
import type {ContextFile} from "./model-review.ts";
import {isPlanningPath, type RepositoryPolicy} from "./repository-policy.ts";
import {schemaMigrationPath, schemaMigrationText} from "./sql-context.ts";
import {privateIdentifierAssignment} from "./path-privacy.ts";

export type ChangedPeerProof = Readonly<object>;
type Change = Snapshot["changes"][number];
type Peer = Readonly<{path:string; status:"added" | "modified" | "deleted"; before:string | null; after:string | null}>;
type Source = {file:ContextFile; path:string; ref:ContextFile["ref"]; sha:string; text:string; changed:boolean};
type Binding = {snapshot:Snapshot; read:Snapshot["read"]; base:string; head:string; mergeBase:string;
  changes:Change[]; context:ContextFile[]; sources:Source[]; peers:readonly Peer[]; policy:RepositoryPolicy | undefined; planningPaths:string | undefined};
const proofs = new WeakMap<ChangedPeerProof, Binding>();
const sha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const source = /\.(?:[cm]?[jt]sx?|py|go|rs|sql)$/i;
const excluded = /(?:^|\/)(?:\.|node_modules\/|dist\/|build\/|coverage\/|vendor\/|generated\/)|(?:^|[\/._-])(?:credentials?|secrets?|private[-_]?key)(?:[\/._-]|$)/i;
const sensitive = /-----BEGIN [^-\n]*PRIVATE KEY-----|\b(?:sk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{25,}|github_pat_[A-Za-z0-9_]{30,}|AKIA[A-Z0-9]{16})\b|\b(?:token|password|passwd|secret|(?:api|access|auth|private)[-_]?(?:key|token)|client[-_]?secret)["']?\s*[:=]\s*["'][^"'\r\n]+["']|\b(?:authorization\s*:\s*(?:basic|bearer)\s+[^\s"']+|[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@)/i;
const secretKey = /password|passwd|secret|token|authorization|(?:api|access|auth|private)[-_]?key|(?:^|[^a-z])_auth(?:$|[^a-z])/i;
const unavailable = "Changed peer source could not be represented safely within its bounds.";

function safePath(path:unknown, allowPeer = false): path is string {
  return typeof path === "string" && path.length <= 4096 && (source.test(path) || allowPeer && (/\.md$/i.test(path) || /(?:^|\/)package(?:-lock)?\.json$/.test(path))) && (!/\.sql$/i.test(path) || schemaMigrationPath(path)) && !excluded.test(path) && !sensitive.test(path)
    && !/[\\\x00-\x1f\x7f\uD800-\uDFFF]/u.test(path) && !/^[a-z]:/i.test(path)
    && path.split("/").every(part => part !== "" && part !== "." && part !== ".." && part.toLowerCase() !== ".git");
}

// Inspect every decoded string token, including duplicate object keys. A plain
// object conversion would silently discard earlier occurrences of a key.
function safeManifest(text:string, lock = false): boolean {
  try {
    const value:unknown = JSON.parse(text);
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    if (lock && ![1, 2, 3].includes((value as Record<string,unknown>).lockfileVersion as number)) return false;
    const publicTarball = /^https:\/\/registry\.npmjs\.org\/(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*\/-\/[a-z0-9][a-z0-9._-]*-[a-z0-9][a-z0-9._+~-]*\.tgz$/;
    let versionKeys = 0;
    for (const match of text.matchAll(/"(?:\\.|[^"\\])*"/g)) {
      const decoded:unknown = JSON.parse(match[0]);
      if (typeof decoded !== "string" || sensitive.test(decoded)) return false;
      const following = text.slice(match.index! + match[0].length);
      const key = /^\s*:/.test(following);
      if (key && secretKey.test(decoded)) return false;
      if (lock) {
        if (key && decoded === "lockfileVersion" && ++versionKeys > 1) return false;
        if (/[\\\x00-\x1f\x7f]/.test(decoded)) return false;
        if ((decoded.includes("//") || /(?:^|[^a-z0-9_])(?:[a-z][a-z0-9+.-]*:|git@)/i.test(decoded))
          && !publicTarball.test(decoded)) return false;
        if (key && decoded === "link") return false;
        if (key && (decoded === "resolved" || decoded === "from")) {
          const raw = /^\s*:\s*("(?:\\.|[^"\\])*")/.exec(following)?.[1];
          if (!raw || !publicTarball.test(JSON.parse(raw))) return false;
        }
      }
    }
    return true;
  } catch {return false;}
}

function same(binding:Binding, snapshot:Snapshot, context:ContextFile[]): boolean {
  return binding.snapshot === snapshot && snapshot.read === binding.read && snapshot.base === binding.base
    && snapshot.head === binding.head && snapshot.merge_base === binding.mergeBase
    && (!binding.policy || JSON.stringify(binding.policy.review.planningPaths) === binding.planningPaths)
    && binding.context === context && context.length === binding.sources.length && binding.sources.every((source, i) => {
      const file = context[i];
      return file === source.file && file.path === source.path && file.ref === source.ref && file.sha === source.sha
        && file.text === source.text && file.changed === source.changed;
    })
    && snapshot.changes.length === binding.changes.length && snapshot.changes.every((change, i) => {
      const expected = binding.changes[i]!;
      return change.path === expected.path && change.status === expected.status && change.previousPath === expected.previousPath
        && change.copied === expected.copied;
    });
}

// Only locally captured records can be consumed. The caller must supply the
// same trusted pinned snapshot and unchanged source table used to create the token.
export function readChangedPeers(proof:ChangedPeerProof, snapshot:Snapshot, context:ContextFile[]): readonly Peer[] | undefined {
  const binding = proofs.get(proof);
  return binding && same(binding, snapshot, context) ? binding.peers : undefined;
}

export async function collectChangedPeers(snapshot:Snapshot, context:ContextFile[], signal?:AbortSignal, policy?:RepositoryPolicy): Promise<{proof?:ChangedPeerProof; limitations:string[]}> {
  signal?.throwIfAborted();
  try {
    if (!sha.test(snapshot.base) || !sha.test(snapshot.head) || !sha.test(snapshot.merge_base)
      || snapshot.base.length !== snapshot.head.length || snapshot.merge_base.length !== snapshot.head.length
      || snapshot.head === snapshot.merge_base || !Array.isArray(snapshot.changes) || snapshot.changes.length < 1 || snapshot.changes.length > 12
      || !Array.isArray(context) || context.length < 1 || context.length > 24) throw new Error();
    const changes = snapshot.changes.map(change => ({path:change.path, status:change.status,
      ...(change.previousPath === undefined ? {} : {previousPath:change.previousPath}), ...(change.copied === undefined ? {} : {copied:change.copied})}));
    const markdown = (path:string) => /\.md$/i.test(path) && !!policy && !isPlanningPath(path, policy)
      && !isPlanningPath(path, {...policy, review:{...policy.review, planningPaths:null}});
    if (new Set(changes.map(change => change.path)).size !== changes.length || changes.some(change => !(safePath(change.path)
      || ((markdown(change.path) || /(?:^|\/)package(?:-lock)?\.json$/.test(change.path)) && safePath(change.path, true)))
      || !["added", "modified", "deleted"].includes(change.status) || change.previousPath !== undefined || change.copied !== undefined)) throw new Error();
    const sources = context.map(file => ({file, path:file.path, ref:file.ref, sha:file.sha, text:file.text, changed:file.changed}));
    const changed = sources.filter(file => file.changed);
    const selected = new Set(changed.map(file => file.path));
    if (!selected.size || selected.size > 6 || sources.some(file => typeof file.path !== "string" || !file.path
      || typeof file.text !== "string" || sensitive.test(file.path) || sensitive.test(file.text) || privateIdentifierAssignment(file.text)
      || typeof file.changed !== "boolean" || !["head", "merge_base", "base"].includes(file.ref)
      || file.sha !== (file.ref === "head" ? snapshot.head : file.ref === "merge_base" ? snapshot.merge_base : snapshot.base))
      || changed.some(file => !safePath(file.path) || !changes.some(change => change.path === file.path)
      || !["head", "merge_base"].includes(file.ref)) || sources.some(file => !file.changed && file.ref !== "base"
      && changes.some(change => change.path === file.path))
      || new Set(sources.map(file => file.ref + ":" + file.path)).size !== sources.length) throw new Error();
    const binding:Binding = {snapshot, read:snapshot.read, base:snapshot.base, head:snapshot.head, mergeBase:snapshot.merge_base,
      changes, context, sources, peers:[], policy, planningPaths:policy ? JSON.stringify(policy.review.planningPaths) : undefined};
    const peers:Peer[] = [];
    async function read(ref:Revision, path:string): Promise<BlobRead> {
      signal?.throwIfAborted();
      if (!same(binding, snapshot, context)) throw new Error();
      const blob = await snapshot.read(ref, path);
      signal?.throwIfAborted();
      if (!same(binding, snapshot, context)) throw new Error();
      return blob;
    }
    for (const source of sources.filter(file => !file.changed)) {
      const blob = await read(source.ref, source.path);
      if (blob.kind !== "text" || blob.text !== source.text) throw new Error();
    }
    for (const change of changes) {
      const before = await read("merge_base", change.path), after = await read("head", change.path);
      const validText = (blob:BlobRead) => blob.kind === "text" && Buffer.byteLength(blob.text) <= 12 * 1024
        && !sensitive.test(blob.text) && !privateIdentifierAssignment(blob.text) && (!/\.sql$/i.test(change.path) || schemaMigrationText(blob.text))
        && (!/(?:^|\/)package(?:-lock)?\.json$/.test(change.path)
          || safeManifest(blob.text, /(?:^|\/)package-lock\.json$/.test(change.path)));
      if (change.status === "added" ? before.kind !== "missing" || !validText(after)
        : change.status === "deleted" ? !validText(before) || after.kind !== "missing"
        : !validText(before) || !validText(after)) throw new Error();
      if (selected.has(change.path)) {
        const chosen = changed.filter(file => file.path === change.path);
        const match = (ref:"head" | "merge_base", blob:BlobRead, id:string) => chosen.filter(file => file.ref === ref
          && file.sha === id && blob.kind === "text" && file.text === blob.text).length === 1;
        if (chosen.length !== (change.status === "modified" ? 2 : 1)
          || (change.status !== "added" && !match("merge_base", before, binding.mergeBase))
          || (change.status !== "deleted" && !match("head", after, binding.head))) throw new Error();
        continue;
      }
      peers.push(Object.freeze({path:change.path, status:change.status as Peer["status"],
        before:before.kind === "text" ? before.text : null, after:after.kind === "text" ? after.text : null}));
      if (Buffer.byteLength(JSON.stringify(peers)) > 24 * 1024) throw new Error();
    }
    signal?.throwIfAborted();
    if (!same(binding, snapshot, context)) throw new Error();
    binding.peers = Object.freeze(peers);
    const proof:ChangedPeerProof = Object.freeze({});
    proofs.set(proof, binding);
    return {proof, limitations:[]};
  } catch {
    signal?.throwIfAborted();
    return {limitations:[unavailable]};
  }
}
