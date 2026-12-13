import assert from "node:assert/strict";
import { builtinModules } from "node:module";
import { test } from "node:test";
import { safeModulePath, validateSourceSet, type SourceSetCheck } from "../src/source-set.ts";

function fixture(): SourceSetCheck {
  return {testPath: "tests/cart.test.mjs", files: [
    {path: "tests/cart.test.mjs", source: "import test from 'node:test'; import assert from 'node:assert/strict'; import {total} from '../src/index.mjs'; test('cart', () => assert.equal(total([]), 0));"},
    {path: "src/index.mjs", source: "export {total} from './cart.mjs';"},
    {path: "src/cart.mjs", source: "export const total = prices => prices.reduce((sum, price) => sum + price, 0);"},
  ]};
}
const check = (source: string) => ({testPath: "check.test.mjs", files: [{path: "check.test.mjs", source}]});

test("a staged test, barrel and implementation form a closed static source set", () => {
  const input = fixture();
  const result = validateSourceSet(input);
  assert.equal(result.ok, true);
  if (result.ok) {assert.deepEqual(result.value, input); assert.notEqual(result.value, input); assert.notEqual(result.value.files, input.files);}
});

test("an omitted imported implementation fails while the adjacent three-file set passes", () => {
  const input = fixture(); input.files.pop();
  assert.equal(validateSourceSet(input).ok, false);
  assert.equal(validateSourceSet(fixture()).ok, true);
});

test("all static import and export sources resolve to exact staged relative files", () => {
  const input = fixture();
  input.files[1]!.source = "export * from './cart.mjs'; export * as cart from './cart.mjs';";
  assert.equal(validateSourceSet(input).ok, true);
  for (const text of ["import './missing.mjs';", "export * from './missing.mjs';", "export {total} from './missing.mjs';"]) {
    input.files[1]!.source = text; assert.equal(validateSourceSet(input).ok, false);
  }
  input.files[1]!.source = "export {total} from './Cart.mjs';";
  assert.equal(validateSourceSet(input).ok, false);
});

test("only known node-prefixed built-ins are allowed without staged implementations", () => {
  for (const name of ["node:test", "node:assert/strict", "node:fs/promises", "node:path", "node:crypto"]) {
    assert.ok(builtinModules.includes(name) || builtinModules.includes(name.slice(5)));
    assert.equal(validateSourceSet(check("import * as builtin from '" + name + "';")).ok, true);
  }
  for (const name of ["fs", "acorn", "private-package-value", "node:perry-missing", "node:fs?mode=1", "https://private.invalid/code.mjs", "file:///tmp/code.mjs", "data:text/javascript,export default 1"]) {
    const result = validateSourceSet(check("import builtin from '" + name + "';"));
    assert.equal(result.ok, false); if (!result.ok) assert.doesNotMatch(result.detail, /private-package-value|private.invalid/);
  }
});

test("encoded, URL-suffixed and escaping dependency paths cannot bypass the staged map", () => {
  for (const specifier of ["../../outside.mjs", "./%2e%2e/outside.mjs", "./cart%2fmjs.mjs", "./cart.mjs?value=1", "./cart.mjs#fragment",
    "./cart\\\\hidden.mjs", "./cart\u0000.mjs"]) {
    const result = validateSourceSet(check("import " + JSON.stringify(specifier) + ";")); assert.equal(result.ok, false);
  }
});

test("dynamic loading and recognizable construction are declined even through static aliases", () => {
  for (const source of ["await import('./cart.mjs');", "require('./cart.mjs');", "const r = require; r('./cart.mjs');",
    "eval('private-source-value');", "globalThis['eval']('private-source-value');", "new Function('return 1');",
    "const F = Function; F('return 1');", "(()=>{}).constructor('return 1')();",
    "import {createRequire as load} from 'node:module'; load(import.meta.url);", "import * as module from 'node:module';",
    "import {register as load} from 'node:module'; load('./loader.mjs', import.meta.url);",
    "import {runInNewContext as run} from 'node:vm'; run('return 1');", "import {Worker as Thread} from 'node:worker_threads'; new Thread('code');"]) {
    const result = validateSourceSet(check(source)); assert.equal(result.ok, false, source);
    if (!result.ok) assert.doesNotMatch(result.detail, /private-source-value/);
  }
  assert.equal(validateSourceSet(check("// eval require Function are only comments\nconst labels = ['eval', 'require', 'Function'];")).ok, true);
});

test("unsupported attributes and malformed syntax return constant diagnostics", () => {
  for (const source of ["import value from './cart.mjs' with {type: 'json'};", "import value from 'node:fs' with {};", "export { from 'private-source-value';"]) {
    const result = validateSourceSet(check(source)); assert.equal(result.ok, false);
    if (!result.ok) assert.doesNotMatch(result.detail, /private-source-value|SyntaxError|unexpected/i);
  }
});

test("the designated test must exist with the committed test extension", () => {
  const input = fixture(); input.testPath = "tests/missing.test.mjs";
  assert.equal(validateSourceSet(input).ok, false);
  input.testPath = "src/cart.mjs"; assert.equal(validateSourceSet(input).ok, false);
  assert.equal(validateSourceSet({testPath: "empty.test.mjs", files: []}).ok, false);
  assert.equal(validateSourceSet(check("")).ok, true, "An empty text blob is distinct from missing source.");
});

test("legacy safeModulePath behavior is preserved while source sets restrict reserved paths", () => {
  for (const path of ["tests/cart.test.mjs", "src/cart.mjs", "src/node_modules/cart.mjs", "src/cache/cart.mjs"]) assert.equal(safeModulePath(path), true);
  for (const path of ["../cart.mjs", "src/../cart.mjs", "/src/cart.mjs", "src\\cart.mjs", "src/.git/cart.mjs", "src/a b.mjs", "cart.ts"]) assert.equal(safeModulePath(path), false);
  for (const path of ["src/node_modules/cart.test.mjs", "src/generated/cart.test.mjs", "src/dist/cart.test.mjs", "src/cache/cart.test.mjs", "src/__pycache__/cart.test.mjs", "src/cart.min.test.mjs"]) {
    const result = validateSourceSet({testPath: path, files: [{path, source: ""}]});
    if (path.endsWith("cart.min.test.mjs")) assert.equal(result.ok, true); else assert.equal(result.ok, false);
  }
});

test("paths are ASCII, bounded, unique and cannot collide as files and directories", () => {
  for (const path of ["a".repeat(201) + ".test.mjs", "caf\u00e9.test.mjs", "a\u202e.test.mjs", "a%2f.test.mjs", "C:/cart.test.mjs"]) {
    assert.equal(validateSourceSet({testPath: path, files: [{path, source: ""}]}).ok, false);
  }
  const input = fixture(); input.files.push({...input.files[0]!}); assert.equal(validateSourceSet(input).ok, false);
  assert.equal(validateSourceSet({testPath: "case.test.mjs", files: [{path: "case.test.mjs", source: ""}, {path: "case.test.mjs/nested.mjs", source: ""}]}).ok, false);
});

test("strict own data records reject prototype keys, extra fields, arrays and accessors", () => {
  const input = fixture();
  for (const value of [null, [], "private-value", {...input, command: "private-command"}, Object.assign(Object.create({inherited: true}), input),
    {...input, files: [{path: "case.test.mjs", source: "", mode: "symlink"}]},
    JSON.parse('{"testPath":"case.test.mjs","files":[{"path":"case.test.mjs","source":""}],"__proto__":{"command":"private-command"}}')]) {
    const result = validateSourceSet(value); assert.equal(result.ok, false); if (!result.ok) assert.doesNotMatch(result.detail, /private-/);
  }
  for (const key of ["__proto__", "constructor", "prototype"]) {
    const file = Object.assign(Object.create(null), {path: "case.test.mjs", source: ""}, {[key]: "private-value"});
    assert.equal(validateSourceSet({testPath: "case.test.mjs", files: [file]}).ok, false);
  }
  let read = false;
  const getter = Object.defineProperty({testPath: "case.test.mjs"}, "files", {enumerable: true, get() {read = true; return [];}});
  assert.equal(validateSourceSet(getter).ok, false); assert.equal(read, false);
  const file = Object.defineProperty({path: "case.test.mjs"}, "source", {enumerable: true, get() {read = true; return "";}});
  assert.equal(validateSourceSet({testPath: "case.test.mjs", files: [file]}).ok, false); assert.equal(read, false);
  const sparse = new Array(1); assert.equal(validateSourceSet({testPath: "case.test.mjs", files: sparse}).ok, false);
  const extra = [{path: "case.test.mjs", source: ""}]; Object.defineProperty(extra, "command", {value: "private-command"});
  assert.equal(validateSourceSet({testPath: "case.test.mjs", files: extra}).ok, false);
});

test("validation returns an immediate independent copy before later mutation", () => {
  const input = fixture(); const original = structuredClone(input);
  const result = validateSourceSet(input); assert.equal(result.ok, true);
  input.testPath = "other.test.mjs"; input.files[0]!.path = "changed.test.mjs"; input.files[0]!.source = "eval('private-value');"; input.files.splice(1);
  if (result.ok) assert.deepEqual(result.value, original);
});

test("file, per-file UTF8 and aggregate byte limits are applied before parsing", () => {
  const empty = (path: string) => ({path, source: ""});
  const exact = {testPath: "case.test.mjs", files: [empty("case.test.mjs"), ...Array.from({length: 7}, (_, i) => empty("file" + i + ".mjs"))]};
  assert.equal(validateSourceSet(exact).ok, true); exact.files.push(empty("overflow.mjs")); assert.equal(validateSourceSet(exact).ok, false);
  const full = "//" + "x".repeat(128 * 1024 - 2);
  assert.equal(validateSourceSet(check(full)).ok, true); assert.equal(validateSourceSet(check(full + "x")).ok, false);
  assert.equal(validateSourceSet(check("//" + "\u754c".repeat(44 * 1024))).ok, false);
  const aggregate = {testPath: "case.test.mjs", files: [empty("case.test.mjs"), ...Array.from({length: 4}, (_, i) => ({path: "file" + i + ".mjs", source: full}))]};
  assert.equal(validateSourceSet(aggregate).ok, true); aggregate.files.push({path: "overflow.mjs", source: "x"});
  assert.equal(validateSourceSet(aggregate).ok, false);
});

test("AST depth and aggregate node budgets fail closed without evaluating source", () => {
  assert.equal(validateSourceSet(check("const deeply = " + "[".repeat(140) + "0" + "]".repeat(140) + ";")).ok, false);
  const flat = "const values = [" + "0,".repeat(29_000) + "0];";
  const files = [{path: "case.test.mjs", source: flat}, ...Array.from({length: 3}, (_, i) => ({path: "file" + i + ".mjs", source: flat}))];
  assert.equal(validateSourceSet({testPath: "case.test.mjs", files}).ok, false);
  assert.equal(validateSourceSet(check("globalThis.__perrySourceSetEvaluated = true;")).ok, true);
  assert.equal(Object.hasOwn(globalThis, "__perrySourceSetEvaluated"), false);
});
