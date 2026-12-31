import type { Revision, Snapshot } from "./contracts.ts";
import { compilerContext, compilerSourcePath, containsSensitiveText, questionPath, sourceQueries } from "./model-context.ts";
import { typescriptIndexLimits } from "./typescript-index.ts";
import { isPlanningPath, type RepositoryPolicy } from "./repository-policy.ts";
import { anthropicBackend } from "./model-review.ts";
import { NativeClaudeUnavailable } from "./native-claude.ts";
import { collectHistory, historicalQuestion, historyPath, payloadWithHistory, type HistoryExcerpt } from "./history-context.ts";
import {answerDependency, dependencyQuestion} from "./dependency-answer.ts";
import {summarizeSourceChanges} from "./source-summary.ts";
import {privateIdentifierText,privateReviewPath} from "./summary-privacy.ts";

const stop = new Set("what where when why how who does do did is are was were has have it its in to at as of be by for on the a an and or with that this which file code about from tell me show would could can please function repo repository".split(" "));
type Excerpt = { path: string; ref: Revision; sha: string; line: number; endLine: number; text: string; score: number };

// A value can be sensitive without a provider-specific key prefix. Withhold
// the whole excerpt or question when it contains an explicit literal value.
function sensitive(text: string) {
  return containsSensitiveText(text)
    || /\b(?:password|passwd|secret|(?:api|access|auth|private)[-_]?(?:key|token)|client[-_]?secret)["']?\s*[:=]\s*["'][^"'\r\n]{1,}["']/i.test(text)
    || /\b(?:authorization\s*:\s*(?:basic|bearer)\s+[^\s"']+|https?:\/\/[^\s/:@]+:[^\s/@]+@)/i.test(text);
}

// Check bounded fragments together as well as alone. A credential can span
// separate source excerpts or the answer and a cited excerpt.
function sensitiveParts(parts: readonly string[]): boolean {
  if (parts.length > 48) return true;
  if (parts.some(sensitive) || sensitive(parts.join("")) || sensitive(parts.join("\n"))) return true;
  for (let i = 0; i < parts.length; i++) {
    let contiguous = "";
    for (let j = i; j < parts.length; j++) {
      contiguous += parts[j]!;
      if (sensitive(contiguous)) return true;
      if (i !== j && (sensitive(parts[i]! + parts[j]!) || sensitive(parts[j]! + parts[i]!))) return true;
    }
  }
  return false;
}

// Source and provider text are displayed literally, including Markdown, mentions and links.
function literal(text: string) {
  const line = text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").trim();
  const width = Math.max(0, ...Array.from(line.matchAll(/`+/g), item => item[0].length)) + 1;
  const fence = "`".repeat(width);
  return fence + " " + line + " " + fence;
}

// Only direct, single-purpose inventory requests use Git metadata as the answer.
type InventoryRequest = {kind:"list" | "count"; status?:"added" | "modified" | "deleted"};
function inventoryQuestion(question: string): InventoryRequest | undefined {
  const text = question.trim().toLowerCase().replace(/[?!]+$/, "").replace(/\s+/g, " ");
  const scope = "(?: (?:in|on|by|for) (?:this|the) (?:pr|pull request|change))?";
  const filtered = new RegExp("^(?:(which|what)|how many) files (?:(?:were|are|have been) )(added|modified|deleted)" + scope + "$").exec(text);
  if (filtered) return {kind:filtered[1] ? "list" : "count", status:filtered[2] as "added" | "modified" | "deleted"};
  if (new RegExp("^how many files (?:(?:were|are|have been) )?changed" + scope + "$").test(text)) return {kind:"count"};
  if (new RegExp("^(?:which|what) files (?:(?:were|are|have been) )?changed" + scope + "$").test(text)
    || /^(?:which|what) files did (?:this|the) (?:pr|pull request|change) change$/.test(text)
    || new RegExp("^(?:please )?(?:list|show)(?: me)? (?:the )?(?:changed files|files (?:that )?(?:(?:were|are) )?changed)" + scope + "$").test(text)) return {kind:"list"};
}

function inventoryPathValid(path: unknown): path is string {
  return typeof path === "string" && !!path && path.length <= 4096 && !path.startsWith("/")
    && !/[\\:\x00-\x1f\x7f\p{Cf}\u2028\u2029\uD800-\uDFFF]/u.test(path)
    && path.split("/").every(part => !!part && part !== "." && part !== ".." && part.toLowerCase() !== ".git");
}

function inventoryPath(path: string): boolean {
  if (sensitive(path)) return false;
  const excluded = /^(?:node_modules|vendor|dist|build|coverage|generated|evals?|evaluation|fixtures?)$/i;
  const privateName = /(?:^|[._-])(?:credentials?|secrets?|passwords?|passwd|(?:api|access|auth|private)[_-]?(?:keys?|tokens?))(?=$|[._-])/i;
  return path.split("/").every(part => !part.startsWith(".") && !excluded.test(part) && !privateName.test(part));
}

const invalidInventory = "## Perry answer\n\nThe pinned changed-path inventory could not be verified.";
function inventoryAnswer(snapshot: Snapshot, request: InventoryRequest): string {
  const unavailable = invalidInventory;
  const id = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
  if (!id.test(snapshot.merge_base) || !id.test(snapshot.head) || snapshot.merge_base.length !== snapshot.head.length
    || !Array.isArray(snapshot.changes) || snapshot.changes.length > 256
    || (snapshot.merge_base === snapshot.head && snapshot.changes.length !== 0)) return unavailable;
  const entries = snapshot.changes;
  const seen = new Set<string>();
  for (const change of entries) {
    if (!change || !inventoryPathValid(change.path) || seen.has(change.path)
      || !["added", "modified", "deleted", "type_changed"].includes(change.status)
      || (change.previousPath !== undefined && (!inventoryPathValid(change.previousPath) || change.status !== "added" || change.previousPath === change.path))
      || (change.copied !== undefined && (change.copied !== true || !change.previousPath))) return unavailable;
    seen.add(change.path);
  }
  const renameSources = new Set<string>();
  for (const change of entries) if (change.previousPath && !change.copied) {
    if (renameSources.has(change.previousPath)
      || !entries.some(other => other.path === change.previousPath && other.status === "deleted")) return unavailable;
    renameSources.add(change.previousPath);
  }
  const selected = request.status ? entries.filter(change => request.status === "added"
    ? change.status === "added" && (!change.previousPath || change.copied)
    : request.status === "deleted" ? change.status === "deleted" && !renameSources.has(change.path)
      : change.status === "modified") : entries;
  const heading = "## Perry answer\n\n" + (request.status ? request.status[0]!.toUpperCase() + request.status.slice(1) : "Changed")
    + " path entries between merge base " + literal(snapshot.merge_base) + " and head " + literal(snapshot.head) + ": " + selected.length
    + (request.status ? ".\n\nRenames and type changes are excluded; copied destinations count as additions."
      : ".\n\nRename sources and destinations count as separate path entries.");
  if (request.kind === "count" || !selected.length) return heading;
  const lines: string[] = [], displayedPaths: string[] = [];
  let withheld = 0, truncated = 0, bytes = Buffer.byteLength(heading);
  for (const change of selected) {
    if (!inventoryPath(change.path) || (change.previousPath !== undefined && !inventoryPath(change.previousPath))) {withheld++; continue;}
    const verb = change.previousPath ? (change.copied ? "Copied" : "Renamed")
      : ({added:"Added", modified:"Modified", deleted:"Deleted", type_changed:"Type changed"} as const)[change.status];
    const line = "- " + verb + " " + literal(change.path) + (change.previousPath ? " from " + literal(change.previousPath) : "");
    const size = Buffer.byteLength(line) + 1;
    if (lines.length >= 20 || bytes + size > 5800) {truncated++; continue;}
    lines.push(line); displayedPaths.push(change.path, ...(change.previousPath ? [change.previousPath] : [])); bytes += size;
  }
  if (sensitiveParts(displayedPaths)) return unavailable;
  const omitted = withheld || truncated ? "\n\n" + withheld + " path entries withheld by the privacy filter; " + truncated + " omitted by display limits." : "";
  return heading + (lines.length ? "\n\n" + lines.join("\n") : "") + omitted;
}

async function summarizePr(snapshot:Snapshot, policy:RepositoryPolicy | undefined, signal?:AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  const inventory = inventoryAnswer(snapshot,{kind:"list"});
  if (inventory === invalidInventory) return inventory;
  const identity = {base:snapshot.base, mergeBase:snapshot.merge_base, head:snapshot.head, read:snapshot.read};
  const changes = snapshot.changes.map(change => ({...change}));
  const same = () => snapshot.base === identity.base && snapshot.merge_base === identity.mergeBase && snapshot.head === identity.head
    && snapshot.read === identity.read && snapshot.changes.length === changes.length && snapshot.changes.every((item,index) => {
      const prior=changes[index]!;
      return item.path === prior.path && item.status === prior.status && item.previousPath === prior.previousPath && item.copied === prior.copied;
    });
  const eligible = changes.filter(change => inventoryPath(change.path) && (!change.previousPath || inventoryPath(change.previousPath))
    && !(policy && isPlanningPath(change.path,policy)));
  const facts = await summarizeSourceChanges({...snapshot,changes:eligible},signal);
  signal?.throwIfAborted();
  if (!same()) return invalidInventory;
  let bytes = Buffer.byteLength(inventory), omitted = 0, withheld = 0;
  const lines:string[] = [], displayedFacts:string[] = [];
  for (const fact of facts.changes) {
    if (/password|passwd|secret|token|credential|private[-_]?key|authorization/i.test(fact)) {withheld++; continue;}
    const line = "- " + literal(fact);
    if (bytes + Buffer.byteLength(line) > 8500) {omitted++; continue;}
    lines.push(line); displayedFacts.push(fact); bytes += Buffer.byteLength(line);
  }
  if (displayedFacts.length > 47 || sensitiveParts([inventory, ...displayedFacts])) return invalidInventory;
  return inventory + "\n\nPartial technical summary of supported declaration changes:" + (lines.length ? "\n\n" + lines.join("\n")
    : " No eligible declaration facts were established.") + (omitted ? "\n\nSome technical facts exceeded the display limit." : "")
    + (withheld || facts.limitations.some(item => /withheld by the privacy filter/i.test(item)) ? "\n\nSome technical facts were withheld by the privacy filter." : "")
    + "\n\nThis is a partial summary. Unsupported files, function bodies, behavior and other changes may be omitted.";
}

// Only explicit pull-request comparisons use this route. Earlier history is a
// different question and must never be treated as the current PR delta.
function comparisonQuestion(question:string, scope:"issue" | "comparison"): boolean {
  const wording = question.replace(/[A-Za-z0-9_./-]+\.(?:[cm]?[jt]sx?|py|go|rs)\b/gi, "file");
  const multipart = (wording.match(/\?/g)?.length ?? 0) > 1 || /\b(?:and|also|plus|then)\b/i.test(wording.replace(/before and after/ig, "comparison"));
  const explicit = /\b(?:pr|pull request|this change)\b/i.test(wording);
  const implicit = scope === "comparison" && /[A-Za-z0-9_./-]+\.(?:[cm]?[jt]sx?|py|go|rs)\b/i.test(question);
  return (explicit || implicit)
    && (/\b(?:chang(?:e|ed|es)|modif(?:y|ied|ies)|differ(?:ence|ent)?|compar(?:e|ison)|before and after|new)\b/i.test(wording)
      || (explicit && /\b(?:did|does)\b/i.test(wording)))
    && (multipart || !/\b(?:history|historical|previously|earlier|prior to|before (?:this|the) (?:pr|pull request|change))\b/i.test(wording));
}

async function comparisonAnswer(snapshot:Snapshot, question:string, model:string | undefined, connect:typeof anthropicBackend,
  policy:RepositoryPolicy | undefined, signal:AbortSignal | undefined, scope:"issue" | "comparison"):Promise<string> {
  const unavailable = "## Perry answer\n\nThe requested PR comparison could not be established. This comparison supports one named, modified source file with one contiguous block of up to eight changed nonblank lines; pure additions and removals also need a unique unchanged adjacent line. Broader or multipart changes are unavailable.";
  if (scope === "issue") return "## Perry answer\n\nA pull request comparison is unavailable for an issue. Ask this question on a pull request.";
  if (/\b(?:why|intent|intention|purpose|impact|consequence|effect|affect|cause|reason|safe|security|performance)\b/i.test(question.replace(/[A-Za-z0-9_./-]+\.(?:[cm]?[jt]sx?|py|go|rs)\b/gi, "file"))) return unavailable;
  const wording = question.replace(/[A-Za-z0-9_./-]+\.(?:[cm]?[jt]sx?|py|go|rs)\b/gi, "file");
  if ((wording.match(/\?/g)?.length ?? 0) > 1 || /\b(?:and|also|plus|then)\b/i.test(wording.replace(/before and after/ig, "comparison"))) return unavailable;
  const id = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
  if (!id.test(snapshot.merge_base) || !id.test(snapshot.head) || snapshot.merge_base.length !== snapshot.head.length
    || snapshot.merge_base === snapshot.head || !Array.isArray(snapshot.changes) || snapshot.changes.length > 256) return unavailable;
  const original = snapshot.changes.map(change => ({...change}));
  if (original.some(change => !inventoryPathValid(change.path)) || new Set(original.map(change => change.path)).size !== original.length) return unavailable;
  const named = question.match(/[A-Za-z0-9_./-]+\.(?:[cm]?[jt]sx?|py|go|rs)\b/gi) ?? [];
  const tokens = [...new Set(named)];
  if (tokens.length !== 1) return unavailable;
  const target = tokens[0]!;
  const matches = original.filter(change => change.path === target || (!target.includes("/") && change.path.split("/").at(-1) === target));
  if (matches.length !== 1) return unavailable;
  const change = matches[0]!;
  if (change.status !== "modified" || change.previousPath || change.copied || !inventoryPath(change.path)
    || !questionPath(change.path, policy) || (policy && isPlanningPath(change.path, policy))) return unavailable;
  const refs = {head:snapshot.head, merge_base:snapshot.merge_base, read:snapshot.read};
  const same = () => snapshot.head === refs.head && snapshot.merge_base === refs.merge_base && snapshot.read === refs.read
    && snapshot.changes.length === original.length && snapshot.changes.every((item, index) => {
      const expected = original[index]!;
      return item.path === expected.path && item.status === expected.status && item.previousPath === expected.previousPath && item.copied === expected.copied;
    });
  try {
    signal?.throwIfAborted();
    const before = await snapshot.read("merge_base", change.path);
    signal?.throwIfAborted();
    const after = await snapshot.read("head", change.path);
    signal?.throwIfAborted();
    if (!same() || before.kind !== "text" || after.kind !== "text" || sensitive(before.text) || sensitive(after.text)
      || Buffer.byteLength(before.text) > 8192 || Buffer.byteLength(after.text) > 8192
      || /\r(?!\n)|[\u2028\u2029]/u.test(before.text + after.text)) return unavailable;
    const oldLines = before.text.split(/\r?\n/), newLines = after.text.split(/\r?\n/);
    if (oldLines.at(-1) === "") oldLines.pop();
    if (newLines.at(-1) === "") newLines.pop();
    if (before.text === after.text) return "## Perry answer\n\nThe pinned file has no textual differences between merge base "
      + literal(refs.merge_base) + " and head " + literal(refs.head) + ": " + literal(change.path) + ".";
    if (!oldLines.length || !newLines.length || before.text.endsWith("\n") !== after.text.endsWith("\n")) return unavailable;
    const oldEndings = before.text.match(/\r?\n/g) ?? [], newEndings = after.text.match(/\r?\n/g) ?? [];
    let oldStart:number, newStart:number, oldBlock:string[], newBlock:string[];
    if (oldLines.length === newLines.length) {
      if (JSON.stringify(oldEndings) !== JSON.stringify(newEndings)) return unavailable;
      const changed = oldLines.flatMap((line, index) => line === newLines[index] ? [] : [index]);
      if (!changed.length || changed.length > 8 || changed.some((line, index) => line !== changed[0]! + index)) return unavailable;
      oldStart = newStart = changed[0]!;
      const end = changed.at(-1)!;
      oldBlock = oldLines.slice(oldStart,end + 1); newBlock = newLines.slice(newStart,end + 1);
      if (oldBlock.some(line => newBlock.some(other => line.replace(/\s/g, "") === other.replace(/\s/g, "")))) return unavailable;
    } else {
      if (new Set([...oldEndings,...newEndings]).size > 1) return unavailable;
      let prefix = 0, suffix = 0;
      while (prefix < Math.min(oldLines.length,newLines.length) && oldLines[prefix] === newLines[prefix]) prefix++;
      while (suffix < Math.min(oldLines.length,newLines.length) - prefix
        && oldLines[oldLines.length - suffix - 1] === newLines[newLines.length - suffix - 1]) suffix++;
      const removed = oldLines.slice(prefix,oldLines.length - suffix), added = newLines.slice(prefix,newLines.length - suffix);
      // Only pure insertion or deletion is supported; a replacement combined
      // with a length change has no single unambiguous textual witness here.
      if (!!removed.length === !!added.length || Math.max(removed.length,added.length) > 8 || (!prefix && !suffix)) return unavailable;
      const changed = removed.length ? removed : added;
      const other = removed.length ? newLines : oldLines;
      const changedSide = removed.length ? oldLines : newLines;
      const normalized = (line:string) => line.replace(/\s/g, "");
      if (changed.some(line => other.some(candidate => normalized(candidate) === normalized(line))
        || changedSide.filter(candidate => normalized(candidate) === normalized(line)).length !== 1)) return unavailable;
      const anchor = prefix ? oldLines[prefix - 1]! : oldLines[oldLines.length - suffix]!;
      if ([oldLines,newLines].some(lines => lines.filter(line => line === anchor).length !== 1)) return unavailable;
      oldStart = newStart = prefix ? prefix - 1 : 0;
      oldBlock = prefix ? [anchor,...removed] : [...removed,anchor];
      newBlock = prefix ? [anchor,...added] : [...added,anchor];
    }
    if ([...oldBlock, ...newBlock].some(line => !line.trim() || line.length > 280 || privateIdentifierText(line))) return unavailable;
    const oldText = oldBlock.join("\n"), newText = newBlock.join("\n");
    if (Buffer.byteLength(oldText) > 1400 || Buffer.byteLength(newText) > 1400) return unavailable;
    const excerpts = [{path:change.path, ref:"merge_base", sha:refs.merge_base, line:oldStart + 1, endLine:oldStart + oldBlock.length, text:oldText},
      {path:change.path, ref:"head", sha:refs.head, line:newStart + 1, endLine:newStart + newBlock.length, text:newText}];
    const parts = [question, ...excerpts.flatMap(item => [item.path, item.text])];
    if (sensitiveParts(parts)) return unavailable;
    let message = "Pinned source near the first textual difference";
    if (model) {
      const raw = await connect(model)("question", JSON.stringify({question, comparison:true, excerpts,
        contextLimitations:["Only one short region per revision is supplied; other changes and behavior may be omitted."]}));
      signal?.throwIfAborted();
      if (!same() || Buffer.byteLength(raw) > 8000) return unavailable;
      const reply:unknown = JSON.parse(raw);
      if (!reply || typeof reply !== "object" || Array.isArray(reply)) return unavailable;
      const answer = reply as Record<string,unknown>, citations = answer.citations;
      if (typeof answer.answer !== "string" || !answer.answer.trim() || answer.answer.length > 1000 || sensitive(answer.answer) || privateIdentifierText(answer.answer)
        || sensitiveParts([...parts, answer.answer])
        || !Array.isArray(citations) || !citations.every(index => index === 0 || index === 1)
        || !citations.includes(0) || !citations.includes(1)
        || (answer.historyCitations !== undefined && (!Array.isArray(answer.historyCitations) || answer.historyCitations.length))) return unavailable;
      message = literal(answer.answer);
    }
    return "## Perry answer\n\n" + message + "\n\n" + excerpts.map(item => "- " + literal(item.path + ":" + item.line + (item.endLine === item.line ? "" : "-" + item.endLine))
      + " at " + literal(item.ref + " " + item.sha) + (item.line === item.endLine ? " " + literal(item.text)
        : "\n" + item.text.split("\n").map((line, index) => "  - " + literal(String(item.line + index) + ": " + line)).join("\n"))).join("\n")
      + "\n\nOnly one short region per revision is shown; other changes and behavior may be omitted.";
  } catch {
    signal?.throwIfAborted();
    return unavailable;
  }
}

export async function answerQuestion(snapshot: Snapshot, question: string, model?: string, connect = anthropicBackend, policy?: RepositoryPolicy, signal?: AbortSignal,
  scope: "issue" | "comparison" = "comparison") {
  signal?.throwIfAborted();
  const heading = "## Perry answer\n\nReviewed commit " + literal(snapshot.head) + ".";
  const unable = heading + "\n\nThe available source did not establish an answer. Try a symbol, filename or more specific question.";
  if (!question.trim() || question.length > 1600 || sensitive(question) || privateIdentifierText(question)) return unable;
  if (/^\s*(?:what changed in (?:this|the) (?:pr|pull request)|(?:please )?summarize (?:this|the) (?:pr|pull request))\s*[?!.]?\s*$/i.test(question)) {
    if (scope === "issue") return "## Perry answer\n\nA pull request change summary is unavailable for an issue. Ask this question on a pull request.";
    return summarizePr(snapshot,policy,signal);
  }
  const dependency = dependencyQuestion(question);
  if (dependency === "unsupported") return "## Perry answer\n\nAsk for one dependency's declared version in one named package.json. Installed, resolved, transitive, historical and multipart requests are unavailable here.";
  if (dependency) return answerDependency(snapshot, dependency, signal);
  const inventory = inventoryQuestion(question);
  if (inventory) {
    if (scope === "issue") return "## Perry answer\n\nA pull request change inventory is unavailable for an issue. Ask this question on a pull request.";
    const answer = inventoryAnswer(snapshot, inventory);
    signal?.throwIfAborted();
    return answer;
  }
  if (comparisonQuestion(question, scope)) return comparisonAnswer(snapshot, question, model, connect, policy, signal, scope);
  const historical = historicalQuestion(question);
  const terms = [...new Set(question.toLowerCase().match(/[a-z0-9_$][a-z0-9_$.-]*/g) ?? [])]
    .map(term => term.replace(/[.-]+$/, "")).filter(term => term.length > 1 && !stop.has(term)).slice(0, 12);
  if (!terms.length) return unable;
  let paths: {path: string; ref: Revision}[] = [];
  const contextNotes: string[] = [];
  try {
    if (!snapshot.listPaths) throw new Error("Repository inventory unavailable.");
    paths = (await snapshot.listPaths("head")).filter(path => questionPath(path, policy) && !containsSensitiveText(path)
      && !(policy && isPlanningPath(path, policy))).map(path => ({path, ref: "head" as Revision}));
    if (policy) {
      const plans = (await snapshot.listPaths("base")).filter(path => isPlanningPath(path, policy));
      if (plans.some(path => privateReviewPath(path) || containsSensitiveText(path))) {
        contextNotes.push("Some approved planning paths were withheld by the privacy filter.");
      }
      paths.push(...plans.filter(path => !privateReviewPath(path) && !containsSensitiveText(path)).map(path => ({path, ref: "base" as Revision})));
    }
  } catch {
    signal?.throwIfAborted();
    contextNotes.push("Some repository paths could not be listed for the question.");
    if (!historical) return unable + "\n\n" + contextNotes[0];
  }
  const changed = new Set(snapshot.changes.map(change => change.path));
  const priority = (path: string) => (changed.has(path) ? 2 : 0) + (terms.some(term => path.toLowerCase().includes(term)) ? 4 : 0);
  paths.sort((a, b) => priority(b.path) - priority(a.path) || a.path.localeCompare(b.path));
  const hits: Excerpt[] = [];
  const source: {path: string; text: string}[] = [];
  const note = (message: string) => { if (!contextNotes.includes(message)) contextNotes.push(message); };
  if (paths.length > 80) contextNotes.push("Some eligible repository files were not inspected because the question path limit was reached.");
  let budget = 384 * 1024;
  for (const {path, ref} of paths.slice(0, 80)) {
    signal?.throwIfAborted();
    if (budget <= 0) {
      note("Some eligible repository files were not inspected because the question byte limit was reached.");
      break;
    }
    const blob = await snapshot.read(ref, path);
    signal?.throwIfAborted();
    if (blob.kind !== "text") {
      note("Some eligible repository files were unavailable or omitted from question context.");
      continue;
    }
    const size = Buffer.byteLength(blob.text);
    budget -= size;
    if (budget < 0) {
      note("Some eligible repository files were not inspected because the question byte limit was reached.");
      break;
    }
    if (size > 24 * 1024 || sensitive(blob.text)) {
      note("Some eligible repository files were unavailable or omitted from question context.");
      continue;
    }
    if (ref === "head" && compilerSourcePath(path)) source.push({path, text: blob.text});
    let best: Excerpt | undefined;
    const lines = blob.text.split(/\r?\n/);
    const namedFile = terms.includes(path.split("/").at(-1)!.toLowerCase());
    for (const [i, text] of lines.entries()) {
      if (!text.trim() || text.length > 280) continue;
      if (privateIdentifierText(text)) {note("Some matching source was withheld by the privacy filter."); continue;}
      const words = text.toLowerCase().match(/[a-z0-9_$]+/g) ?? [];
      const score = terms.filter(term => term.includes(".") || term.includes("-")
        ? text.toLowerCase().includes(term) : words.some(word => word === term)).length;
      if ((!score && !namedFile) || (best && score <= best.score)) continue;
      // Include a short continuation so a declaration can cite its return or guard.
      const next = lines[i + 1]?.trim();
      const continuation = !!next && next.length <= 240 && !/^[}\]);]+$/.test(next) && !privateIdentifierText(next);
      best = {
        path, ref, sha: snapshot[ref], line: i + 1, endLine: i + (continuation ? 2 : 1),
        text: continuation ? text.trim() + "\n" + next : text.trim(), score,
      };
    }
    if (best) hits.push(best);
  }
  if (source.length) {
    const files = source.slice(0, typescriptIndexLimits.files);
    if (source.length > files.length) contextNotes.push("Compiler source selection exceeded its 64-file index budget. Exact source search remains available.");
    const queries = sourceQueries(files, terms);
    const compiled = await compilerContext(snapshot, files, queries, signal);
    contextNotes.push(...compiled.limitations);
    const relationLines = new Set<string>();
    for (const span of compiled.indexed.relations) {
      if (!queries.primaryIds.includes(span.queryId)) continue;
      const file = files.find(file => file.path === span.path)!;
      const lines = file.text.split(/\r?\n/);
      const index = file.text.slice(0, span.start).split(/\r?\n/).length - 1;
      const line = lines[index]!;
      if (!line.trim() || line.length > 280) continue;
      if (privateIdentifierText(line)) {note("Some matching source was withheld by the privacy filter."); continue;}
      relationLines.add(span.path + ":" + (index + 1));
      const next = lines[index + 1]?.trim();
      const continuation = !!next && next.length <= 240 && !/^[}\]);]+$/.test(next) && !privateIdentifierText(next);
      // Static references retrieve actual use sites through renamed imports.
      // They do not prove that a call executes at runtime.
      const score = /^\s*(?:import|export\s*\{)/.test(line) ? 1 : span.kind === "declaration" ? 3 : 5;
      const old = hits.find(hit => hit.ref === "head" && hit.path === span.path && hit.line === index + 1);
      if (old) {old.score = Math.max(old.score, score); continue;}
      hits.push({path: span.path, ref: "head", sha: snapshot.head, line: index + 1, endLine: index + (continuation ? 2 : 1),
        text: continuation ? line.trim() + "\n" + next : line.trim(), score});
    }
    if (compiled.indexed.status === "complete" && !compiled.materialGap && queries.queries.length) {
      const indexed = new Set(compiled.indexed.indexedPaths);
      for (let i = hits.length - 1; i >= 0; i--) {
        const hit = hits[i]!;
        if (hit.ref === "head" && indexed.has(hit.path) && !relationLines.has(hit.path + ":" + hit.line)) hits.splice(i, 1);
      }
    }
  }
  const history = historical ? await collectHistory(snapshot,
    [...snapshot.changes.flatMap(change => [change.previousPath ?? change.path, change.path]), ...paths.filter(item => item.ref === "head").map(item => item.path)]
      .filter(historyPath).sort((a, b) => priority(b) - priority(a) || a.localeCompare(b)), signal) : undefined;
  if (history) contextNotes.push(...history.limitations);
  if (hits.length) note("Question context uses short excerpts and may omit relevant source.");
  if (hits.length > 5) note("Some matching excerpts were omitted because the question excerpt limit was reached.");
  let contextNote = contextNotes.length ? "\n\n" + [...new Set(contextNotes)].join("\n\n") : "";
  const excerpts = hits.sort((a, b) => b.score - a.score).slice(0, 5);
  if (!excerpts.length && !history?.excerpts.length) return unable + contextNote;
  const parts = [question, ...excerpts.flatMap(item => [item.path, item.text]),
    ...(history?.excerpts ?? []).flatMap(item => [item.path, item.text])];
  if (sensitiveParts(parts)) return unable + "\n\nSome question context was withheld by the privacy filter.";
  const fallback = history?.excerpts.length ? "Matching bounded historical source" : "Matching committed source";
  let message = fallback;
  let selected: (Excerpt | HistoryExcerpt)[] = history?.excerpts.length ? history.excerpts : excerpts;
  if (model) {
    try {
      const request = payloadWithHistory({question, excerpts, contextLimitations: contextNotes}, history);
      contextNotes.push(...request.limitations);
      contextNote = "\n\n" + [...new Set(contextNotes)].join("\n\n");
      const payload = JSON.stringify({...JSON.parse(request.payload), contextLimitations: [...new Set(contextNotes)]});
      if (Buffer.byteLength(payload) > 96 * 1024) return unable + contextNote;
      const raw = await connect(model)("question", payload);
      signal?.throwIfAborted();
      if (Buffer.byteLength(raw) > 8000) return unable + contextNote;
      const reply = JSON.parse(raw);
      const historyCitations: unknown = reply?.historyCitations ?? [];
      if (typeof reply?.answer !== "string" || !reply.answer.trim() || reply.answer.length > 1000
        || sensitive(reply.answer) || privateIdentifierText(reply.answer) || sensitiveParts([...parts, reply.answer]) || !Array.isArray(reply.citations) || !Array.isArray(historyCitations)
        || !reply.citations.length && !historyCitations.length
        || !reply.citations.every((n: unknown) => typeof n === "number" && Number.isInteger(n) && !!excerpts[n])
        || !historyCitations.every((n: unknown) => historical && request.included && typeof n === "number" && Number.isInteger(n) && !!history?.excerpts[n])) return unable + contextNote;
      selected = [...new Set<number>(reply.citations)].map(i => excerpts[i]!);
      selected.push(...[...new Set<number>(historyCitations)].map(i => history!.excerpts[i]!));
      message = literal(reply.answer);
    } catch (error) {
      signal?.throwIfAborted();
      message = error instanceof NativeClaudeUnavailable ? error.message + " " + fallback
        : "The model answer was unavailable. " + fallback;
    }
  }
  return heading + "\n\n" + message + "\n\n" + selected.map(x => {
    const range = x.endLine === x.line ? String(x.line) : x.line + "-" + x.endLine;
    return "- " + literal(x.path + ":" + range) + " at " + literal(x.ref + " " + x.sha)
      + (x.ref === "history" ? " " + literal(x.side + " change " + x.changeSha + " from parent " + x.parent) : "") + " " + literal(x.text);
  }).join("\n") + contextNote;
}
