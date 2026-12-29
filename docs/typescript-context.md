# Bounded TypeScript context

Perry uses compiler-backed static imports, aliases, declarations and references to retrieve related JavaScript and TypeScript source. It can follow renamed imports and barrels without treating every matching identifier as the same symbol. These relationships select evidence for review and questions; they do not establish runtime reachability or prove a bug.

The index receives committed source from the pinned snapshot. Its compiler host sees only an in-memory file map. Repository modules, compiler plugins, configuration scripts and package hooks are never executed. A separate one-shot Node worker has a clean environment, a bounded heap, output limits, cancellation and a five-second deadline. It cannot silently fall through to host source files or installed package declarations.

## Alias configuration

Only the selected revision's root `tsconfig.json` is read. A bounded JSONC parser accepts comments and trailing commas, then projects local `compilerOptions.baseUrl` and `paths` as data. Absolute paths and targets escaping the repository are rejected. Configuration text and diagnostics are not sent to the model.

Inherited configuration and project references need a separate resolver, so Perry reports a gap instead of guessing inherited aliases. Plugins are ignored and reported. Missing configuration uses ordinary local import resolution. Source and question answers still preserve their head or approved-base SHA citations.

## Scope and limits

- One index contains at most 64 source files, 1 MiB of source and 64 KiB per file.
- At most 32 queries and 256 returned relationship spans are accepted. Every span is checked against the exact supplied source and revision.
- Source context retains its own smaller file, byte and relationship-hop limits. Indexed files are not necessarily included in the final model context.
- Standard type libraries, external package declarations, package export rules, dynamic imports, dynamic dispatch and broader configuration discovery remain outside this profile. Unsupported syntax and unresolved evidence stay visible.
- Plain scripts and ambient global declarations receive an explicit gap because this profile binds source as independent modules. Static literal property references are supported; unsupported computed or shorthand reference forms remain partial.
- In syntactically valid `.cjs` files, direct literal relative `require` calls ending in `.cjs` can suggest pinned source relationships. These are retrieval hints only: shadowed loaders, execution order and runtime reachability are not established, and the dynamic-import gap remains material.
- Index completion describes the bounded relationship request. It never promotes a review to complete repository coverage or claims that type checking or project tests passed.

Unavailable or partial compiler results retain the bounded heuristic fallback with explicit limitations. The analysis profile is pinned to `typescript-6.0.3-context-v1`; TypeScript 7.0.2 remains the build compiler. Runner build scripts select the workspace compiler explicitly so the runtime analysis dependency cannot shadow it.

The separate analysis API follows [Microsoft's side-by-side compatibility guidance](https://devblogs.microsoft.com/typescript/announcing-typescript-7-0/#running-side-by-side-with-typescript-6.0) and [compiler API](https://github.com/microsoft/TypeScript/wiki/Using-the-Compiler-API). The configuration parser consumes text through `parseConfigFileTextToJson`; it does not discover or load configuration files.
