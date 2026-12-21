import {MAX_ASSESSMENT_BYTES, parseAssessment, type CodeAssessment} from "@perry/review";

// Kept aligned with runner model-context and history-context filters without
// importing runner-private modules. These patterns cannot detect every secret.
const knownToken = /-----BEGIN [^-\n]*PRIVATE KEY-----|\b(?:sk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{25,}|ghs_[0-9]+_[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|github_pat_[A-Za-z0-9_]{30,}|AKIA[A-Z0-9]{16})\b/i;
const assignedSecret = /\b(?:password|passwd|secret|token|(?:api|access|auth|private)[-_]?(?:key|token)|client[-_]?secret)["']?\s*[:=]\s*["'][^"'\r\n]+["']/i;
const credentialHeader = /\b(?:authorization\s*:\s*(?:basic|bearer)\s+[^\s"']+|[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@)/i;

/** Returns a validated independent copy or null. This is a known-pattern gate,
 * not proof that the assessment contains no sensitive information. */
export function decodeDisclosableAssessment(value: unknown): CodeAssessment | null {
  try {
    let nodes = 0, bytes = 0;
    const visited = new WeakSet<object>();
    const scanText = (text: string) => {
      bytes += Buffer.byteLength(text, "utf8");
      if (bytes > MAX_ASSESSMENT_BYTES || knownToken.test(text) || assignedSecret.test(text) || credentialHeader.test(text)) throw new Error();
    };
    const visit = (item: unknown, depth: number): unknown => {
      if (++nodes > 50000 || depth > 32) throw new Error();
      if (typeof item === "string") {scanText(item); return item;}
      if (item === null || typeof item === "boolean" || typeof item === "number" && Number.isFinite(item)) return item;
      if (typeof item !== "object" || visited.has(item)) throw new Error();
      visited.add(item);
      const array = Array.isArray(item), prototype = Object.getPrototypeOf(item);
      if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) throw new Error();
      const descriptors = Object.getOwnPropertyDescriptors(item);
      const result: any = array ? [] : Object.create(null);
      if (array && (item as unknown[]).length > 50000) throw new Error();
      for (const name of Reflect.ownKeys(descriptors)) {
        if (typeof name !== "string") throw new Error();
        if (array && name === "length") continue;
        const descriptor = descriptors[name]!;
        if (!descriptor.enumerable || !("value" in descriptor)) throw new Error();
        if (array && (!/^(0|[1-9][0-9]*)$/.test(name) || Number(name) >= (item as unknown[]).length)) throw new Error();
        scanText(name);
        Object.defineProperty(result, name, {value: visit(descriptor.value, depth + 1), enumerable: true, writable: true, configurable: true});
      }
      if (array && Object.keys(result).length !== (item as unknown[]).length) throw new Error();
      return result;
    };
    const parsed = parseAssessment(visit(value, 0));
    nodes = 0; bytes = 0;
    visit(parsed, 0);
    return parsed;
  } catch {return null;}
}
