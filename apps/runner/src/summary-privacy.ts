import {historySensitive} from "./history-context.ts";
import {credentialPath, privateIdentifierName} from "./path-privacy.ts";
export {privateIdentifierText} from "./path-privacy.ts";

// This egress screen is narrower than source-selection rules: hidden and
// fixture paths are ordinary source unless they identify credentials.
export function privateReviewPath(path:string): boolean {
  return historySensitive(path) || credentialPath(path);
}
export function privateSummaryIdentifier(value:string): boolean {
  return historySensitive(value) || privateIdentifierName(value);
}
