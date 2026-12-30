# Grounded source summaries

The local review summary can describe matched top-level `.mjs` and `.js` function declarations and named `const` arrows or function expressions. For `.ts` and `.tsx`, it can also describe unique top-level named function declarations. It compares actual merge-base and head syntax without a model call. For example:

```text
Changed handleRequest in handler.mjs from sync to async.
Changed handleRequest in handler.mjs parameter count from 1 to 2.
Changed declaration of handleRequest in handler.js from sync to async.
Changed declaration of handleRequest in handler.ts from sync to async.
```

These are declaration facts. They do not establish changed return types, application intent, runtime reachability, a refactor or a bug. Body-only changes produce no invented signature fact. Existing dependency summaries continue to describe numeric package versions separately.

## Scope and limits

The source must be a unique modified same-path `.mjs`, `.js`, `.ts` or `.tsx` entry at the pinned revisions. Added, removed, copied, renamed and type-changed files do not supply this baseline. The profile matches ASCII binding names up to 96 characters and simple identifier parameters. The `.js` parser uses a module grammar solely as a syntax profile; it does not determine whether the application runs the file as a module. Script-only syntax is withheld, and potential global or dynamic scope interactions suppress uncertain `.js` facts. TypeScript declarations use the bundled TypeScript 6.0.3 parser in a bounded worker, without loading the project compiler or configuration. TypeScript overloads, ambient declarations and `const` functions are excluded. Default exports, generators, nested functions, class methods, uncertain bindings and unsupported syntax remain explicit gaps. Direct `eval`, including an escaped spelling, keeps JavaScript bindings uncertain without evaluating its input.

Generated and sensitive paths or source are withheld before publishing facts. Decoded identifiers are checked again at final output. A bounded syntax scan withholds uncertain bindings written through assignments, updates or loops, including nested expressions. It makes no execution-order or scope inference. Rejected text never appears in diagnostics.

The collector reads at most 24 changed inventory entries, 64 KiB per file and 512 KiB of total UTF-8 source. JavaScript analysis stops at 40,000 syntax objects per file. The TypeScript worker has a bounded heap, a five-second deadline and bounded output. Output stops at six facts. An explicit summary limitation records omissions. Cancellation aborts collection.

Summary facts have no authority over source coverage, findings, check outcomes or merge readiness. A useful description can accompany a partial review. Failed or canceled assessments retain the existing conservative report behavior.

For new local assessments, up to two declaration facts and one safely formatted package detail are placed before generic file summaries, so the six visible review bullets can include both. The full set of existing summary items stays in the structured assessment. If a package detail was outside the original file summary limit, it is added separately and explicitly marked as included in the existing additional-file count. Potentially sensitive names are withheld from package detail prioritization; this heuristic cannot identify every private name.

## Reproduce

After the [local setup](../README.md#local-setup), run:

```sh
pnpm build:review
node --test --test-concurrency=1 apps/runner/test/source-summary.test.ts apps/runner/test/source-summary-cli.test.ts apps/runner/test/source-summary-audit.test.ts apps/runner/test/source-summary-reaudit.test.ts
```

The 28 focused controls include actual temporary Git and public CLI cases for a signature change, a body-only control, unsupported defaults and sensitive source. The audit controls execute fixed synthetic Node modules to check ambiguous writes and direct eval, exercise an escaped identifier that decodes to a filtered value, and verify fail-closed traversal limits. Later fixes, dirty source and Git replacement objects cannot change the pinned summary. These fixtures measure the bounded syntax behavior, not model review quality.
