import ts from "typescript-analysis";

type InputFile = {path:string; ref:"merge_base" | "head"; sha:string; text:string};
type Input = {schema:1; files:InputFile[]};
type Diagnostic = {code:number; start:number; length:number};
type OutputFile = {path:string; ref:InputFile["ref"]; sha:string; status:"valid" | "invalid"; diagnostic?:Diagnostic};
type Output = {schema:1; profile:"typescript-6.0.3-syntax-v1"; files:OutputFile[]};

const wireLimit = 4 * 1024 * 1024;
const replyLimit = 64 * 1024;
const sourceLimit = 512 * 1024;
const fileLimit = 64 * 1024;
const root = "/__perry_syntax__/";
const sha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const record = (value:unknown): value is Record<string,unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const keys = (value:Record<string,unknown>, names:string[]) => Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name));

function path(value:unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 4096 && /\.tsx?$/.test(value) && !/\.d\.ts$/i.test(value)
    && !value.startsWith("/") && !/[\\:\x00-\x1f\x7f\p{Cf}\u2028\u2029\uD800-\uDFFF]/u.test(value)
    && value.split("/").every(part => part !== "" && part !== "." && part !== ".." && part.toLowerCase() !== ".git");
}

export function validateSyntaxInput(value:unknown): value is Input {
  if (!record(value) || !keys(value, ["schema", "files"]) || value.schema !== 1 || !Array.isArray(value.files)
    || !value.files.length || value.files.length > 48) return false;
  const seen = new Set<string>(), refs = new Map<string,string>();
  let bytes = 0;
  for (const file of value.files) {
    if (!record(file) || !keys(file, ["path", "ref", "sha", "text"]) || !path(file.path)
      || (file.ref !== "merge_base" && file.ref !== "head") || typeof file.sha !== "string" || !sha.test(file.sha)
      || typeof file.text !== "string" || /[\uD800-\uDFFF]/u.test(file.text)) return false;
    const id = file.ref + ":" + file.path;
    const size = Buffer.byteLength(file.text);
    bytes += size;
    if (seen.has(id) || size > fileLimit || bytes > sourceLimit || (refs.has(file.ref) && refs.get(file.ref) !== file.sha)) return false;
    seen.add(id);
    refs.set(file.ref, file.sha);
  }
  const head = refs.get("head"), base = refs.get("merge_base");
  return !head || !base || (head.length === base.length && head !== base);
}

// This host exposes only supplied strings and never resolves imports or config.
export function analyzeSyntax(input:Input): Output {
  if (ts.version !== "6.0.3" || !validateSyntaxInput(input)) throw new Error();
  const sources = new Map<string,ts.SourceFile>();
  for (const file of input.files) {
    const name = root + file.ref + "/" + file.path;
    sources.set(name, ts.createSourceFile(name, file.text, ts.ScriptTarget.Latest, true,
      file.path.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS));
  }
  const options:ts.CompilerOptions = {noLib:true, noResolve:true, noEmit:true, jsx:ts.JsxEmit.Preserve, target:ts.ScriptTarget.Latest};
  const host:ts.CompilerHost = {
    getSourceFile: name => sources.get(name), getDefaultLibFileName: () => root + "__omitted__.d.ts",
    writeFile: () => {throw new Error();}, getCurrentDirectory: () => root,
    getCanonicalFileName: name => name, useCaseSensitiveFileNames: () => true, getNewLine: () => "\n",
    fileExists: name => sources.has(name), readFile: name => sources.get(name)?.text,
    directoryExists: () => false, getDirectories: () => [], realpath: name => name,
  };
  const program = ts.createProgram({rootNames:[...sources.keys()], options, host});
  const files:OutputFile[] = [];
  for (const file of input.files) {
    const source = sources.get(root + file.ref + "/" + file.path)!;
    const diagnostics = program.getSyntacticDiagnostics(source);
    const first = diagnostics[0];
    if (!first) {files.push({path:file.path, ref:file.ref, sha:file.sha, status:"valid"}); continue;}
    if (first.file !== source || first.category !== ts.DiagnosticCategory.Error || !Number.isSafeInteger(first.code)
      || first.code < 1 || first.code > 999999 || !Number.isSafeInteger(first.start) || !Number.isSafeInteger(first.length)
      || first.start! < 0 || first.start! > source.text.length || first.length! < 0
      || first.length! > source.text.length - first.start!) throw new Error();
    files.push({path:file.path, ref:file.ref, sha:file.sha, status:"invalid",
      diagnostic:{code:first.code, start:first.start!, length:first.length!}});
  }
  return {schema:1, profile:"typescript-6.0.3-syntax-v1", files};
}

async function main() {
  const chunks:Buffer[] = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > wireLimit) {process.exitCode = 1; return;}
    chunks.push(Buffer.from(chunk));
  }
  try {
    const input:unknown = JSON.parse(new TextDecoder("utf-8", {fatal:true}).decode(Buffer.concat(chunks)));
    if (!validateSyntaxInput(input)) throw new Error();
    const output = JSON.stringify(analyzeSyntax(input));
    if (Buffer.byteLength(output) > replyLimit) throw new Error();
    process.stdout.write(output);
  } catch {process.exitCode = 1;}
}

if (process.argv[2] === "--perry-typescript-syntax") await main();
