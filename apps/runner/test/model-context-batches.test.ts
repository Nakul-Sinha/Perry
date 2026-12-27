import assert from "node:assert/strict";
import test from "node:test";
import type {Snapshot} from "../src/contracts.ts";
import {collectContext} from "../src/model-context.ts";
import {investigate} from "../src/model-review.ts";

const base = "1".repeat(40), head = "2".repeat(40);
function fixture(before: Record<string, string>, after: Record<string, string>, changes: Snapshot["changes"]) {
  const reads: string[] = [];
  const snapshot: Snapshot = {base, head, merge_base:base, changes,
    listPaths: async ref => Object.keys(ref === "head" ? after : before),
    read: async (ref, path) => {
      reads.push(ref + ":" + path);
      const table = ref === "head" ? after : before;
      return Object.hasOwn(table, path) ? {kind:"text", text:table[path]!} : {kind:"missing"};
    }};
  return {snapshot, reads};
}
const emptyReply = async () => JSON.stringify({candidates:[], incomplete:false});
const modified = (count: number) => {
  const before = Object.fromEntries(Array.from({length:count}, (_, i) => [`file${i}.py`, `function name${i}() { return 1; }`]));
  const after = Object.fromEntries(Array.from({length:count}, (_, i) => [`file${i}.py`, `function name${i}() { return 2; }`]));
  return {before, after, changes:Object.keys(before).map(path => ({path, status:"modified" as const}))};
};

test("batch slices retain pinned refs and withhold other changed sources", async () => {
  const data = modified(7);
  data.after["file0.py"] = "import {name6} from './file6.py';\nfunction name0() { return name6(); }";
  data.before["support.py"] = data.after["support.py"] = "import {name0} from './file0.py';\nname0();";
  const first = fixture(data.before, data.after, data.changes);
  const one = await collectContext(first.snapshot);
  assert.equal(one.hasMoreChanged, true);
  assert.equal(one.materialGap, true);
  assert.match(one.limitations.join(" "), /cross-batch dependencies may be missing/i);
  assert.ok(!first.reads.some(read => read.endsWith(":file6.py")));
  assert.ok(one.files.some(file => file.path === "support.py" && file.ref === "head" && !file.changed));
  assert.equal(one.files.filter(file => file.ref === "head" && file.changed).length, 6);
  assert.ok(one.files.every(file => file.sha === (file.ref === "head" ? head : base)));

  const second = fixture(data.before, data.after, data.changes);
  const two = await collectContext(second.snapshot, undefined, undefined, 6);
  assert.equal(two.hasMoreChanged, false);
  assert.equal(two.materialGap, true);
  assert.match(two.limitations.join(" "), /cross-batch dependencies may be missing/i);
  assert.deepEqual(two.files.filter(file => file.changed).map(file => [file.ref, file.path, file.sha]), [
    ["head", "file6.py", head], ["merge_base", "file6.py", base],
  ]);
  assert.ok(!second.reads.some(read => read.endsWith(":file0.py")));
});

test("empty and invalid slices fail conservatively without changed source", async () => {
  const empty = fixture({}, {}, []);
  const initial = await collectContext(empty.snapshot);
  assert.equal(initial.hasMoreChanged, false);
  assert.equal(initial.materialGap, false);
  for (const offset of [1, -1, 0.5, Number.NaN, Number.MAX_SAFE_INTEGER]) {
    const data = modified(1);
    const f = fixture(data.before, data.after, data.changes);
    const result = await collectContext(f.snapshot, undefined, undefined, offset);
    assert.equal(result.hasMoreChanged, false);
    assert.equal(result.materialGap, true);
    assert.match(result.limitations.join(" "), /batch is unavailable/i);
    assert.ok(!result.files.some(file => file.changed));
  }
});

test("hasMoreChanged reflects exact batch boundaries", async () => {
  for (const count of [6, 12, 13]) {
    const data = modified(count);
    const f = fixture(data.before, data.after, data.changes);
    const first = await collectContext(f.snapshot);
    assert.equal(first.hasMoreChanged, count > 6);
    assert.equal(first.materialGap, count > 6);
    if (count > 6) {
      const second = await collectContext(f.snapshot, undefined, undefined, 6);
      assert.equal(second.hasMoreChanged, count > 12);
      assert.equal(second.materialGap, true);
    }
  }
});

test("later added source retains the host absence proof", async () => {
  const data = modified(6);
  data.after["added.py"] = "function added() { return 1; }";
  const changes: Snapshot["changes"] = [...data.changes, {path:"added.py", status:"added"}];
  const f = fixture(data.before, data.after, changes);
  const result = await collectContext(f.snapshot, undefined, undefined, 6);
  assert.equal(result.materialGap, true);
  assert.equal(result.hasMoreChanged, false);
  const reviewed = await investigate(result.files, emptyReply, undefined, [], result.addedProof, result.history, result.renamedProof);
  assert.deepEqual(reviewed.coveredPaths, ["added.py"]);
  assert.ok(f.reads.includes("merge_base:added.py"));
});

test("later rename retains full-inventory proof and copies do not gain absence authority", async () => {
  for (const copied of [false, true]) {
    const data = modified(6);
    data.before["old.py"] = "function value() { return 1; }";
    data.after["new.py"] = "function value() { return 2; }";
    if (copied) data.after["old.py"] = data.before["old.py"]!;
    const changes: Snapshot["changes"] = [...data.changes,
      ...(!copied ? [{path:"old.py", status:"deleted" as const}] : []),
      {path:"new.py", status:"added", previousPath:"old.py", ...(copied ? {copied:true} : {})}];
    const f = fixture(data.before, data.after, changes);
    const result = await collectContext(f.snapshot, undefined, undefined, 6);
    assert.equal(result.materialGap, true);
    const reviewed = await investigate(result.files, emptyReply, undefined, [], result.addedProof, result.history, result.renamedProof);
    assert.deepEqual(reviewed.coveredPaths, copied ? [] : ["new.py"]);
    if (!copied) {
      assert.ok(f.reads.includes("head:old.py"));
      assert.ok(f.reads.includes("merge_base:new.py"));
    }
  }
});
