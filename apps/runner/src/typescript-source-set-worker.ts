import {posix} from "node:path";
import ts from "typescript-analysis";
import {admissionProfile, copyTypeScriptSourceSet, safeTypeScriptPath, type TypeScriptSourceSet} from "./typescript-source-set.ts";

const root = "/__perry_source_set__/";
const builtins = new Set(["node:assert", "node:assert/strict", "node:test"]);
const loaders = new Set(["require", "eval", "Function", "AsyncFunction", "GeneratorFunction", "AsyncGeneratorFunction", "createRequire",
  "Module", "SourceTextModule", "SyntheticModule", "Worker", "compileFunction", "runInContext", "runInNewContext", "runInThisContext", "registerHooks", "getBuiltinModule"]);
const blockedProperty = new Set([...loaders, "constructor", "_load", "_compile", "register"]);

function staticTarget(from:string, literal:ts.Expression, paths:Set<string>, source:ts.SourceFile):boolean {
  if (!ts.isStringLiteral(literal)) return false;
  const specifier = literal.text, raw = literal.getText(source);
  if (raw !== `"${specifier}"` && raw !== `'${specifier}'`) return false;
  if (builtins.has(specifier)) return true;
  if (!/^\.{1,2}\//.test(specifier) || !specifier.endsWith(".mts") || /[^a-zA-Z0-9_./-]/.test(specifier)) return false;
  const target = posix.join(posix.dirname(from), specifier);
  return safeTypeScriptPath(target) && paths.has(target);
}

/** Only supplied strings enter the compiler host. The program is never emitted or executed. */
export function analyzeTypeScriptSourceSet(input:TypeScriptSourceSet):boolean {
  if (ts.version !== "6.0.3" || !copyTypeScriptSourceSet(input)) return false;
  const sources = new Map<string,ts.SourceFile>();
  const paths = new Set(input.files.map(file => file.path));
  for (const file of input.files) sources.set(root + file.path,
    ts.createSourceFile(root + file.path, file.source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS));
  const options:ts.CompilerOptions = {noLib:true, noResolve:true, noEmit:true, target:ts.ScriptTarget.Latest};
  const host:ts.CompilerHost = {
    getSourceFile:name => sources.get(name), getDefaultLibFileName:() => root + "__omitted__.d.ts",
    writeFile:() => {throw new Error();}, getCurrentDirectory:() => root,
    getCanonicalFileName:name => name, useCaseSensitiveFileNames:() => true, getNewLine:() => "\n",
    fileExists:name => sources.has(name), readFile:name => sources.get(name)?.text,
    directoryExists:() => false, getDirectories:() => [], realpath:name => name,
  };
  const program = ts.createProgram({rootNames:[...sources.keys()], options, host});
  let remaining = 100_000;
  for (const file of input.files) {
    const source = sources.get(root + file.path)!;
    if (program.getSyntacticDiagnostics(source).length) return false;
    const pending:{node:ts.Node; depth:number}[] = [{node:source, depth:0}];
    while (pending.length) {
      const {node, depth} = pending.pop()!;
      if (--remaining < 0 || depth > 128) return false;
      if (ts.isIdentifier(node) && loaders.has(node.text)) return false;
      if (ts.isEnumDeclaration(node) || ts.isModuleDeclaration(node) || ts.isImportEqualsDeclaration(node)
        || ts.isExportAssignment(node) || ts.isNamespaceExportDeclaration(node) || ts.isImportTypeNode(node) || ts.isDecorator(node)
        || node.kind === ts.SyntaxKind.AccessorKeyword
        || ts.isParameter(node) && !!node.modifiers?.length
        || ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) return false;
      if (ts.isPropertyAccessExpression(node) && blockedProperty.has(node.name.text)) return false;
      if (ts.isComputedPropertyName(node)) return false;
      if (ts.isElementAccessExpression(node)) {
        const argument = node.argumentExpression;
        if (!ts.isStringLiteral(argument) && !ts.isNumericLiteral(argument) && !ts.isNoSubstitutionTemplateLiteral(argument)) return false;
        if ((ts.isStringLiteral(argument) || ts.isNoSubstitutionTemplateLiteral(argument)) && blockedProperty.has(argument.text)) return false;
      }
      if (ts.isBindingElement(node) && node.propertyName && (ts.isIdentifier(node.propertyName) || ts.isStringLiteral(node.propertyName))
        && blockedProperty.has(node.propertyName.text)) return false;
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
        if (node.attributes || ts.isImportDeclaration(node) && node.importClause?.phaseModifier === ts.SyntaxKind.DeferKeyword
          || node.moduleSpecifier && !staticTarget(file.path, node.moduleSpecifier, paths, source)) return false;
      }
      ts.forEachChild(node, child => {pending.push({node:child, depth:depth + 1});});
      if (pending.length > remaining) return false;
    }
  }
  return true;
}

if (process.argv[2] === "--perry-typescript-source-set") {
  let bytes = 0, failed = false;
  const chunks:Buffer[] = [];
  process.stdin.on("data", (chunk:Buffer) => {
    bytes += chunk.length;
    if (bytes > 4 * 1024 * 1024) {failed = true; process.stdin.destroy();}
    else chunks.push(chunk);
  });
  process.stdin.on("error", () => {process.exitCode = 1;});
  process.stdin.on("end", () => {
    try {
      if (failed) throw new Error();
      const input:unknown = JSON.parse(new TextDecoder("utf-8", {fatal:true}).decode(Buffer.concat(chunks)));
      const copy = copyTypeScriptSourceSet(input);
      const ok = !!copy && analyzeTypeScriptSourceSet(copy);
      process.stdout.write(JSON.stringify({schema:1, profile:admissionProfile, ok}));
    } catch {process.exitCode = 1;}
  });
}
