import {spawnSync} from "node:child_process";
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {dirname, join} from "node:path";
import {comparisons, manifest} from "./comparisons.ts";

export const fixtureNames = ["broken", "clean", "unsupported", "missing", ...Object.keys(comparisons)];

// These repositories contain only bundled synthetic files. The environment
// excludes user Git settings, credentials, hooks, and inherited Git variables.
export function prepareFixture(name: string, options: {deadline?: number} = {}): {dir: string; base: string; head: string; changedPaths: string[]; dispose: () => void} {
  if (!fixtureNames.includes(name) || (options.deadline !== undefined && !Number.isFinite(options.deadline))) throw new Error("Invalid fixture selection.");
  const dir = mkdtempSync(join(tmpdir(), "perry-local-review-"));
  const gitEnv = {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP,
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ATTR_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0",
    GIT_AUTHOR_DATE: "2025-01-10T12:00:00Z", GIT_COMMITTER_DATE: "2025-01-10T12:00:00Z",
  };
  const dispose = () => rmSync(dir, {recursive: true, force: true, maxRetries: 3});
  const git = (...args: string[]) => {
    const remaining = options.deadline === undefined ? 15_000 : Math.floor(options.deadline - performance.now());
    if (remaining < 1) throw new Error("Fixture deadline expired.");
    const proc = spawnSync("git", ["-C", dir, ...args], {
      encoding: "utf8", env: gitEnv, windowsHide: true, timeout: Math.min(15_000, remaining), maxBuffer: 1024 * 1024,
    });
    if (proc.error || proc.status !== 0) throw new Error("Fixture Git command failed.");
    return proc.stdout.trim();
  };
  const applyFiles = (files: Record<string, string | null>) => {
    for (const [name, body] of Object.entries(files)) {
      const path = join(dir, name);
      if (body === null) rmSync(path);
      else {
        mkdirSync(dirname(path), {recursive: true});
        writeFileSync(path, body);
      }
    }
  };
  try {
    git("init", "-q", "--object-format=sha1", "--template=", "-b", "main");
    git("config", "user.name", "Perry Fixture");
    git("config", "user.email", "fixture@example.invalid");
    git("config", "core.autocrlf", "false");
    git("config", "core.attributesFile", "/dev/null");
    const comparison = comparisons[name];
    applyFiles(comparison?.base ?? {
      "package.json": manifest({check: "npm run lint", lint: "node --check index.mjs"}),
      "index.mjs": "export const total = 1;\n",
      "totals.mjs": "export const total = 1;\n",
      "consumer.mjs": "import { total } from './totals.mjs';\nexport const amount = total;\n",
    });
    git("add", "--chmod=-x", ".");
    git("commit", "-qm", "add package checks");
    const base = git("rev-parse", "HEAD");
    if (comparison) applyFiles(comparison.edits);
    else if (name === "unsupported") writeFileSync(join(dir, "design.md"), "Keep the existing package checks.\n");
    else if (name === "clean") {
      writeFileSync(join(dir, "package.json"), manifest({check: "npm run syntax", syntax: "node --check index.mjs"}));
      writeFileSync(join(dir, "index.mjs"), "export const total = 2;\n");
      writeFileSync(join(dir, "consumer.mjs"), "import { total as subtotal } from './totals.mjs';\nexport const amount = subtotal;\n");
    } else {
      writeFileSync(join(dir, "package.json"), manifest({check: "npm run lint"}));
      writeFileSync(join(dir, "index.mjs"), "export const total = ;\n");
      writeFileSync(join(dir, "consumer.mjs"), "import { subtotal } from './totals.mjs';\nexport const amount = subtotal;\n");
    }
    git("add", "--chmod=-x", ".");
    git("commit", "-qm", "revise package checks");
    const actualHead = git("rev-parse", "HEAD");
    const fields = git("diff-tree", "-r", "-z", "--no-commit-id", "--no-renames", "--name-only", "--no-ext-diff",
      "--no-textconv", "--no-relative", "--ignore-submodules=none", base, actualHead, "--").split("\0");
    if (fields.pop() !== "" || fields.length > 256 || new Set(fields).size !== fields.length
      || fields.some(path => !path || /[\\\x00-\x1f\x7f]/.test(path) || path.split("/").some(part => !part || part === "." || part === ".."))) {
      throw new Error();
    }
    const changedPaths = fields;
    const head = name === "missing" ? "0".repeat(base.length) : actualHead;
    // Leave the original dirty repair in place for fixture CLI regression checks.
    if (!comparison) {
      writeFileSync(join(dir, "package.json"), manifest({check: "node --check index.mjs"}));
      writeFileSync(join(dir, "index.mjs"), "export const total = 3;\n");
    }
    return {dir, base, head, changedPaths, dispose};
  } catch {
    dispose();
    throw new Error("Fixture repository could not be prepared.");
  }
}
