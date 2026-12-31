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

Version 2 of the scorer output checks artifacts more strictly than version 1. The scorer rebuilds each selected synthetic fixture in a temporary local Git repository, checks the artifact's claimed base, head, merge base, changed path set and each change's status and rename or copy metadata against the runner's pinned Git snapshot, validates the structured assessment, and renders its own report before applying the existing fixture-label regular expressions. It pins SHA-1 Git object format and limits reconstruction to five minutes for the selected set; missing Git, a timeout or a mismatch leaves the affected case invalid. The `changedPathsMatch` output checks path names only, so a case can have matching paths and still be invalid because its change metadata differs. Older artifacts can stop matching if fixture definitions change. It emits case names, bounded counts and statuses, not report text or file paths. `scored` means the assessment declared complete coverage; `partial` can show a matched finding but cannot establish a miss or a clean pass. Invalid, failed, canceled or unassessed artifacts are unevaluated. Invalid input or invalid assessments return a nonzero exit status; a valid partial assessment does not.

Matched and missed roots, unmatched findings and clean false blocks are heuristic proxies for the selected synthetic cases. Labels describe at most one known root per case, and unmatched findings require independent adjudication. Matching revisions and change metadata do not prove that the supplied artifact actually analyzed those files; a caller can fabricate the claims. A claimed backend does not prove model participation. Do not use these counts to claim general recall, frontier-model parity, or release readiness. The held-out dataset and human quality checks remain in issue #13.

## Register local snapshot cases

A separate source-only registry can record explicitly selected local Git comparisons without calling a model or including adjudication labels. Choose a private output directory outside every reviewed repository. Prepare a UTF-8 input manifest with an opaque ID, `dev` or `holdout` split, repository path relative to one approved root, and full base and head commit IDs:

```json
{"version":1,"cases":[{"id":"case_001","split":"dev","repo":"project","base":"1111111111111111111111111111111111111111","head":"2222222222222222222222222222222222222222"}]}
```

Replace the example IDs with real commits and run:

```sh
pnpm --silent freeze:cases /path/to/approved-root /path/to/private/input.json /path/to/private/registry.json
```

The command validates the local repository root, distinct pinned commits, unique merge base and bounded changed-path inventory. It records normalized commits, tree IDs and change metadata; it rejects duplicate IDs, duplicate comparison commits or tree pairs, and a head tree reused across splits. A registry must use a single Git object format so its tree IDs can be compared. It rejects extra fields, including labels or fixes. It does not run the reviewer or contact a provider. Git validation has a 20-minute abort deadline and per-command timeouts; slower collections may require smaller manifests. Duplicate and split checks apply only within one manifest, so separately generated registries are not automatically cross-checked. The output is created without replacing an existing file, and the console reports only a case count. The registry itself includes repository-relative paths and filenames and must remain private. The output file uses restrictive permissions where supported; on Windows, protect its parent directory with appropriate access controls.

The repository and its Git metadata must be trusted local inputs and remain unchanged during the operation. The checks reject symlinked path components, Git worktree indirection and common object alternates, but do not provide an operating-system sandbox or prevent concurrent replacement and all Git metadata indirection. Output must be outside every selected repository. Git objects may later be pruned or the registry edited; revalidate before use. Identical trees are only one leakage signal: overlapping files, related history, future fixes and labels embedded in source may still exist. This registry is not a sealed holdout, a labeled benchmark, or proof that any model ran. Independent labeling and quality acceptance remain open in issue #13.

## Compare saved registries

Compare two to ten saved registry files before using separately frozen sets:

```sh
pnpm build:review
node tools/evaluation/compare-registries.ts /path/to/private/dev.json /path/to/private/holdout.json
```

The command reports counts of duplicate case IDs, merge-base/head revision pairs, tree pairs, and shared trees across splits. Shared-tree counts distinguish head-to-head matches from matches involving either a merge-base or head tree, including a head in one split that matches a merge base in the other. A shared base can be a legitimate fixture dependency and still needs review. Each count is the number of distinct repeated keys, not the number of cases. A detected overlap exits with status 1; invalid input exits with status 2 and a generic diagnostic. Output does not include IDs, paths, source or commit hashes. Inputs must use one Git object format and contain at most 200 cases per file. Use trusted files and keep them unchanged during comparison. The command checks claimed identifiers only: it does not revalidate Git objects, authenticate registries, identify related history or content overlap, or establish a sealed holdout. Treat the input files as private and revalidate their provenance separately.
