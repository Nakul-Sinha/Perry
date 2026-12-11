import assert from "node:assert/strict";

globalThis.fetch = async (_url, init) => {
  const request = JSON.parse(init.body);
  const input = JSON.parse(request.messages.at(-1).content);
  const records = input.files ?? input.excerpts;
  assert.doesNotMatch(init.body, /private-config-value|private-plugin-value|head-only instruction|proposed\/intent|tsconfig.json/);
  if (process.env.PERRY_COMPILER_CASE === "missing-alias") {
    assert.ok(!records.some(file => file.path === "src/checkout.ts"));
    process.stderr.write("Fixture validated fallback compiler context.\n");
    return reply({candidates: [], incomplete: true});
  }
  assert.ok(!records.some(file => file.path === "src/shadow.ts"));
  if (!input.question) assert.ok(!records.some(file => file.path === "src/unrelated.ts"));
  const caller = records.findIndex(file => file.path === "src/checkout.ts" && (!input.question || file.line === 2));
  assert.ok(caller >= 0, "Renamed alias use site must reach the public model route.");
  assert.match(records[caller].text, /charge\(\[\]\)/);
  assert.equal(records[caller].ref, "head");
  assert.equal(records[caller].sha, process.env.PERRY_COMPILER_HEAD);
  if (input.question) return reply({answer: "The checkout expression references sumPrices through the charge import alias.", citations: [caller]});
  const plan = records.find(file => file.path === "architecture/intent.md");
  assert.equal(plan?.ref, "base");
  assert.equal(plan?.sha, process.env.PERRY_COMPILER_BASE);
  assert.match(plan?.text ?? "", /empty order must return zero/);
  const cite = ref => {
    const file = records.findIndex(file => file.path === "src/service.ts" && file.ref === ref);
    assert.ok(file >= 0);
    return {file, line: 1, quote: records[file].text.trim()};
  };
  const cause = cite("head"), prior = cite("merge_base");
  process.stderr.write("Fixture validated " + (input.claims ? "verifier" : "investigator") + " compiler context.\n");
  const candidate = {title: "Empty checkout throws", severity: "high", trigger: "Call checkout with its empty order.",
    impact: "The unchanged aliased caller passes an empty array, so reduction throws instead of returning zero.",
    fix: "Restore zero as the reduction's initial value.", cause, prior};
  const clean = process.env.PERRY_COMPILER_CASE === "clean";
  if (clean) assert.match(cause.quote, /sum \+ price, 0/);
  return reply(input.claims ? {decisions: [{index: 0, verdict: clean ? "reject" : "accept", cause, prior,
    reason: clean ? "The renamed reduction still supplies an initial zero and handles the empty array."
      : "The unchanged checkout passes an empty array through charge, and no caller guard changes it. The base supplied an initial zero."}]}
    : {candidates: [candidate], incomplete: false});
};
function reply(value) {
  return Response.json({stop_reason: "end_turn", content: [{type: "text", text: JSON.stringify(value)}]});
}
