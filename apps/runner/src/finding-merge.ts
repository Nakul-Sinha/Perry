import type {Finding, Severity} from "./contracts.ts";

const rank:Record<Severity,number> = {low:0, medium:1, high:2, critical:3};

/** IDs are host-assigned root causes. Distinct IDs must remain separate. */
export function mergeFinding(findings:Finding[], finding:Finding):"added" | "duplicate" | "collapsed" {
  const index = findings.findIndex(existing => existing.id === finding.id);
  if (index < 0) {findings.push(finding); return "added";}
  const previous = findings[index]!;
  const same = previous.title === finding.title && previous.trigger === finding.trigger && previous.impact === finding.impact
    && previous.fix === finding.fix && previous.severity === finding.severity && previous.evidence.sha === finding.evidence.sha
    && previous.evidence.path === finding.evidence.path && previous.evidence.line === finding.evidence.line;
  if (rank[finding.severity] > rank[previous.severity]) findings[index] = finding;
  return same ? "duplicate" : "collapsed";
}

/** Preserve static evidence while keeping the strongest model corroboration. */
export function mergeCorroboration(staticFinding:Finding, models:Finding[], finding:Finding):"added" | "duplicate" | "collapsed" {
  if (staticFinding.id !== finding.id) throw new Error("Mismatched finding identity.");
  const outcome = mergeFinding(models, finding);
  const strongest = models.find(item => item.id === finding.id)!;
  staticFinding.verifiedProvider = strongest.evidence;
  if (rank[strongest.severity] > rank[staticFinding.severity]) {
    staticFinding.severity = strongest.severity;
    staticFinding.trigger = strongest.trigger;
    staticFinding.impact = strongest.impact;
    staticFinding.fix = strongest.fix;
  }
  return outcome;
}
