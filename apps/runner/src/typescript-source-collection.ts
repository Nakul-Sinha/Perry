import {createHash} from "node:crypto";
import type {Snapshot} from "./contracts.ts";
import {privateReviewPath} from "./summary-privacy.ts";
import {copyTypeScriptSourceSet, type TypeScriptSourceSet} from "./typescript-source-set.ts";

type Revision = "merge_base" | "head";
type Manifest = {path:string; sha256:string; bytes:number}[];
type RevisionSources = {ref:Revision; sha:string; status:"available"; files:TypeScriptSourceSet["files"]; inputs:Manifest}
  | {ref:Revision; sha:string; status:"unavailable"; files:null; inputs:null};

/** Collect both revisions from a pinned Git snapshot. Selection and results are never execution approval. */
export async function collectTypeScriptSources(snapshot:Snapshot, testPath:unknown, sourcePaths:unknown,
  signal?:AbortSignal):Promise<{ok:true; testPath:string; revisions:RevisionSources[]} | {ok:false}> {
  signal?.throwIfAborted();
  try {
    if (!Array.isArray(sourcePaths)) return {ok:false};
    const descriptors = Object.getOwnPropertyDescriptors(sourcePaths);
    const length = Object.getOwnPropertyDescriptor(sourcePaths, "length")?.value;
    if (!Number.isSafeInteger(length) || length < 0 || length > 7 || Reflect.ownKeys(descriptors).length !== length + 1) return {ok:false};
    const paths:unknown[] = [testPath];
    for (let i = 0; i < length; i++) {
      const item = descriptors[String(i)];
      if (!item || !("value" in item) || !item.enumerable) return {ok:false};
      paths.push(item.value);
    }
    const selected = copyTypeScriptSourceSet({testPath, files:paths.map(path => ({path, source:""}))});
    if (!selected || selected.files.some(file => privateReviewPath(file.path))) return {ok:false};
    const ordered = selected.files.map(file => file.path).sort();
    const refs = {merge_base:snapshot.merge_base, head:snapshot.head};
    const fullId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
    if (!fullId.test(refs.merge_base) || !fullId.test(refs.head)) return {ok:false};
    const revisions:RevisionSources[] = [];
    for (const ref of ["merge_base", "head"] as const) {
      signal?.throwIfAborted();
      const files:TypeScriptSourceSet["files"] = [];
      let total = 0, available = true;
      for (const path of ordered) {
        signal?.throwIfAborted();
        const blob = await snapshot.read(ref, path).catch(() => undefined);
        signal?.throwIfAborted();
        if (snapshot.merge_base !== refs.merge_base || snapshot.head !== refs.head || blob?.kind !== "text" || typeof blob.text !== "string") {available = false; break;}
        const bytes = Buffer.byteLength(blob.text, "utf8");
        total += bytes;
        if (bytes > 128 * 1024 || total > 512 * 1024) {available = false; break;}
        files.push({path, source:blob.text});
      }
      if (available) {
        const inputs = files.map(file => ({path:file.path, sha256:createHash("sha256").update(file.source, "utf8").digest("hex"),
          bytes:Buffer.byteLength(file.source, "utf8")}));
        revisions.push({ref, sha:refs[ref], status:"available", files, inputs});
      } else revisions.push({ref, sha:refs[ref], status:"unavailable", files:null, inputs:null});
    }
    if (snapshot.merge_base !== refs.merge_base || snapshot.head !== refs.head) return {ok:false};
    return {ok:true, testPath:selected.testPath, revisions};
  } catch {
    signal?.throwIfAborted();
    return {ok:false};
  }
}
