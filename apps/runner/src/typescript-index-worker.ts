import { posix } from "node:path";
import ts from "typescript-analysis";
import {
  typescriptIndexLimits, typescriptIndexProfile, unavailableTypeScriptIndex,
  validateTypeScriptIndexInput,
} from "./typescript-index.ts";
import type { TypeScriptIndexGap, TypeScriptIndexInput, TypeScriptIndexResult } from "./typescript-index.ts";

const root = "/__perry_source__/";

/** The compiler sees this Map only. Repository text is parsed, never imported or executed. */
export function analyzeTypeScript(input: TypeScriptIndexInput): TypeScriptIndexResult {
  if (ts.version !== "6.0.3") return unavailableTypeScriptIndex(input, "worker_failure");
  const texts = new Map(input.files.map(file => [root + file.path, file.text]));
  const sources = new Map<string, ts.SourceFile>();
  const directories = new Set([root.slice(0, -1)]);
  for (const path of texts.keys()) {
    for (let directory = posix.dirname(path); directory.startsWith(root.slice(0, -1)); directory = posix.dirname(directory)) {
      directories.add(directory);
      if (directory === root.slice(0, -1)) break;
    }
  }
  const normalize = (path: string) => posix.normalize(path.replaceAll("\\", "/"));
  const relative = (path: string) => texts.has(normalize(path)) ? normalize(path).slice(root.length) : undefined;
  const gaps = new Set<TypeScriptIndexGap>(["type_libraries_omitted"]);
  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
    moduleDetection: ts.ModuleDetectionKind.Force,
    noEmit: true, noLib: true, types: [], typeRoots: [], allowJs: true, checkJs: false,
    jsx: ts.JsxEmit.Preserve, allowImportingTsExtensions: true, skipLibCheck: true,
    paths: Object.fromEntries((input.aliases ?? []).map(alias => [alias.pattern, alias.targets.map(path => root + path)])),
  };
  const resolutions = new Map<string, string>();
  const host: ts.CompilerHost = {
    getSourceFile: (path, languageVersion) => {
      path = normalize(path);
      const text = texts.get(path);
      if (text === undefined) return undefined;
      let source = sources.get(path);
      if (!source) {
        const parseOptions: ts.CreateSourceFileOptions = typeof languageVersion === "number" ? {languageVersion} : languageVersion;
        const {setExternalModuleIndicator, ...syntaxOptions} = parseOptions;
        source = ts.createSourceFile(path, text, syntaxOptions, true);
        // Detect the source's own module syntax before applying the Node module boundary.
        if (!ts.isExternalModule(source) && (source.isDeclarationFile || !/\.[cm][jt]s$/.test(path))) {
          gaps.add("script_globals_unsupported");
        }
        setExternalModuleIndicator?.(source);
        sources.set(path, source);
      }
      return source;
    },
    getDefaultLibFileName: () => root + "__omitted_lib__.d.ts",
    getDefaultLibLocation: () => root,
    getCurrentDirectory: () => root,
    getCanonicalFileName: path => normalize(path),
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => "\n",
    fileExists: path => texts.has(normalize(path)),
    readFile: path => texts.get(normalize(path)),
    directoryExists: path => directories.has(normalize(path)),
    getDirectories: () => [],
    realpath: path => normalize(path),
    writeFile: () => { throw new Error("Source index cannot emit files."); },
    resolveModuleNameLiterals: (literals, containingFile, _redirect, compilerOptions) => literals.map(literal => {
      const resolution = ts.resolveModuleName(literal.text, containingFile, compilerOptions, host);
      const target = resolution.resolvedModule?.resolvedFileName;
      if (target && relative(target) !== undefined) resolutions.set(containingFile + "\0" + literal.text, target);
      else gaps.add("unresolved_module");
      return resolution;
    }),
  };
  const program = ts.createProgram({rootNames: [...texts.keys()], options, host});
  const checker = program.getTypeChecker();
  const result: TypeScriptIndexResult = {
    schema: 1, profile: typescriptIndexProfile, ref: input.ref, sha: input.sha,
    status: "complete", indexedPaths: [], imports: [], relations: [], gaps: [],
  };
  const aliases = new Map<ts.Symbol, ts.Symbol>();
  const canonical = (symbol: ts.Symbol): ts.Symbol => {
    const cached = aliases.get(symbol);
    if (cached) return cached;
    let target = symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
    const roots = checker.getRootSymbols(target);
    if (roots.length === 1) target = roots[0]!;
    else if (roots.length > 1) gaps.add("unsupported_reference");
    aliases.set(symbol, target);
    return target;
  };
  const nodes: (ts.Identifier | ts.StringLiteralLike | ts.NumericLiteral)[] = [];
  const literal = (node: ts.Node): ts.StringLiteralLike | ts.NumericLiteral | undefined => {
    while (ts.isParenthesizedExpression(node)) node = node.expression;
    return ts.isStringLiteralLike(node) || ts.isNumericLiteral(node) ? node : undefined;
  };
  const symbolAt = (node: typeof nodes[number]) => {
    const symbol = checker.getSymbolAtLocation(node);
    if (ts.isIdentifier(node)) return symbol;
    let wrapped: ts.Node = node;
    while (ts.isParenthesizedExpression(wrapped.parent)) wrapped = wrapped.parent;
    const parent = wrapped.parent;
    let receiver: ts.Expression | undefined;
    let destructured = false;
    if (ts.isElementAccessExpression(parent) && parent.argumentExpression === wrapped) receiver = parent.expression;
    if (ts.isComputedPropertyName(parent) && ts.isBindingElement(parent.parent)
      && ts.isObjectBindingPattern(parent.parent.parent) && ts.isVariableDeclaration(parent.parent.parent.parent)) {
      receiver = parent.parent.parent.parent.initializer;
      destructured = true;
    }
    if (symbol && !destructured) return symbol;
    return receiver ? checker.getPropertyOfType(checker.getTypeAtLocation(receiver), node.text) : symbol;
  };
  let visited = 0;
  let stopped = false;
  const seen = new Set<string>();
  const add = (kind: "import" | "declaration" | "reference" | "alias", node: ts.Node, queryId?: string, targetPath?: string) => {
    const path = relative(node.getSourceFile().fileName);
    if (path === undefined) return;
    const start = node.getStart();
    const end = node.getEnd();
    if (start < 0 || end <= start || end > texts.get(root + path)!.length) return;
    const key = [kind, queryId, path, start, end, targetPath].join("\0");
    if (seen.has(key)) return;
    if (result.imports.length + result.relations.length >= typescriptIndexLimits.spans) {
      gaps.add("reference_budget");
      return;
    }
    seen.add(key);
    if (kind === "import" && targetPath !== undefined) result.imports.push({path, start, end, targetPath});
    else if (kind !== "import" && queryId !== undefined) result.relations.push({queryId, kind, path, start, end});
  };
  let syntaxValid = false;
  const visit = (node: ts.Node) => {
    if (stopped) return;
    if (++visited > typescriptIndexLimits.nodes) { gaps.add("node_budget"); stopped = true; return; }
    if (ts.isIdentifier(node) || ts.isStringLiteralLike(node) || ts.isNumericLiteral(node)) nodes.push(node);
    if ((ts.isElementAccessExpression(node) && !literal(node.argumentExpression))
      || (ts.isComputedPropertyName(node) && !literal(node.expression))
      || (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent) && !node.propertyName)
      || ts.isShorthandPropertyAssignment(node)) gaps.add("unsupported_reference");
    let specifier: ts.StringLiteralLike | undefined;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) specifier = node.moduleSpecifier;
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)
      && node.moduleReference.expression && ts.isStringLiteralLike(node.moduleReference.expression)) specifier = node.moduleReference.expression;
    else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword
      || (ts.isIdentifier(node.expression) && node.expression.text === "require"))) {
      gaps.add("dynamic_import");
      // This edge is only a retrieval hint. The loader may be shadowed or the
      // call unreachable; retain the dynamic-import material gap regardless.
      const file = node.getSourceFile();
      const arg = node.arguments[0];
      if (syntaxValid && /\.cjs$/.test(file.fileName) && ts.isIdentifier(node.expression) && node.expression.text === "require"
        && node.arguments.length === 1 && arg && ts.isStringLiteral(arg)) {
        const raw = arg.getText(file);
        if (/^(["'])\.\.?\/(?:[a-z0-9_$.-]+\/)*[a-z0-9_$.-]+\.cjs\1$/i.test(raw)) {
          const path = relative(normalize(posix.join(posix.dirname(file.fileName), raw.slice(1, -1))));
          if (path !== undefined) add("import", arg, undefined, path);
        }
      }
    }
    if (specifier) {
      const target = resolutions.get(node.getSourceFile().fileName + "\0" + specifier.text);
      const path = target && relative(target);
      if (path !== undefined) add("import", specifier, undefined, path);
      else gaps.add("unresolved_module");
    }
    ts.forEachChild(node, visit);
  };
  for (const source of program.getSourceFiles()) {
    const path = relative(source.fileName);
    if (path === undefined) continue;
    result.indexedPaths.push(path);
    syntaxValid = program.getSyntacticDiagnostics(source).length === 0;
    if (!syntaxValid) gaps.add("unsupported_syntax");
    visit(source);
  }
  const queries = new Map<ts.Symbol, string[]>();
  for (const query of input.queries) {
    const node = nodes.find(node => node.getSourceFile().fileName === root + query.path
      && node.getStart() <= query.offset && node.getEnd() > query.offset);
    const symbol = node && symbolAt(node);
    if (!symbol) { gaps.add("unresolved_symbol"); continue; }
    const target = canonical(symbol);
    const declarations = target.declarations?.filter(declaration => relative(declaration.getSourceFile().fileName) !== undefined);
    if (!declarations?.length) { gaps.add("unresolved_symbol"); continue; }
    const ids = queries.get(target) ?? [];
    ids.push(query.id);
    queries.set(target, ids);
    for (const declaration of declarations) {
      const name = "name" in declaration ? declaration.name as ts.Node | undefined : undefined;
      add("declaration", name ?? declaration, query.id);
    }
    if (symbol.flags & ts.SymbolFlags.Alias) add("alias", node!, query.id);
  }
  for (const node of nodes) {
    const symbol = symbolAt(node);
    if (!symbol) continue;
    const target = canonical(symbol);
    const ids = queries.get(target);
    if (!ids) continue;
    for (const id of ids) add(symbol.flags & ts.SymbolFlags.Alias ? "alias" : "reference", node, id);
  }
  result.gaps = [...gaps];
  // Omitted standard libraries are a permanent scope note, not evidence of full typechecking.
  result.status = gaps.size > 1 ? "partial" : "complete";
  return result;
}

async function main() {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > typescriptIndexLimits.wireBytes) { process.exitCode = 1; return; }
    chunks.push(Buffer.from(chunk));
  }
  try {
    const input: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!validateTypeScriptIndexInput(input)) { process.exitCode = 1; return; }
    let result: TypeScriptIndexResult;
    try { result = analyzeTypeScript(input); }
    catch { result = unavailableTypeScriptIndex(input, "worker_failure"); }
    const output = JSON.stringify(result);
    if (Buffer.byteLength(output) > typescriptIndexLimits.replyBytes) { process.exitCode = 1; return; }
    process.stdout.write(output);
  } catch { process.exitCode = 1; }
}

if (process.argv[2] === "--perry-typescript-index") await main();
