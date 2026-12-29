import {historySensitive} from "./history-context.ts";

// A narrow data-minimizing profile, not proof that identifiers are public.
// Do not interpret or execute SQL or infer a particular database dialect.
export function schemaMigrationPath(path:string): boolean {
  return /(?:^|\/)(?:migration|migrations)\/(?:[^/]+\/)*[^/]+\.sql$/i.test(path)
    && path.length <= 4096 && !/[\\:\x00-\x1f\x7f\p{Cf}\u2028\u2029\uD800-\uDFFF]/u.test(path)
    && path.split("/").every(part=>!!part && part !== "." && part !== ".." && !part.startsWith("."))
    && !/password|passwd|secret|token|credential|private[-_]?key|authorization/i.test(path);
}

export function schemaMigrationText(text:string): boolean {
  if (!text.trim() || /[^a-z0-9_().,; \t\r\n]/i.test(text) || /\r(?!\n)/.test(text) || /(?:^|[^a-z0-9_])\d/i.test(text) || historySensitive(text)
    || /password|passwd|secret|token|credential|private[-_]?key|authorization/i.test(text)
    || /\b(?:SELECT|INSERT|UPDATE|DELETE|COPY|VALUES|MERGE|EXECUTE|CALL|DO|PRAGMA|ATTACH|IMPORT|EXPORT|GRANT|REVOKE|REPLACE|LOAD|OUTFILE|CHECK|DEFAULT|GENERATED|AS|USING|WHERE|WITH)\b/i.test(text)) return false;
  const name = "[a-z_][a-z0-9_]*", qualified = name + "(?:\\." + name + ")?", space = "\\s+";
  const type = "(?:smallint|integer|int|bigint|real|text|boolean|date|timestamp|uuid)";
  const column = name + space + type + "(?:" + space + "(?:not" + space + "null|primary" + space + "key|unique))*";
  const list = name + "(?:\\s*,\\s*" + name + ")*";
  const grammar = new RegExp("^(?:create" + space + "table" + space + "(?:if" + space + "not" + space + "exists" + space + ")?" + qualified
    + "\\s*\\(\\s*" + column + "(?:\\s*,\\s*" + column + ")*\\s*\\)"
    + "|alter" + space + "table" + space + qualified + space + "(?:add" + space + "(?:column" + space + ")?" + column
    + "|drop" + space + "column" + space + name + "|rename" + space + "column" + space + name + space + "to" + space + name + ")"
    + "|drop" + space + "table" + space + "(?:if" + space + "exists" + space + ")?" + qualified
    + "|create" + space + "(?:unique" + space + ")?index" + space + name + space + "on" + space + qualified + "\\s*\\(\\s*" + list + "\\s*\\)"
    + "|drop" + space + "index" + space + "(?:if" + space + "exists" + space + ")?" + qualified + ")$", "i");
  const statements = text.split(";").map(statement=>statement.trim()).filter(Boolean);
  return statements.length > 0 && statements.every(statement=>grammar.test(statement));
}
