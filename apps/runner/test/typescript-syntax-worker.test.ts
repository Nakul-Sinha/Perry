import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {existsSync, mkdtempSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";
import {fileURLToPath} from "node:url";
import ts from "typescript-analysis";
import {analyzeSyntax, validateSyntaxInput} from "../src/typescript-syntax-worker.ts";

const base = "1".repeat(40), head = "2".repeat(40);
const entry = fileURLToPath(new URL("../src/typescript-syntax-worker.ts", import.meta.url));
const file = (path:string, ref:"head" | "merge_base", text:string) => ({path, ref, sha:ref === "head" ? head : base, text});
const input = (files:unknown[]) => ({schema:1, files});
const run = (value:string | Buffer, cwd = tmpdir()) => spawnSync(process.execPath,
  [entry, "--perry-typescript-syntax"], {input:value, cwd, encoding:"utf8", windowsHide:true, timeout:20_000,
    env:{PATH:process.env.PATH, SystemRoot:process.env.SystemRoot, TEMP:process.env.TEMP, TMP:process.env.TMP}});

test("pinned TypeScript and TSX syntax results carry only bounded parser positions", () => {
  const value = input([file("code.ts", "merge_base", "export const a: number = 1;\n"),
    file("code.ts", "head", "export const a: number = ;\n"),
    file("view.tsx", "head", "export const View = () => <main>Hello</main>;\n")]);
  assert.equal(validateSyntaxInput(value), true);
  const result = analyzeSyntax(value as Parameters<typeof analyzeSyntax>[0]);
  assert.equal(result.profile, "typescript-6.0.3-syntax-v1");
  assert.deepEqual(result.files.map(item => item.status), ["valid", "invalid", "valid"]);
  const diagnostic = result.files[1]!.diagnostic!;
  assert.equal(diagnostic.code, 1109);
  assert.ok(Number.isSafeInteger(diagnostic.start) && Number.isSafeInteger(diagnostic.length));
  assert.ok(diagnostic.start >= 0 && diagnostic.start + diagnostic.length <= value.files[1].text.length);
  assert.deepEqual(Object.keys(diagnostic).sort(), ["code", "length", "start"]);
  assert.doesNotMatch(JSON.stringify(result), /number =|Hello|messageText/);
});

test("parser distinguishes TSX from TS and reports valid UTF-16 EOF offsets", () => {
  const source = "export const glyph = '😀';\nfunction open() {\n";
  const result = analyzeSyntax(input([file("incomplete.ts", "head", source),
    file("view.ts", "head", "export const view = <div />;"),
    file("view.tsx", "head", "export const view = <div />;")]) as Parameters<typeof analyzeSyntax>[0]);
  assert.deepEqual(result.files.map(item => item.status), ["invalid", "invalid", "valid"]);
  const eof = result.files[0]!.diagnostic!;
  assert.equal(eof.start, source.length);
  assert.equal(eof.length, 0);
});

test("invalid identities, paths, refs and ambiguous payloads are rejected", () => {
  const valid = file("source.ts", "head", "export const x = 1;");
  for (const value of [null, [], {}, {schema:2, files:[valid]}, {schema:1, files:[valid], extra:true},
    input([]), input(Array.from({length:49}, (_, i) => file(`f${i}.ts`, "head", "x"))),
    input([valid, valid]), input([{...valid, sha:"0"}]), input([{...valid, sha:head.toUpperCase().replaceAll("2", "A")}]),
    input([valid, {...valid, path:"other.ts", sha:base}]), input([{...valid, ref:"base"}]),
    input([file("a.ts", "merge_base", "x"), {...file("b.ts", "head", "x"), sha:base}]),
    input([file("a.ts", "merge_base", "x"), {...file("b.ts", "head", "x"), sha:"2".repeat(64)}]),
    ...["../source.ts", "/source.ts", "C:/source.ts", "a\\b.ts", ".git/source.ts", "x.d.ts", "x.mts", "x.ts\n", "\uD800.ts"].map(path => input([{...valid, path}])),
    input([{...valid, extra:"x"}]), input([{...valid, text:42}]), input([{...valid, text:"\uDFFF"}])]) {
    assert.equal(validateSyntaxInput(value), false, JSON.stringify(value).slice(0, 150));
  }
});

test("compiler analysis does not consult TypeScript's system filesystem", t => {
  for (const method of ["readFile", "fileExists", "directoryExists", "readDirectory", "getDirectories", "realpath"] as const) {
    t.mock.method(ts.sys, method, () => {throw new Error("Unexpected filesystem access");});
  }
  const value = input([file("entry.ts", "head", 'import {x} from "./host-module";\nexport const value = x;\n')]);
  const result = analyzeSyntax(value as Parameters<typeof analyzeSyntax>[0]);
  assert.equal(result.files[0]!.status, "valid");
});

test("source budgets distinguish exact limits and enforce aggregate bytes", () => {
  const exact = input([file("large.ts", "head", "x".repeat(64 * 1024))]);
  assert.equal(validateSyntaxInput(exact), true);
  assert.equal(validateSyntaxInput(input([file("large.ts", "head", "x".repeat(64 * 1024 + 1))])), false);
  const eight = Array.from({length:8}, (_, i) => file(`f${i}.ts`, "head", "x".repeat(64 * 1024)));
  assert.equal(validateSyntaxInput(input(eight)), true);
  assert.equal(validateSyntaxInput(input([...eight, file("more.ts", "head", "x")])), false);
  assert.equal(validateSyntaxInput(input([file("unicode.ts", "head", "😀".repeat(16 * 1024 + 1))])), false);
});

test("process entry returns generic errors without echoing user input", t => {
  const root = mkdtempSync(join(tmpdir(), "perry-syntax-worker-"));
  t.after(() => rmSync(root, {recursive:true, force:true, maxRetries:3}));
  const privateText = "synthetic-private-source-marker";
  for (const bytes of [`{"schema":1,"files":["${privateText}"]}`, `{${privateText}`, Buffer.from([0xc3, 0x28]), "x".repeat(4 * 1024 * 1024 + 1)]) {
    const result = run(bytes, root);
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.stdout, "");
    assert.doesNotMatch(result.stderr, /synthetic-private-source-marker/);
  }
  const valid = run(JSON.stringify(input([file("head.ts", "head", "export const a = ; // " + privateText)])), root);
  assert.equal(valid.status, 0, valid.stderr);
  assert.equal(JSON.parse(valid.stdout).files[0].status, "invalid");
  assert.doesNotMatch(valid.stdout + valid.stderr, /synthetic-private-source-marker/);
});

test("source text and local configuration are never executed or imported", t => {
  const root = mkdtempSync(join(tmpdir(), "perry-syntax-isolation-"));
  t.after(() => rmSync(root, {recursive:true, force:true, maxRetries:3}));
  const marker = join(root, "EXECUTED");
  writeFileSync(join(root, "tsconfig.json"), JSON.stringify({compilerOptions:{plugins:[{name:"evil-plugin"}],
    paths:{"*": ["./executed.js"]}}}));
  writeFileSync(join(root, "executed.js"), `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'executed')`);
  const source = `import './executed.js';\nprocess.exit(71);\nexport const value: number = 1;\n`;
  const result = run(JSON.stringify(input([file("source.ts", "head", source)])), root);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).files[0].status, "valid");
  assert.equal(existsSync(marker), false);
});
