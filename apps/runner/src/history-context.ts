import type { Snapshot } from "./contracts.ts";
import {credentialPath,privateIdentifierAssignment,privateIdentifierText} from "./path-privacy.ts";

export interface HistoryExcerpt {ref: "history"; sha: string; parent: string; changeSha: string; side: "before" | "after"; path: string; line: number; endLine: number; text: string}
export interface HistoryContext {anchor: string; excerpts: HistoryExcerpt[]; limitations: string[]}
export const historyWireBytes = 8 * 1024;
const requestBytes = 96 * 1024;
const sha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const scope = "History is bounded pre-change source at the merge base: four paths, eight first-parent edges and two changes. It cannot establish current bug witnesses, author intent or complete repository history.";
const sourceBudget = "Some historical source was omitted by the whole-line or 8 KiB history payload budget.";
const excluded = /(?:^|\/)(?:\.|node_modules\/|dist\/|build\/|coverage\/|vendor\/|generated\/|evals?\/|evaluation\/|fixtures?\/)|(?:^|[\/._-])(?:credentials?|secrets?|private[-_]?key)(?:[\/._-]|$)/i;

export function historySensitive(text: string): boolean {
  return privateIdentifierAssignment(text) || /-----BEGIN [^-\n]*PRIVATE KEY-----|\b(?:sk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{25,}|github_pat_[A-Za-z0-9_]{30,}|AKIA[A-Z0-9]{16})\b/i.test(text)
    || /\b(?:password|passwd|secret|token|(?:api|access|auth|private)[-_]?(?:key|token)|client[-_]?secret)["']?\s*[:=]\s*["'][^"'\r\n]+["']/i.test(text)
    || /\b(?:authorization\s*:\s*(?:basic|bearer)\s+[^\s"']+|[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@)/i.test(text);
}
export function historyPath(path: string): boolean {
  return typeof path === "string" && path.length > 0 && path.length <= 4096 && /\.(?:[cm]?[jt]s|[jt]sx|py|go|rs)$/i.test(path)
    && !/[\\:\x00-\x1f\x7f\uD800-\uDFFF]/u.test(path) && !path.startsWith("/")
    && path.split("/").every(part => part !== "" && part !== "." && part !== "..") && !excluded.test(path) && !historySensitive(path) && !credentialPath(path);
}
export function historicalQuestion(question: string): boolean {
  // Filenames and symbols named history or previous do not establish temporal intent.
  const prose = question.replace(/[A-Za-z0-9_./-]+\.(?:[cm]?[jt]sx?|py|go|rs)\b/gi, " ");
  return [
    /\b(?:history\s+(?:of|for)|(?:previous|earlier|historical)\s+(?:versions?|behaviou?r|values?|implementation|revision|commit|source))\b/i,
    /\bshow\s+(?:the\s+)?(?:earlier|previous|historical)\s+|\b(?:show|review|inspect|trace)\s+(?:the\s+)?(?:recent\s+)?history\s*[?.!]?\s*$/i,
    /\b(?:how|when|why)\s+(?:did|was|were|has|have|had)\b[\s\S]*\b(?:chang(?:e|ed)|introduc(?:e|ed))\b|\bwhat\s+(?:has\s+)?changed\b/i,
    /\bwhat\s+(?:was|were|did)\b[\s\S]*\b(?:previously|earlier)\b|\bbefore\s+(?:this|the)\s+(?:pr|pull request|change|commit|revision)\b/i,
    /\b(?:what|how|when|why)\s+(?:was|were|did|has|have|had)\b[\s\S]*\bbefore\s*[?.!]?\s*$/i,
  ].some(pattern => pattern.test(prose));
}

function excerpt(text: string, other: string | undefined, identity: Pick<HistoryExcerpt, "sha" | "path" | "parent" | "changeSha" | "side">): HistoryExcerpt | undefined {
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  const old = other?.split(/\r?\n/);
  const changed = old ? lines.findIndex((line, i) => line !== old[i]) : 0;
  const start = Math.max(0, (changed < 0 ? lines.length - 1 : changed) - 2);
  const selected: string[] = [];
  for (const line of lines.slice(start, start + 10)) {
    if (Buffer.byteLength([...selected, line].join("\n")) > 1400) break;
    selected.push(line);
  }
  if (!selected.length || !selected.some(line => line.trim())) return;
  return {ref: "history", ...identity, line: start + 1, endLine: start + selected.length, text: selected.join("\n")};
}

export async function collectHistory(snapshot: Snapshot, paths: readonly string[], signal?: AbortSignal): Promise<HistoryContext> {
  signal?.throwIfAborted();
  const result: HistoryContext = {anchor: snapshot.merge_base, excerpts: [], limitations: [scope]};
  const gap = (message: string) => {if (!result.limitations.includes(message)) result.limitations.push(message);};
  const selected = [...new Set(paths.filter(historyPath))].slice(0, 4);
  if (paths.some(path => !historyPath(path))) gap("Some historical paths were withheld by the source or sensitive-content filter.");
  if (new Set(paths.filter(historyPath)).size > selected.length) gap("Historical path selection exceeded the four-path budget.");
  if (!snapshot.history || !selected.length) {
    gap("No bounded historical source capability or eligible paths were available.");
    return result;
  }
  try {
    const history = await snapshot.history(selected, signal);
    signal?.throwIfAborted();
    if (!sha.test(history.anchor) || history.anchor !== snapshot.merge_base || !Array.isArray(history.changes) || history.changes.length > 2
      || !Array.isArray(history.limitations) || history.limitations.length > 32 || history.limitations.some(note => typeof note !== "string" || note.length > 512)) {
      gap("Historical source did not match the bounded merge-base request."); return result;
    }
    // Source diagnostics are deliberately not copied across the egress boundary.
    if (history.limitations.length) gap("Historical acquisition was limited or some source was unavailable.");
    let bytes = 0;
    for (const change of history.changes) {
      if (!sha.test(change.sha) || !sha.test(change.parent) || change.sha === change.parent || !selected.includes(change.path) || !historyPath(change.path)) {
        gap("A historical comparison had unsupported source identity and was withheld."); continue;
      }
      const sides = [{blob: change.before, sha: change.parent, other: change.after, side: "before" as const}, {blob: change.after, sha: change.sha, other: change.before, side: "after" as const}];
      if (sides.some(side => side.blob.kind === "text" && (Buffer.byteLength(side.blob.text) > 8192 || historySensitive(side.blob.text)))) {
        gap("Some historical comparisons were withheld by the source or sensitive-content filter."); continue;
      }
      const pairBytes = sides.reduce((sum, side) => sum + (side.blob.kind === "text" ? Buffer.byteLength(side.blob.text) : 0), 0);
      bytes += pairBytes;
      if (bytes > 32 * 1024) {gap(sourceBudget); break;}
      for (const side of sides) {
        if (side.blob.kind !== "text") {
          gap(side.blob.kind === "missing" ? "Some historical source was absent. This does not prove a current review baseline."
            : "Some historical source was unavailable. No replacement baseline was inferred.");
          continue;
        }
        const item = excerpt(side.blob.text, side.other.kind === "text" ? side.other.text : undefined,
          {sha: side.sha, path: change.path, parent: change.parent, changeSha: change.sha, side: side.side});
        if (item && privateIdentifierText(item.text)) {gap("Some historical source was withheld by the privacy filter."); continue;}
        if (!item || item.line !== 1 || item.text !== side.blob.text.replace(/\r\n/g, "\n").replace(/\n$/, "")) gap(sourceBudget);
        if (!item) continue;
        const next = [...result.excerpts, item];
        if (Buffer.byteLength(JSON.stringify({anchor: result.anchor, excerpts: next})) > historyWireBytes) {gap(sourceBudget); continue;}
        result.excerpts.push(item);
      }
    }
    if (!result.excerpts.length) gap("No historical text excerpts were available within the approved history limits.");
  } catch {
    signal?.throwIfAborted();
    gap("Historical source acquisition was unavailable. No replacement baseline was inferred.");
  }
  return result;
}

// Optional history is the first context removed, never current source evidence.
export function payloadWithHistory(base: Record<string, unknown>, history?: HistoryContext): {payload: string; limitations: string[]; included: boolean} {
  const plain = JSON.stringify(base);
  if (!history) return {payload: plain, limitations: [], included: false};
  if (Array.isArray(history.excerpts) && !history.excerpts.length) return {payload: plain, limitations: [], included: false};
  if (!sha.test(history.anchor) || !Array.isArray(history.excerpts) || history.excerpts.length > 4 || history.excerpts.some(item => !item
    || item.ref !== "history" || !sha.test(item.sha) || !sha.test(item.parent) || !sha.test(item.changeSha) || item.parent === item.changeSha
    || !["before", "after"].includes(item.side) || item.sha !== (item.side === "before" ? item.parent : item.changeSha)
    || !historyPath(item.path) || typeof item.text !== "string" || !item.text.trim() || historySensitive(item.text) || privateIdentifierText(item.text)
    || !Number.isSafeInteger(item.line) || item.line < 1 || !Number.isSafeInteger(item.endLine) || item.endLine < item.line
    || item.endLine - item.line + 1 !== item.text.split("\n").length || Buffer.byteLength(item.text) > 1400)) {
    return {payload: plain, limitations: ["Optional history was withheld because its bounded source metadata was invalid."], included: false};
  }
  const context = {anchor: history.anchor, excerpts: history.excerpts.map(({ref, sha, parent, changeSha, side, path, line, endLine, text}) => ({ref, sha, parent, changeSha, side, path, line, endLine, text}))};
  const payload = JSON.stringify({...base, history: context});
  if (Buffer.byteLength(JSON.stringify(context)) > historyWireBytes || Buffer.byteLength(payload) > requestBytes) {
    return {payload: plain, limitations: ["Optional history was omitted to preserve the bounded request's current source evidence."], included: false};
  }
  return {payload, limitations: [], included: true};
}
