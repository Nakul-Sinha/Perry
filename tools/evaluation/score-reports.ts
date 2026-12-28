import {constants, closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync} from "node:fs";
import {basename, dirname, join, resolve} from "node:path";
import {pathToFileURL} from "node:url";
import {MAX_ASSESSMENT_BYTES, parseAssessment, renderAssessment} from "../../packages/review/dist/index.js";
import {comparisonExpectations} from "../fixtures/expectations.ts";
import {prepareFixture} from "../fixtures/repository.ts";
import {assessCase, summarize, type CaseResult} from "./static-baseline.ts";
import {openSnapshot} from "../../apps/runner/src/snapshot.ts";
import type {Snapshot} from "../../apps/runner/src/contracts.ts";

const manifestLimit = 64 * 1024;
const reportLimit = MAX_ASSESSMENT_BYTES + 1024 * 1024;
const totalLimit = 32 * 1024 * 1024;
const filename = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const invalid = "Evaluation input is unavailable or invalid.";
const record = (value:unknown): value is Record<string,unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

// JSON.parse accepts repeated keys. Reject them before inspecting the decoded shape.
function uniqueKeys(text:string): boolean {
  const objects: (Set<string> | null)[] = [];
  const tokens = /"(?:\\.|[^"\\])*"|[{}\[\]]/g;
  for (const token of text.matchAll(tokens)) {
    const value = token[0];
    if (value === "{") objects.push(new Set());
    else if (value === "[") objects.push(null);
    else if (value === "}" || value === "]") objects.pop();
    else if (/^\s*:/.test(text.slice(token.index! + value.length))) {
      const current = objects[objects.length - 1];
      if (!current) return false;
      const key = JSON.parse(value) as string;
      if (current.has(key)) return false;
      current.add(key);
    }
  }
  return true;
}

function readBounded(path:string, limit:number): {text:string; size:number} {
  const before = lstatSync(path);
  if (!before.isFile() || before.isSymbolicLink() || before.size > limit) throw new Error();
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.size > limit || opened.dev !== before.dev || opened.ino !== before.ino) throw new Error();
    const bytes = Buffer.allocUnsafe(limit + 1);
    let size = 0;
    for (;;) {
      const count = readSync(fd, bytes, size, bytes.length - size, null);
      size += count;
      if (!count || size === bytes.length) break;
    }
    const after = fstatSync(fd);
    if (size > limit || after.size !== size || after.dev !== opened.dev || after.ino !== opened.ino) throw new Error();
    return {text:new TextDecoder("utf-8", {fatal:true}).decode(bytes.subarray(0,size)), size};
  } finally {closeSync(fd);}
}

export function sameInventory(actual:Snapshot["changes"], expected:Snapshot["changes"]): boolean {
  if (actual.length !== expected.length || new Set(actual.map(item => item.path)).size !== actual.length
    || new Set(expected.map(item => item.path)).size !== expected.length) return false;
  const byPath = new Map(expected.map(item => [item.path,item]));
  return actual.every(item => {
    const peer = byPath.get(item.path);
    return !!peer && item.status === peer.status && item.previousPath === peer.previousPath && item.copied === peer.copied;
  });
}

async function evaluate(paths:string): Promise<{cases:CaseResult[]; statuses:string[]; snapshotRefsMatch:(boolean | null)[]; changedPathsMatch:(boolean | null)[]}> {
  const manifestPath = resolve(paths);
  const root = realpathSync(dirname(manifestPath));
  const manifest = readBounded(manifestPath,manifestLimit).text;
  const input:unknown = JSON.parse(manifest);
  if (!uniqueKeys(manifest) || !record(input) || Object.keys(input).length !== 2 || input.version !== 1 || !Array.isArray(input.cases)
    || input.cases.length < 1 || input.cases.length > comparisonExpectations.length) throw new Error();
  const seen = new Set<string>(), files = new Set<string>();
  const chosen = new Map<string,string>();
  for (const item of input.cases) {
    if (!record(item) || Object.keys(item).length !== 2 || typeof item.name !== "string" || typeof item.file !== "string"
      || !comparisonExpectations.some(expected => expected.name === item.name) || seen.has(item.name) || files.has(item.file)
      || !filename.test(item.file) || item.file === "." || item.file === ".." || basename(item.file) !== item.file) throw new Error();
    seen.add(item.name); files.add(item.file); chosen.set(item.name,item.file);
  }
  const cases:CaseResult[] = [], statuses:string[] = [], snapshotRefsMatch:(boolean | null)[] = [], changedPathsMatch:(boolean | null)[] = [];
  let total = 0;
  const deadline = performance.now() + 300_000;
  for (const expected of comparisonExpectations) {
    const file = chosen.get(expected.name);
    if (!file) continue;
    const path = join(root,file);
    if (realpathSync(path) !== path) throw new Error();
    const loaded = readBounded(path,reportLimit); total += loaded.size;
    if (total > totalLimit) throw new Error();
    try {
      const artifact:unknown = JSON.parse(loaded.text);
      if (!uniqueKeys(loaded.text) || !record(artifact) || !Object.hasOwn(artifact,"assessment")) throw new Error();
      const assessment = parseAssessment(artifact.assessment);
      if (assessment.status !== "completed" && assessment.status !== "partial") {
        statuses.push("invalid"); snapshotRefsMatch.push(null); changedPathsMatch.push(null);
        cases.push(assessCase(expected,"","Assessment was not complete."));
        continue;
      }
      // Reconstruct only fixed local fixture inputs. Matching refs establish
      // consistency with that fixture, not that the submitted report is honest.
      const fixture = prepareFixture(expected.name, {deadline});
      let matches = false, inventory:Snapshot["changes"] | undefined;
      try {
        const snapshot = assessment.snapshot;
        matches = snapshot !== null && snapshot.base === fixture.base && snapshot.head === fixture.head
          && snapshot.merge_base === fixture.base;
        if (matches) {
          const remaining = Math.floor(deadline - performance.now());
          if (remaining < 1) throw new Error();
          const pinned = await openSnapshot(fixture.dir,fixture.base,fixture.head,AbortSignal.timeout(remaining));
          if (pinned.base !== fixture.base || pinned.head !== fixture.head || pinned.merge_base !== fixture.base) throw new Error();
          inventory = pinned.changes;
        }
      } catch {
        if (matches) {
          statuses.push("invalid"); snapshotRefsMatch.push(true); changedPathsMatch.push(null);
          cases.push(assessCase(expected,"","Fixture inventory was unavailable."));
          continue;
        }
      } finally {fixture.dispose();}
      if (!matches) {
        statuses.push("invalid"); snapshotRefsMatch.push(false); changedPathsMatch.push(null);
        cases.push(assessCase(expected,"","Assessment snapshot did not match the fixture."));
        continue;
      }
      try {
        parseAssessment(artifact.assessment, {base:fixture.base, head:fixture.head,
          merge_base:fixture.base, changedPaths:fixture.changedPaths});
      } catch {
        statuses.push("invalid"); snapshotRefsMatch.push(true); changedPathsMatch.push(false);
        cases.push(assessCase(expected,"","Assessment inventory did not match the fixture."));
        continue;
      }
      if (!inventory || !assessment.snapshot || !sameInventory(assessment.snapshot.changes,inventory)) {
        statuses.push("invalid"); snapshotRefsMatch.push(true); changedPathsMatch.push(true);
        cases.push(assessCase(expected,"","Assessment change metadata did not match the fixture."));
        continue;
      }
      const rendered = renderAssessment(assessment);
      const scored = assessCase(expected,rendered.summary + "\n\n---\n\n" + rendered.findings);
      if (scored.error) {statuses.push("invalid"); snapshotRefsMatch.push(true); changedPathsMatch.push(true); cases.push(scored); continue;}
      if (assessment.status === "partial") {
        // A supported hit remains an observation, but incomplete coverage cannot establish a miss or a false-clean result.
        scored.error = "Assessment was partial.";
        scored.missedRoots = 0; scored.falseFindings = []; scored.cleanFalseBlock = false; scored.gapDisclosed = null;
        statuses.push("partial"); snapshotRefsMatch.push(true); changedPathsMatch.push(true); cases.push(scored); continue;
      }
      statuses.push("scored"); snapshotRefsMatch.push(true); changedPathsMatch.push(true); cases.push(scored);
    } catch {
      statuses.push("invalid"); snapshotRefsMatch.push(null); changedPathsMatch.push(null); cases.push(assessCase(expected,"","Assessment was unavailable or invalid."));
    }
  }
  return {cases,statuses,snapshotRefsMatch,changedPathsMatch};
}

export async function main(args:string[]): Promise<number> {
  if (args.length !== 1) {console.error(invalid); return 2;}
  try {
    const {cases,statuses,snapshotRefsMatch,changedPathsMatch} = await evaluate(args[0]!);
    const totals = summarize(cases);
    const output = {
      version:2, mode:"offline-development", selection:cases.length === comparisonExpectations.length ? "all" : "subset",
      caseMappingVerified:false, modelParticipationVerified:false,
      totals:{selectedCases:totals.comparisons, scoredCases:totals.completedComparisons,
        defectCases:totals.defectCases, cleanCases:totals.cleanCases, gapCases:totals.gapCases,
        matchedRootProxies:totals.detectedRoots, missedRootProxies:totals.missedRoots,
        unevaluatedRoots:cases.filter((item,index) => statuses[index] !== "scored" && item.expectedRoot && !item.detectedRoots).length,
        scoredDefectCases:cases.filter((item,index) => statuses[index] === "scored" && item.label === "defect").length,
        scoredCleanCases:cases.filter((item,index) => statuses[index] === "scored" && item.label === "clean").length,
        scoredGapCases:cases.filter((item,index) => statuses[index] === "scored" && item.label === "gap").length,
        unmatchedFindingProxies:totals.falseFindings,
        duplicateFindingProxies:totals.duplicateFindings, unscoredGapFindings:totals.unscoredGapFindings,
        cleanFalseBlockProxies:totals.cleanFalseBlocks, gapDisclosureMissProxies:totals.gapsWithoutDisclosure,
        partialCases:statuses.filter(status => status === "partial").length,
        invalidCases:statuses.filter(status => status === "invalid").length,
        unevaluatedCases:totals.evaluationErrors},
      cases:cases.map((item,index) => ({case:index + 1, name:item.name, status:statuses[index], snapshotRefsMatch:snapshotRefsMatch[index], changedPathsMatch:changedPathsMatch[index], matchedRootProxies:item.detectedRoots,
        missedRootProxies:item.missedRoots, unmatchedFindingProxies:item.falseFindings.length,
        duplicateFindings:item.duplicateFindings, unscoredGapFindings:item.unscoredGapFindings.length,
        cleanFalseBlockProxy:item.cleanFalseBlock, gapDisclosed:item.gapDisclosed})),
    };
    console.log(JSON.stringify(output));
    return statuses.includes("invalid") ? 1 : 0;
  } catch {console.error(invalid); return 2;}
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = await main(process.argv.slice(2));
}
