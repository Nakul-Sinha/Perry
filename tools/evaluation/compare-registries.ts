import {closeSync, constants, fstatSync, lstatSync, openSync, readSync} from "node:fs";
import {resolve} from "node:path";
import {pathToFileURL} from "node:url";
import {snapshotSchema} from "../../packages/review/src/schema.ts";
import {uniqueKeys} from "./freeze-cases.ts";

const maxBytes = 8 * 1024 * 1024;
const sha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const caseId = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const record = (value:unknown):value is Record<string,unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

function readRegistry(path:string):unknown {
  const before = lstatSync(path);
  if (!before.isFile() || before.isSymbolicLink() || before.size > maxBytes) throw new Error();
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.size > maxBytes || opened.dev !== before.dev || opened.ino !== before.ino) throw new Error();
    const bytes = Buffer.allocUnsafe(maxBytes + 1);
    let size = 0;
    while (size < bytes.length) {
      const count = readSync(fd, bytes, size, bytes.length - size, null);
      if (!count) break;
      size += count;
    }
    const after = fstatSync(fd);
    if (size > maxBytes || after.size !== size || after.dev !== opened.dev || after.ino !== opened.ino) throw new Error();
    const text = new TextDecoder("utf-8", {fatal:true}).decode(bytes.subarray(0,size));
    const value:unknown = JSON.parse(text);
    if (!uniqueKeys(text)) throw new Error();
    return value;
  } finally {closeSync(fd);}
}

/** Compare claimed identifiers only. This does not authenticate registries or establish a sealed holdout. */
export function compareRegistries(paths:string[]) {
  if (paths.length < 2 || paths.length > 10) throw new Error();
  const ids = new Map<string,number>(), refs = new Map<string,number>(), trees = new Map<string,number>();
  const heads = new Map<string,Set<string>>(), allTrees = new Map<string,Set<string>>();
  let count = 0, objectIdLength:number | undefined;
  const add = (map:Map<string,number>, value:string) => map.set(value, (map.get(value) ?? 0) + 1);
  for (const path of paths) {
    const registry = readRegistry(path);
    if (!record(registry) || Object.keys(registry).sort().join(",") !== "cases,version" || registry.version !== 1
      || !Array.isArray(registry.cases) || registry.cases.length < 1 || registry.cases.length > 200) throw new Error();
    for (const item of registry.cases) {
      if (!record(item) || Object.keys(item).sort().join(",") !== "base,changes,head,head_tree,id,merge_base,merge_base_tree,repo,split"
        || typeof item.id !== "string" || !caseId.test(item.id) || (item.split !== "dev" && item.split !== "holdout")
        || typeof item.repo !== "string" || (item.repo !== "." && (!item.repo || item.repo.length > 4096
          || /[\\:\x00-\x1f\x7f\uD800-\uDFFF]/u.test(item.repo)
          || item.repo.split("/").some(part => !part || part === "." || part === ".." || part.toLowerCase() === ".git")))
        || typeof item.base !== "string" || typeof item.head !== "string" || typeof item.merge_base !== "string"
        || typeof item.merge_base_tree !== "string" || typeof item.head_tree !== "string"
        || ![item.base,item.head,item.merge_base,item.merge_base_tree,item.head_tree].every(value => sha.test(value) && value.length === (item.head as string).length)
        || item.base === item.head || !snapshotSchema.safeParse({base:item.base,head:item.head,merge_base:item.merge_base,changes:item.changes}).success) throw new Error();
      if (objectIdLength !== undefined && item.head.length !== objectIdLength) throw new Error();
      objectIdLength = item.head.length;
      add(ids,item.id); add(refs,item.merge_base + ":" + item.head); add(trees,item.merge_base_tree + ":" + item.head_tree);
      const splits = heads.get(item.head_tree) ?? new Set<string>(); splits.add(item.split); heads.set(item.head_tree,splits);
      for (const tree of [item.merge_base_tree,item.head_tree]) {
        const treeSplits = allTrees.get(tree) ?? new Set<string>(); treeSplits.add(item.split); allTrees.set(tree,treeSplits);
      }
      count++;
    }
  }
  const duplicates = (map:Map<string,number>) => [...map.values()].filter(value => value > 1).length;
  return {version:1, registries:paths.length, cases:count, duplicateIds:duplicates(ids), duplicateRevisions:duplicates(refs),
    duplicateTreePairs:duplicates(trees), crossSplitHeadTrees:[...heads.values()].filter(value => value.size > 1).length,
    crossSplitTrees:[...allTrees.values()].filter(value => value.size > 1).length};
}

export function main(args:string[]):number {
  try {
    const result = compareRegistries(args);
    console.log(JSON.stringify(result));
    return result.duplicateIds || result.duplicateRevisions || result.duplicateTreePairs || result.crossSplitTrees ? 1 : 0;
  } catch {console.error("Evaluation registries could not be compared."); return 2;}
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) process.exitCode = main(process.argv.slice(2));
