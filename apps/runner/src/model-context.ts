import { posix } from "node:path";
import type { Revision, Snapshot } from "./contracts.ts";
import { verifyAddedSources, verifyRenamedSources, type ContextFile } from "./model-review.ts";
import { isPlanningPath, type RepositoryPolicy } from "./repository-policy.ts";
import { indexTypeScript, typescriptIndexLimits, type TypeScriptIndexInput } from "./typescript-index.ts";
import { projectRootAliases } from "./typescript-config.ts";
import { collectHistory, historySensitive } from "./history-context.ts";
import {schemaMigrationPath, schemaMigrationText} from "./sql-context.ts";
import {privateReviewPath} from "./summary-privacy.ts";

const code = /\.(?:[cm]?[jt]sx?|py|go|rs|sql)$/i;
const sql = /\.sql$/i;
const plan = /^(?:docs\/(?:plans?\/|adr\/)[^/]+|docs\/(?:plan|project idea)|(?:plan|project idea))\.md$/i;
const excluded = /(?:^|\/)(?:\.|node_modules\/|dist\/|build\/|coverage\/|vendor\/|generated\/)|(?:^|[\/._-])(?:credentials?|secrets?|private[-_]?key)(?:[\/._-]|$)/i;
const sensitive = /-----BEGIN [^-\n]*PRIVATE KEY-----|\b(?:sk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{25,}|github_pat_[A-Za-z0-9_]{30,}|AKIA[A-Z0-9]{16})\b/;

export function questionPath(path: string, policy?: RepositoryPolicy): boolean {
  return !excluded.test(path) && !privateReviewPath(path) && ((code.test(path) && !sql.test(path)) || (policy ? isPlanningPath(path, policy) : plan.test(path)) || /(?:^|\/)README\.md$/i.test(path));
}
export function containsSensitiveText(text: string): boolean { return sensitive.test(text) || historySensitive(text); }

export const compilerSourcePath = (path: string) => /\.(?:[cm]?[jt]s|[jt]sx)$/.test(path) && !excluded.test(path) && !containsSensitiveText(path) && !privateReviewPath(path);

// Offsets refer to the original UTF16 text. Masking strings and comments keeps
// retrieval queries away from examples without changing their source positions.
export function sourceQueries(files: {path: string; text: string}[], names?: readonly string[], primaryPaths?: ReadonlySet<string>) {
  const wanted = names && new Set(names.map(name => name.toLowerCase()));
  const entries = files.map(file => ({...file, syntax: file.text.replace(/\x60(?:\\[\s\S]|[^\x60\\])*\x60|"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g,
    token => " ".repeat(token.length))}));
  const selected: {path: string; offset: number; name: string; primary: boolean}[] = [];
  for (const file of entries) {
    for (const match of file.syntax.matchAll(/\bexport\s+(?:default\s+)?(?:async\s+)?(?:function|class|interface|type|enum|const|let|var)\s+([A-Za-z_$][\w$]*)/g)) {
      const name = match[1]!;
      if (!wanted || wanted.has(name.toLowerCase())) selected.push({path: file.path, name: name.toLowerCase(), primary: !primaryPaths || primaryPaths.has(file.path),
        offset: match.index + match[0].lastIndexOf(name)});
    }
  }
  if (wanted) {
    // Other occurrences detect unresolved names. Their separate symbols do
    // not become evidence for the selected changed declaration.
    const declared = new Set(selected.map(item => item.name));
    const seen = new Set(selected.map(item => item.path + ":" + item.name));
    for (const file of entries) for (const match of file.syntax.matchAll(/[A-Za-z_$][\w$]*/g)) {
      const name = match[0].toLowerCase(), key = file.path + ":" + name;
      if (!wanted.has(name) || seen.has(key)) continue;
      seen.add(key);
      selected.push({path: file.path, name, offset: match.index, primary: primaryPaths ? primaryPaths.has(file.path) : !declared.has(name)});
    }
  }
  return {queries: selected.slice(0, typescriptIndexLimits.queries).map(({path, offset}, i) => ({id: "symbol:" + i, path, offset})),
    primaryIds: selected.slice(0, typescriptIndexLimits.queries).flatMap((entry, i) => entry.primary ? ["symbol:" + i] : []),
    truncated: selected.length > typescriptIndexLimits.queries};
}

export async function compilerContext(snapshot: Snapshot, files: {path: string; text: string}[], query: ReturnType<typeof sourceQueries>, signal?: AbortSignal) {
  const limitations: string[] = [];
  let aliases: TypeScriptIndexInput["aliases"] = [];
  let materialGap = query.truncated;
  if (query.truncated) limitations.push("Compiler symbol queries exceeded the 32-query budget.");
  try {
    const config = await snapshot.read("head", "tsconfig.json");
    signal?.throwIfAborted();
    if (config.kind === "text") {
      const projected = projectRootAliases(config.text);
      aliases = projected.aliases.filter(alias => !containsSensitiveText(alias.pattern) && !alias.targets.some(path => containsSensitiveText(path)));
      if (aliases.length !== projected.aliases.length) {
        materialGap = true;
        limitations.push("Some TypeScript alias configuration was withheld by the sensitive-content filter.");
      }
      if (projected.gaps.length) {
        materialGap = true;
        limitations.push("Root TypeScript configuration gaps: " + projected.gaps.join(", ") + ".");
      }
    } else if (config.kind !== "missing") {
      materialGap = true;
      limitations.push("The pinned root TypeScript alias configuration was unavailable.");
    }
  } catch {
    signal?.throwIfAborted(); materialGap = true;
    limitations.push("The pinned root TypeScript alias configuration was unavailable.");
  }
  const indexed = await indexTypeScript({schema: 1, ref: "head", sha: snapshot.head, files, queries: query.queries, aliases}, signal ? {signal} : {});
  signal?.throwIfAborted();
  const gaps = indexed.gaps.filter(gap => gap !== "type_libraries_omitted");
  if (gaps.length) {
    materialGap = true;
    limitations.push("Compiler context gaps: " + gaps.join(", ") + ". Exact source search remains a fallback.");
  }
  limitations.push("Compiler relationships cover only supplied bounded source. Type libraries, full typechecking and dynamic call reachability are not included.");
  return {indexed, limitations, materialGap};
}

// These selectors help retrieve evidence; they do not establish semantic links.
function pythonNames(text: string) {
  const fallback = (ambiguity:"formatted" | "lexical") => {
    // Python normalizes identifiers to NFKC. Raw text is a retrieval-only
    // over-approximation, including words in comments and strings.
    const raw = text.normalize("NFKC");
    if (raw.length > 64 * 1024) return {words:new Set<string>(), symbols:[] as string[], imports:[] as string[], ambiguity:"unsearchable" as const};
    return {words:new Set(raw.match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? []),
      symbols:[...raw.matchAll(/^[ \t]*(?:async[ \t]+)?(?:def|class)[ \t]+([A-Za-z_][A-Za-z0-9_]*)\b/gm)].map(match => match[1]!),
      imports:[] as string[], ambiguity};
  };
  const masked = text.split("");
  let ambiguous = false;
  for (let i = 0; i < text.length;) {
    const ch = text[i]!;
    if (ch === "#") {
      while (i < text.length && text[i] !== "\n" && text[i] !== "\r") masked[i++] = " ";
      continue;
    }
    if (ch === "'" || ch === '"') {
      let start = i;
      while (start > 0 && /[A-Za-z]/.test(text[start - 1]!) && i - start < 3) start--;
      const prefix = text.slice(start, i).toLowerCase();
      if (prefix && ((start > 0 && /[A-Za-z0-9_]/.test(text[start - 1]!))
        || !["r", "u", "b", "f", "br", "rb", "fr", "rf"].includes(prefix))) return fallback("lexical");
      // Formatted strings contain expressions with their own nested Python
      // grammar. Do not guess which apparent quotes terminate them.
      if (prefix.includes("f")) return fallback("formatted");
      const triple = text.slice(i, i + 3) === ch.repeat(3), width = triple ? 3 : 1;
      let closed = false;
      for (let n = 0; n < width; n++) masked[i++] = " ";
      while (i < text.length) {
        if (text[i] === "\\") {
          masked[i++] = " ";
          if (i < text.length) {if (text[i] !== "\n" && text[i] !== "\r") masked[i] = " "; i++;}
          continue;
        }
        if (text.slice(i, i + width) === ch.repeat(width)) {
          for (let n = 0; n < width; n++) masked[i++] = " ";
          closed = true; break;
        }
        if (!triple && (text[i] === "\n" || text[i] === "\r")) break;
        if (text[i] !== "\n" && text[i] !== "\r") masked[i] = " ";
        i++;
      }
      if (!closed) return fallback("lexical");
      continue;
    }
    if (ch === "\\" && (text[i + 1] === "\n" || text[i + 1] === "\r")) ambiguous = true;
    if (ch.charCodeAt(0) > 127) ambiguous = true;
    i++;
  }
  if (ambiguous) return fallback("lexical");
  const syntax = masked.join("");
  const words = new Set(syntax.match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? []);
  const symbols = [...syntax.matchAll(/^[ \t]*(?:async[ \t]+)?(?:def|class)[ \t]+([A-Za-z_][A-Za-z0-9_]*)\b/gm)].map(match => match[1]!);
  return {words, symbols, imports:[] as string[], ambiguity:undefined};
}

function sourceNames(text: string, path: string) {
  if (sql.test(path)) return {words:new Set<string>(), symbols:[] as string[], imports:[] as string[], ambiguity:undefined};
  if (path.toLowerCase().endsWith(".py")) return pythonNames(text);
  const clean = text.replace(/\x60(?:\\[\s\S]|[^\x60\\])*\x60|"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g,
    token => token.startsWith("/") || token.startsWith(String.fromCharCode(96)) ? " " : token);
  const syntax = clean.replace(/"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'/g, " ");
  const words = new Set(syntax.match(/[A-Za-z_$][\w$]*/g) ?? []);
  const symbols = [...syntax.matchAll(/\b(?:function|class|interface|type|enum)\s+([A-Za-z_$][\w$]*)|\bexport\s+(?:declare\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)/g)]
    .map(match => match[1] ?? match[2]!);
  const imports: string[] = [];
  for (const match of clean.matchAll(/(?:^|[;\n])[ \t]*(import|export)\b/g)) {
    const literal = /^([^;"'\x60]*)(["'])(\.{1,2}\/[^"'\r\n]+)\2/.exec(clean.slice(match.index + match[0].length));
    if (!literal) continue;
    const clause = literal[1]!.trim();
    if ((!clause && match[1] === "import") || (/^[\w${},*\s]+$/.test(clause) && /\bfrom$/.test(clause))) imports.push(literal[3]!);
  }
  return {words, symbols, imports, ambiguity:undefined};
}

function localTarget(path: string, specifier: string, inventory: Set<string>): string | undefined {
  if (!specifier.split("/").every(part => /^(?:\.{1,2}|[A-Za-z0-9_$.-]+)$/.test(part))) return;
  const target = posix.join(posix.dirname(path), specifier);
  if (target.startsWith("../") || posix.isAbsolute(target) || excluded.test(target)) return;
  const extensions = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];
  const alternatives = [target];
  if (/\.[cm]?jsx?$/.test(target)) {
    const mapped = target.endsWith(".mjs") ? [".mts"] : target.endsWith(".cjs") ? [".cts"]
      : target.endsWith(".jsx") ? [".tsx"] : [".ts", ".tsx"];
    alternatives.push(...mapped.map(ext => target.replace(/\.[cm]?jsx?$/, ext)));
  }
  if (!posix.extname(target)) alternatives.push(...extensions.map(ext => target + ext), ...extensions.map(ext => target + "/index" + ext));
  return alternatives.find(name => inventory.has(name) && code.test(name) && !excluded.test(name));
}

export async function collectContext(snapshot: Snapshot, policy?: RepositoryPolicy, signal?: AbortSignal, changedOffset = 0) {
  const planningPath = (path: string) => policy ? isPlanningPath(path, policy) : plan.test(path);
  const files: ContextFile[] = [];
  const paths = new Set<string>();
  const limitations = new Set<string>();
  const textCache = new Map<string, string | null>();
  let planningGap = false;
  let compilerGap = false;
  let sourceGap = false;
  let remaining = 48 * 1024;
  async function read(ref: Revision, path: string): Promise<string | null> {
    signal?.throwIfAborted();
    if (containsSensitiveText(path) || privateReviewPath(path)) {sourceGap = true; limitations.add("Some source paths were withheld by the sensitive-content filter."); return null;}
    const key = ref + ":" + path;
    if (textCache.has(key)) return textCache.get(key)!;
    let text: string | null = null;
    try {
      const blob = await snapshot.read(ref, path);
      signal?.throwIfAborted();
      if (blob.kind !== "text") {sourceGap = true; limitations.add("Some source context was unavailable at its pinned revision.");}
      else if (Buffer.byteLength(blob.text) > 12 * 1024 || containsSensitiveText(blob.text)
        || (sql.test(path) && (!schemaMigrationPath(path) || !schemaMigrationText(blob.text)))) {
        sourceGap = true;
        limitations.add("Some source was withheld by the size or sensitive-content filter.");
      } else text = blob.text;
    } catch { signal?.throwIfAborted(); sourceGap = true; limitations.add("Some source context was unavailable at its pinned revision."); }
    textCache.set(key, text);
    return text;
  }
  async function add(ref: Revision, path: string, changed: boolean) {
    const key = ref + ":" + path;
    if (paths.has(key) || excluded.test(path) || !(code.test(path) || planningPath(path))) return;
    if (containsSensitiveText(path) || privateReviewPath(path)) {sourceGap = true; limitations.add("Some source paths were withheld by the sensitive-content filter."); return;}
    paths.add(key);
    if (files.length >= 24 || remaining <= 0) {
      sourceGap = true;
      limitations.add("Some files exceeded the model context budget.");
      return;
    }
    const text = await read(ref, path);
    if (text === null) return;
    if (/\.cjs$/i.test(path) && historySensitive(text)) {
      sourceGap = true;
      limitations.add("Some CommonJS source was withheld by the sensitive-content filter.");
      return;
    }
    const size = Buffer.byteLength(text);
    if (size > remaining) {
      sourceGap = true;
      limitations.add("Some files exceeded the model context budget.");
      return;
    }
    remaining -= size;
    files.push({ ref, path, changed, sha: snapshot[ref], text });
  }

  const changedPaths = new Set(snapshot.changes.map(change => change.path));
  const interesting = snapshot.changes.filter(change => code.test(change.path) && !excluded.test(change.path) && !containsSensitiveText(change.path) && !privateReviewPath(change.path));
  const validOffset = Number.isSafeInteger(changedOffset) && changedOffset >= 0
    && (changedOffset === 0 || changedOffset < interesting.length);
  const selectedChanges = validOffset ? interesting.slice(changedOffset, changedOffset + 6) : [];
  const hasMoreChanged = validOffset && changedOffset + selectedChanges.length < interesting.length;
  if (!validOffset) {sourceGap = true; limitations.add("The requested changed-source batch is unavailable.");}
  if (snapshot.changes.some(change => code.test(change.path) && !excluded.test(change.path) && (containsSensitiveText(change.path) || privateReviewPath(change.path)))) {
    sourceGap = true;
    limitations.add("Some source paths were withheld by the sensitive-content filter.");
  }
  if (selectedChanges.length < interesting.length) {
    sourceGap = true;
    limitations.add("Some changed paths exceeded the six-path context limit or belong to another batch. Cross-batch dependencies may be missing.");
  }
  for (const change of selectedChanges) {
    if (sql.test(change.path)) {
      sourceGap = true;
      limitations.add("SQL migration context is restricted to a narrow schema profile. Dialect, database state, cross-language use and runtime behavior are not verified; screening cannot prove identifiers contain no private information.");
    }
    if (change.status !== "deleted") await add("head", change.path, true);
    if (change.status !== "added" || change.previousPath) await add("merge_base", change.previousPath ?? change.path, true);
  }
  try {
    if (!snapshot.listPaths) throw new Error("Missing source inventory.");
    const approved = await snapshot.listPaths("base");
    const plans = approved.filter(name => planningPath(name) && !excluded.test(name)).sort();
    if (!plans.length && policy?.review.planningPaths) {
      planningGap = true;
      limitations.add("The approved planning selectors matched no available base documents.");
    }
    if (plans.length > 4) {planningGap = true; limitations.add("Some approved plans exceeded the four-plan context limit.");}
    for (const path of plans.slice(0, 4)) {
      await add("base", path, false);
      if (!files.some(file => file.ref === "base" && file.path === path)) planningGap = true;
    }
    const inventory = await snapshot.listPaths("head");
    if (inventory.some(path => code.test(path) && !excluded.test(path) && (containsSensitiveText(path) || privateReviewPath(path)))) {
      sourceGap = true;
      limitations.add("Some source paths were withheld by the sensitive-content filter.");
    }
    const head = new Set(inventory.filter(path => code.test(path) && !excluded.test(path) && !containsSensitiveText(path) && !privateReviewPath(path)));
    const seeds = files.filter(file => file.changed);
    const candidates = [...head].filter(path => !changedPaths.has(path) && !sql.test(path));
    if (seeds.length && candidates.length && (remaining <= 0 || files.length >= 24)) {
      sourceGap = true;
      limitations.add("Related-source search was skipped because the model context budget was exhausted.");
    }
    if (seeds.length && remaining > 0 && files.length < 24) {
      const gapForPython = () => {
        sourceGap = true;
        limitations.add("Python source retrieval was limited by ambiguous strings, identifiers or line continuations.");
      };
      const extract = (file: {path:string; text:string}) => {
        const names = sourceNames(file.text, file.path);
        if (names.ambiguity === "unsearchable") gapForPython();
        if (names.ambiguity) limitations.add("Ambiguous Python source uses raw identifier retrieval hints, which do not prove caller relationships.");
        return names;
      };
      const named = [...new Set(seeds.flatMap(file => {
        const names = extract(file);
        if (names.ambiguity) gapForPython();
        return names.symbols;
      }))];
      if (named.length > 32) {sourceGap = true; limitations.add("Named-symbol search exceeded its 32-name limit.");}
      const symbols = new Set(named.slice(0, 32));
      let fallbackSymbols = symbols;
      const selected = new Set(seeds.map(file => file.path));
      const targets = new Set([...head, ...selected]);
      const direct = new Set(seeds.filter(file => file.ref === "head").flatMap(file => extract(file).imports
        .map(specifier => localTarget(file.path, specifier, targets)).filter(path => path !== undefined)));
      const test = /(?:^|\/)(?:__tests__|tests?)\/|[.-](?:test|spec)\.[^.]+$/i;
      const priority = (path: string) => (direct.has(path) ? 4 : 0) + (test.test(path) ? 1 : 0);
      candidates.sort((a, b) => priority(b) - priority(a) || a.localeCompare(b));
      if (candidates.length > 64) {sourceGap = true; limitations.add("Related-source search exceeded its 64-file scan limit.");}
      let searchBytes = 512 * 1024;
      const related: {path: string; text: string; words: Set<string>; targets: Set<string>; ambiguity?: "formatted" | "lexical" | "unsearchable" | undefined}[] = [];
      for (const path of candidates.slice(0, 64)) {
        const text = await read("head", path);
        if (text === null) continue;
        const size = Buffer.byteLength(text);
        if (size > searchBytes) {
          sourceGap = true;
          limitations.add("Related-source search exceeded its 512 KiB indexing budget.");
          continue;
        }
        searchBytes -= size;
        const names = extract({path, text});
        related.push({path, text, words: names.words, ambiguity:names.ambiguity, targets: new Set(names.imports
          .map(specifier => localTarget(path, specifier, targets)).filter(target => target !== undefined))});
      }
      const pool = [...seeds.filter(file => file.ref === "head"), ...related].filter(file => compilerSourcePath(file.path));
      const compilerFiles = pool.slice(0, typescriptIndexLimits.files).map(({path, text}) => ({path, text}));
      const compilerSelected = new Set<string>();
      if (pool.length > compilerFiles.length) {
        compilerGap = true;
        limitations.add("Compiler source selection exceeded the 64-file index budget. Remaining source uses heuristic fallback.");
      }
      if (compilerFiles.length) {
        const seedPaths = new Set(seeds.filter(file => file.ref === "head").map(file => file.path));
        const queries = sourceQueries(compilerFiles, [...symbols], seedPaths);
        const compiled = await compilerContext(snapshot, compilerFiles, queries, signal);
        for (const note of compiled.limitations) limitations.add(note);
        compilerGap ||= compiled.materialGap;
        if (compiled.indexed.status === "complete" && !compiled.materialGap) {
          const queriedNames = new Set(queries.queries.filter(query => queries.primaryIds.includes(query.id)).map(query => compilerFiles.find(file => file.path === query.path)!.text
            .slice(query.offset).match(/^[A-Za-z_$][\w$]*/)?.[0]));
          fallbackSymbols = new Set([...symbols].filter(name => !queriedNames.has(name)));
        }
        for (const span of compiled.indexed.relations) if (queries.primaryIds.includes(span.queryId)) compilerSelected.add(span.path);
        for (const edge of compiled.indexed.imports) {
          related.find(file => file.path === edge.path)?.targets.add(edge.targetPath);
          if (seedPaths.has(edge.path)) {direct.add(edge.targetPath); compilerSelected.add(edge.targetPath);}
        }
      }
      for (let depth = 0; depth < 3; depth++) {
        const next = related.filter(file => !selected.has(file.path) && (direct.has(file.path)
          || [...file.targets].some(target => selected.has(target))
          || related.some(caller => selected.has(caller.path) && caller.targets.has(file.path))
          || (depth === 0 && [...(file.path.toLowerCase().endsWith(".py") ? symbols : fallbackSymbols)].some(symbol => file.words.has(symbol)))));
        for (const file of next) selected.add(file.path);
      }
      for (const path of compilerSelected) selected.add(path);
      for (const file of related.sort((a, b) => Number(compilerSelected.has(b.path)) - Number(compilerSelected.has(a.path)))) {
        if (selected.has(file.path)) {
          if (file.ambiguity) gapForPython();
          await add("head", file.path, false);
        }
      }
    }
  } catch {
    signal?.throwIfAborted();
    planningGap = true;
    limitations.add("The repository inventory was unavailable for related source or approved plans.");
  }
  limitations.add("Model context is limited to 24 files and 48 KiB, including six changed paths, four base plans and three local relationship hops.");
  limitations.add("Exact source search remains a heuristic fallback for unavailable module aliases and symbol relations; dynamic imports and dynamic dispatch are not resolved, and recent Git history is limited to separately labeled pre-change excerpts.");
  const additions = await verifyAddedSources(snapshot, files);
  signal?.throwIfAborted();
  for (const gap of additions.limitations) limitations.add(gap);
  const renames = await verifyRenamedSources(snapshot, files, signal);
  signal?.throwIfAborted();
  for (const gap of renames.limitations) limitations.add(gap);
  if (snapshot.changes.some(change => change.status === "added")) {
    limitations.add("Exact copies and detected renames are not verified additions. Only host-verified rename mappings can establish old-path source; other moved logic still requires independent introduction evidence.");
  }
  if (snapshot.changes.some(change => change.status === "deleted")) {
    limitations.add("Model findings for deleted source are not supported by the current head-citation contract.");
  }
  const history = await collectHistory(snapshot, files.filter(file => file.ref === "head" && file.changed)
    .map(file => snapshot.changes.find(change => change.path === file.path)?.previousPath ?? file.path), signal);
  for (const note of history.limitations) limitations.add(note);
  return { files, history, limitations: [...limitations], addedProof: additions.proof, renamedProof: renames.proof, hasMoreChanged,
    omittedChangedSources: selectedChanges.length < interesting.length,
    materialGap: planningGap || compilerGap || sourceGap || additions.limitations.length > 0 || renames.limitations.length > 0 };
}
