import assert from "node:assert/strict";
import { test } from "node:test";
import { investigate, type ContextFile } from "../src/model-review.ts";
import { answerQuestion } from "../src/answer.ts";
import type { Snapshot } from "../src/contracts.ts";
import { collectHistory } from "../src/history-context.ts";

const parent = "a".repeat(40), base = "b".repeat(40), head = "c".repeat(40);
function snapshot(path = "tax.ts"): Snapshot {
  return {base, merge_base: base, head, changes: [{path, status: "modified"}], listPaths: async () => [path],
    read: async (_ref, selected) => selected === "tsconfig.json" ? {kind: "missing"} : {kind: "text", text: "TAX_RATE = 0.5\n"},
    history: async () => ({anchor: base, changes: [{sha: base, parent, path,
      before: {kind: "text", text: "TAX_RATE = 0.04\n"}, after: {kind: "text", text: "TAX_RATE = 0.05\n"}}], limitations: []})};
}
const context: ContextFile[] = [
  {ref: "merge_base", sha: base, path: "tax.ts", changed: true, text: "export const tax = .05;\n"},
  {ref: "head", sha: head, path: "tax.ts", changed: true, text: "export const tax = .5;\n"},
];
const cause = {file: 1, line: 1, quote: context[1]!.text.trim()}, prior = {file: 0, line: 1, quote: context[0]!.text.trim()};
const candidate = {title: "Tax increases tenfold", severity: "high", trigger: "Calculate a positive invoice.", impact: "The charge increases tenfold.",
  fix: "Restore the previous multiplier.", cause, prior};

test("both model passes receive separate history while current witnesses remain authoritative", async () => {
  const history = await collectHistory(snapshot(), ["tax.ts"]);
  const roles: string[] = [];
  const review = await investigate(context, async (role, payload) => {
    roles.push(role);
    const input = JSON.parse(payload);
    assert.deepEqual(input.files, context);
    assert.equal(input.history.anchor, base);
    assert.equal(input.history.excerpts[0].ref, "history");
    assert.equal(input.history.excerpts[0].sha, parent);
    return JSON.stringify(role === "investigator" ? {candidates: [candidate], incomplete: false}
      : {decisions: [{index: 0, verdict: "accept", reason: "Current head differs from the actual merge base.", cause, prior}]});
  }, undefined, [], undefined, history);
  assert.deepEqual(roles, ["investigator", "verifier"]);
  assert.equal(review.findings.length, 1);
  assert.equal(review.findings[0]!.evidence.sha, head);
});

test("historical citation indices cannot replace a current baseline or mint addition proof", async () => {
  const history = await collectHistory(snapshot(), ["tax.ts"]);
  let calls = 0;
  const review = await investigate(context, async () => {
    calls++;
    return JSON.stringify({candidates: [{...candidate, prior: {file: context.length, line: 1, quote: history.excerpts[0]!.text}}], incomplete: false});
  }, undefined, [], undefined, history);
  assert.equal(calls, 1);
  assert.deepEqual(review.findings, []);
  assert.match(review.limitations.join(" "), /merge-base citation/);
  const noBaseline = await investigate([context[1]!], async () => {assert.fail("History cannot authorize a missing current baseline.");}, undefined, [], undefined, history);
  assert.deepEqual(noBaseline.findings, []);
  assert.equal(noBaseline.assessed, false);
  assert.match(noBaseline.limitations.join(" "), /matching merge-base source or verified added-file absence/);
});

test("model request removes optional history before exceeding its current source budget", async () => {
  const history = await collectHistory(snapshot(), ["tax.ts"]);
  const files = [...context, {ref: "head" as const, sha: head, path: "padding.ts", changed: false, text: "x".repeat(96 * 1024 - 700)}];
  let called = false;
  const review = await investigate(files, async (_role, payload) => {
    called = true;
    assert.ok(Buffer.byteLength(payload) <= 96 * 1024);
    assert.equal(JSON.parse(payload).history, undefined);
    assert.equal(JSON.parse(payload).files[2].text, files[2]!.text);
    return JSON.stringify({candidates: [], incomplete: false});
  }, undefined, [], undefined, history);
  assert.equal(called, true);
  assert.match(review.limitations.join(" "), /Optional history was omitted/);
});

test("historical answers allow valid history-only citations and display actual chronology", async () => {
  const source = snapshot("tax.py");
  const answer = await answerQuestion(source, "What was tax.py before this PR?", "fixture", () => async (_role, payload) => {
    const input = JSON.parse(payload);
    assert.equal(input.history.excerpts[0].side, "before");
    assert.equal(input.history.excerpts[0].parent, parent);
    return JSON.stringify({answer: "The earlier source sets the tax rate to four percent.", citations: [], historyCitations: [0]});
  });
  assert.match(answer, /earlier source sets the tax rate to four percent/);
  assert.ok(answer.includes("history " + parent));
  assert.ok(answer.includes("before change " + base + " from parent " + parent));
  assert.match(answer, /tax.py:1/);
  assert.doesNotMatch(answer, /\/10/);
});

test("foreign, invalid and unsupported historical citation requests cannot publish claims", async () => {
  for (const citations of [[99], [-1], ["0"], []]) {
    const answer = await answerQuestion(snapshot("tax.py"), "What was tax.py before this PR?", "fixture", () => async () => JSON.stringify({
      answer: "Unestablished fixture claim.", citations: [], historyCitations: citations,
    }));
    assert.match(answer, /did not establish an answer/);
    assert.doesNotMatch(answer, /Unestablished fixture claim/);
  }
  const current = snapshot("tax.py");
  current.history = async () => {assert.fail("Current-state questions cannot retrieve history.");};
  const answer = await answerQuestion(current, "What does tax.py return?", "fixture", () => async (_role, payload) => {
    assert.equal(JSON.parse(payload).history, undefined);
    return JSON.stringify({answer: "Unestablished historical claim.", citations: [0], historyCitations: [0]});
  });
  assert.match(answer, /did not establish an answer/);
  assert.doesNotMatch(answer, /Unestablished historical claim/);
});

test("optional history absence preserves current source fallback with explicit limits", async () => {
  const source = snapshot("tax.py");
  delete source.history;
  const answer = await answerQuestion(source, "What was tax.py previously?");
  assert.match(answer, /Matching committed source/);
  assert.match(answer, /No bounded historical source capability/);
  assert.ok(answer.includes("head " + head));
  assert.doesNotMatch(answer, /at ` history/);
});

test("historical answers disclose failed current inventory without exposing diagnostics", async () => {
  const source = snapshot("tax.py");
  source.listPaths = async () => {throw new Error("private inventory diagnostic");};
  let called = false;
  const answer = await answerQuestion(source, "What was tax.py before this PR?", "fixture", () => async (_role, payload) => {
    called = true;
    const input = JSON.parse(payload);
    assert.ok(input.contextLimitations.some((note: string) => /paths could not be listed/.test(note)));
    assert.equal(input.history.excerpts[0].side, "before");
    assert.doesNotMatch(payload, /private inventory diagnostic/);
    return JSON.stringify({answer: "The earlier rate was four percent.", citations: [], historyCitations: [0]});
  });
  assert.equal(called, true);
  assert.match(answer, /paths could not be listed/);
  assert.match(answer, /earlier rate was four percent/);
  assert.doesNotMatch(answer, /private inventory diagnostic/);
});

test("withheld historical source is disclosed to the provider and answer", async () => {
  const source = snapshot("tax.py");
  source.history = async () => ({anchor: base, changes: [{sha: base, parent, path: "tax.py",
    before: {kind: "text", text: 'password = "fixture_history_value"\n'},
    after: {kind: "text", text: "TAX_RATE = 0.05\n"}}], limitations: []});
  let called = false;
  const answer = await answerQuestion(source, "What was tax.py before this PR?", "fixture", () => async (_role, payload) => {
    called = true;
    const input = JSON.parse(payload);
    assert.ok(input.contextLimitations.some((note: string) => /historical comparisons were withheld/.test(note)));
    assert.equal(input.history, undefined);
    assert.doesNotMatch(payload, /fixture_history_value/);
    return JSON.stringify({answer: "Current source has a tax rate.", citations: [0], historyCitations: []});
  });
  assert.equal(called, true);
  assert.match(answer, /historical comparisons were withheld/);
  assert.doesNotMatch(answer, /fixture_history_value/);
});

test("current filenames and symbols named history or previous never retrieve or rank history", async () => {
  for (const question of ["What does history.py return?", "What does history return?", "What does previous return?", "What does history.py run before?"]) {
    const source = snapshot("history.py");
    source.read = async () => ({kind: "text", text: "def history():\n  return 3\nprevious = 3\n"});
    let calls = 0;
    source.history = async () => {calls++; return {anchor: base, changes: [], limitations: []};};
    const answer = await answerQuestion(source, question);
    assert.equal(calls, 0);
    assert.match(answer, /3/);
    assert.doesNotMatch(answer, /bounded historical source|at ` history/);
    assert.ok(answer.includes("head " + head));
  }
});
