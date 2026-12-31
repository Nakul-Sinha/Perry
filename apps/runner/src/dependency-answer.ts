import {parse} from "acorn";
import type {Snapshot} from "./contracts.ts";
import {containsSensitiveText} from "./model-context.ts";
import {privateSummaryIdentifier} from "./summary-privacy.ts";

const dependency = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const safePart = /^[A-Za-z0-9_$~-][A-Za-z0-9_.$~-]*$/;
const privateName = /(?:^|[\/._-])(?:credentials?|secrets?|passwords?|passwd|(?:api|access|auth|private)[_-]?(?:keys?|tokens?))(?=$|[\/._-])/i;
const groups = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"] as const;
const id = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
// Keep this narrow enough that literal output cannot contain URLs or local paths.
const declaredSpec = /^(?:[~^]?(?:\d+(?:\.\d+)?|\d+\.\d+\.\d+(?:-(?:alpha|beta|rc)(?:\.\d+)?)?)|\*|latest|workspace:(?:\*|\^|~))(?![\s\S])/;

// These exact questions ask only about a declared manifest value, not an
// installed, resolved, transitive or historical dependency version.
export function dependencyQuestion(question:string): {name:string; path:string} | "unsupported" | undefined {
  const match = /^\s*what\s+version\s+of\s+(@?[a-z0-9._\/-]+)\s+is\s+(?:declared|listed)\s+in\s+((?:[a-z0-9_$~.-]+\/)*package\.json)\s*[?!.]?\s*$/i.exec(question);
  if (match) return {name:match[1]!,path:match[2]!};
  if (/\bversions?\b/i.test(question) && /(?:^|[^a-z0-9_.-])package\.json\b/i.test(question)) return "unsupported";
}

function record(value:unknown): value is Record<string,unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// JSON.parse enforces JSON grammar. Acorn then exposes every decoded key,
// including escaped and overwritten keys, without evaluating repository code.
function parseUnique(text:string): Record<string,unknown> | undefined {
  try {
    const parsed:unknown = JSON.parse(text);
    if (!record(parsed)) return;
    const ast = parse("(" + text + ")", {ecmaVersion:2024});
    const statement = ast.body[0];
    if (ast.body.length !== 1 || statement?.type !== "ExpressionStatement") return;
    const pending = [statement.expression];
    let visited = 0;
    while (pending.length) {
      if (++visited > 20_000) return;
      const node = pending.pop()!;
      if (node.type === "ObjectExpression") {
        const keys = new Set<string>();
        for (const item of node.properties) {
          if (item.type !== "Property" || item.computed || item.key.type !== "Literal" || typeof item.key.value !== "string"
            || keys.has(item.key.value)) return;
          keys.add(item.key.value);
          pending.push(item.value);
        }
      } else if (node.type === "ArrayExpression") {
        for (const item of node.elements) {
          if (!item || item.type === "SpreadElement") return;
          pending.push(item);
        }
      }
    }
    return parsed;
  } catch {return;}
}

export async function answerDependency(snapshot:Snapshot, request:{name:string; path:string}, signal?:AbortSignal): Promise<string> {
  const unavailable = "## Perry answer\n\nThe declared dependency could not be established from a unique eligible pinned manifest.";
  const {name,path} = request;
  signal?.throwIfAborted();
  if (!id.test(snapshot.head) || !dependency.test(name) || name.length > 128 || privateName.test(name) || containsSensitiveText(name) || privateSummaryIdentifier(name)
    || path.length > 4096 || path.split("/").at(-1) !== "package.json" || privateName.test(path) || containsSensitiveText(path)
    || path.split("/").some(part => !safePart.test(part) || [".", "..", "node_modules", "vendor", "dist", "build", "coverage", "generated"].includes(part.toLowerCase()))) return unavailable;
  const head = snapshot.head, read = snapshot.read, list = snapshot.listPaths;
  const same = () => snapshot.head === head && snapshot.read === read && snapshot.listPaths === list;
  if (!list) return unavailable;
  try {
    const inventory = await list("head");
    signal?.throwIfAborted();
    if (!same() || !Array.isArray(inventory) || inventory.length > 30_000) return unavailable;
    const candidates = inventory.filter(item => item === path);
    if (candidates.length !== 1) return unavailable;
    const selected = candidates[0]!;
    if (selected.length > 4096 || privateName.test(selected) || containsSensitiveText(selected)
      || selected.split("/").some(part => !safePart.test(part) || [".", "..", "node_modules", "vendor", "dist", "build", "coverage", "generated"].includes(part.toLowerCase()))) return unavailable;
    const blob = await read("head",selected);
    signal?.throwIfAborted();
    if (!same() || blob.kind !== "text" || Buffer.byteLength(blob.text) > 64 * 1024) return unavailable;
    const manifest = parseUnique(blob.text.replace(/^\uFEFF/, ""));
    if (!manifest) return unavailable;
    const declarations: {group:string; version:string}[] = [];
    for (const group of groups) {
      if (!Object.hasOwn(manifest,group)) continue;
      const entries = manifest[group];
      if (!record(entries)) return unavailable;
      if (!Object.hasOwn(entries,name)) continue;
      const version = entries[name];
      if (typeof version !== "string" || version.length > 60 || !declaredSpec.test(version)) return unavailable;
      declarations.push({group,version});
    }
    signal?.throwIfAborted();
    if (!same()) return unavailable;
    const quote = (value:string) => "` " + value + " `";
    const prefix = "## Perry answer\n\nAt head " + quote(head) + ", " + quote(selected) + " ";
    if (!declarations.length) return prefix + "does not declare " + quote(name) + " in the four standard dependency groups. This does not establish whether it is installed.";
    return prefix + "declares " + quote(name) + ":\n\n" + declarations.map(item => "- " + quote(item.group) + ": " + quote(item.version)).join("\n")
      + "\n\nThese are declared specifications, not installed or resolved versions.";
  } catch {
    signal?.throwIfAborted();
    return unavailable;
  }
}
