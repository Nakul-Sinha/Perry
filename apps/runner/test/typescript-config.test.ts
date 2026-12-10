import assert from "node:assert/strict";
import { test } from "node:test";
import { projectRootAliases } from "../src/typescript-config.ts";

test("projects only local JSONC aliases including trailing commas and root-relative normalization", () => {
  const result = projectRootAliases(`{
    // These settings are source data, never executable configuration.
    "compilerOptions": {"baseUrl": "./src", "paths": {
      "@app/*": ["./*"], "@shared/*": ["../shared/*"], "@windows/*": ["..\\\\shared/*"],
    }, "strict": true,},
  }`);
  assert.deepEqual(result, {aliases: [
    {pattern: "@app/*", targets: ["src/*"]}, {pattern: "@shared/*", targets: ["shared/*"]},
    {pattern: "@windows/*", targets: ["shared/*"]}, {pattern: "*", targets: ["src/*"]},
  ], gaps: []});
  assert.deepEqual(projectRootAliases('{"compilerOptions":{"paths":{"api":["./src/api.ts"]}}}'),
    {aliases: [{pattern: "api", targets: ["src/api.ts"]}], gaps: []});
  assert.deepEqual(projectRootAliases('{"compilerOptions":{"baseUrl":"src"}}'),
    {aliases: [{pattern: "*", targets: ["src/*"]}], gaps: []});
  assert.deepEqual(projectRootAliases('{"compilerOptions":{"baseUrl":".","paths":{"*":["generated/*"]}}}'),
    {aliases: [{pattern: "*", targets: ["generated/*", "*"]}], gaps: []});
});

test("inherited configuration and project references cannot silently invent an effective alias", () => {
  for (const extra of ['"extends":"./private-config.json"', '"references":[{"path":"../other"}]']) {
    const result = projectRootAliases('{'+extra+',"compilerOptions":{"paths":{"@/*":["src/*"]}}}');
    assert.deepEqual(result.aliases, []);
    assert.ok(result.gaps.includes(extra.includes("extends") ? "unsupported_extends" : "unsupported_references"));
  }
  assert.deepEqual(projectRootAliases('{"compilerOptions":{"plugins":[{"name":"private-plugin"}],"paths":{"api":["src/api.ts"]}}}'),
    {aliases: [{pattern: "api", targets: ["src/api.ts"]}], gaps: ["plugins_ignored"]});
});

test("absolute paths, escapes, invalid shapes and excess aliases stay unavailable", () => {
  for (const compilerOptions of [
    {baseUrl: "../outside"}, {baseUrl: "/outside"}, {baseUrl: "C:\\outside"}, {baseUrl: "https://private.invalid"},
    {baseUrl: "*"}, {paths: []}, {paths: null}, {paths: {"api": ["../outside.ts"]}}, {paths: {"api": ["/outside.ts"]}},
    {paths: {"api": ["C:\\outside.ts"]}}, {paths: {"api": ["//host/private.ts"]}}, {paths: {"api": ["file:private"]}},
    {paths: {"../api": ["src/api.ts"]}}, {paths: {"@**": ["src/*"]}}, {paths: {"api": []}},
    {paths: {"api": [7]}}, {paths: {"api": Array.from({length: 9}, () => "src/api.ts")}},
    {paths: Object.fromEntries(Array.from({length: 33}, (_, i) => ["api"+i, ["src/api.ts"]]))},
  ]) assert.deepEqual(projectRootAliases(JSON.stringify({compilerOptions})), {aliases: [], gaps: ["invalid_alias"]});
});

test("malformed or oversized config emits constant gaps without rejected values", () => {
  for (const text of ["private syntax !", "[]", "null", '{"compilerOptions":']) {
    assert.deepEqual(projectRootAliases(text), {aliases: [], gaps: ["invalid_jsonc"]});
  }
  assert.deepEqual(projectRootAliases(" ".repeat(32 * 1024 + 1)), {aliases: [], gaps: ["config_budget"]});
  assert.deepEqual(projectRootAliases('{"__proto__":{"compilerOptions":{"paths":{"api":["private.ts"]}}}}'), {aliases: [], gaps: []});
  assert.equal(Object.hasOwn(Object.prototype, "compilerOptions"), false);
});
