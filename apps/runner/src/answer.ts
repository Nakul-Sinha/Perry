import type { Revision, Snapshot } from "./contracts.ts";
import { compilerContext, compilerSourcePath, containsSensitiveText, questionPath, sourceQueries } from "./model-context.ts";
import { typescriptIndexLimits } from "./typescript-index.ts";
import { isPlanningPath, type RepositoryPolicy } from "./repository-policy.ts";
import { anthropicBackend } from "./model-review.ts";
import { NativeClaudeUnavailable } from "./native-claude.ts";
import { collectHistory, historicalQuestion, historyPath, payloadWithHistory, type HistoryExcerpt } from "./history-context.ts";

const stop = new Set("what where when why how who does do did is are was were has have it its in to at as of be by for on the a an and or with that this which file code about from tell me show would could can please function repo repository".split(" "));
type Excerpt = { path: string; ref: Revision; sha: string; line: number; endLine: number; text: string; score: number };

// A value can be sensitive without a provider-specific key prefix. Withhold
// the whole excerpt or question when it contains an explicit literal value.
function sensitive(text: string) {
  return containsSensitiveText(text)
    || /\b(?:password|passwd|secret|(?:api|access|auth|private)[-_]?(?:key|token)|client[-_]?secret)["']?\s*[:=]\s*["'][^"'\r\n]{1,}["']/i.test(text)
    || /\b(?:authorization\s*:\s*(?:basic|bearer)\s+[^\s"']+|https?:\/\/[^\s/:@]+:[^\s/@]+@)/i.test(text);
}

// Source and provider text are displayed literally, including Markdown, mentions and links.
function literal(text: string) {
  const line = text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").trim();
  const width = Math.max(0, ...Array.from(line.matchAll(/`+/g), item => item[0].length)) + 1;
  const fence = "`".repeat(width);
  return fence + " " + line + " " + fence;
}

// Only direct, single-purpose inventory requests use Git metadata as the answer.
function inventoryQuestion(question: string): "list" | "count" | undefined {
  const text = question.trim().toLowerCase().replace(/[?!]+$/, "").replace(/\s+/g, " ");
  const scope = "(?: (?:in|on|by|for) (?:this|the) (?:pr|pull request|change))?";
  if (new RegExp("^how many files (?:(?:were|are|have been) )?changed" + scope + "$").test(text)) return "count";
  if (new RegExp("^(?:which|what) files (?:(?:were|are|have been) )?changed" + scope + "$").test(text)
    || /^(?:which|what) files did (?:this|the) (?:pr|pull request|change) change$/.test(text)
    || new RegExp("^(?:please )?(?:list|show)(?: me)? (?:the )?(?:changed files|files (?:that )?(?:(?:were|are) )?changed)" + scope + "$").test(text)) return "list";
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

function inventoryAnswer(snapshot: Snapshot, kind: "list" | "count"): string {
  const unavailable = "## Perry answer\n\nThe pinned changed-path inventory could not be verified.";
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
  for (const change of entries) if (change.previousPath && !change.copied
    && !entries.some(other => other.path === change.previousPath && other.status === "deleted")) return unavailable;
  const heading = "## Perry answer\n\nChanged path entries between merge base " + literal(snapshot.merge_base)
    + " and head " + literal(snapshot.head) + ": " + entries.length + ".\n\nRename sources and destinations count as separate path entries.";
  if (kind === "count" || !entries.length) return heading;
  const lines: string[] = [];
  let withheld = 0, truncated = 0, bytes = Buffer.byteLength(heading);
  for (const change of entries) {
    if (!inventoryPath(change.path) || (change.previousPath !== undefined && !inventoryPath(change.previousPath))) {withheld++; continue;}
    const verb = change.previousPath ? (change.copied ? "Copied" : "Renamed")
      : ({added:"Added", modified:"Modified", deleted:"Deleted", type_changed:"Type changed"} as const)[change.status];
    const line = "- " + verb + " " + literal(change.path) + (change.previousPath ? " from " + literal(change.previousPath) : "");
    const size = Buffer.byteLength(line) + 1;
    if (lines.length >= 20 || bytes + size > 5800) {truncated++; continue;}
    lines.push(line); bytes += size;
  }
  const omitted = withheld || truncated ? "\n\n" + withheld + " path entries withheld by the privacy filter; " + truncated + " omitted by display limits." : "";
  return heading + (lines.length ? "\n\n" + lines.join("\n") : "") + omitted;
}

export async function answerQuestion(snapshot: Snapshot, question: string, model?: string, connect = anthropicBackend, policy?: RepositoryPolicy, signal?: AbortSignal,
  scope: "issue" | "comparison" = "comparison") {
  signal?.throwIfAborted();
  const heading = "## Perry answer\n\nReviewed commit " + literal(snapshot.head) + ".";
  const unable = heading + "\n\nThe available source did not establish an answer. Try a symbol, filename or more specific question.";
  if (!question.trim() || question.length > 1600 || sensitive(question)) return unable;
  const inventory = inventoryQuestion(question);
  if (inventory) {
    if (scope === "issue") return "## Perry answer\n\nA pull request change inventory is unavailable for an issue. Ask this question on a pull request.";
    const answer = inventoryAnswer(snapshot, inventory);
    signal?.throwIfAborted();
    return answer;
  }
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
    if (policy) paths.push(...(await snapshot.listPaths("base")).filter(path => isPlanningPath(path, policy)
      && !containsSensitiveText(path)).map(path => ({path, ref: "base" as Revision})));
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
      const words = text.toLowerCase().match(/[a-z0-9_$]+/g) ?? [];
      const score = terms.filter(term => term.includes(".") || term.includes("-")
        ? text.toLowerCase().includes(term) : words.some(word => word === term)).length;
      if ((!score && !namedFile) || (best && score <= best.score)) continue;
      // Include a short continuation so a declaration can cite its return or guard.
      const next = lines[i + 1]?.trim();
      const continuation = !!next && next.length <= 240 && !/^[}\]);]+$/.test(next);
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
      relationLines.add(span.path + ":" + (index + 1));
      const next = lines[index + 1]?.trim();
      const continuation = !!next && next.length <= 240 && !/^[}\]);]+$/.test(next);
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
        || sensitive(reply.answer) || !Array.isArray(reply.citations) || !Array.isArray(historyCitations)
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
