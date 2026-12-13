import { builtinModules } from "node:module";
import { posix } from "node:path";
import { parse, type Node } from "acorn";

export type SourceSetCheck = {testPath: string; files: {path: string; source: string}[]};

// Preserve the legacy single-module path contract; the source-set profile adds
// its own stricter reserved-directory and file-set checks below.
export function safeModulePath(path: string) {
  return path.length <= 200 && path.endsWith(".mjs") && !/[^a-zA-Z0-9_./-]/.test(path)
    && path.split("/").every(segment => /^[a-zA-Z0-9_]/.test(segment));
}

const invalid = "Select one committed .test.mjs and at most eight unique regular .mjs files within the source-set path and byte limits.";
const unsupported = "The source-set profile requires closed static relative .mjs imports or known node: built-ins; dynamic loading, construction and unsupported syntax are unavailable.";
const reserved = new Set(["node_modules", "generated", "vendor", "dist", "build", "coverage", "cache", "__pycache__"]);
const builtins = new Set(builtinModules.map(name => name.startsWith("node:") ? name : "node:" + name));
const loaders = new Set(["require", "eval", "Function", "AsyncFunction", "GeneratorFunction", "AsyncGeneratorFunction", "createRequire",
  "Module", "SourceTextModule", "SyntheticModule", "Worker", "compileFunction", "runInContext", "runInNewContext", "runInThisContext", "registerHooks", "getBuiltinModule"]);

function dataRecord(value: unknown, keys: string[]): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return;
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const own = Reflect.ownKeys(descriptors);
  if (own.length !== keys.length || own.some(key => typeof key !== "string" || !keys.includes(key))) return;
  const copy: Record<string, unknown> = Object.create(null);
  for (const key of keys) {
    const descriptor = descriptors[key];
    if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) return;
    copy[key] = descriptor.value;
  }
  return copy;
}

function pathAllowed(value: unknown): value is string {
  return typeof value === "string" && safeModulePath(value)
    && value.split("/").every(segment => !reserved.has(segment.toLowerCase()))
    && !/\.(?:min|generated|bundle)\.mjs$/i.test(value);
}

function staticTarget(path: string, specifier: unknown, files: Set<string>): boolean {
  if (typeof specifier !== "string") return false;
  if (specifier.startsWith("node:")) return builtins.has(specifier);
  if (!/^\.{1,2}\//.test(specifier) || !specifier.endsWith(".mjs") || /[^A-Za-z0-9_./-]/.test(specifier)) return false;
  const target = posix.join(posix.dirname(path), specifier);
  return pathAllowed(target) && files.has(target);
}

type Ast = Node & Record<string, unknown>;
function staticName(node: Ast | undefined, identifier = true): unknown {
  if (node?.type === "Identifier") return identifier ? node.name : undefined;
  if (node?.type === "Literal") return node.value;
  if (node?.type === "TemplateLiteral" && (node.expressions as unknown[])?.length === 0) {
    const quasis = node.quasis as {value: {cooked: unknown}}[];
    if (quasis.length === 1) return quasis[0]!.value.cooked;
  }
}
const loaderProperty = (name: unknown) => typeof name === "string" && (loaders.has(name)
  || ["constructor", "_load", "_compile", "register"].includes(name));
function closedSyntax(check: SourceSetCheck): boolean {
  const paths = new Set(check.files.map(file => file.path));
  let nodes = 100_000;
  for (const file of check.files) {
    const root = parse(file.source, {ecmaVersion: 2024, sourceType: "module"});
    const pending: {node: Ast; depth: number}[] = [{node: root as unknown as Ast, depth: 0}];
    while (pending.length) {
      const {node, depth} = pending.pop()!;
      if (--nodes < 0 || depth > 128) return false;
      if (node.type === "ImportExpression" || node.type === "Identifier" && typeof node.name === "string" && loaders.has(node.name)) return false;
      if (node.type === "ImportSpecifier" || node.type === "ExportSpecifier") {
        const name = staticName((node.type === "ImportSpecifier" ? node.imported : node.local) as Ast);
        if (typeof name === "string" && loaders.has(name)) return false;
      }
      if (node.type === "MemberExpression") {
        if (loaderProperty(staticName(node.property as Ast, !node.computed))) return false;
      }
      if (node.type === "ObjectPattern") {
        for (const property of node.properties as Ast[]) if (property.type === "Property"
          && loaderProperty(staticName(property.key as Ast, !property.computed))) return false;
      }
      if (node.type === "ImportDeclaration" || node.type === "ExportAllDeclaration" || node.type === "ExportNamedDeclaration") {
        const source = node.source as Ast | null;
        if (source && (!staticTarget(file.path, source.value, paths) || (node.attributes as unknown[] | undefined)?.length)) return false;
        if (source?.value === "node:module") {
          const specifiers = node.specifiers as Ast[] | undefined;
          if (node.type !== "ImportDeclaration" || specifiers?.some(specifier => {
            const name = staticName(specifier.imported as Ast);
            return specifier.type !== "ImportSpecifier" || name === "register" || name === "default";
          })) return false;
        }
      }
      for (const value of Object.values(node)) {
        const children = Array.isArray(value) ? value : [value];
        for (const child of children) if (child && typeof child === "object" && typeof (child as Node).type === "string") {
          if (pending.length >= nodes) return false;
          pending.push({node: child as Ast, depth: depth + 1});
        }
      }
    }
  }
  return true;
}

/** Copy source data synchronously. Static admission does not prove the absence
 * of every indirect runtime loader; execution still needs the fixed sandbox. */
export function validateSourceSet(value: unknown): {ok: true; value: SourceSetCheck} | {ok: false; detail: string} {
  try {
    const root = dataRecord(value, ["testPath", "files"]);
    if (!root || !pathAllowed(root.testPath) || !root.testPath.endsWith(".test.mjs")
      || !Array.isArray(root.files) || Object.getPrototypeOf(root.files) !== Array.prototype) return {ok: false, detail: invalid};
    const descriptors = Object.getOwnPropertyDescriptors(root.files) as unknown as Record<string, PropertyDescriptor>;
    const length = descriptors.length?.value as unknown;
    if (typeof length !== "number" || !Number.isInteger(length) || length < 1 || length > 8
      || Reflect.ownKeys(descriptors).length !== length + 1) return {ok: false, detail: invalid};
    const files: SourceSetCheck["files"] = [];
    let bytes = 0;
    for (let i = 0; i < length; i++) {
      const descriptor = descriptors[String(i)];
      const file = descriptor && "value" in descriptor && dataRecord(descriptor.value, ["path", "source"]);
      if (!file || !pathAllowed(file.path) || typeof file.source !== "string") return {ok: false, detail: invalid};
      const path = file.path, source = file.source;
      const size = Buffer.byteLength(source);
      bytes += size;
      if (size > 128 * 1024 || bytes > 512 * 1024 || files.some(other => path === other.path
        || path.startsWith(other.path + "/") || other.path.startsWith(path + "/"))) return {ok: false, detail: invalid};
      files.push({path, source});
    }
    const check: SourceSetCheck = {testPath: root.testPath, files};
    if (!files.some(file => file.path === check.testPath)) return {ok: false, detail: invalid};
    try {if (!closedSyntax(check)) return {ok: false, detail: unsupported};}
    catch {return {ok: false, detail: unsupported};}
    return {ok: true, value: check};
  } catch {return {ok: false, detail: invalid};}
}
