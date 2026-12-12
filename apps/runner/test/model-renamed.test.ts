import assert from "node:assert/strict";
import { test } from "node:test";
import type { BlobRead, Snapshot } from "../src/contracts.ts";
import {
  investigate, verifyAddedSources, verifyRenamedSources,
  type ContextFile, type RenamedSourceProof,
} from "../src/model-review.ts";

const head = "2".repeat(40), mergeBase = "1".repeat(40);
const path = "lib/tax.ts", previousPath = "src/tax.ts";

function fixture() {
  const files: ContextFile[] = [
    {path: previousPath, ref: "merge_base", sha: mergeBase, changed: true, text: "export const tax = total => total * .05;\n"},
    {path, ref: "head", sha: head, changed: true, text: "export const tax = total => total * .5;\n"},
    {path: "invoice.ts", ref: "head", sha: head, changed: false, text: "import {tax} from './lib/tax.js';\nexport const due = tax(100);\n"},
  ];
  const reads: string[] = [];
  const blobs = new Map<string, BlobRead>([
    ["head:" + path, {kind: "text", text: files[1]!.text}],
    ["merge_base:" + previousPath, {kind: "text", text: files[0]!.text}],
  ]);
  const snapshot: Snapshot = {base: mergeBase, head, merge_base: mergeBase,
    changes: [{path: previousPath, status: "deleted"}, {path, status: "added", previousPath}],
    read: async (ref, name) => {
      reads.push(ref + ":" + name);
      return blobs.get(ref + ":" + name) ?? {kind: "missing"};
    }};
  return {files, snapshot, blobs, reads};
}

function claim(files: ContextFile[]) {
  const current = files.findIndex(file => file.ref === "head" && file.path === path);
  const baseline = files.findIndex(file => file.ref === "merge_base" && file.path === previousPath);
  return {title: "Invoice tax increases tenfold", severity: "high",
    trigger: "Calculate tax on a positive subtotal.", impact: "A fifty percent charge replaces five percent.",
    fix: "Restore the .05 multiplier.",
    cause: {file: current, line: 1, quote: files[current]!.text.trim()},
    prior: {file: baseline, line: 1, quote: files[baseline]!.text.trim()}};
}

function reply(role: string, item: ReturnType<typeof claim>) {
  return JSON.stringify(role === "investigator" ? {candidates: [item], incomplete: false}
    : {decisions: [{index: 0, verdict: "accept", reason: "The caller applies the changed multiplier and no guard compensates for it.", cause: item.cause, prior: item.prior}]});
}

async function review(files: ContextFile[], proof?: RenamedSourceProof) {
  return investigate(files, async role => reply(role, claim(files)), undefined, [], undefined, undefined, proof);
}

test("attests a renamed source and sends the same host-derived pair to both review stages", async () => {
  const f = fixture();
  const verified = await verifyRenamedSources(f.snapshot, f.files);
  assert.deepEqual(verified.limitations, []);
  assert.deepEqual(f.reads, ["head:" + path, "merge_base:" + previousPath, "head:" + previousPath, "merge_base:" + path]);
  const roles: string[] = [];
  const item = claim(f.files);
  const result = await investigate(f.files, async (role, payload) => {
    roles.push(role);
    assert.deepEqual(JSON.parse(payload).verifiedRenames, [{file: 1, priorFile: 0, path, previousPath, head, mergeBase}]);
    return reply(role, item);
  }, undefined, [], undefined, undefined, verified.proof);
  assert.deepEqual(roles, ["investigator", "verifier"]);
  assert.equal(result.findings.length, 1);
  assert.deepEqual(result.findings[0]!.evidence, {path, sha: head, line: 1});
  assert.ok(result.findings[0]!.impact.includes(mergeBase + ":" + previousPath + ":1"));
  assert.ok(!result.findings[0]!.impact.includes(mergeBase + ":" + path + ":1"));
  assert.deepEqual(result.limitations, []);
});

test("absence, serialized forgeries and added-source tokens cannot authorize cross-path witnesses", async () => {
  const f = fixture();
  const verified = await verifyRenamedSources(f.snapshot, f.files);
  const added = await verifyAddedSources({...f.snapshot, changes: [{path, status: "added"}]}, f.files);
  for (const proof of [undefined, {}, JSON.parse(JSON.stringify(verified.proof)), Object.create(verified.proof), added.proof]) {
    const result = await review(f.files, proof);
    assert.deepEqual(result.findings, []);
    assert.equal(result.assessed, false);
  }
  const modified: ContextFile[] = [...f.files,
    {path: "other.ts", ref: "merge_base", sha: mergeBase, changed: true, text: "export const value = 1;"},
    {path: "other.ts", ref: "head", sha: head, changed: true, text: "export const value = 2;"}];
  const item = {...claim(f.files), previousPath, verifiedRenames: [{file: 1, priorFile: 0, path, previousPath, head, mergeBase}]};
  const result = await investigate(modified, async role => {
    assert.equal(role, "investigator");
    return reply(role, item);
  });
  assert.equal(result.assessed, true);
  assert.deepEqual(result.findings, []);
});

test("a rename attestation never permits prior:null or an unchanged-body defect", async () => {
  const f = fixture();
  const verified = await verifyRenamedSources(f.snapshot, f.files);
  const item = {...claim(f.files), prior: null};
  const result = await investigate(f.files, async role => {
    assert.equal(role, "investigator");
    return JSON.stringify({candidates: [item], incomplete: false});
  }, undefined, [], verified.proof, undefined, verified.proof);
  assert.deepEqual(result.findings, []);
  const moved = fixture();
  moved.files[1]!.text = moved.files[0]!.text;
  moved.blobs.set("head:" + path, {kind: "text", text: moved.files[1]!.text});
  const unchanged = await verifyRenamedSources(moved.snapshot, moved.files);
  assert.deepEqual(unchanged.limitations, []);
  assert.deepEqual((await review(moved.files, unchanged.proof)).findings, []);
});

test("copied, ambiguous, absent and mismatched mappings do not mint usable proof", async () => {
  const mutations = [
    (f: ReturnType<typeof fixture>) => {f.snapshot.changes[1]!.copied = true;},
    (f: ReturnType<typeof fixture>) => {f.snapshot.changes = f.snapshot.changes.slice(1);},
    (f: ReturnType<typeof fixture>) => {f.snapshot.changes.push({...f.snapshot.changes[0]!});},
    (f: ReturnType<typeof fixture>) => {f.snapshot.changes.push({path: "another.ts", status: "added", previousPath});},
    (f: ReturnType<typeof fixture>) => {f.files.push({...f.files[0]!});},
    (f: ReturnType<typeof fixture>) => {f.files[0]!.ref = "base";},
    (f: ReturnType<typeof fixture>) => {f.files[1]!.sha = "3".repeat(40);},
    (f: ReturnType<typeof fixture>) => {f.blobs.set("head:" + previousPath, {kind: "text", text: "retained source"});},
    (f: ReturnType<typeof fixture>) => {f.blobs.set("merge_base:" + path, {kind: "text", text: "existing target"});},
  ];
  for (const mutate of mutations) {
    const f = fixture();
    mutate(f);
    const verified = await verifyRenamedSources(f.snapshot, f.files);
    assert.ok(verified.limitations.length);
    assert.deepEqual((await review(f.files, verified.proof)).findings, []);
  }
});

test("missing, unavailable and unequal pinned text leave a safe proof gap", async () => {
  for (const key of ["head:" + path, "merge_base:" + previousPath, "head:" + previousPath, "merge_base:" + path]) {
    const f = fixture();
    f.blobs.set(key, {kind: "unavailable", reason: "private source diagnostic"});
    const verified = await verifyRenamedSources(f.snapshot, f.files);
    assert.ok(verified.limitations.length);
    assert.ok(!JSON.stringify(verified).includes("private source diagnostic"));
    assert.deepEqual((await review(f.files, verified.proof)).findings, []);
  }
  for (const key of ["head:" + path, "merge_base:" + previousPath]) {
    for (const blob of [{kind: "missing"}, {kind: "text", text: "different source"}] as BlobRead[]) {
      const f = fixture(); f.blobs.set(key, blob);
      const verified = await verifyRenamedSources(f.snapshot, f.files);
      assert.ok(verified.limitations.length);
      assert.deepEqual((await review(f.files, verified.proof)).findings, []);
    }
  }
});

test("proof is bound to live source identities and cannot be replayed across refs or cloned objects", async () => {
  for (const mutate of [
    (files: ContextFile[]) => files.map(file => ({...file})),
    (files: ContextFile[]) => {files[1]!.sha = "3".repeat(40); return files;},
    (files: ContextFile[]) => {files[0]!.sha = "3".repeat(40); return files;},
    (files: ContextFile[]) => {files[1]!.text += "// changed\n"; return files;},
    (files: ContextFile[]) => {files[0]!.text += "// changed\n"; return files;},
    (files: ContextFile[]) => {files[1]!.changed = false; return files;},
    (files: ContextFile[]) => {files[0]!.changed = false; return files;},
  ]) {
    const f = fixture(); const verified = await verifyRenamedSources(f.snapshot, f.files);
    assert.deepEqual((await review(mutate(f.files), verified.proof)).findings, []);
  }
  const f = fixture(); const verified = await verifyRenamedSources(f.snapshot, f.files);
  f.files[1]!.path = previousPath;
  let calls = 0;
  const result = await investigate(f.files, async () => {calls++; return "";}, undefined, [], undefined, undefined, verified.proof);
  assert.equal(calls, 0);
  assert.deepEqual(result.findings, []);
});

test("source mutation during provider calls cannot fall back to a fabricated same-path witness", async () => {
  for (const stage of ["investigator", "verifier"]) {
    const f = fixture(); const verified = await verifyRenamedSources(f.snapshot, f.files);
    const item = claim(f.files);
    const result = await investigate(f.files, async role => {
      if (role === stage) f.files[0]!.path = path;
      return reply(role, item);
    }, undefined, [], undefined, undefined, verified.proof);
    assert.deepEqual(result.findings, []);
    assert.ok(result.limitations.length);
  }
});

test("replacing both attested entries in flight cannot gain same-path fallback authority", async () => {
  for (const stage of ["investigator", "verifier"]) {
    const f = fixture(); const verified = await verifyRenamedSources(f.snapshot, f.files);
    const item = claim(f.files);
    const result = await investigate(f.files, async role => {
      if (role === stage) {
        f.files[0] = {...f.files[0]!, path};
        f.files[1] = {...f.files[1]!};
      }
      return reply(role, item);
    }, undefined, [], undefined, undefined, verified.proof);
    assert.deepEqual(result.findings, []);
    assert.ok(result.limitations.length);
  }
});

test("known rename scope cannot be replayed as a cloned same-path table before investigation", async () => {
  const f = fixture(); const verified = await verifyRenamedSources(f.snapshot, f.files);
  f.files[0] = {...f.files[0]!, path};
  f.files[1] = {...f.files[1]!};
  const item = {...claim(fixture().files)};
  let calls = 0;
  const result = await investigate(f.files, async role => {calls++; return reply(role, item);},
    undefined, [], undefined, undefined, verified.proof);
  assert.equal(calls, 0);
  assert.deepEqual(result.findings, []);
});

test("stable mixed rename and same-path witnesses retain their separate baselines", async () => {
  const f = fixture();
  const same: ContextFile[] = [
    {path: "same.ts", ref: "merge_base", sha: mergeBase, changed: true, text: "export const value = 1;"},
    {path: "same.ts", ref: "head", sha: head, changed: true, text: "export const value = 2;"},
  ];
  f.files.push(...same);
  const verified = await verifyRenamedSources(f.snapshot, f.files);
  const moved = claim(f.files);
  const modified = {...moved, title: "Changed same-path value", cause: {file: 4, line: 1, quote: same[1]!.text}, prior: {file: 3, line: 1, quote: same[0]!.text}};
  const result = await investigate(f.files, async role => JSON.stringify(role === "investigator"
    ? {candidates: [moved, modified], incomplete: false}
    : {decisions: [moved, modified].map((item, index) => ({index, verdict: "accept", reason: "Independent source comparison.", cause: item.cause, prior: item.prior}))}),
  undefined, [], undefined, undefined, verified.proof);
  assert.deepEqual(result.findings.map(finding => finding.evidence.path), [path, "same.ts"]);
  const local = {...modified, cause: {...modified.cause, file: 1}, prior: {...modified.prior, file: 0}};
  for (const token of [undefined, verified.proof]) {
    const legacy = await investigate(same, async role => reply(role, local), undefined, [], undefined, undefined, token);
    assert.equal(legacy.findings.length, 1);
    assert.deepEqual(legacy.limitations, []);
  }
});

test("fresh verification must cite the attested prior path and exact lines", async () => {
  for (const bad of [
    {file: 0, line: 2, quote: "invented source"},
    {file: 2, line: 1, quote: "import {tax} from './lib/tax.js';"},
    null,
  ]) {
    const f = fixture(); const verified = await verifyRenamedSources(f.snapshot, f.files); const item = claim(f.files);
    const result = await investigate(f.files, async role => role === "investigator" ? reply(role, item)
      : JSON.stringify({decisions: [{index: 0, verdict: "accept", reason: "Claimed regression.", cause: item.cause, prior: bad}]}),
    undefined, [], undefined, undefined, verified.proof);
    assert.deepEqual(result.findings, []);
    assert.ok(result.limitations.length);
  }
});

test("rename proof creation obeys the selected-context bounds and caller cancellation", async () => {
  for (const setup of [
    (f: ReturnType<typeof fixture>) => {f.files[0]!.text = "x".repeat(12 * 1024 + 1);},
    (f: ReturnType<typeof fixture>) => {for (let i = 0; i < 6; i++) f.files.push({path: i + ".ts", ref: "head", sha: head, changed: true, text: "export {};"});},
  ]) {
    const f = fixture(); setup(f);
    const verified = await verifyRenamedSources(f.snapshot, f.files);
    assert.ok(verified.limitations.length);
    assert.deepEqual(f.reads, []);
  }
  const f = fixture();
  await assert.rejects(verifyRenamedSources(f.snapshot, f.files, AbortSignal.abort()), {name: "AbortError"});
  const stop = new AbortController();
  f.snapshot.read = async () => {stop.abort(); return {kind: "missing"};};
  await assert.rejects(verifyRenamedSources(f.snapshot, f.files, stop.signal), {name: "AbortError"});
});

test("a no-rename same-SHA snapshot adds no rename budget gap or source reads", async () => {
  const f = fixture();
  f.snapshot.head = mergeBase;
  f.snapshot.changes = [];
  const verified = await verifyRenamedSources(f.snapshot, f.files);
  assert.deepEqual(verified.limitations, []);
  assert.deepEqual(f.reads, []);
});

test("omitted rename source context leaves a gap without reading withheld files", async () => {
  const f = fixture();
  const verified = await verifyRenamedSources(f.snapshot, f.files.slice(2));
  assert.ok(verified.limitations.length);
  assert.deepEqual(f.reads, []);
  assert.deepEqual((await review(f.files, verified.proof)).findings, []);
});
