import assert from "node:assert/strict";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import {syncBuiltinESMExports} from "node:module";

const blocked = () => {throw new Error("Unexpected network access in synthetic model fixture.");};
http.request = http.get = https.request = https.get = blocked;
net.connect = net.createConnection = tls.connect = blocked;
net.Socket.prototype.connect = blocked;
syncBuiltinESMExports();

globalThis.fetch = async (url, init) => {
  assert.equal(url, "https://api.anthropic.com/v1/messages");
  const input = JSON.parse(JSON.parse(init.body).messages.at(-1).content);
  const {files, claims} = input;
  const mode = process.env.PERRY_COVERAGE_CASE;
  process.stderr.write("Coverage fixture " + (claims ? "verifier" : "investigator") + "\n");
  assert.ok(Array.isArray(files));
  assert.ok(files.every(file => file.sha === (file.ref === "head" ? process.env.PERRY_COVERAGE_HEAD : process.env.PERRY_COVERAGE_BASE)));
  assert.doesNotMatch(init.body, /DIRTY_FIXTURE_NOT_CONTEXT/);
  const file = (path, ref) => files.findIndex(item => item.path === path && item.ref === ref);
  const cite = (path, ref) => {
    const index = file(path, ref);
    assert.ok(index >= 0, "Missing pinned " + ref + " source for " + path);
    return {file: index, line: 1, quote: files[index].text.split("\n")[0].trim()};
  };
  const candidate = path => ({title: "Changed calculation " + path, severity: "high", trigger: "Call the changed calculation.",
    impact: "The calculation returns an incorrect result.", fix: "Restore the prior calculation.",
    cause: cite(path, "head"), prior: cite(path, "merge_base")});
  if (claims) {
    if (mode === "verifier-failure") {
      process.stderr.write("Coverage fixture simulated verifier failure\n");
      throw new Error("Synthetic verifier failure");
    }
    const decisions = claims.map(({index}, position) => {
      const path = position === 0 ? "alpha.ts" : "beta.ts";
      if (mode === "unresolved" || (mode === "mixed" && position === 1)) {
        return {index, verdict: "unresolved", reason: "The trigger remains uncertain."};
      }
      return {index, verdict: "accept", reason: "The pinned revisions establish the changed calculation.",
        cause: cite(path, "head"), prior: cite(path, "merge_base")};
    });
    process.stderr.write("Coverage fixture returned verifier " + mode + "\n");
    return reply({decisions});
  }
  if (mode === "copy") {
    const copied = files.find(item => item.path === "copied.ts" && item.ref === "head");
    assert.ok(copied);
    assert.ok(!input.verifiedAdditions.some(item => item.path === "copied.ts"));
    assert.ok(input.verifiedAdditions.some(item => item.path === "fresh.ts"));
  }
  if (mode === "addition") assert.ok(input.verifiedAdditions.some(item => item.path === "fresh.ts"));
  if (mode === "syntax-gap") {
    assert.ok(input.verifiedRenames.some(item => item.path === "renamed.mjs" && item.previousPath === "legacy.ts"));
  }
  const candidates = mode === "malformed" ? [{title: "Malformed candidate"}]
    : ["verifier-failure", "unresolved", "mixed"].includes(mode)
      ? [candidate("alpha.ts"), ...(mode === "mixed" ? [candidate("beta.ts")] : [])] : [];
  process.stderr.write("Coverage fixture returned investigator " + mode + "\n");
  return reply({candidates, incomplete: mode === "incomplete"});
};

function reply(value) {
  return Response.json({stop_reason: "end_turn", content: [{type: "text", text: JSON.stringify(value)}]});
}
