# Offline development evaluation

Perry can score saved JSON assessments from its synthetic comparison fixtures. This is a development check, not a held-out quality benchmark. It does not call a provider, execute repository code or prove that a supplied artifact actually came from the named fixture. The score can include static findings and does not prove that a model was invoked.

Build the shared review package, then generate a fixture artifact with Node 24. Save artifacts in a private directory outside the repository; they can contain source-derived findings.

```sh
pnpm build:review
node tools/fixtures/review.ts empty-cart --json > /path/to/private-evaluation/empty-cart.json
```

Use `node tools/fixtures/review.ts --list` to list fixtures. Model flags are described by the fixture command's usage. A separate, explicitly configured run is required for each model and case; this scorer makes no model calls. Retain the complete JSON artifact from each run. Do not include failed command output as a successful artifact.

Create a UTF-8 manifest in the same directory as the artifacts. Select one or more known comparison cases, each with a unique simple filename in that directory:

```json
{"version":1,"cases":[{"name":"empty-cart","file":"empty-cart.json"}]}
```

Run the scorer and optionally redirect its machine-readable output:

```sh
pnpm --silent check:reports /path/to/private-evaluation/manifest.json
```

Version 2 of the scorer output checks artifacts more strictly than version 1. The scorer rebuilds each selected synthetic fixture in a temporary local Git repository, checks the artifact's claimed base, head, merge base and changed path set against that reconstruction, validates the structured assessment, and renders its own report before applying the existing fixture-label regular expressions. It pins SHA-1 Git object format and limits reconstruction to five minutes for the selected set; missing Git, a timeout or a mismatch leaves the affected case invalid. Older artifacts can stop matching if fixture definitions change. It emits case names, bounded counts and statuses, not report text or file paths. `scored` means the assessment declared complete coverage; `partial` can show a matched finding but cannot establish a miss or a clean pass. Invalid, failed, canceled or unassessed artifacts are unevaluated. Invalid input or invalid assessments return a nonzero exit status; a valid partial assessment does not.

Matched and missed roots, unmatched findings and clean false blocks are heuristic proxies for the selected synthetic cases. Labels describe at most one known root per case, and unmatched findings require independent adjudication. Matching revisions and changed paths do not prove that the supplied artifact actually analyzed those files; a caller can fabricate the claims. The path-set check does not verify change statuses or rename metadata. A claimed backend does not prove model participation. Do not use these counts to claim general recall, frontier-model parity, or release readiness. The held-out dataset and human quality checks remain in issue #13.
