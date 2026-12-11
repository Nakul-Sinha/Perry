import assert from "node:assert/strict";

globalThis.fetch = async (_url, init) => {
  const request = JSON.parse(init.body);
  const input = JSON.parse(request.messages.at(-1).content);
  assert.doesNotMatch(init.body, /FUTURE_FIX_NOT_CONTEXT|DIRTY_SOURCE_NOT_CONTEXT|FixtureAuthorNotContext|record historical tax behavior|record later tax recovery/);
  const base = process.env.PERRY_HISTORY_BASE;
  const head = process.env.PERRY_HISTORY_HEAD;
  if (input.question && !input.question.includes("before this PR")) {
    assert.equal(input.history, undefined);
    const index = input.excerpts.findIndex(item => item.path === "tax.mjs" && item.ref === "head" && item.sha === head);
    assert.ok(index >= 0);
    process.stderr.write("Fixture current question without history\n");
    return reply({answer: "Current tax multiplies the subtotal by 0.5.", citations: [index]});
  }
  assert.equal(input.history?.anchor, base);
  const excerpts = input.history.excerpts;
  const after = excerpts.findIndex(item => item.path === "tax.mjs" && item.side === "after"
    && item.sha === base && item.changeSha === base && item.parent !== base && /0\.05/.test(item.text));
  assert.ok(after >= 0, "The paired pre-change source must reach the public route.");
  const before = excerpts.find(item => item.side === "before" && item.sha === excerpts[after].parent && item.changeSha === base);
  assert.ok(before && /0\.04/.test(before.text));
  for (const item of excerpts) {
    assert.equal(item.ref, "history");
    assert.equal(item.sha, item.side === "before" ? item.parent : item.changeSha);
    assert.equal(item.line, 1);
    assert.equal(item.endLine, 1);
  }
  if (input.question) {
    process.stderr.write("Fixture historical question\n");
    return reply({answer: "Before this PR, tax multiplied the subtotal by 0.05.", citations: [], historyCitations: [after]});
  }
  assert.ok(!input.files.some(item => item.ref === "history"));
  const cite = ref => {
    const file = input.files.findIndex(item => item.ref === ref && item.path === "tax.mjs");
    assert.ok(file >= 0);
    assert.equal(input.files[file].sha, ref === "head" ? head : base);
    return {file, line: 1, quote: input.files[file].text.trim()};
  };
  const cause = cite("head"), prior = cite("merge_base");
  if (input.claims) {
    process.stderr.write("Fixture independent historical verification\n");
    return reply({decisions: [{index: 0, verdict: process.env.PERRY_HISTORY_CASE === "clean" ? "reject" : "accept", cause, prior,
      reason: process.env.PERRY_HISTORY_CASE === "clean" ? "Division by twenty preserves the approved five percent behavior."
        : "The head multiplies by one half while the pinned merge base used one twentieth; the unchanged invoice has no corrective guard."}]});
  }
  process.stderr.write("Fixture historical investigation\n");
  return reply({candidates: [{title: "Invoice tax increases tenfold", severity: "high", trigger: "Create an invoice for a positive subtotal.",
    impact: "The current tax calculation uses one half instead of the approved one twentieth.", fix: "Restore the five percent multiplier.", cause, prior}], incomplete: false});
};

function reply(value) {
  return Response.json({stop_reason: "end_turn", content: [{type: "text", text: JSON.stringify(value)}]});
}
