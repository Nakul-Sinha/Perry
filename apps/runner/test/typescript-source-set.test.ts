import assert from "node:assert/strict";
import {mkdtemp, readFile, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {test} from "node:test";
import {pathToFileURL} from "node:url";
import {copyTypeScriptSourceSet, validateTypeScriptSourceSet, type TypeScriptSourceSet} from "../src/typescript-source-set.ts";
import {analyzeTypeScriptSourceSet} from "../src/typescript-source-set-worker.ts";

function request():TypeScriptSourceSet {
  return {testPath:"test/cart.test.mts", files:[
    {path:"test/cart.test.mts", source:'import {test} from "node:test"; import {sum} from "../src/cart.mts"; test("sum", () => {const n:number = sum(1);});'},
    {path:"src/cart.mts", source:"export function sum(n:number):number { return n + 1; }"},
  ]};
}

test("admits a closed erasable source set and returns its own snapshot", async () => {
  const input = request();
  input.files[0]!.source += ' throw new Error("source must not execute");';
  const promise = validateTypeScriptSourceSet(input);
  input.files[1]!.source = "changed";
  const result = await promise;
  assert.equal(result.ok, true);
  if (result.ok) assert.match(result.value.files[1]!.source, /function sum/);
});

test("rejects unsupported syntax, loaders and unclosed imports", async () => {
  const cases = [
    'import("./cart.mts")', 'require("x")', 'globalThis["constructor"]', 'globalThis["con" + "structor"]',
    "const { ['constructor']: make } = () => {}; make('return process')()", 'globalThis[`con${"structor"}`]',
    'import x from "node:module"', 'import x from "node:fs"', 'import x from "package"',
    'import x from "../src/missing.mts"', 'import x from "../src/cart"',
    'import x from "../src/cart.mts" with {type:"json"}',
    'enum Direction {Up}', 'namespace A {export const x = 1}', 'class A {constructor(public x:number) {}}',
    '@decorator class A {}', 'import x = require("x")', 'const x:number = ;',
    'class A { accessor x = 1 }', 'export as namespace foo;', 'import defer * as x from "../src/cart.mts"',
  ];
  for (const source of cases) {
    const input = request(); input.files[0]!.source = source;
    assert.equal(analyzeTypeScriptSourceSet(input), false, source);
  }
  const input = request(); input.files[0]!.source = 'import("../src/cart.mts")';
  assert.equal((await validateTypeScriptSourceSet(input)).ok, false);
});

test("bounds and copies data without invoking accessors", () => {
  const input = request();
  let called = false;
  const getter = {testPath:input.testPath, get files() {called = true; return input.files;}};
  assert.equal(copyTypeScriptSourceSet(getter), undefined);
  assert.equal(called, false);
  const cases:unknown[] = [null, {...input, extra:true}, {...input, testPath:"../secret.test.mts"},
    {...input, files:[input.files[0], input.files[0]]},
    {...input, files:[{path:"node_modules/a.test.mts", source:""}]},
    ...["fixtures/.env.test.mts", "fixtures/secret.test.mts", "fixtures/api-key.test.mts", "fixtures/.hidden.test.mts"]
      .map(path => ({testPath:path, files:[{path, source:""}]})),
    {...input, files:[{path:input.testPath, source:"x".repeat(128 * 1024 + 1)}]},
    {...input, files:new Array(2)}, {...input, testPath:"a.d.mts"}];
  for (const value of cases) assert.equal(copyTypeScriptSourceSet(value), undefined);
  assert.notEqual(copyTypeScriptSourceSet({testPath:"fixtures/example.test.mts", files:[{path:"fixtures/example.test.mts", source:""}]}), undefined);
});

test("honors cancellation before worker startup", async () => {
  const controller = new AbortController(); controller.abort();
  assert.equal((await validateTypeScriptSourceSet(request(), {signal:controller.signal})).ok, false);
});

test("fails closed on a malformed worker reply and cancels a stalled worker", async t => {
  const directory = await mkdtemp(join(tmpdir(), "perry-ts-source-set-"));
  t.after(() => rm(directory, {recursive:true, force:true, maxRetries:3}));
  await writeFile(join(directory, "package.json"), '{"type":"module"}');
  for (const file of ["typescript-source-set.ts", "path-privacy.ts"]) {
    await writeFile(join(directory, file), await readFile(new URL(`../src/${file}`, import.meta.url)));
  }
  const worker = join(directory, "typescript-source-set-worker.ts");
  const module:typeof import("../src/typescript-source-set.ts") = await import(pathToFileURL(join(directory, "typescript-source-set.ts")).href);
  await writeFile(worker, 'process.stdin.resume(); process.stdin.on("end", () => process.stdout.write(JSON.stringify({schema:1,profile:"typescript-6.0.3-source-set-v1",ok:true,extra:1})));');
  assert.equal((await module.validateTypeScriptSourceSet(request())).ok, false);
  await writeFile(worker, "process.stdin.resume(); setInterval(() => {}, 1000);");
  const controller = new AbortController();
  const pending = module.validateTypeScriptSourceSet(request(), {signal:controller.signal});
  controller.abort();
  assert.equal((await pending).ok, false);
});
