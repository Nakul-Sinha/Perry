import { posix } from "node:path";
import ts from "typescript-analysis";

export type TypeScriptConfigGap = "config_budget" | "invalid_jsonc" | "unsupported_extends"
  | "unsupported_references" | "plugins_ignored" | "invalid_alias";
export type ProjectedAlias = {pattern: string; targets: string[]};
export interface TypeScriptAliasProjection {aliases: ProjectedAlias[]; gaps: TypeScriptConfigGap[]}
const root = "/__perry_aliases__";
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const own = (value: Record<string, unknown>, key: string) => Object.hasOwn(value, key) ? value[key] : undefined;
const controls = /[\x00-\x1f\x7f\uD800-\uDFFF]/u;

function pattern(value: string): boolean {
  return value.length > 0 && value.length <= 4096 && !controls.test(value) && !/[\\:]/.test(value)
    && !value.startsWith("/") && (value.match(/\*/g)?.length ?? 0) <= 1
    && value.split("/").every(part => !!part && part !== "." && part !== "..");
}

function target(value: unknown, base: string): string | undefined {
  if (typeof value !== "string" || value.length > 4096 || controls.test(value) || value.includes(":")) return;
  const path = value.replaceAll("\\", "/");
  if (posix.isAbsolute(path) || (path.match(/\*/g)?.length ?? 0) > 1) return;
  const resolved = posix.normalize(posix.join(base, path));
  if (resolved !== root && !resolved.startsWith(root + "/")) return;
  const relative = resolved === root ? "" : resolved.slice(root.length + 1);
  return relative === "" || pattern(relative) ? relative : undefined;
}

/** Parse bounded config data only. Never discover files, resolve extends or execute plugins. */
export function projectRootAliases(text: string): TypeScriptAliasProjection {
  const empty = (gap: TypeScriptConfigGap): TypeScriptAliasProjection => ({aliases: [], gaps: [gap]});
  if (typeof text !== "string") return empty("invalid_jsonc");
  if (Buffer.byteLength(text) > 32 * 1024) return empty("config_budget");
  try {
    const parsed = ts.parseConfigFileTextToJson("tsconfig.json", text);
    if (parsed.error || !record(parsed.config)) return empty("invalid_jsonc");
    const config = parsed.config;
    const gaps: TypeScriptConfigGap[] = [];
    if (own(config, "extends") !== undefined) gaps.push("unsupported_extends");
    if (own(config, "references") !== undefined) gaps.push("unsupported_references");
    const options = own(config, "compilerOptions");
    if (options !== undefined && !record(options)) return empty("invalid_alias");
    const compiler = options ?? {};
    if (own(compiler, "plugins") !== undefined) gaps.push("plugins_ignored");
    // Inherited baseUrl/paths and project references need a separate bounded resolver.
    if (gaps.includes("unsupported_extends") || gaps.includes("unsupported_references")) return {aliases: [], gaps};
    const baseUrl = own(compiler, "baseUrl");
    const basePath = baseUrl === undefined ? "" : target(baseUrl, root);
    if (basePath === undefined || basePath.includes("*")) return empty("invalid_alias");
    const base = basePath ? root + "/" + basePath : root;
    const suppliedPaths = own(compiler, "paths");
    const paths = suppliedPaths === undefined ? {} : suppliedPaths;
    if (!record(paths) || Object.keys(paths).length > 32) return empty("invalid_alias");
    const aliases: ProjectedAlias[] = [];
    for (const [key, entries] of Object.entries(paths)) {
      if (!pattern(key) || !Array.isArray(entries) || entries.length < 1 || entries.length > 8) return empty("invalid_alias");
      const targets: string[] = [];
      for (const entry of entries) {
        const resolved = target(entry, base);
        if (!resolved || !pattern(resolved)) return empty("invalid_alias");
        targets.push(resolved);
      }
      aliases.push({pattern: key, targets});
    }
    if (baseUrl !== undefined) {
      const fallback = basePath ? basePath + "/*" : "*";
      const wildcard = aliases.find(alias => alias.pattern === "*");
      if (wildcard && !wildcard.targets.includes(fallback)) {
        if (wildcard.targets.length >= 8) return empty("invalid_alias");
        wildcard.targets.push(fallback);
      } else if (!wildcard) {
        if (aliases.length >= 32) return empty("invalid_alias");
        aliases.push({pattern: "*", targets: [fallback]});
      }
    }
    return {aliases, gaps};
  } catch {return empty("invalid_jsonc");}
}
