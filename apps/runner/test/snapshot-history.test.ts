import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync, existsSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { test, type TestContext } from "node:test";
import { openSnapshot } from "../src/snapshot.ts";

function repository(t: TestContext) {
  const parent = resolve(tmpdir());
  const dir = mkdtempSync(join(parent, "perry-history-"));
  t.after(() => {
    assert.equal(dirname(dir), parent);
    rmSync(dir, {recursive: true, force: true, maxRetries: 3});
  });
  const run = (args: string[], extra: NodeJS.ProcessEnv = {}) => execFileSync("git", ["-C", dir, ...args], {
    env: {PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
      GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", ...extra},
    encoding: "utf8", windowsHide: true, timeout: 10_000,
  }).trim();
  const git = (...args: string[]) => run(args);
  git("init", "-q", "--template=", "-b", "main");
  git("config", "user.name", "History fixture");
  git("config", "user.email", "history@example.invalid");
  git("config", "core.autocrlf", "false");
  const put = (path: string, body: string | Buffer) => {
    mkdirSync(dirname(join(dir, path)), {recursive: true});
    writeFileSync(join(dir, path), body);
  };
  const commit = (message: string, date?: string) => {
    git("add", "--all");
    run(["commit", "-qm", message, "--allow-empty"], date ? {GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date} : {});
    return git("rev-parse", "HEAD");
  };
  const root = commit("Initialize source history");
  return {dir, git, put, commit, root};
}

test("history is anchored before the PR despite future fixes, dates, branches, dirty files and replacements", async t => {
  const {dir, git, put, commit} = repository(t);
  put("calc.ts", "export const total = 1;\n");
  const previous = commit("Introduce calculation source", "2040-01-01T00:00:00Z");
  put("calc.ts", "export const total = 2;\n");
  const anchor = commit("Change calculation guard", "2000-01-01T00:00:00Z");
  put("base-only.ts", "export const baseOnly = 'later base source';\n");
  const base = commit("Advance target branch");
  git("switch", "-qc", "topic", anchor);
  put("calc.ts", "export const total = 0;\n");
  const head = commit("Introduce review change");
  put("calc.ts", "export const total = 99;\n");
  const laterFix = commit("Record later fix");
  const snapshot = await openSnapshot(dir, base, head);
  git("switch", "-q", "main");
  put("calc.ts", "dirty local repair\n");
  git("replace", anchor, laterFix);
  snapshot.merge_base = laterFix;
  const history = await snapshot.history!(["calc.ts"]);
  assert.equal(history.anchor, anchor);
  assert.equal(history.changes[0]!.sha, anchor);
  assert.equal(history.changes[0]!.parent, previous);
  assert.deepEqual(history.changes[0]!.before, {kind: "text", text: "export const total = 1;\n"});
  assert.deepEqual(history.changes[0]!.after, {kind: "text", text: "export const total = 2;\n"});
  assert.equal(history.changes[1]!.sha, previous);
  assert.deepEqual(history.changes[1]!.before, {kind: "missing"});
  const serialized = JSON.stringify(history);
  for (const forbidden of [head, laterFix, base, "dirty local repair", "later base source", "total = 99", "total = 0"]) {
    assert.ok(!serialized.includes(forbidden), forbidden);
  }
  assert.match(history.limitations.join(" "), /first-parent.*rename/);
});

test("history follows first parents while retaining actual merged source at the merge commit", async t => {
  const {dir, git, put, commit} = repository(t);
  put("calc.ts", "export const total = 1;\n");
  const original = commit("Introduce shared source");
  git("switch", "-qc", "side", original);
  put("calc.ts", "export const total = 2;\n");
  const side = commit("Change side behavior");
  git("switch", "-q", "main");
  put("other.ts", "export const other = 1;\n");
  const firstParent = commit("Advance primary branch");
  git("merge", "--no-ff", "-qm", "Merge source behavior", "side");
  const anchor = git("rev-parse", "HEAD");
  const snapshot = await openSnapshot(dir, anchor, anchor);
  const history = await snapshot.history!(["calc.ts"]);
  assert.equal(history.changes[0]!.sha, anchor);
  assert.equal(history.changes[0]!.parent, firstParent);
  assert.deepEqual(history.changes[0]!.after, {kind: "text", text: "export const total = 2;\n"});
  assert.ok(history.changes.every(change => change.sha !== side && change.parent !== side));
});

test("history stops at eight commit edges instead of searching unbounded path history", async t => {
  const {dir, put, commit} = repository(t);
  put("calc.ts", "export const total = 1;\n");
  commit("Introduce older source");
  let anchor = "";
  for (let i = 0; i < 9; i++) {
    put("other.ts", "export const other = " + i + ";\n");
    anchor = commit("Advance unrelated source");
  }
  const history = await (await openSnapshot(dir, anchor, anchor)).history!(["calc.ts"]);
  assert.deepEqual(history.changes, []);
  assert.match(history.limitations.join(" "), /eight first-parent commit edges/);
});

test("history keeps renamed paths separate and does not treat shallow ancestry as an empty history", async t => {
  const {dir, git, put, commit} = repository(t);
  put("old.ts", "export const total = 1;\n");
  const previous = commit("Introduce original source");
  git("mv", "old.ts", "new.ts");
  const anchor = commit("Rename existing source");
  const snapshot = await openSnapshot(dir, anchor, anchor);
  const renamed = await snapshot.history!(["new.ts"]);
  assert.equal(renamed.changes.length, 1);
  assert.equal(renamed.changes[0]!.sha, anchor);
  assert.equal(renamed.changes[0]!.parent, previous);
  assert.equal(renamed.changes[0]!.path, "new.ts");
  assert.deepEqual(renamed.changes[0]!.before, {kind: "missing"});
  assert.deepEqual(renamed.changes[0]!.after, {kind: "text", text: "export const total = 1;\n"});
  const literal = await snapshot.history!(["*.ts", ":(glob)*.ts", "../old.ts", ".git/config"]);
  assert.deepEqual(literal.changes, []);
  put(".git/shallow", anchor + "\n");
  const shallow = await snapshot.history!(["new.ts"]);
  assert.deepEqual(shallow.changes, []);
  assert.match(shallow.limitations.join(" "), /unavailable/);
});

test("history bounds path selection, file changes and exact source bytes", async t => {
  const {dir, put, commit} = repository(t);
  const paths = Array.from({length: 5}, (_, i) => "file" + i + ".ts");
  for (const path of paths) put(path, "a".repeat(8192));
  commit("Introduce bounded sources");
  for (const path of paths) put(path, "b".repeat(8192));
  const anchor = commit("Change bounded sources");
  const history = await (await openSnapshot(dir, anchor, anchor)).history!(paths);
  assert.equal(history.changes.length, 2);
  assert.ok(history.changes.every(change => paths.slice(0, 4).includes(change.path)));
  const bytes = history.changes.flatMap(change => [change.before, change.after])
    .reduce((sum, blob) => sum + (blob.kind === "text" ? Buffer.byteLength(blob.text) : 0), 0);
  assert.equal(bytes, 32 * 1024);
  assert.match(history.limitations.join(" "), /four-path limit/);
});

test("history withholds sensitive source pairs, paths, evaluation artifacts and metadata", async t => {
  const {dir, put, commit} = repository(t);
  put("safe.ts", "export const apiKey = 'fixture-only-value';\n");
  put("credentials.ts", "export const total = 1;\n");
  put("evals/labels.ts", "export const expected = 'private evaluation label';\n");
  commit("Record hidden metadata");
  put("safe.ts", "export const total = 2;\n");
  const anchor = commit("Remove sensitive literal");
  const history = await (await openSnapshot(dir, anchor, anchor)).history!([
    "safe.ts", "credentials.ts", "evals/labels.ts", "../escape.ts",
  ]);
  assert.deepEqual(history.changes, []);
  assert.match(history.limitations.join(" "), /withheld/);
  const serialized = JSON.stringify(history);
  for (const forbidden of ["fixture-only-value", "credentials.ts", "labels.ts", "private evaluation label", "Record hidden metadata", "history@example.invalid"]) {
    assert.ok(!serialized.includes(forbidden));
  }
});

test("history withholds assigned bare tokens and authenticated non-HTTP URIs", async t => {
  const {dir, put, commit} = repository(t);
  const paths = ["token.ts", "database.ts", "cache.ts"];
  put(paths[0]!, "export const token = 'fixture-only-value';\n");
  put(paths[1]!, "export const databaseUrl = 'postgresql://fixture:fixture-only-value@localhost/test';\n");
  put(paths[2]!, "export const cacheUrl = 'redis://fixture:fixture-only-value@localhost/0';\n");
  commit("Introduce synthetic settings");
  for (const path of paths) put(path, "export const value = 1;\n");
  const anchor = commit("Remove synthetic settings");
  const history = await (await openSnapshot(dir, anchor, anchor)).history!(paths);
  assert.deepEqual(history.changes, []);
  assert.match(history.limitations.join(" "), /withheld/);
  assert.ok(!JSON.stringify(history).includes("fixture-only-value"));
});

test("history preserves missing versus unavailable for regular UTF8, binary, symlink and oversized entries", async t => {
  const {dir, git, put, commit, root} = repository(t);
  put("target.ts", "export const target = 1;\n");
  commit("Introduce source target");
  put("binary.ts", Buffer.from([0x41, 0, 0x42]));
  put("invalid.ts", Buffer.from([0xff, 0x42]));
  put("oversized.ts", "x".repeat(8193));
  git("add", "--all");
  const oid = git("rev-parse", ":target.ts");
  git("update-index", "--add", "--cacheinfo", "120000," + oid + ",link.ts");
  git("update-index", "--add", "--cacheinfo", "160000," + root + ",module.ts");
  git("commit", "-qm", "Record unsupported entries");
  const anchor = git("rev-parse", "HEAD");
  const snapshot = await openSnapshot(dir, anchor, anchor);
  for (const path of ["binary.ts", "invalid.ts", "oversized.ts", "link.ts", "module.ts"]) {
    const history = await snapshot.history!([path]);
    const change = history.changes[0]!;
    assert.equal(change.path, path);
    assert.deepEqual(change.before, {kind: "missing"});
    assert.equal(change.after.kind, "unavailable");
  }
  assert.deepEqual(await snapshot.read("head", "oversized.ts"), {kind: "text", text: "x".repeat(8193)});
});

test("history does not execute repository hooks, external diff drivers or text conversion", async t => {
  const {dir, git, put, commit} = repository(t);
  put("calc.ts", "export const total = 1;\n");
  put(".gitattributes", "*.ts diff=trip\n");
  commit("Introduce attributed source");
  put("calc.ts", "export const total = 2;\n");
  const anchor = commit("Change attributed source");
  const marker = join(dir, "executed.txt").replaceAll("\\", "/");
  const trap = join(dir, ".git", "trap.sh");
  writeFileSync(trap, "#!/bin/sh\nprintf executed > '" + marker + "'\n", {mode: 0o755});
  git("config", "diff.external", trap.replaceAll("\\", "/"));
  git("config", "diff.trip.textconv", trap.replaceAll("\\", "/"));
  mkdirSync(join(dir, ".git", "hooks"), {recursive: true});
  writeFileSync(join(dir, ".git", "hooks", "post-index-change"), readFileSync(trap), {mode: 0o755});
  const history = await (await openSnapshot(dir, anchor, anchor)).history!(["calc.ts"]);
  assert.equal(history.changes[0]!.after.kind, "text");
  assert.equal(existsSync(marker), false);
});

test("missing historical blobs never trigger a promisor remote fetch", async t => {
  const {dir, git, put, commit} = repository(t);
  put("calc.ts", "export const total = 1;\n");
  const previous = commit("Introduce promised source");
  const missing = git("rev-parse", previous + ":calc.ts");
  put("calc.ts", "export const total = 2;\n");
  const anchor = commit("Change promised source");
  const snapshot = await openSnapshot(dir, anchor, anchor);
  let requests = 0;
  const server = createServer((_request, response) => {requests++; response.writeHead(404); response.end();});
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  t.after(() => new Promise<void>((done, reject) => server.close(error => error ? reject(error) : done())));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  git("config", "remote.origin.url", "http://127.0.0.1:" + address.port + "/missing.git");
  git("config", "remote.origin.promisor", "true");
  git("config", "remote.origin.partialclonefilter", "blob:none");
  const objectRoot = resolve(dir, ".git", "objects");
  const object = resolve(objectRoot, missing.slice(0, 2), missing.slice(2));
  assert.ok(object.startsWith(objectRoot + sep));
  unlinkSync(object);
  const history = await snapshot.history!(["calc.ts"]);
  assert.equal(requests, 0);
  assert.equal(history.changes[0]!.before.kind, "unavailable");
  assert.deepEqual(history.changes[0]!.after, {kind: "text", text: "export const total = 2;\n"});
});

test("history propagates caller and snapshot cancellation and caps its own deadline", async t => {
  const {dir, put, commit} = repository(t);
  put("calc.ts", "export const total = 1;\n");
  const anchor = commit("Introduce cancelable source");
  const operation = new AbortController();
  const snapshot = await openSnapshot(dir, anchor, anchor, operation.signal);
  await assert.rejects(snapshot.history!(["calc.ts"], AbortSignal.abort()), {name: "AbortError"});
  const caller = new AbortController();
  const running = snapshot.history!(["calc.ts"], caller.signal);
  caller.abort();
  await assert.rejects(running, {name: "AbortError"});
  const deadline = new AbortController();
  t.mock.method(AbortSignal, "timeout", (duration: number) => {
    assert.equal(duration, 3000);
    return deadline.signal;
  });
  const bounded = snapshot.history!(["calc.ts"]);
  deadline.abort();
  const result = await bounded;
  assert.match(result.limitations.join(" "), /deadline/);
  operation.abort();
  await assert.rejects(snapshot.history!(["calc.ts"]), {name: "AbortError"});
});
