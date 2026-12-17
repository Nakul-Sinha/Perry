import assert from "node:assert/strict";
import { test } from "node:test";
import { validateSourceSet } from "../src/source-set.ts";

const check = (source: string) => ({testPath: "case.test.mjs", files: [{path: "case.test.mjs", source}]});
const apis = [
  ["node:module", "createRequire"], ["node:module", "register"],
  ["node:vm", "runInThisContext"], ["node:worker_threads", "Worker"],
] as const;

for (const [module, name] of apis) {
  test("quoted imported " + name + " remains an unsupported loader API", () => {
    const source = (binding: string) => "import {" + binding + " as pick} from " + JSON.stringify(module) + "; export {pick};";
    assert.equal(validateSourceSet(check(source(name))).ok, false);
    const result = validateSourceSet(check(source(JSON.stringify(name))));
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.detail, /dynamic loading/);
  });
}

for (const [module, name] of apis.slice(2)) {
  test("quoted re-exported " + name + " remains an unsupported loader API", () => {
    const source = (binding: string) => "export {" + binding + " as pick} from " + JSON.stringify(module) + ";";
    assert.equal(validateSourceSet(check(source(name))).ok, false);
    assert.equal(validateSourceSet(check(source(JSON.stringify(name)))).ok, false);
  });
}

test("a quoted harmless built-in binding remains a valid static import", () => {
  assert.equal(validateSourceSet(check("import {'isBuiltin' as check} from 'node:module'; export {check};")).ok, true);
});

test("ordinary string labels do not become loader references", () => {
  assert.equal(validateSourceSet(check("const labels = ['createRequire', 'register', 'Worker', 'runInThisContext']; export {labels};")).ok, true);
});

for (const [module, name] of [["node:vm", "runInThisContext"], ["node:worker_threads", "Worker"]]) {
  test("quoted destructured " + name + " remains an unsupported loader API", () => {
    const source = (binding: string) => "import builtin from " + JSON.stringify(module) + "; const {" + binding + ": pick} = builtin; export {pick};";
    assert.equal(validateSourceSet(check(source(name!))).ok, false);
    assert.equal(validateSourceSet(check(source(JSON.stringify(name)))).ok, false);
  });
}

for (const [name, literal, template] of [
  ["loader API", "import vm from 'node:vm'; const pick = vm['runInThisContext']; export {pick};",
    "import vm from 'node:vm'; const pick = vm[`runInThisContext`]; export {pick};"],
  ["function constructor", "const pick = (() => {})['constructor']; export {pick};",
    "const pick = (() => {})[`constructor`]; export {pick};"],
]) {
  test("a static template key remains an unsupported " + name, () => {
    assert.equal(validateSourceSet(check(literal!)).ok, false);
    assert.equal(validateSourceSet(check(template!)).ok, false);
  });
}

test("ordinary object labels and harmless static property selection remain supported", () => {
  assert.equal(validateSourceSet(check("const labels = {'Worker': false, 'constructor': 'ordinary'}; export {labels};")).ok, true);
  assert.equal(validateSourceSet(check("import vm from 'node:vm'; const {'isContext': pick} = vm; export {pick};")).ok, true);
  assert.equal(validateSourceSet(check("import vm from 'node:vm'; const pick = vm[`isContext`]; export {pick};")).ok, true);
});

for (const binding of ["default", "'default'"]) {
  test("node:module default remains unavailable through named " + binding + " spelling", () => {
    assert.equal(validateSourceSet(check("import builtin from 'node:module'; export {builtin};")).ok, false);
    assert.equal(validateSourceSet(check("import {" + binding + " as builtin} from 'node:module'; export {builtin};")).ok, false);
  });
}
