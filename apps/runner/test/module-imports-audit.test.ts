import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import type { Snapshot } from "../src/contracts.ts";
import { inspectImports } from "../src/module-imports.ts";

const providerPath = "prices.mjs", consumerPath = "consumer.mjs";
const provider = "export const price = 1;\nexport const discount = 0;\n";

async function fixture(t: TestContext, consumer: string) {
  const parent = resolve(tmpdir());
  const directory = await mkdtemp(join(parent, "perry-deleted-baseline-"));
  t.after(async () => {
    assert.equal(dirname(directory), parent);
    await rm(directory, {recursive: true, force: true});
  });
  await writeFile(join(directory, providerPath), provider);
  await writeFile(join(directory, consumerPath), consumer);
  const snapshot: Snapshot = {
    base: "1".repeat(40), merge_base: "2".repeat(40), head: "3".repeat(40),
    changes: [{path: providerPath, status: "deleted"}],
    listPaths: async () => [consumerPath],
    read: async (ref, path) => path === consumerPath ? {kind: "text", text: consumer}
      : path === providerPath && ref === "merge_base" ? {kind: "text", text: provider} : {kind: "missing"},
  };
  return {snapshot, baseline: () => import(pathToFileURL(join(directory, consumerPath)).href)};
}

const longName = "missing" + "Name".repeat(24);
for (const [name, source] of [
  ["quoted binding", 'import {price, "not exported" as extra} from "./prices.mjs";\nexport const total = price;\n'],
  ["URL-suffixed binding", 'import {price} from "./prices.mjs";\nimport {missing} from "./prices.mjs?variant=1";\nexport const total = price;\n'],
  ["binding beyond the name limit", 'import {price, ' + longName + '} from "./prices.mjs";\nexport const total = price;\n'],
]) {
  test("deleted-provider attribution declines a pre-existing " + name + " failure", async t => {
    const {snapshot, baseline} = await fixture(t, source!);
    await assert.rejects(baseline(), {name: "SyntaxError"});
    const result = await inspectImports(snapshot);
    assert.deepEqual(result.findings, []);
  });
}

test("a valid unchanged two-binding consumer has one deleted-provider finding at its actual head line", async t => {
  const consumer = 'import {price, discount as saving} from "./prices.mjs";\nexport const total = price - saving;\n';
  const {snapshot, baseline} = await fixture(t, consumer);
  assert.equal((await baseline()).total, 1);
  const result = await inspectImports(snapshot);
  assert.equal(result.findings.length, 1);
  assert.equal(result.findings[0]!.id, "esm-deleted-module:" + providerPath);
  assert.deepEqual(result.findings[0]!.evidence, {sha: snapshot.head, path: consumerPath, line: 1});
});
