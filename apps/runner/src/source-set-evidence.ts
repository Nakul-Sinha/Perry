import { createHash } from "node:crypto";
import type { CheckEvidence } from "@perry/review";
import type { Snapshot } from "./contracts.ts";
import { nodeImage } from "./test-evidence.ts";
import { runSourceSetCheck, type SandboxResult } from "./sandbox.ts";
import { validateSourceSet, type SourceSetCheck } from "./source-set.ts";
import { privateReviewPath } from "./summary-privacy.ts";

export async function collectSourceSetEvidence(snapshot: Snapshot, testPath: string, sourcePaths: readonly string[],
  run = runSourceSetCheck, signal?: AbortSignal): Promise<{notes: string[]; checks: CheckEvidence[]}> {
  signal?.throwIfAborted();
  const invalid = "Select one .test.mjs and at most seven distinct source .mjs paths for the isolated source-set check.";
  if (!Array.isArray(sourcePaths) || sourcePaths.length > 7 || sourcePaths.some(path => typeof path !== "string")) {
    return {notes: [invalid], checks: []};
  }
  if (privateReviewPath(testPath) || sourcePaths.some(privateReviewPath)) {
    return {notes:["The selected runtime paths were withheld by the privacy filter."], checks:[]};
  }
  const selected = validateSourceSet({testPath, files: [testPath, ...sourcePaths].map(path => ({path, source: ""}))});
  if (!selected.ok) return {notes: [invalid], checks: []};
  const paths = selected.value.files.map(file => file.path).sort();
  const refs = {merge_base: snapshot.merge_base, head: snapshot.head};
  const checks: CheckEvidence[] = [];
  const notes = ["Isolated Node source set: " + testPath + " using " + nodeImage + "."];
  for (const ref of ["merge_base", "head"] as const) {
    signal?.throwIfAborted();
    const files: SourceSetCheck["files"] = [];
    let bytes = 0, unavailable = false;
    for (const path of paths) {
      signal?.throwIfAborted();
      try {
        const blob = await snapshot.read(ref, path);
        signal?.throwIfAborted();
        if (snapshot[ref] !== refs[ref] || blob.kind !== "text") {unavailable = true; break;}
        const size = Buffer.byteLength(blob.text);
        bytes += size;
        if (size > 128 * 1024 || bytes > 512 * 1024) {unavailable = true; break;}
        files.push({path, source: blob.text});
      } catch {
        signal?.throwIfAborted(); unavailable = true; break;
      }
    }
    let inputs: Extract<CheckEvidence, {profile: "node-source-set-v1"}>["inputs"] = null;
    let result: SandboxResult = {status: "unavailable", detail: "The complete pinned source set was unavailable or exceeded its read bounds."};
    if (!unavailable) {
      inputs = files.map(file => ({path: file.path, sha256: createHash("sha256").update(file.source, "utf8").digest("hex"),
        bytes: Buffer.byteLength(file.source)}));
      const checked = validateSourceSet({testPath, files});
      if (checked.ok) result = await run(checked.value, nodeImage, 10_000, signal);
      else result = {status: "unavailable", detail: checked.detail};
    }
    signal?.throwIfAborted();
    checks.push({kind: "node_test", profile: "node-source-set-v1", ref, sha: refs[ref], path: testPath,
      modulePath: null, image: nodeImage, inputs, ...result});
    notes.push(ref + " " + refs[ref] + ": " + result.status + ". " + result.detail);
  }
  return {notes, checks};
}
