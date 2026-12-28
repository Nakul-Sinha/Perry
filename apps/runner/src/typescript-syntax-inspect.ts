import type {Snapshot} from "./contracts.ts";
import {containsSensitiveText} from "./model-context.ts";
import {historySensitive} from "./history-context.ts";
import {checkTypeScriptSyntax, type SyntaxInput} from "./typescript-syntax.ts";

const scope = "The bundled TypeScript 6.0.3 syntax profile is provisional and does not establish project compiler compatibility or typecheck the application.";
const omitted = "Some TypeScript syntax profile evidence was unavailable, unsupported or outside its bounds.";
const gap = "The bundled TypeScript 6.0.3 syntax profile could not establish bounded comparison evidence. Project compiler compatibility remains unverified.";
const baselineGap = "The bundled TypeScript 6.0.3 syntax profile could not establish a clean merge-base baseline. Project compiler compatibility remains unverified.";
const excluded = /(?:^|\/)(?:\.|node_modules\/|dist\/|build\/|coverage\/|vendor\/|generated\/)|(?:^|[\/._-])(?:credentials?|secrets?|private[-_]?key)(?:[\/._-]|$)|\.(?:min|generated|bundle)\.tsx?$/i;
const sensitive = (text:string) => containsSensitiveText(text) || historySensitive(text);
const supported = (path:string) => path.length > 0 && path.length <= 4096 && /\.tsx?$/.test(path) && !/\.d\.ts$/i.test(path)
  && !excluded.test(path) && !sensitive(path) && !/[\\:\x00-\x1f\x7f\p{Cf}\u2028\u2029\uD800-\uDFFF]/u.test(path)
  && path.split("/").every(part => !!part && part !== "." && part !== ".." && part.toLowerCase() !== ".git");

function lineAt(text:string, start:number): number | undefined {
  if (!text || /\r(?!\n)|[\u2028\u2029]/u.test(text)) return;
  const lines = text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
  if (!lines || start < 0 || start > text.length) return;
  const line = text.slice(0, start).split("\n").length;
  return start === text.length && text.endsWith("\n") ? lines : line <= lines ? line : undefined;
}

// Observations remain incomplete: this parser profile does not establish the
// repository's compiler version, project configuration or runtime behavior.
export async function inspectTypeScriptSyntax(snapshot:Snapshot, signal?:AbortSignal): Promise<{coverage:{path:string; reason:string}[]; limitations:string[]}> {
  signal?.throwIfAborted();
  const coverage:{path:string; reason:string}[] = [], limitations = new Set<string>();
  const noteGap = (path:string, reason = gap) => { if (!coverage.some(item => item.path === path)) coverage.push({path, reason}); };
  const identity = {base:snapshot.base, head:snapshot.head, mergeBase:snapshot.merge_base, read:snapshot.read};
  const changes = snapshot.changes.map(change => ({...change}));
  const same = () => snapshot.base === identity.base && snapshot.head === identity.head && snapshot.merge_base === identity.mergeBase
    && snapshot.read === identity.read && snapshot.changes.length === changes.length && snapshot.changes.every((change, i) => {
      const original = changes[i]!;
      return change.path === original.path && change.status === original.status && change.previousPath === original.previousPath && change.copied === original.copied;
    });
  const files:SyntaxInput["files"] = [], candidates:{path:string; head:string; added:boolean}[] = [];
  let bytes = 0;
  if (changes.length > 24) {
    limitations.add(omitted);
    for (const change of changes.slice(24)) if (/\.tsx?$/i.test(change.path)
      && changes.filter(item => item.path === change.path).length === 1) noteGap(change.path);
  }
  for (const change of changes.slice(0, 24)) {
    signal?.throwIfAborted();
    if (!/\.tsx?$/i.test(change.path)) continue;
    limitations.add(scope);
    if (changes.filter(item => item.path === change.path).length !== 1) {limitations.add(omitted); continue;}
    if (!supported(change.path) || change.previousPath || change.copied || !["modified", "added"].includes(change.status)) {
      limitations.add(omitted); noteGap(change.path); continue;
    }
    try {
      if (!same()) throw new Error();
      const before = await snapshot.read("merge_base", change.path);
      signal?.throwIfAborted();
      const after = await snapshot.read("head", change.path);
      signal?.throwIfAborted();
      if (!same() || after.kind !== "text" || (change.status === "added" ? before.kind !== "missing" : before.kind !== "text")) throw new Error();
      const texts = [after.text, ...(before.kind === "text" ? [before.text] : [])];
      const sizes = texts.map(text => Buffer.byteLength(text));
      if (texts.some(text => sensitive(text) || /[\uD800-\uDFFF]/u.test(text)) || sizes.some(size => size > 64 * 1024)
        || bytes + sizes.reduce((a, b) => a + b, 0) > 512 * 1024) throw new Error();
      bytes += sizes.reduce((a, b) => a + b, 0);
      if (before.kind === "text") files.push({path:change.path, ref:"merge_base", sha:identity.mergeBase, text:before.text});
      files.push({path:change.path, ref:"head", sha:identity.head, text:after.text});
      candidates.push({path:change.path, head:after.text, added:change.status === "added"});
    } catch {
      signal?.throwIfAborted();
      limitations.add(omitted);
      if (!same()) return {coverage:[], limitations:[scope, omitted]};
      noteGap(change.path);
    }
  }
  if (!files.length) return {coverage, limitations:[...limitations]};
  const result = await checkTypeScriptSyntax({schema:1, files}, signal ? {signal} : {});
  signal?.throwIfAborted();
  if (!same()) return {coverage:[], limitations:[scope, omitted]};
  if (result.status !== "complete") {
    for (const item of candidates) noteGap(item.path);
    return {coverage, limitations:[...new Set([...limitations, omitted])]};
  }
  for (const item of candidates) {
    const before = result.files.find(file => file.path === item.path && file.ref === "merge_base");
    const after = result.files.find(file => file.path === item.path && file.ref === "head");
    if (!item.added && before?.status !== "valid") {noteGap(item.path, baselineGap); continue;}
    if (after?.status !== "invalid") continue;
    const line = lineAt(item.head, after.diagnostic.start);
    if (!line) {limitations.add(omitted); noteGap(item.path); continue;}
    coverage.push({path:item.path, reason:"The bundled TypeScript 6.0.3 syntax profile reported TS" + after.diagnostic.code
      + " at line " + line + "; verify it with the project's configured compiler. Project compatibility remains unverified."});
  }
  return {coverage, limitations:[...limitations]};
}
