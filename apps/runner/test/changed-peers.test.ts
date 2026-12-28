import assert from "node:assert/strict";
import test from "node:test";
import type {BlobRead, Snapshot} from "../src/contracts.ts";
import type {ContextFile} from "../src/model-review.ts";
import {collectChangedPeers, readChangedPeers} from "../src/changed-peers.ts";
import type {RepositoryPolicy} from "../src/repository-policy.ts";

const base = "1".repeat(40), head = "2".repeat(40);
const policy = ():RepositoryPolicy => ({version:1, review:{profile:null, planningPaths:null, maxMinutes:20},
  sync:{reconcileIntervalSeconds:300, localCommitHints:false}, execution:{profile:null,checks:[],experiments:[],networkPolicy:"none"}});
function fixture() {
  const changes:Snapshot["changes"] = [{path:"selected.ts", status:"modified"}, {path:"edited.ts", status:"modified"},
    {path:"added.ts", status:"added"}, {path:"deleted.ts", status:"deleted"}];
  const before:Record<string,string> = {"selected.ts":"selected old", "edited.ts":"old", "deleted.ts":"removed"};
  const after:Record<string,string> = {"selected.ts":"selected new", "edited.ts":"new", "added.ts":"added"};
  const snapshot:Snapshot = {base, head, merge_base:base, changes,
    read:async (ref, path):Promise<BlobRead> => {
      const files = ref === "head" ? after : before;
      return Object.hasOwn(files, path) ? {kind:"text", text:files[path]!} : {kind:"missing"};
    }};
  const context:ContextFile[] = [{path:"selected.ts",ref:"merge_base",sha:base,changed:true,text:before["selected.ts"]!},
    {path:"selected.ts",ref:"head",sha:head,changed:true,text:after["selected.ts"]!}];
  return {snapshot, before, after, context};
}

test("captures pinned modified, added and deleted peers in an opaque bound token", async () => {
  const f = fixture();
  const result = await collectChangedPeers(f.snapshot, f.context);
  assert.deepEqual(result.limitations, []);
  assert.ok(result.proof);
  assert.equal(JSON.stringify(result.proof), "{}");
  const peers = readChangedPeers(result.proof, f.snapshot, f.context);
  assert.deepEqual(peers, [{path:"edited.ts", status:"modified", before:"old", after:"new"},
    {path:"added.ts", status:"added", before:null, after:"added"},
    {path:"deleted.ts", status:"deleted", before:"removed", after:null}]);
  assert.equal(Object.isFrozen(peers), true);
  assert.equal(Object.isFrozen(peers![0]), true);
  assert.equal(readChangedPeers({}, f.snapshot, f.context), undefined);
  assert.equal(readChangedPeers(result.proof, {...f.snapshot}, f.context), undefined);
  assert.equal(readChangedPeers(result.proof, f.snapshot, [...f.context]), undefined);
  f.snapshot.changes[1]!.path = "different.ts";
  assert.equal(readChangedPeers(result.proof, f.snapshot, f.context), undefined);
});

test("bounded Markdown is a non-citable peer only under stable approved policy", async () => {
  const f = fixture(), approved = policy();
  f.snapshot.changes.push({path:"README.md", status:"modified"});
  f.before["README.md"] = "Previous notes";
  f.after["README.md"] = "Updated notes";
  assert.equal((await collectChangedPeers(f.snapshot, f.context)).proof, undefined);
  const result = await collectChangedPeers(f.snapshot, f.context, undefined, approved);
  assert.ok(result.proof);
  assert.deepEqual(readChangedPeers(result.proof, f.snapshot, f.context)?.[3],
    {path:"README.md", status:"modified", before:"Previous notes", after:"Updated notes"});
  approved.review.planningPaths = ["README.md"];
  assert.equal(readChangedPeers(result.proof, f.snapshot, f.context), undefined);
  assert.equal((await collectChangedPeers(f.snapshot, f.context, undefined, approved)).proof, undefined);
});

test("Markdown additions and deletions require pinned absence on the missing side", async () => {
  for (const status of ["added", "deleted"] as const) {
    const f=fixture(), path="README.md";
    f.snapshot.changes.push({path,status});
    if (status === "added") f.after[path]="Added notes";
    else f.before[path]="Removed notes";
    const result=await collectChangedPeers(f.snapshot,f.context,undefined,policy());
    assert.ok(result.proof);
    assert.deepEqual(readChangedPeers(result.proof,f.snapshot,f.context)?.[3],
      {path,status,before:status === "deleted" ? "Removed notes" : null,after:status === "added" ? "Added notes" : null});
    if (status === "added") f.before[path]="Unexpected original";
    else f.after[path]="Unexpected replacement";
    assert.equal((await collectChangedPeers(f.snapshot,f.context,undefined,policy())).proof,undefined);
  }
});

test("package manifests are bounded non-citable peers with pinned add, modify and delete states", async () => {
  for (const status of ["added", "modified", "deleted"] as const) {
    const f=fixture(), path="app/package.json";
    f.snapshot.changes.push({path,status});
    if (status !== "added") f.before[path]='{"version":"1.0.0"}';
    if (status !== "deleted") f.after[path]='{"version":"2.0.0"}';
    const result=await collectChangedPeers(f.snapshot,f.context);
    assert.ok(result.proof);
    assert.deepEqual(readChangedPeers(result.proof,f.snapshot,f.context)?.[3], {path,status,
      before:status === "added" ? null : f.before[path], after:status === "deleted" ? null : f.after[path]});
    f.context.push({path,ref:"head",sha:head,changed:true,text:f.after[path] ?? ""});
    assert.equal(readChangedPeers(result.proof,f.snapshot,f.context),undefined);
    assert.equal((await collectChangedPeers(f.snapshot,f.context)).proof,undefined);
  }
});

test("unsafe manifests and other JSON continue to fail closed without leaking contents", async () => {
  for (const variant of ["other-json", "lockfile", "sensitive", "npm-token", "oversized", "unavailable", "rename", "copy", "missing", "wrong-case"] as const) {
    const f=fixture(), path=variant === "other-json" ? "settings.json" : variant === "lockfile" ? "package-lock.json"
      : variant === "wrong-case" ? "Package.json" : "app/package.json";
    f.snapshot.changes.push({path,status:"modified"});
    f.before[path]='{"version":"1.0.0"}'; f.after[path]='{"version":"2.0.0"}';
    if (variant === "sensitive") f.after[path]='{"password":"synthetic-private-value"}';
    if (variant === "npm-token") f.after[path]='{"config":{"//registry.example/:_authToken":"synthetic-private-value"}}';
    if (variant === "oversized") f.after[path]="x".repeat(12*1024+1);
    if (variant === "rename") f.snapshot.changes[4]!.previousPath="old/package.json";
    if (variant === "copy") f.snapshot.changes[4]!.copied=true;
    if (variant === "missing") delete f.before[path];
    const read=f.snapshot.read;
    if (variant === "unavailable") f.snapshot.read=async (ref,name)=>name === path ? {kind:"unavailable",reason:"private diagnostic"} : read(ref,name);
    const result=await collectChangedPeers(f.snapshot,f.context);
    assert.equal(result.proof,undefined,variant);
    assert.doesNotMatch(JSON.stringify(result),/synthetic-private-value|private diagnostic/);
  }
});

test("manifest screening decodes all JSON strings and checks duplicate keys on both revisions", async () => {
  for (const text of [
    String.raw`{"config":{"_\u0061uthToken":"synthetic-private-value"}}`,
    String.raw`{"_\u0061uthToken":"synthetic-private-value","_authToken":"replacement"}`,
    String.raw`{"config":{"_\u0070assword":"synthetic-private-value"}}`,
    String.raw`{"headers":{"\u0041uthorization":"synthetic-private-value"}}`,
    String.raw`{"url":"https://user:pa\u0073s@example.test"}`,
    '{"broken":', '[]', 'null',
  ]) for (const side of ["before","after"] as const) {
    const f=fixture(), path="package.json";
    f.snapshot.changes.push({path,status:"modified"});
    f.before[path]='{"version":"1.0.0"}'; f.after[path]='{"version":"2.0.0"}';
    f[side][path]=text;
    const result=await collectChangedPeers(f.snapshot,f.context);
    assert.equal(result.proof,undefined);
    assert.doesNotMatch(JSON.stringify(result),/synthetic-private-value|replacement|example\.test/);
  }
});

test("planning, sensitive, oversized, unavailable and forged Markdown peers fail closed", async () => {
  for (const variant of ["default-plan", "custom-plan", "sensitive", "oversized", "unavailable", "forged", "policy-mutation"] as const) {
    const f=fixture(), approved=policy();
    const path = variant === "default-plan" ? "docs/plan.md" : variant === "custom-plan" ? "notes.md" : "README.md";
    f.snapshot.changes.push({path, status:"modified"});
    f.before[path]="Previous notes"; f.after[path]="Updated notes";
    if (variant === "custom-plan") approved.review.planningPaths=["notes.md"];
    if (variant === "sensitive") f.after[path]='password="synthetic-private-value"';
    if (variant === "oversized") f.after[path]="x".repeat(12*1024+1);
    if (variant === "forged") f.context.push({path, ref:"head", sha:head, changed:true, text:f.after[path]!});
    const read=f.snapshot.read;
    if (variant === "unavailable") f.snapshot.read=async (ref, name)=>name === path ? {kind:"unavailable", reason:"private diagnostic"} : read(ref,name);
    if (variant === "policy-mutation") f.snapshot.read=async (ref, name)=>{const blob=await read(ref,name); approved.review.planningPaths=["README.md"]; return blob;};
    const result=await collectChangedPeers(f.snapshot,f.context,undefined,approved);
    assert.equal(result.proof,undefined,variant);
    assert.doesNotMatch(JSON.stringify(result),/synthetic-private-value|private diagnostic/);
  }
});

test("unavailable, sensitive, oversized, contradictory and unsupported peers fail with a generic limitation", async () => {
  for (const variant of ["unavailable", "sensitive", "oversize", "present", "rename", "copy", "type", "path", "count"] as const) {
    const f = fixture();
    if (variant === "unavailable") f.snapshot.read = async () => ({kind:"unavailable", reason:"private diagnostic"});
    if (variant === "sensitive") f.after["edited.ts"] = 'password = "private-fixture"';
    if (variant === "oversize") f.after["edited.ts"] = "x".repeat(12 * 1024 + 1);
    if (variant === "present") f.before["added.ts"] = "already exists";
    if (variant === "rename") f.snapshot.changes[2]!.previousPath = "old.ts";
    if (variant === "copy") f.snapshot.changes[2]!.copied = true;
    if (variant === "type") f.snapshot.changes[2]!.status = "type_changed";
    if (variant === "path") f.snapshot.changes[2]!.path = "../private.ts";
    if (variant === "count") f.snapshot.changes.push(...Array.from({length:9}, (_, i) => ({path:`extra${i}.ts`, status:"modified" as const})));
    const result = await collectChangedPeers(f.snapshot, f.context);
    assert.equal(result.proof, undefined, variant);
    assert.equal(result.limitations.length, 1, variant);
    assert.doesNotMatch(JSON.stringify(result), /private-fixture|private diagnostic|private\.ts/);
  }
});

test("cancellation and mutation during acquisition cannot produce proof", async () => {
  const f = fixture();
  const stopped = new AbortController();
  const read = f.snapshot.read;
  f.snapshot.read = async (ref, path) => {const blob = await read(ref, path); stopped.abort(); return blob;};
  await assert.rejects(collectChangedPeers(f.snapshot, f.context, stopped.signal), {name:"AbortError"});
  const changed = fixture();
  const original = changed.snapshot.read;
  changed.snapshot.read = async (ref, path) => {const blob = await original(ref, path); changed.snapshot.head = base; return blob;};
  assert.equal((await collectChangedPeers(changed.snapshot, changed.context)).proof, undefined);
});

test("selected source is bound to exact pinned text, revisions and changed flags", async () => {
  for (const variant of ["missing", "text", "sha", "flag", "foreign", "duplicate"] as const) {
    const f = fixture();
    if (variant === "missing") f.context.pop();
    if (variant === "text") f.context[1]!.text = "fabricated";
    if (variant === "sha") f.context[1]!.sha = base;
    if (variant === "flag") f.context[1]!.changed = false;
    if (variant === "foreign") f.context[1]!.path = "not-changed.ts";
    if (variant === "duplicate") f.context.push({...f.context[1]!});
    assert.equal((await collectChangedPeers(f.snapshot, f.context)).proof, undefined, variant);
  }
  const f = fixture();
  const result = await collectChangedPeers(f.snapshot, f.context);
  assert.ok(result.proof);
  f.context[0]!.text = "mutated";
  assert.equal(readChangedPeers(result.proof, f.snapshot, f.context), undefined);
});

test("changed peers cannot masquerade as unchanged context or expose sensitive context", async () => {
  const disguised = fixture();
  disguised.context.push({path:"edited.ts",ref:"head",sha:head,changed:false,text:disguised.after["edited.ts"]!});
  assert.equal((await collectChangedPeers(disguised.snapshot, disguised.context)).proof, undefined);
  const sensitive = fixture();
  sensitive.after["related.ts"] = 'const password = "synthetic-private-value";';
  sensitive.context.push({path:"related.ts",ref:"head",sha:head,changed:false,text:sensitive.after["related.ts"]!});
  const result = await collectChangedPeers(sensitive.snapshot, sensitive.context);
  assert.equal(result.proof, undefined);
  assert.doesNotMatch(JSON.stringify(result), /synthetic-private-value/);
});
