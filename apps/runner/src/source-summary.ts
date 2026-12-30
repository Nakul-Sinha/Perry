import { parse } from "acorn";
import type { Snapshot } from "./contracts.ts";
import { containsSensitiveText } from "./model-context.ts";
import { historySensitive } from "./history-context.ts";
import { privateReviewPath, privateSummaryIdentifier } from "./summary-privacy.ts";
import {checkTypeScriptDeclarations, type SyntaxFile} from "./typescript-syntax.ts";

type Signature = {async: boolean; parameters: number};
const named = /^[A-Za-z_$][A-Za-z0-9_$]{0,95}$/;
const excluded = /(?:^|\/)(?:\.|node_modules\/|dist\/|build\/|coverage\/|vendor\/|generated\/)|(?:^|[\/._-])(?:credentials?|secrets?|private[-_]?key)(?:[\/._-]|$)|\.(?:min|generated|bundle)\.(?:mjs|js|tsx?)$/i;
const scope = "Source summaries cover only matched top-level named .mjs functions with simple identifier parameters; bodies, return types, default exports, generators, nested functions and methods are outside this profile.";
const jsScope = "Source summaries compare only matched top-level named .js declaration syntax with simple identifier parameters using a module grammar. Runtime module mode, bodies, return types, default exports, generators, nested functions and methods are outside this profile.";
const tsScope = "TypeScript summaries compare only unique top-level named function declaration syntax with simple identifier parameters using the bundled TypeScript 6.0.3 parser. Runtime behavior, project compiler compatibility, overloads, ambient or default exports, nested functions and methods are outside this profile.";
const unsupported = "Some source summary bindings or syntax were unsupported or ambiguous; no semantic or refactoring change was inferred. Analysis is limited to 40,000 syntax objects per file.";
const unavailable = "Some source summary evidence was unavailable or withheld by the source or sensitive-content filter.";
const budget = "Source summaries reached the 24-path, 64 KiB-per-file or 512 KiB aggregate source limit.";
const sensitive = (text: string) => containsSensitiveText(text) || historySensitive(text);

function supportedPath(path: string): boolean {
  return path.length > 0 && path.length <= 4096 && (path.endsWith(".mjs") || path.endsWith(".js") || /(?<!\.d)\.tsx?$/.test(path)) && !path.startsWith("/") && !excluded.test(path)
    && !/[\\:\x00-\x1f\x7f\p{Cf}\u2028\u2029]/u.test(path) && !sensitive(path) && !privateReviewPath(path)
    && path.split("/").every(part => part !== "" && part !== "." && part !== "..");
}

function signatures(source: string, scriptAmbiguity = false): {bindings: Map<string, Signature | null>; partial: boolean} {
  const ast = parse(source, {ecmaVersion: 2024, sourceType: "module"});
  const bindings = new Map<string, Signature | null>();
  const defaults = new Set<string>();
  let partial = false;
  let ambiguous = false;
  const add = (name: string, signature: Signature | null) => {
    if (!named.test(name) || bindings.has(name)) {partial = true; bindings.set(name, null);}
    else bindings.set(name, signature);
  };
  for (const statement of ast.body) {
    if (statement.type === "ExportDefaultDeclaration") {
      partial = true;
      const declaration = statement.declaration;
      if (declaration.type === "Identifier") defaults.add(declaration.name);
      else if ((declaration.type === "FunctionDeclaration" || declaration.type === "ClassDeclaration") && declaration.id) defaults.add(declaration.id.name);
      continue;
    }
    if (statement.type === "ExportNamedDeclaration") {
      for (const specifier of statement.specifiers) if ((specifier.exported.type === "Identifier" ? specifier.exported.name : specifier.exported.value) === "default") {
        if (!statement.source && specifier.local.type === "Identifier") defaults.add(specifier.local.name);
        partial = true;
      }
    }
    const node = statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
    if (node?.type === "FunctionDeclaration" && node.id) {
      const simple = !node.generator && node.params.every(param => param.type === "Identifier" && named.test(param.name));
      if (!simple) partial = true;
      add(node.id.name, simple ? {async: node.async, parameters: node.params.length} : null);
    } else if (node?.type === "VariableDeclaration") {
      for (const variable of node.declarations) {
        if (variable.id.type !== "Identifier") {partial = true; ambiguous = true; continue;}
        const value = variable.init;
        const callable = value?.type === "ArrowFunctionExpression" || value?.type === "FunctionExpression";
        const simple = node.kind === "const" && callable && !value.generator && (!value.id || named.test(value.id.name))
          && value.params.every(param => param.type === "Identifier" && named.test(param.name));
        if (callable && !simple) partial = true;
        add(variable.id.name, simple ? {async: value.async, parameters: value.params.length} : null);
      }
    } else if (node?.type === "ClassDeclaration") partial = true;
  }
  // A write can be nested in a sequence, conditional, loop or function body.
  // Skip uncertain bindings rather than inferring scope or execution order.
  const pending: unknown[] = [ast];
  let visited = 0;
  while (pending.length) {
    const value = pending.pop();
    if (!value || typeof value !== "object") continue;
    if (++visited > 40_000) return {bindings: new Map(), partial: true};
    if (Array.isArray(value)) {for (const child of value) pending.push(child); continue;}
    const node = value as Record<string, unknown>;
    // A .js file may run as a browser script, where a global object write or
    // dynamically evaluated code can change a top-level function binding.
    if (scriptAmbiguity && (node.type === "ThisExpression" || node.type === "Identifier" && typeof node.name === "string"
      && ["globalThis", "window", "self", "global", "document", "top", "parent", "frames", "Function", "eval", "setTimeout", "setInterval", "execScript"].includes(node.name))) {
      ambiguous = true; partial = true;
    }
    const callee = node.callee;
    if (node.type === "CallExpression" && callee && typeof callee === "object"
      && (callee as Record<string, unknown>).type === "Identifier" && (callee as Record<string, unknown>).name === "eval") {
      ambiguous = true; partial = true;
    }
    const target = node.type === "AssignmentExpression" || node.type === "ForInStatement" || node.type === "ForOfStatement"
      ? node.left : node.type === "UpdateExpression" ? node.argument : undefined;
    if (target && typeof target === "object") {
      const binding = target as Record<string, unknown>;
      if (binding.type === "Identifier" && typeof binding.name === "string" && bindings.has(binding.name)) {
        bindings.set(binding.name, null); partial = true;
      } else if (binding.type === "ObjectPattern" || binding.type === "ArrayPattern") {ambiguous = true; partial = true;}
    }
    for (const child of Object.values(node)) if (child && typeof child === "object") pending.push(child);
  }
  for (const name of defaults) bindings.set(name, null);
  return {bindings: ambiguous ? new Map() : bindings, partial};
}

export async function summarizeSourceChanges(snapshot: Snapshot, signal?: AbortSignal): Promise<{changes: string[]; limitations: string[]}> {
  signal?.throwIfAborted();
  const changes: string[] = [];
  const limitations = new Set<string>();
  let withheld = 0;
  let remaining = 512 * 1024;
  const identity={base:snapshot.base,head:snapshot.head,mergeBase:snapshot.merge_base,read:snapshot.read};
  const inventory=snapshot.changes.map(change=>({...change}));
  const same=()=>snapshot.base === identity.base && snapshot.head === identity.head && snapshot.merge_base === identity.mergeBase
    && snapshot.read === identity.read && snapshot.changes.length === inventory.length && snapshot.changes.every((change,index)=>{
      const prior=inventory[index]!;
      return change.path === prior.path && change.status === prior.status && change.previousPath === prior.previousPath && change.copied === prior.copied;
    });
  const tsFiles:SyntaxFile[] = [], tsPaths:string[] = [];
  if (snapshot.changes.length > 24) limitations.add(budget);
  const emit = (fact: string) => {
    if (sensitive(fact) || privateSummaryIdentifier(fact)) {withheld++; return;}
    if (changes.length < 6) changes.push(fact);
    else limitations.add("Source summaries omitted additional facts after the six-fact limit.");
  };
  async function read(ref: "head" | "merge_base", path: string): Promise<string | undefined> {
    signal?.throwIfAborted();
    if (remaining < 64 * 1024) {limitations.add(budget); return;}
    try {
      const blob = await snapshot.read(ref, path);
      signal?.throwIfAborted();
      if (blob.kind !== "text") {limitations.add(unavailable); return;}
      const size = Buffer.byteLength(blob.text);
      remaining -= size;
      if (size > 64 * 1024 || remaining < 0) {limitations.add(budget); return;}
      if (sensitive(blob.text) || /^\s*(?:\/\/|\/\*)[^\r\n]*(?:@generated\b|\b(?:auto-?generated|do not edit)\b)/im.test(blob.text.slice(0, 2048))) {
        limitations.add(unavailable); return;
      }
      return blob.text;
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof Error && error.name === "AbortError") throw error;
      limitations.add(unavailable);
    }
  }
  for (const change of snapshot.changes.slice(0, 24)) {
    signal?.throwIfAborted();
    if (change.status !== "modified" || change.previousPath || change.copied || !supportedPath(change.path)
      || snapshot.changes.filter(entry => entry.path === change.path).length !== 1) {
      limitations.add(change.path.endsWith(".mjs") ? "Some changed paths are outside the unique same-path .mjs source summary profile."
        : "Some changed paths are outside the unique same-path .mjs or .js source summary profile."); continue;
    }
    const isTs = /\.tsx?$/.test(change.path), isJs = change.path.endsWith(".js");
    limitations.add(isTs ? tsScope : isJs ? jsScope : scope);
    if (isTs && !same()) {limitations.add(unavailable); continue;}
    const before = await read("merge_base", change.path);
    if (before === undefined) continue;
    const after = await read("head", change.path);
    if (after === undefined) continue;
    if (isTs) {
      if (!same()) {limitations.add(unavailable); continue;}
      tsFiles.push({path:change.path,ref:"merge_base",sha:identity.mergeBase,text:before},
        {path:change.path,ref:"head",sha:identity.head,text:after});
      tsPaths.push(change.path);
      continue;
    }
    try {
      const old = signatures(before, isJs), current = signatures(after, isJs);
      if (old.partial || current.partial) limitations.add(unsupported);
      for (const name of new Set([...old.bindings.keys(), ...current.bindings.keys()])) {
        const previous = old.bindings.get(name), next = current.bindings.get(name);
        if (!previous || !next) {if (previous || next) limitations.add(unsupported); continue;}
        const label = (isJs ? "Changed declaration of " : "Changed ") + name + " in " + change.path;
        if (previous.async !== next.async) emit(label + " from " + (previous.async ? "async to sync." : "sync to async."));
        if (previous.parameters !== next.parameters) emit(label + " parameter count from " + previous.parameters + " to " + next.parameters + ".");
      }
    } catch {limitations.add(unsupported);}
    signal?.throwIfAborted();
  }
  if (tsFiles.length) {
    const result=await checkTypeScriptDeclarations({schema:1,files:tsFiles},signal ? {signal} : {});
    signal?.throwIfAborted();
    if (!same() || result.status !== "complete") limitations.add(unavailable);
    else for (const path of tsPaths) {
      const before=result.files.find(file=>file.path === path && file.ref === "merge_base");
      const after=result.files.find(file=>file.path === path && file.ref === "head");
      if (!before || !after || before.status !== "valid" || after.status !== "valid") {limitations.add(unsupported); continue;}
      if (before.partial || after.partial) limitations.add(unsupported);
      const old=new Map(before.declarations.map(item=>[item.name,item]));
      for (const current of after.declarations) {
        const prior=old.get(current.name);
        if (!prior) continue;
        if (sensitive(current.name) || privateSummaryIdentifier(current.name)) {
          if (prior.async !== current.async || prior.parameters !== current.parameters) withheld++;
          continue;
        }
        const label="Changed declaration of "+current.name+" in "+path;
        if (prior.async !== current.async) emit(label+" from "+(prior.async ? "async to sync." : "sync to async."));
        if (prior.parameters !== current.parameters) emit(label+" parameter count from "+prior.parameters+" to "+current.parameters+".");
      }
    }
  }
  if (withheld) limitations.add(withheld + " technical declaration facts were withheld by the privacy filter.");
  return {changes, limitations: [...limitations]};
}
