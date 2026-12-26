import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {existsSync, mkdtempSync, readdirSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {test} from "node:test";
import {prepareFixture} from "../../../tools/fixtures/repository.ts";
import {comparisons} from "../../../tools/fixtures/comparisons.ts";
import {openSnapshot} from "../src/snapshot.ts";

const gitEnv = {PATH:process.env.PATH, SystemRoot:process.env.SystemRoot, GIT_CONFIG_NOSYSTEM:"1", GIT_CONFIG_GLOBAL:"/dev/null"};

test("comparison fixture source pairs are distinct", () => {
  const canonical = (files: Record<string, string>) => Object.entries(files).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  const pairs = Object.values(comparisons).map(({base, edits}) => {
    const head = {...base};
    for (const [path, content] of Object.entries(edits)) {
      if (content === null) delete head[path]; else head[path] = content;
    }
    return JSON.stringify([canonical(base), canonical(head)]);
  });
  assert.equal(new Set(pairs).size, pairs.length);
});

test("fixture preparation reproduces pinned source and complete renamed path inventory", {timeout: 240_000}, async () => {
  for (const name of ["empty-cart", "manifest-move", "module-binary", "script-removed"]) {
    const oldAuthor = process.env.GIT_AUTHOR_NAME;
    process.env.GIT_AUTHOR_NAME = "Hostile fixture override";
    let one: ReturnType<typeof prepareFixture>;
    try {one = prepareFixture(name);} finally {
      if (oldAuthor === undefined) delete process.env.GIT_AUTHOR_NAME; else process.env.GIT_AUTHOR_NAME = oldAuthor;
    }
    let two: ReturnType<typeof prepareFixture> | undefined;
    try {
      two = prepareFixture(name);
      assert.equal(one.base, two.base);
      assert.equal(one.head, two.head);
      assert.deepEqual(one.changedPaths, two.changedPaths);
      if (name === "empty-cart") {
        assert.equal(one.base, "d215448b8189384ed663117be2799fb214371b40");
        assert.equal(one.head, "bd63ed2e8e469c5850f91ade49ebe6f84a0069f3");
      }
      assert.equal(execFileSync("git", ["-C", one.dir, "config", "--local", "--get", "core.attributesFile"],
        {encoding: "utf8", env:gitEnv, windowsHide: true}).trim(), "/dev/null");
      const snapshot = await openSnapshot(one.dir, one.base, one.head);
      assert.equal(snapshot.merge_base, one.base);
      assert.deepEqual([...one.changedPaths].sort(), snapshot.changes.map(change => change.path).sort());
      const tree = execFileSync("git", ["-C", one.dir, "ls-tree", "-r", one.head], {encoding: "utf8", env:gitEnv, windowsHide: true});
      assert.ok(tree.split("\n").filter(Boolean).every(line => line.startsWith("100644 blob ")));
    } finally {one.dispose(); two?.dispose();}
    assert.equal(existsSync(one.dir), false);
    one.dispose();
  }
});

test("failed fixture setup cleans its temporary directory", () => {
  const parent = mkdtempSync(join(tmpdir(), "perry-fixture-failure-"));
  const oldTemp = process.env.TEMP, oldTmp = process.env.TMP;
  try {
    process.env.TEMP = parent; process.env.TMP = parent;
    assert.throws(() => prepareFixture("empty-cart", {deadline: performance.now() - 1}), /could not be prepared/);
    assert.deepEqual(readdirSync(parent), []);
    assert.throws(() => prepareFixture("not-a-fixture"), /Invalid fixture selection/);
    assert.deepEqual(readdirSync(parent), []);
  } finally {
    if (oldTemp === undefined) delete process.env.TEMP; else process.env.TEMP = oldTemp;
    if (oldTmp === undefined) delete process.env.TMP; else process.env.TMP = oldTmp;
    rmSync(parent, {recursive:true, force:true});
  }
});
