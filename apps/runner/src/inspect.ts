import type { BlobRead, Finding, Inspection, Snapshot } from "./contracts.ts";
import { containsSensitiveText } from "./model-context.ts";
import { privateReviewPath, privateSummaryIdentifier } from "./summary-privacy.ts";
import { historySensitive } from "./history-context.ts";

// Bound the work per review before admitting more manifests or script checks.
const manifestBudget = 32;
const scriptBudget = 128;
const implicitScripts = new Set(["env", "restart", "start", "install"]);
const directRun = /^[ \t]*npm[ \t]+run[ \t]+([A-Za-z0-9][A-Za-z0-9_:.-]{0,95})[ \t]*$/;
// Historical aliases, simple quoting and an empty argument separator can
// already have invoked the missing script before the change.
const priorRun = /^[ \t]*npm[ \t]+(?:run|run-script)[ \t]+(["']?)([A-Za-z0-9][A-Za-z0-9_:.-]{0,95})\1(?:[ \t]+--)?[ \t]*$/;
const simpleName = /^[A-Za-z0-9][A-Za-z0-9_:.-]{0,95}$/;

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

type Manifest =
  | { kind: "valid"; scripts: Record<string, unknown>; data: Record<string, unknown> }
  | { kind: "invalid"; line: number | null; eof?: boolean }
  | { kind: "unavailable"; reason: string };

function parseManifest(blob: BlobRead): Manifest {
  if (blob.kind === "unavailable") return blob;
  if (blob.kind === "missing") return { kind: "unavailable", reason: "Expected manifest is missing." };
  const text = blob.text.replace(/^\uFEFF/, "");
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    const message = error instanceof SyntaxError ? error.message : "";
    const position = /at position (\d+)(?: \(line \d+ column \d+\))?$/.exec(message);
    const offset = position ? Number(position[1]) : null;
    const eof = offset === text.length || message === "Unexpected end of JSON input";
    if (eof) {
      const lastContent = text.trimEnd();
      return { kind: "invalid", line: lastContent ? lastContent.split("\n").length : null, eof: true };
    }
    const line = offset !== null && offset < text.length ? text.slice(0, offset).split("\n").length : null;
    return { kind: "invalid", line };
  }
  if (!record(value) || (Object.hasOwn(value, "scripts") && !record(value.scripts))) {
    return { kind: "unavailable", reason: "Unsupported package manifest or scripts object." };
  }
  return { kind: "valid", scripts: record(value.scripts) ? value.scripts : {}, data: value };
}

// JSON.parse validated the input. Record the effective (last) key location,
// including escaped keys, without treating nested objects as package scripts.
function scriptLines(text: string): Map<string, number> {
  const lines = new Map<string, number>();
  let depth = 0;
  let line = 1;
  let nextIsKey = false;
  let inScripts = false;
  for (const [token] of text.matchAll(/"(?:\\.|[^"\\])*"|[[\]{},\n]/g)) {
    if (token === "\n") {
      line++;
    } else if (token === "{" || token === "[") {
      depth++;
      nextIsKey = token === "{";
    } else if (token === "}" || token === "]") {
      depth--;
      nextIsKey = false;
    } else if (token === ",") {
      nextIsKey = true;
    } else if (nextIsKey) {
      if (depth === 1) {
        inScripts = JSON.parse(token) === "scripts";
        if (inScripts) lines.clear();
      } else if (depth === 2 && inScripts) {
        lines.set(JSON.parse(token), line);
      }
      nextIsKey = false;
    }
  }
  return lines;
}

function targetOf(script: unknown): string | undefined {
  return typeof script === "string" ? directRun.exec(script)?.[1] : undefined;
}

function inspectScripts(
  path: string, sha: string, text: string, before: Record<string, unknown>, after: Record<string, unknown>,
): Finding[] {
  const lines = scriptLines(text);
  const findings = new Map<string, Finding>();
  for (const [caller, script] of Object.entries(after)) {
    const target = targetOf(script);
    if (!target || implicitScripts.has(target) || Object.hasOwn(after, target) || !simpleName.test(caller)
      || privateSummaryIdentifier(caller) || privateSummaryIdentifier(target)) continue;
    if (after[`pre${caller}`]) continue; // A pre-hook can change the manifest before npm runs again.
    const prior = before[caller];
    if (typeof prior === "string" && priorRun.exec(prior)?.[2] === target && typeof before[target] !== "string") continue;
    const line = lines.get(caller);
    if (!line || findings.has(target)) continue;
    findings.set(target, {
      id: `missing-script:${path}/${target}`,
      severity: "medium",
      title: `Missing npm script ${target}`,
      trigger: `Run npm run ${caller} in this package with default npm script settings.`,
      impact: `The caller delegates directly to ${target}, which is absent from the committed scripts. npm reports a missing script.`,
      fix: `Define ${target} in this package or update ${caller} to invoke the intended existing script.`,
      evidence: { sha, path, line },
    });
  }
  return [...findings.values()];
}

function describeScripts(path: string, before: Record<string, unknown>, after: Record<string, unknown>): string | undefined {
  const added = Object.keys(after).filter(key => !Object.hasOwn(before, key));
  const removed = Object.keys(before).filter(key => !Object.hasOwn(after, key));
  const updated = Object.keys(after).filter(key => Object.hasOwn(before, key) && typeof after[key] === "string" && before[key] !== after[key]);
  const details: string[] = [];
  for (const [label, names] of [["added", added], ["removed", removed], ["updated", updated]] as const) {
    if (!names.length) continue;
    const list = names.length <= 3 && names.every(name => simpleName.test(name) && !privateSummaryIdentifier(name)) ? names.join(", ") : `${names.length} scripts`;
    details.push(`${label} ${list}`);
  }
  return details.length ? `Changed npm scripts in ${path} (${details.join(", ")}).` : undefined;
}

const verbs = { added: "Added", modified: "Modified", deleted: "Deleted", type_changed: "Changed file type for" };

function describeDependencies(path: string, before: Record<string, unknown>, after: Record<string, unknown>): string | undefined {
  const changes: string[] = [];
  let withheld = 0;
  const groups = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"];
  // Custom URLs, local paths and arbitrary tags can contain private material.
  // Only ordinary numeric versions are reproduced in the public summary.
  const spec = (value: unknown) => typeof value === "string"
    && /^[~^]?v?\d+\.\d+\.\d+(?:-(?:alpha|beta|rc)(?:\.\d+)?)?$/.test(value) && value.length <= 60 ? value : "a custom specifier";
  for (const group of groups) {
    const old = before[group] === undefined ? {} : before[group];
    const current = after[group] === undefined ? {} : after[group];
    if (!record(old) || !record(current)) continue;
    for (const name of [...new Set([...Object.keys(old), ...Object.keys(current)])].sort()) {
      if (old[name] === current[name]) continue;
      if (privateSummaryIdentifier(name)) {withheld++; continue;}
      if (name.length > 128 || !/^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/i.test(name)
        || containsSensitiveText(name)) continue;
      if ((Object.hasOwn(old, name) && typeof old[name] !== "string") || (Object.hasOwn(current, name) && typeof current[name] !== "string")) continue;
      const label = group + " " + name;
      if (!Object.hasOwn(old, name)) changes.push("added " + label + " at " + spec(current[name]));
      else if (!Object.hasOwn(current, name)) changes.push("removed " + label);
      else if (spec(old[name]) === "a custom specifier" && spec(current[name]) === "a custom specifier") changes.push("changed " + label + " specifier");
      else changes.push("changed " + label + " from " + spec(old[name]) + " to " + spec(current[name]));
    }
  }
  if (!changes.length && !withheld) return;
  const selected = changes.slice(0, 3);
  if (changes.length > selected.length) selected.push((changes.length - selected.length) + " additional dependency changes");
  if (withheld) selected.push(`${withheld} dependency names withheld by the privacy filter`);
  return "Changed package requirements in " + path + " (" + selected.join("; ") + ").";
}

async function hasCustomNpmConfig(
  snapshot: Snapshot, path: string, cache: Map<string, boolean>,
): Promise<boolean> {
  const parts = path.split("/");
  if (parts.length > 16) return true;
  for (let depth = 0; depth < parts.length; depth++) {
    const config = [...parts.slice(0, depth), ".npmrc"].join("/");
    let custom = cache.get(config);
    if (custom === undefined) {
      const blob = await snapshot.read("head", config);
      custom = blob.kind === "unavailable" || (blob.kind === "text" && blob.text.split(/\r?\n/).some(line => {
        const setting = line.trim();
        return setting.length > 0 && !/^[#;]/.test(setting);
      }));
      cache.set(config, custom);
    }
    if (custom) return true;
  }
  return false;
}

export async function inspect(snapshot: Snapshot): Promise<Inspection & {packageDetail?:string}> {
  const result: Inspection = {
    changes: [], findings: [], coverage: [],
    limitations: [],
  };
  let manifestCount = 0;
  let packageDetail:string | undefined;
  let withheldPackageDetail = false;
  const configs = new Map<string, boolean>();
  for (const { path, status, previousPath, copied } of snapshot.changes) {
    const privatePath = privateReviewPath(path) || (previousPath !== undefined && privateReviewPath(previousPath));
    let summary = privatePath ? "Changed one path withheld by the privacy filter."
      : previousPath ? `${copied ? "Copied" : "Moved"} ${previousPath} to ${path}.` : `${verbs[status]} ${path}.`;
    let gap: string | undefined;
    if (privatePath) {
      gap = "A changed path was withheld by the privacy filter.";
    } else if (path.split("/").at(-1) !== "package.json") {
      gap = "Outside the package manifest checks.";
    } else if (status === "deleted") {
      gap = "Impact of removing this package was not assessed.";
    } else if (previousPath && previousPath.split("/").at(-1) !== "package.json") {
      gap = "The previous path was outside package manifest checks.";
    } else if (++manifestCount > manifestBudget) {
      gap = "Reached the per-review manifest limit.";
    } else {
      const headBlob = await snapshot.read("head", path);
      const head = parseManifest(headBlob);
      const base = status === "added" && !previousPath ? { kind: "valid", scripts: {}, data: {} } as const
        : parseManifest(await snapshot.read("merge_base", previousPath ?? path));
      if (head.kind === "unavailable") {
        gap = head.reason;
      } else if (base.kind !== "valid") {
        gap = "Cannot establish a valid merge-base manifest for comparison.";
      } else if (head.kind === "invalid") {
        if (head.line !== null) {
          result.findings.push({
            id: `invalid-json:${path}`, severity: "high", title: "Invalid package manifest JSON",
            trigger: head.eof ? `Read ${path} with a JSON package manifest parser. Parsing ends at EOF; the cited line is the nearest nonblank line, not necessarily the cause.`
              : `Read ${path} with a JSON package manifest parser.`,
            impact: "Consumers cannot parse this package definition.",
            fix: "Restore valid JSON and verify the committed manifest parses.",
            evidence: { sha: snapshot.head, path, line: head.line },
          });
          gap = "Invalid JSON prevents script inspection.";
        } else {
          gap = "Head manifest contains invalid JSON. The parser did not locate an error inside a source line.";
        }
      } else if (Object.keys(base.scripts).length > scriptBudget || Object.keys(head.scripts).length > scriptBudget) {
        gap = "JSON parsed. Script count exceeds the per-manifest limit.";
      } else if (headBlob.kind === "text") {
        const candidates = inspectScripts(path, snapshot.head, headBlob.text, base.scripts, head.scripts);
        if (candidates.length && await hasCustomNpmConfig(snapshot, path, configs)) {
          gap = "Custom or unavailable npm configuration prevents verification under default script settings.";
        } else {
          result.findings.push(...candidates);
        }
        const scriptNames = [...Object.keys(base.scripts), ...Object.keys(head.scripts),
          ...Object.values(head.scripts).map(targetOf).filter((name):name is string => name !== undefined)];
        const dependencyNames = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"].flatMap(group => {
          const before = (base.data as Record<string,unknown>)[group], after = head.data[group];
          return [before,after].flatMap(value => record(value) ? Object.keys(value) : []);
        });
        if ([...scriptNames,...dependencyNames].some(privateSummaryIdentifier)) {
          gap = (gap ? gap + " " : "") + "Some package identifiers were withheld by the privacy filter.";
          if (!result.limitations.includes("Some package identifiers were withheld by the privacy filter.")) {
            result.limitations.push("Some package identifiers were withheld by the privacy filter.");
          }
        }
        const details = [status === "modified" ? describeScripts(path, base.scripts, head.scripts) : undefined,
          describeDependencies(path, base.data, head.data)].filter(Boolean);
        if (details.length) {
          summary = details.join(" ");
          if (Buffer.byteLength(summary) > 4096 || historySensitive(summary)
            || /password|passwd|secret|token|credential|(?:api|access|auth|private)[-_]?key|authorization/i.test(summary)) withheldPackageDetail = true;
          else if (!packageDetail) packageDetail = summary;
        }
      }
    }
    result.coverage.push({ path, disposition: gap ? "incomplete" : "checked", reason: gap ?? "Checked JSON syntax and direct npm script delegation." });
    if (result.changes.length < 5) result.changes.push(summary);
  }
  if (snapshot.changes.length > result.changes.length) {
    result.changes.push(`Changed ${snapshot.changes.length - result.changes.length} additional files.`);
  }
  if (manifestCount) {
    result.limitations.push("Manifest analysis checks JSON syntax and direct npm script delegation under default settings. Package scripts were inspected as source only.");
  }
  if (withheldPackageDetail) result.limitations.push("Some package details were withheld from summary prioritization by the sensitive-content filter.");
  return packageDetail ? {...result,packageDetail} : result;
}
