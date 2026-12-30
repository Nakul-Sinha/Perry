import type { Snapshot } from "./contracts.ts";
import { runSandboxCheck, safeModulePath, type SandboxResult } from "./sandbox.ts";
import { privateReviewPath } from "./summary-privacy.ts";

export const nodeImage = "docker.io/library/node@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5";

export interface TestEvidenceCheck {
  kind: "node_test";
  ref: "merge_base" | "head";
  sha: string;
  path: string;
  modulePath: string | null;
  profile: "node-single-module-v1";
  image: string;
  status: SandboxResult["status"];
  detail: string;
}

export async function collectTestEvidence(snapshot: Snapshot, path: string, run = runSandboxCheck, modulePath?: string, signal?: AbortSignal): Promise<{notes: string[]; checks: TestEvidenceCheck[]}> {
  signal?.throwIfAborted();
  if (privateReviewPath(path) || (modulePath !== undefined && privateReviewPath(modulePath))) {
    return {notes:["The selected runtime paths were withheld by the privacy filter."], checks:[]};
  }
  if (!path.endsWith(".test.mjs")) return {notes: ["Select a self-contained .test.mjs file for the runtime check."], checks: []};
  if (modulePath && (!safeModulePath(path) || !safeModulePath(modulePath) || path === modulePath)) {
    return {notes: ["The selected test and source module must be distinct repository-relative ES module paths."], checks: []};
  }
  const notes = ["Isolated Node test: " + path + " using " + nodeImage + "."];
  const checks: TestEvidenceCheck[] = [];
  if (modulePath) notes.push("Selected source module: " + modulePath + ".");
  for (const revision of ["merge_base", "head"] as const) {
    signal?.throwIfAborted();
    const record = (result: SandboxResult) => checks.push({kind: "node_test", ref: revision, sha: snapshot[revision], path,
      modulePath: modulePath ?? null, profile: "node-single-module-v1", image: nodeImage, ...result});
    const source = await snapshot.read(revision, path);
    signal?.throwIfAborted();
    if (source.kind !== "text") {
      notes.push(revision + " " + snapshot[revision] + ": " + (source.kind === "missing" ? "file absent." : source.reason));
      record({status: "unavailable", detail: source.kind === "missing" ? "The selected test is absent at this revision." : source.reason});
      continue;
    }
    const module = modulePath ? await snapshot.read(revision, modulePath) : undefined;
    signal?.throwIfAborted();
    if (module && module.kind !== "text") {
      notes.push(revision + " " + snapshot[revision] + ": selected source module unavailable.");
      record({status: "unavailable", detail: "The selected source module is unavailable at this revision."});
      continue;
    }
    const payload = modulePath && module?.kind === "text" ? {testPath: path, modulePath, moduleSource: module.text} : undefined;
    const check = await run(source.text, nodeImage, 10000, payload, signal);
    signal?.throwIfAborted();
    record(check);
    notes.push(revision + " " + snapshot[revision] + ": " + check.status + ". " + check.detail);
  }
  return {notes, checks};
}

export async function testEvidence(snapshot: Snapshot, path: string, run = runSandboxCheck, modulePath?: string): Promise<string[]> {
  return (await collectTestEvidence(snapshot, path, run, modulePath)).notes;
}
