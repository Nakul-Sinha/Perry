import assert from "node:assert/strict";

globalThis.fetch = async (_url, init) => {
  const request = JSON.parse(init.body);
  const input = JSON.parse(request.messages.at(-1).content);
  const {files, claims, verifiedRenames} = input;
  const mode = process.env.PERRY_RENAME_CASE;
  assert.ok(Array.isArray(verifiedRenames));
  assert.doesNotMatch(init.body, /DIRTY_SOURCE_NOT_CONTEXT|LATER_FIX_NOT_CONTEXT/);
  const head = files.findIndex(file => file.path === "src/cart.mjs" && file.ref === "head");
  const prior = files.findIndex(file => file.path === "legacy/cart.mjs" && file.ref === "merge_base");
  const caller = files.find(file => file.path === "checkout.mjs" && file.ref === "head");
  assert.match(caller?.text ?? "", /from '.\/src\/cart.mjs'/);
  assert.match(caller.text, /subtotal\(\[\]\)/);
  if (mode === "unavailable") {
    assert.deepEqual(verifiedRenames, []);
    assert.equal(head, -1); assert.equal(prior, -1);
    process.stderr.write("Fixture observed unavailable rename evidence.\n");
    return reply({candidates: [], incomplete: true});
  }
  assert.ok(head >= 0 && prior >= 0);
  assert.equal(files[head].sha, process.env.PERRY_RENAME_HEAD);
  assert.equal(files[prior].sha, process.env.PERRY_RENAME_BASE);
  assert.deepEqual(input.verifiedAdditions, []);
  if (mode === "copy") assert.deepEqual(verifiedRenames, []);
  else assert.deepEqual(verifiedRenames, [{file: head, priorFile: prior, path: "src/cart.mjs", previousPath: "legacy/cart.mjs",
    head: process.env.PERRY_RENAME_HEAD, mergeBase: process.env.PERRY_RENAME_BASE}]);
  const cite = index => ({file: index, line: 1, quote: files[index].text.split("\n")[0].trim()});
  const cause = cite(head);
  const wrong = files.findIndex(file => file.path === "checkout.mjs" && file.ref === "merge_base");
  const previous = cite(mode === "forged" ? wrong : prior);
  const forged = {file: head, priorFile: mode === "forged" ? wrong : prior, path: "src/cart.mjs",
    previousPath: mode === "forged" ? "checkout.mjs" : "legacy/cart.mjs", head: files[head].sha, mergeBase: files[prior].sha};
  process.stderr.write("Fixture validated rename " + (claims ? "verifier" : "investigator") + " context.\n");
  if (claims) {
    assert.equal(mode, "regression", "Unchanged, copied or forged witnesses must never reach verification.");
    return reply({decisions: [{index: 0, verdict: "accept", cause, prior: previous,
      reason: "The correctly updated checkout imports the moved export and passes an empty array. The old-path merge base supplied zero and the head removed it."}]});
  }
  return reply({candidates: [{title: "Renamed empty-cart API throws", severity: "high", cause, prior: previous,
    trigger: "Call checkout, which imports subtotal from the new module path and passes an empty cart.",
    impact: "The moved public function throws instead of returning the approved zero subtotal.", fix: "Restore zero as the reduction's initial value."}],
    verifiedRenames: [forged], incomplete: false});
};
function reply(value) {
  return Response.json({stop_reason: "end_turn", content: [{type: "text", text: JSON.stringify(value)}]});
}
