import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import type { TestContext } from "node:test";
import {
  indexTypeScript, typescriptIndexLimits, typescriptIndexProfile,
  validateTypeScriptIndexInput, validateTypeScriptIndexResult,
} from "../src/typescript-index.ts";
import type { TypeScriptIndexInput, TypeScriptIndexResult } from "../src/typescript-index.ts";

function input(files: Record<string, string>, path = Object.keys(files)[0]!, name = "total"): TypeScriptIndexInput {
  return {schema: 1, ref: "head", sha: "a".repeat(40),
    files: Object.entries(files).map(([path, text]) => ({path, text})),
    queries: [{id: "changed", path, offset: files[path]!.indexOf(name)}]};
}

async function supervisor(t: TestContext, worker: string) {
  const directory = await mkdtemp(join(tmpdir(), "perry-index-worker-"));
  t.after(() => rm(directory, {recursive: true, force: true}));
  await writeFile(join(directory, "package.json"), '{"type":"module"}');
  await writeFile(join(directory, "typescript-index.ts"), await readFile(new URL("../src/typescript-index.ts", import.meta.url)));
  await writeFile(join(directory, "typescript-index-worker.ts"), worker);
  const module: typeof import("../src/typescript-index.ts") = await import(pathToFileURL(join(directory, "typescript-index.ts")).href);
  return {directory, index: module.indexTypeScript};
}

test("resolves projected aliases, renamed barrel imports and unchanged references without same-name shadows", async () => {
  const request = input({
    "src/service.ts": "export function total(value: number) { return value * 2; }",
    "src/barrel.ts": "export {total as renamed} from './service.js';",
    "src/caller.ts": "import {renamed as charge} from '@api/barrel.js'; export const bill = charge(2);",
    "src/shadow.ts": "export function other(total: number) { return total; }",
  });
  request.aliases = [{pattern: "@api/*", targets: ["src/*"]}];
  const result = await indexTypeScript(request);
  assert.equal(result.status, "complete");
  assert.equal(result.profile, typescriptIndexProfile);
  assert.deepEqual(result.gaps, ["type_libraries_omitted"]);
  assert.ok(result.imports.some(edge => edge.path === "src/caller.ts" && edge.targetPath === "src/barrel.ts"));
  assert.ok(result.imports.some(edge => edge.path === "src/barrel.ts" && edge.targetPath === "src/service.ts"));
  assert.ok(result.relations.some(span => span.kind === "declaration" && span.path === "src/service.ts"));
  assert.ok(result.relations.some(span => span.path === "src/caller.ts" && span.kind === "alias"
    && request.files.find(file => file.path === span.path)!.text.slice(span.start, span.end) === "charge"));
  assert.ok(!result.relations.some(span => span.path === "src/shadow.ts"));
  assert.ok(validateTypeScriptIndexResult(JSON.parse(JSON.stringify(result)), request));
});

test("isolates same-name plain Node files and discloses unsupported script globals", async () => {
  for (const extension of ["js", "ts"]) {
    const request = input({
      ["one." + extension]: "function total() { return 1; } total();",
      ["two." + extension]: "function total() { return 2; } total();",
    });
    const result = await indexTypeScript(request);
    assert.ok(result.relations.length > 0);
    assert.ok(result.relations.every(span => span.path === "one." + extension));
    assert.equal(result.status, "partial");
    assert.ok(result.gaps.includes("script_globals_unsupported"));
  }
});

test("retains explicit module boundaries and marks ambient script declarations unsupported", async () => {
  for (const extension of ["mjs", "cjs", "mts", "cts", "js", "ts"]) {
    const explicit = extension === "js" || extension === "ts" ? " export {};" : "";
    const request = input({
      ["one." + extension]: "function total() { return 1; } total();" + explicit,
      ["two." + extension]: "function total() { return 2; } total();" + explicit,
    });
    const result = await indexTypeScript(request);
    assert.equal(result.status, "complete", extension);
    assert.ok(result.relations.length > 0);
    assert.ok(result.relations.every(span => span.path === "one." + extension), extension);
    assert.deepEqual(result.gaps, ["type_libraries_omitted"]);
  }
  const ambient = await indexTypeScript(input({
    "one.d.ts": "declare function total(): number;",
    "two.d.ts": "declare function total(): number;",
  }));
  assert.equal(ambient.status, "partial");
  assert.ok(ambient.gaps.includes("script_globals_unsupported"));
});

test("links static literal namespace members without matching unrelated strings", async () => {
  const request = input({
    "service.ts": "export function total() { return 1; }",
    "caller.ts": "import * as service from './service.js'; service['total']();",
    "template.ts": "import * as service from './service.js'; service[`total`]();",
    "parenthesized.ts": "import * as service from './service.js'; service[('total')]();",
    "destructured.ts": "import * as service from './service.js'; const {['total']: charge} = service; charge();",
    "unrelated.ts": "export const label = 'total';",
    "other.ts": "export const other = {total() {return 9;}}; other['total']();",
  });
  const result = await indexTypeScript(request);
  assert.equal(result.status, "complete");
  assert.ok(result.relations.some(span => span.path === "caller.ts"
    && request.files[1]!.text.slice(span.start, span.end) === "'total'"));
  assert.deepEqual(["template.ts", "parenthesized.ts", "destructured.ts"]
    .filter(path => !result.relations.some(span => span.path === path)), []);
  assert.ok(!result.relations.some(span => span.path === "unrelated.ts"));
  assert.ok(!result.relations.some(span => span.path === "other.ts"));
});

test("links quoted module names and numeric property references by compiler identity", async () => {
  const named = input({
    "service.ts": "function total() {return 1;} export {total as 'sum-total'};",
    "caller.ts": "import {'sum-total' as charge} from './service.js'; charge();",
    "unrelated.ts": "export const text = 'sum-total';",
  }, "service.ts", "sum-total");
  const exported = await indexTypeScript(named);
  assert.equal(exported.status, "complete");
  assert.ok(exported.relations.some(span => span.path === "caller.ts"
    && named.files[1]!.text.slice(span.start, span.end) === "'sum-total'"));
  assert.ok(!exported.relations.some(span => span.path === "unrelated.ts"));
  const numeric = input({
    "service.ts": "export const service = {0() {return 1;}};",
    "caller.ts": "import {service} from './service.js'; service[0]();",
  }, "service.ts", "0");
  const property = await indexTypeScript(numeric);
  assert.equal(property.status, "complete");
  assert.ok(property.relations.some(span => span.path === "caller.ts"
    && numeric.files[1]!.text.slice(span.start, span.end) === "0"));
});

test("marks omitted computed and dual-role references as partial instead of complete", async () => {
  for (const code of [
    "const key = 'total'; service[key]();",
    "const key = 'total'; service[`${key}`]();",
    "const {total} = service; total();",
    "const total = service.total; export const values = {total};",
  ]) {
    const request = input({
      "service.ts": "export function total() {return 1;}",
      "caller.ts": "import * as service from './service.js'; " + code,
    });
    const result = await indexTypeScript(request);
    assert.equal(result.status, "partial", code);
    assert.ok(result.gaps.includes("unsupported_reference"), code);
  }
});

test("retains exact case-sensitive paths and UTF16 offsets for Unicode source", async () => {
  const request = input({
    "src/caf\u00e9.ts": "/* \uD835\uDC00 */ export const total = 2;",
    "src/Case.ts": "import {total} from './caf\u00e9.js'; export const result = total;",
    "src/case.ts": "export const total = 3;",
  });
  const result = await indexTypeScript(request);
  assert.equal(result.status, "complete");
  assert.equal(result.indexedPaths.length, 3);
  assert.ok(result.relations.some(span => span.path === "src/Case.ts"));
  assert.ok(!result.relations.some(span => span.path === "src/case.ts"));
  for (const span of result.relations) {
    const file = request.files.find(file => file.path === span.path)!;
    assert.equal(file.text.slice(span.start, span.end), "total");
  }
});

test("keeps different revision identities and missing exports separate", async () => {
  const base = input({"value.ts": "export const total = 1;", "caller.ts": "import {total} from './value.js'; total;"});
  base.ref = "merge_base";
  base.sha = "b".repeat(40);
  const before = await indexTypeScript(base);
  assert.ok(before.relations.some(span => span.path === "caller.ts"));
  const head = input({"value.ts": "export const next = 1;", "caller.ts": "import {total} from './value.js'; total;"}, "caller.ts");
  const after = await indexTypeScript(head);
  assert.equal(after.ref, "head");
  assert.equal(after.sha, "a".repeat(40));
  assert.equal(before.ref, "merge_base");
  assert.equal(before.sha, "b".repeat(40));
  assert.equal(after.status, "partial");
  assert.ok(after.gaps.includes("unresolved_symbol"));
  assert.deepEqual(after.relations, []);
});

test("never joins unrelated unresolved imports through the compiler's unknown symbol", async () => {
  const request = input({
    "first.ts": "import {total} from '@missing/one'; total;",
    "second.ts": "import {other} from '@missing/two'; other;",
  });
  const result = await indexTypeScript(request);
  assert.equal(result.status, "partial");
  assert.ok(result.gaps.includes("unresolved_symbol"));
  assert.deepEqual(result.relations, []);
});

test("captures source identity and text before asynchronous worker execution", async () => {
  const request = input({"entry.ts": "export const total = 1;"});
  const pending = indexTypeScript(request);
  request.sha = "b".repeat(40);
  request.files[0]!.text = "";
  const result = await pending;
  assert.equal(result.sha, "a".repeat(40));
  assert.equal(result.status, "complete");
  assert.ok(result.relations.length > 0);
});

test("denies host source imports and triple-slash references instead of reading the worktree", async t => {
  const directory = await mkdtemp(join(tmpdir(), "perry-index-source-"));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const outside = join(directory, "outside.ts").replaceAll("\\", "/");
  await writeFile(outside, "export const total = 9;");
  const request = input({"entry.ts": `/// <reference path="${outside}" />\nimport {total} from '${outside}'; total;`});
  const result = await indexTypeScript(request);
  assert.equal(result.status, "partial");
  assert.deepEqual(result.indexedPaths, ["entry.ts"]);
  assert.deepEqual(result.imports, []);
  assert.deepEqual(result.relations, []);
  assert.ok(result.gaps.includes("unresolved_module"));
  assert.ok(!JSON.stringify(result).includes(directory));
});

test("parses repository code without executing it or inheriting NODE_OPTIONS", async t => {
  const directory = await mkdtemp(join(tmpdir(), "perry-index-execution-"));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const marker = join(directory, "executed.txt");
  const preload = join(directory, "preload.cjs");
  await writeFile(preload, `require('node:fs').writeFileSync(${JSON.stringify(marker)},'preload');`);
  const prior = process.env.NODE_OPTIONS;
  process.env.NODE_OPTIONS = "--require=" + preload;
  try {
    const request = input({"entry.ts": `import {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'source'); export const total = 1;`});
    const result = await indexTypeScript(request);
    assert.equal(result.status, "partial");
    assert.ok(result.relations.some(span => span.kind === "declaration"));
    await assert.rejects(readFile(marker), {code: "ENOENT"});
  } finally {
    if (prior === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = prior;
  }
});

test("marks unsupported syntax and dynamic module access explicitly", async () => {
  const request = input({"entry.ts": "export const total = ; import(getModule()); require('unknown');"});
  const result = await indexTypeScript(request);
  assert.equal(result.status, "partial");
  assert.ok(result.gaps.includes("unsupported_syntax"));
  assert.ok(result.gaps.includes("dynamic_import"));
});

test("caps reference output with an explicit gap instead of claiming complete relations", async () => {
  const request = input({"entry.ts": "export const total = 1;\n" + "total;\n".repeat(typescriptIndexLimits.spans + 10)});
  const result = await indexTypeScript(request);
  assert.equal(result.status, "partial");
  assert.ok(result.gaps.includes("reference_budget"));
  assert.equal(result.imports.length + result.relations.length, typescriptIndexLimits.spans);
});

test("cancels an owned in-flight worker and rejects already cancelled work", async () => {
  const request = input({"entry.ts": "export const total = 1;"});
  const controller = new AbortController();
  const pending = indexTypeScript(request, {signal: controller.signal});
  controller.abort();
  assert.deepEqual((await pending).gaps, ["cancelled"]);
  assert.deepEqual((await indexTypeScript(request, {signal: controller.signal})).gaps, ["cancelled"]);
});

test("enforces the deadline and waits until its one-shot worker is terminated", async t => {
  const fixture = await supervisor(t, "import {writeFileSync,renameSync} from 'node:fs'; writeFileSync(new URL('./worker.pid.tmp',import.meta.url),String(process.pid)); renameSync(new URL('./worker.pid.tmp',import.meta.url),new URL('./worker.pid',import.meta.url)); setInterval(()=>{},1000);");
  const result = await fixture.index(input({"entry.ts": "export const total = 1;"}));
  assert.deepEqual(result.gaps, ["timeout"]);
  const text = await readFile(join(fixture.directory, "worker.pid"), "utf8");
  const pid = Number(text);
  assert.ok(/^[1-9]\d*$/.test(text) && Number.isSafeInteger(pid) && pid > 1);
  assert.throws(() => process.kill(pid, 0), {code: "ESRCH"});
});

test("kills excessive worker output and rejects incomplete JSON without forwarding raw text", async t => {
  const overflow = await supervisor(t, `process.stdout.write('x'.repeat(${typescriptIndexLimits.replyBytes + 1})); setInterval(()=>{},1000);`);
  const request = input({"entry.ts": "export const total = 1;"});
  const result = await overflow.index(request);
  assert.deepEqual(result.gaps, ["invalid_worker_reply"]);
  assert.deepEqual(result.relations, []);
  const incomplete = await supervisor(t, "process.stdout.write('{\"schema\":');");
  assert.deepEqual((await incomplete.index(request)).gaps, ["invalid_worker_reply"]);
});

test("rejects source bounds, path escapes, duplicate queries and configuration fields", () => {
  const valid = input({"entry.ts": "export const total = 1;"});
  const invalid = [
    {...valid, compilerOptions: {plugins: [{name: "untrusted"}]}},
    {...valid, files: [{...valid.files[0], plugin: "untrusted"}]},
    {...valid, queries: [{...valid.queries[0], extra: "untrusted"}]},
    {...valid, aliases: [{pattern: "@/*", targets: ["src/*"], extra: "untrusted"}]},
    {...valid, aliases: [{pattern: "@/*", targets: ["../outside/*"]}]},
    {...valid, files: [{path: "../entry.ts", text: "export const total = 1;"}]},
    {...valid, files: [{path: "C:/entry.ts", text: "export const total = 1;"}]},
    {...valid, files: [{path: "entry.ts", text: "x".repeat(typescriptIndexLimits.fileBytes + 1)}]},
    {...valid, files: Array.from({length: 65}, (_, i) => ({path: i + ".ts", text: ""}))},
    {...valid, queries: [...valid.queries, ...valid.queries]},
    {...valid, queries: [{id: "bad", path: "entry.ts", offset: valid.files[0]!.text.length}]},
  ];
  assert.ok(validateTypeScriptIndexInput(valid));
  for (const value of invalid) assert.equal(validateTypeScriptIndexInput(value), false);
});

test("rejects missing source identity with a constant diagnostic and no invented revision", async () => {
  for (const value of [null, undefined, {}, {ref: "head", sha: "untrusted source text"}]) {
    await assert.rejects(indexTypeScript(value as TypeScriptIndexInput), {
      name: "TypeError", message: "Invalid TypeScript index source identity.",
    });
  }
});

test("rejects worker replies with foreign paths, revisions, offsets, query IDs or extra data", () => {
  const request = input({"entry.ts": "export const total = 1;"});
  const valid: TypeScriptIndexResult = {schema: 1, profile: typescriptIndexProfile, ref: request.ref, sha: request.sha,
    status: "complete", indexedPaths: ["entry.ts"], imports: [],
    relations: [{queryId: "changed", kind: "declaration", path: "entry.ts", start: 13, end: 18}], gaps: ["type_libraries_omitted"]};
  const relation = valid.relations[0]!;
  const invalid = [
    {...valid, sha: "b".repeat(40)}, {...valid, ref: "merge_base"}, {...valid, diagnostics: "host source"},
    {...valid, indexedPaths: []}, {...valid, indexedPaths: ["entry.ts", "entry.ts"]},
    {...valid, relations: [{...relation, path: "other.ts"}]},
    {...valid, relations: [{...relation, end: 999}]},
    {...valid, relations: [{...relation, start: -1}]},
    {...valid, relations: [{...relation, queryId: "foreign"}]},
    {...valid, relations: [{...relation, diagnostics: "host source"}]},
    {...valid, imports: [{path: "entry.ts", start: 0, end: 1, targetPath: "other.ts"}]},
    {...valid, gaps: ["unrecognized"]}, {...valid, gaps: ["type_libraries_omitted", "unresolved_module"]},
    {...valid, gaps: []}, {...valid, status: "partial"},
    {...valid, status: "unavailable"},
  ];
  assert.ok(validateTypeScriptIndexResult(valid, request));
  for (const value of invalid) assert.equal(validateTypeScriptIndexResult(value, request), false);
});
