import {posix} from "node:path";
import {parse} from "acorn";
import type {Finding, Snapshot} from "./contracts.ts";
import {containsSensitiveText} from "./model-context.ts";
import {privateReviewPath} from "./summary-privacy.ts";

const pathPart = /^[A-Za-z0-9_$~-][A-Za-z0-9_.$~-]*$/;
const excluded = /(?:^|\/)(?:node_modules|vendor|dist|build|coverage|generated)(?:\/|$)|(?:^|[\/._-])(?:credentials?|secrets?|passwords?|private[-_]?key)(?:[\/._-]|$)/i;
const limitation = "CommonJS deletion checking covers only a first-statement literal .cjs require and a simple prior provider. Other loading, reachability and runtime behavior remain unassessed.";

function eligible(path:string) {
  return path.endsWith(".cjs") && path.length <= 4096 && !excluded.test(path) && !containsSensitiveText(path) && !privateReviewPath(path)
    && path.split("/").every(part => pathPart.test(part) && part !== "." && part !== "..");
}

function target(consumer:string, text:string): {path:string; line:number} | undefined {
  // Escape spellings and additional mentions of require can hide hoisted or
  // rebound loader variables. Reject them rather than inferring their scope.
  if (/\\u/i.test(text) || (text.match(/\brequire\b/g)?.length ?? 0) !== 1
    || /\b(?:exports|module|__filename|__dirname)\b/.test(text) || /\r(?!\n)|[\u2028\u2029]/u.test(text)) return;
  try {
    const ast = parse(text, {ecmaVersion:2024, sourceType:"script", locations:true, allowHashBang:true});
    const first = ast.body[0];
    const expression = first?.type === "ExpressionStatement" ? first.expression
      : first?.type === "VariableDeclaration" && first.kind === "const" && first.declarations.length === 1
        && first.declarations[0]!.id.type === "Identifier" ? first.declarations[0]!.init : null;
    if (!expression || expression.type !== "CallExpression" || expression.optional || expression.callee.type !== "Identifier"
      || expression.callee.name !== "require" || expression.arguments.length !== 1) return;
    const arg = expression.arguments[0];
    if (arg?.type !== "Literal" || typeof arg.value !== "string" || !/^\.\.?\//.test(arg.value) || !arg.value.endsWith(".cjs")) return;
    const parts = arg.value.split("/");
    while (parts[0] === "." || parts[0] === "..") parts.shift();
    if (!parts.length || parts.some(part => !pathPart.test(part) || part === "." || part === "..")) return;
    const path = posix.join(posix.dirname(consumer), arg.value);
    if (!eligible(path)) return;
    return {path,line:expression.loc!.start.line};
  } catch {return;}
}

function simpleProvider(text:string): boolean {
  if (/\r(?!\n)|[\u2028\u2029]/u.test(text)) return false;
  try {
    const ast = parse(text, {ecmaVersion:2024, sourceType:"script", allowHashBang:true});
    const node = ast.body[0];
    if (ast.body.length !== 1 || node?.type !== "ExpressionStatement" || node.expression.type !== "AssignmentExpression"
      || node.expression.operator !== "=" || node.expression.left.type !== "MemberExpression" || node.expression.left.computed
      || node.expression.left.object.type !== "Identifier" || node.expression.left.object.name !== "module"
      || node.expression.left.property.type !== "Identifier" || node.expression.left.property.name !== "exports"
      || node.expression.right.type !== "Literal") return false;
    const value = node.expression.right.value;
    return value === null || typeof value === "string" || typeof value === "boolean" || typeof value === "number" && Number.isFinite(value);
  } catch {return false;}
}

export async function inspectCommonjsDeletions(snapshot:Snapshot, signal?:AbortSignal): Promise<{findings:Finding[]; limitations:string[]}> {
  signal?.throwIfAborted();
  const changes = snapshot.changes.map(change => ({...change}));
  const deleted = changes.filter(change => change.status === "deleted" && eligible(change.path)
    && !change.previousPath && !change.copied && !changes.some(other => other.previousPath === change.path));
  if (!deleted.length) return {findings:[],limitations:[]};
  const findings:Finding[] = [], limitations = new Set([limitation]);
  const refs = {head:snapshot.head, base:snapshot.merge_base, read:snapshot.read};
  const same = () => snapshot.head === refs.head && snapshot.merge_base === refs.base && snapshot.read === refs.read
    && snapshot.changes.length === changes.length && snapshot.changes.every((item,i) => {
      const old = changes[i]!;
      return item.path === old.path && item.status === old.status && item.previousPath === old.previousPath && item.copied === old.copied;
    });
  try {
    if (new Set(changes.map(change => change.path)).size !== changes.length || deleted.length > 24 || !snapshot.listPaths) throw new Error();
    const inventory = await snapshot.listPaths("head");
    signal?.throwIfAborted();
    if (!same()) throw new Error();
    if (inventory.some(path => path.endsWith(".cjs") && privateReviewPath(path))) {
      limitations.add("Some CommonJS paths were withheld by the privacy filter.");
    }
    const inventoryPaths = new Set(inventory);
    const changed = new Set(changes.map(change => change.path));
    const candidates = inventory.filter(path => eligible(path) && !changed.has(path));
    if (candidates.length > 32) limitations.add("CommonJS consumer inspection is limited to 32 unchanged files.");
    let bytes = 0, reads = 0;
    const read = async (ref:"head" | "merge_base", path:string) => {
      signal?.throwIfAborted();
      if (++reads > 64) throw new Error();
      const blob = await snapshot.read(ref,path);
      signal?.throwIfAborted();
      if (!same()) throw new Error();
      if (blob.kind === "text") {
        bytes += Buffer.byteLength(blob.text);
        if (Buffer.byteLength(blob.text) > 64 * 1024 || bytes > 512 * 1024) throw new Error();
      }
      return blob;
    };
    const proven = new Set<string>();
    for (const change of deleted) {
      const segments = change.path.split("/");
      if (segments.slice(0,-1).some((_part,index) => inventoryPaths.has(segments.slice(0,index + 1).join("/")))) continue;
      const prior = await read("merge_base",change.path), head = await read("head",change.path);
      if (prior.kind !== "text" || head.kind !== "missing" || !simpleProvider(prior.text)) continue;
      const fallbacks = [];
      for (const extension of [".js", ".json", ".node"]) fallbacks.push(await read("head",change.path + extension));
      if (fallbacks.every(blob => blob.kind === "missing")) proven.add(change.path);
    }
    for (const path of candidates.slice(0,32)) {
      const head = await read("head",path), before = await read("merge_base",path);
      if (head.kind !== "text" || before.kind !== "text" || before.text !== head.text) continue;
      const binding = target(path,head.text);
      if (!binding || !proven.has(binding.path) || findings.some(finding => finding.id === "commonjs-deleted-module:" + binding.path)) continue;
      findings.push({id:"commonjs-deleted-module:" + binding.path, title:"Deleted CommonJS module still required", severity:"medium",
        trigger:"Run " + path + " directly from a clean checkout under Node CommonJS on a case-sensitive filesystem with standard loading, no preload, custom loader or cache changes.",
        impact:binding.path + " was a simple regular provider at merge base " + refs.base + " and is missing at head. The first require fails to resolve it.",
        fix:"Restore " + binding.path + " or update this consumer to the intended existing module.", evidence:{sha:refs.head,path,line:binding.line}});
    }
    return {findings,limitations:[...limitations]};
  } catch {
    signal?.throwIfAborted();
    return {findings:[],limitations:[...limitations,"CommonJS deletion inspection could not finish within its source or identity bounds."]};
  }
}
