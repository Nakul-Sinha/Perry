import assert from "node:assert/strict";
import { test } from "node:test";
import type { Snapshot, SnapshotHistory } from "../src/contracts.ts";
import { collectHistory, historicalQuestion, historyWireBytes, payloadWithHistory } from "../src/history-context.ts";

const parent = "a".repeat(40), base = "b".repeat(40), head = "c".repeat(40);
const pair = {sha: base, parent, path: "tax.ts", before: {kind: "text" as const, text: "export const tax = .04;\n"},
  after: {kind: "text" as const, text: "export const tax = .05;\n"}};
const fixture = (history: SnapshotHistory): Snapshot => ({base, merge_base: base, head, changes: [{path: "tax.ts", status: "modified"}],
  read: async () => ({kind: "missing"}), history: async () => history});

test("history retains actual side identity and comparison links outside current context", async () => {
  const snapshot = fixture({anchor: base, changes: [pair], limitations: []});
  let selected: readonly string[] = [];
  snapshot.history = async paths => {selected = paths; return {anchor: base, changes: [pair], limitations: []};};
  const result = await collectHistory(snapshot, ["tax.ts", "tax.ts", "other.py", "third.go", "fourth.rs", "fifth.ts"]);
  assert.deepEqual(selected, ["tax.ts", "other.py", "third.go", "fourth.rs"]);
  assert.deepEqual(result.excerpts.map(item => [item.ref, item.sha, item.side, item.parent, item.changeSha, item.line, item.endLine]), [
    ["history", parent, "before", parent, base, 1, 1], ["history", base, "after", parent, base, 1, 1],
  ]);
  assert.match(result.limitations.join(" "), /four-path budget/);
  const request = payloadWithHistory({files: []}, result);
  assert.equal(request.included, true);
  assert.deepEqual(JSON.parse(request.payload).files, []);
  assert.equal(JSON.parse(request.payload).history.anchor, base);
});

test("missing and unavailable sides do not invent current baselines or copy diagnostics", async () => {
  const missing = await collectHistory(fixture({anchor: base, changes: [{...pair, before: {kind: "missing"}}], limitations: []}), ["tax.ts"]);
  assert.deepEqual(missing.excerpts.map(item => [item.side, item.sha]), [["after", base]]);
  assert.match(missing.limitations.join(" "), /does not prove a current review baseline/);
  const unavailable = await collectHistory(fixture({anchor: base, changes: [{...pair, before: {kind: "unavailable", reason: "private-source-diagnostic"},
    after: {kind: "unavailable", reason: "private-source-diagnostic"}}], limitations: ["private-source-diagnostic"]}), ["tax.ts"]);
  assert.deepEqual(unavailable.excerpts, []);
  assert.doesNotMatch(JSON.stringify(unavailable), /private-source-diagnostic/);
  assert.match(unavailable.limitations.join(" "), /No replacement baseline/);
});

test("source, literal and token-shaped secrets and evaluation paths are withheld before egress", async () => {
  for (const text of ['const password = "private-fixture-value";', 'const token = "private-fixture-value";',
    'const url = "postgresql://fixture:private-fixture-value@localhost/db";', "const token = 'ghp_" + "a".repeat(30) + "';"]) {
    const result = await collectHistory(fixture({anchor: base, changes: [{...pair, before: {kind: "text", text}}], limitations: []}), ["tax.ts"]);
    assert.deepEqual(result.excerpts, []);
    assert.doesNotMatch(JSON.stringify(result), /private-fixture-value|ghp_/);
  }
  const tokenPath = "ghp_" + "a".repeat(30) + ".ts";
  const blocked = [tokenPath, "fixtures/source.ts", "evaluation/source.ts", "evals/source.ts", "credentials.ts"];
  const snapshot = fixture({anchor: base, changes: [], limitations: []});
  snapshot.history = async () => {assert.fail("Excluded history paths cannot reach source acquisition.");};
  const result = await collectHistory(snapshot, blocked);
  assert.deepEqual(result.excerpts, []);
  assert.doesNotMatch(JSON.stringify(result), new RegExp(tokenPath));
});

test("foreign anchors, paths and malformed metadata produce constant gaps", async () => {
  for (const history of [{anchor: head, changes: [pair], limitations: []},
    {anchor: base, changes: [{...pair, path: "other.ts"}], limitations: []},
    {anchor: base, changes: [pair], limitations: "private-diagnostic"}]) {
    const result = await collectHistory(fixture(history as SnapshotHistory), ["tax.ts"]);
    assert.deepEqual(result.excerpts, []);
    assert.doesNotMatch(JSON.stringify(result), /private-diagnostic/);
  }
});

test("history payload bounds whole lines and drops optional context before current evidence", async () => {
  const text = Array.from({length: 8}, (_, i) => "const item" + i + " = '" + "x".repeat(800) + "';").join("\n");
  const result = await collectHistory(fixture({anchor: base, changes: [{...pair, before: {kind: "text", text}, after: {kind: "text", text: text.replace("item0", "changed0")}}], limitations: []}), ["tax.ts"]);
  const payload = payloadWithHistory({files: []}, result);
  assert.equal(payload.included, true);
  assert.ok(Buffer.byteLength(JSON.stringify(JSON.parse(payload.payload).history)) <= historyWireBytes);
  assert.match(result.limitations.join(" "), /whole-line/);
  for (const item of result.excerpts) assert.equal(item.text.split("\n").length, item.endLine - item.line + 1);
  const current = "z".repeat(96 * 1024 - 100);
  const dropped = payloadWithHistory({current}, result);
  assert.equal(dropped.included, false);
  assert.deepEqual(JSON.parse(dropped.payload), {current});
  assert.match(dropped.limitations.join(" "), /Optional history was omitted/);
  const hugeLine = await collectHistory(fixture({anchor: base, changes: [{...pair, before: {kind: "text", text: "x".repeat(2000)},
    after: {kind: "text", text: "y".repeat(2000)}}], limitations: []}), ["tax.ts"]);
  assert.deepEqual(hugeLine.excerpts, []);
});

test("egress rechecks role identity and sensitive content even for constructed contexts", async () => {
  const result = await collectHistory(fixture({anchor: base, changes: [pair], limitations: []}), ["tax.ts"]);
  const wrong = {...result, excerpts: result.excerpts.map(item => ({...item, sha: head}))};
  assert.equal(payloadWithHistory({files: []}, wrong).included, false);
  const sensitive = {...result, excerpts: result.excerpts.map(item => ({...item, text: 'const password = "private-constructed-value";'}))};
  const filtered = payloadWithHistory({files: []}, sensitive);
  assert.equal(filtered.included, false);
  assert.doesNotMatch(filtered.payload + filtered.limitations.join(" "), /private-constructed-value/);
});

test("history cancellation is propagated instead of becoming a successful empty result", async () => {
  const stopped = new AbortController();
  const snapshot = fixture({anchor: base, changes: [pair], limitations: []});
  snapshot.history = async (_paths, signal) => {assert.equal(signal, stopped.signal); stopped.abort(); return {anchor: base, changes: [pair], limitations: []};};
  await assert.rejects(collectHistory(snapshot, ["tax.ts"], stopped.signal), {name: "AbortError"});
});

test("historical questions include previous PR behavior but current flow questions stay current", () => {
  for (const text of ["What was tax before this PR?", "How did tax change?", "When was tax introduced?", "Show the earlier tax", "What did tax do before?", "Show history for tax.py", "What was tax.py previously?"]) assert.equal(historicalQuestion(text), true, text);
  for (const text of ["What happens before calling tax?", "Where is tax called?", "What does tax return?", "What function is used to calculate tax?",
    "What does history.py return?", "What does history return?", "What does previous return?", "What does historical.py do?",
    "How can I change tax?", "When should I introduce tax validation?", "What runs before?", "Which hook executes before?"]) assert.equal(historicalQuestion(text), false, text);
});
