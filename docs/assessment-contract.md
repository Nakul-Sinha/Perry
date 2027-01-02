# Structured review assessments

`@perry/review` defines the shared data boundary, deterministic readiness rubric and safe Markdown renderer. It contains no Git acquisition, provider, account, filesystem or publication operations. Its package exports compiled JavaScript and declarations from `dist/`; consumers build this workspace dependency before using it.

## Public API

- `parseAssessment(value, expected?)` decodes unknown data, applies semantic checks and returns a `CodeAssessment`. `expected` can bind base/head/merge-base and the known changed-path inventory.
- `calculateReadiness(assessment, facts)` computes the numeric score, recommendation, provisional state, reason and rubric version from structured data. Facts default to unknown.
- `renderAssessment(assessment, facts)` renders the full summary and findings, including every accepted finding. It does not truncate a long finding list to fit a comment.
- `renderReport(legacyInput)` preserves the trusted local preview API during integration. It does not convert stored Markdown into structured evidence or current readiness.

Application callers must decode untrusted data with `parseAssessment`. The exported Zod schemas provide the wire shape and derived TypeScript types; semantic source and coverage checks are performed by that decoding function as well.

## Immutable source assessment

Version `1.1` stores flat `status` and `reason`, a pinned `snapshot` with `base`, `head`, `merge_base` and change inventory, technical changes, accepted findings, per-file coverage, source manifests, structured checks, limitations, unresolved material risk and provenance. Legacy `1.0` input stays readable without changing its version or inventing new check fields.

Each changed path has exactly one coverage disposition and reason. Incomplete coverage has a material gap. Completed status cannot coexist with a material gap or unresolved risk, and a nonempty inventory cannot become completed when every path was excluded. Checked paths alone never promote partial status to completed.

Findings retain their root cause ID, title, severity, trigger, impact, suggested fix and evidence. Evidence spans have `ref`, `sha`, `path`, `line` and `endLine`. The current engine accepts head evidence only, including an unchanged importer affected by a changed provider. Every cited span must match a unique source record and fit its declared line count. No changed inventory means no introduced finding. The legacy wire value `static_supported` identifies source-backed analysis; it does not say whether a deterministic check or a model identified the finding, and does not prove execution. Per-finding analysis method is not recorded by this contract. Suggested fixes remain `suggested_not_run`; execution-backed findings or tested fixes need a later explicit evidence extension.

The source factory must derive inventory, source records and line counts from actual pinned reads. Wire validation checks their consistency; it does not prove that a compromised runner honestly read source. Source manifest records contain refs, paths and line counts rather than raw source. Renames and exact copies preserve origin metadata, and a copy cannot silently become a rename or a fresh addition.

The model review path screens proposed and accepted finding text for known sensitive patterns and sensitive-looking identifiers. A match withholds that finding and leaves coverage incomplete, without publishing the matched text. This heuristic can withhold harmless identifiers and does not establish that the remaining text contains no private information.

For a [host-verified changed rename](renamed-source-review.md), investigation can validate prior behavior at the old merge-base path while keeping the accepted cause at the new head path. The rendered explanation names that old-path prior. This does not add historical source-span kinds to the assessment wire contract, and separate history excerpts cannot substitute for the verified mapping.

The current check shape records an isolated Node test's revision, SHA, test path, optional module path, pinned image, profile, status and detail. A failed, timed-out or unavailable selected head check is unresolved runtime risk, even if a producer omits that flag. It prevents completed status and caps readiness at provisional HOLD without inventing a new bug. A failed baseline followed by a passing head does not create that blocker. The contract does not infer a suggested repair from a passing check or a check duration that was never measured.

The [source-set profile](source-set-checks.md) adds a strict `1.1` check variant with `modulePath: null` and `inputs`, an exact path/byte/SHA-256 manifest. Executed checks require a complete manifest; incomplete acquisition is unavailable with null inputs. Complete merge-base/head manifests for the same test must select identical path sets. Legacy single-module checks retain their exact shape. Claim protocol 3 fences incompatible peers before source access.

Provenance records known engine/profile/prompt/procedure/tool versions and the selected backend. Requested model and actual observed model remain separate; unknown actual model, usage, prompt or procedure values are null. Partial token counts do not imply complete account consumption or a dollar cost. Static mode cannot claim model or token usage.

For OpenAI review calls, reported input and output token counts are aggregated across observed investigator and verifier responses. A partial count is an observed subtotal when another attempt or component is unavailable; missing values are not zero. Reported accounting means counts were available for every attempted call, not that the review succeeded. An actual model is retained only when all attempts report the requested identifier or the same dated revision. Responses lost before parsing, terminated processes, question answers and provider-side billing are not durably accounted for by this assessment.

Anthropic review calls use the same per-review accounting. Input totals include the reported uncached, cache-creation and cache-read components; if any component is absent or invalid, input for that call is unknown. Cache categories have different pricing, so token totals do not establish a monetary cost. The [Messages API](https://platform.claude.com/docs/en/api/cli/messages/create) describes these usage fields. Provider aliases outside the requested identifier or a matching dated revision remain unknown.

OpenCode review calls use the same per-review accounting. Input totals include uncached input, cache reads and both reported cache-write periods only when every component is valid. Output includes reasoning tokens and is not added to them again. Missing components remain unknown, and reported token counts do not establish an actual billed cost. See the [OpenCode inference usage documentation](https://opencode.ai/docs/console/api/inference/).

## Readiness and legacy results

GitHub readiness remains separate mutable data. A same-commit CI change can recompute readiness and render the immutable assessment without repeating inference. Unknown prerequisites prevent MERGE. Partial coverage caps the score at 4, material findings remain blockers, and failed, canceled, stale or unassessed reviews stay provisional `HOLD | 0/10`. Unassessed pinned source may still show factual technical changes; stale and failed summaries suppress those changes.

Legacy text-only stored results have no proven structured coverage. A controller must retain historical findings and uncertain write receipts without inferring completed review status from Markdown. The trusted preview bridge is not a migration function for those records. Installation, repository, request and publication binding belong to the authorized controller and are deliberately absent from runner-selected assessment fields.

## Bounds and output

Canonical assessments are bounded to 8 MiB, 8192 accepted findings, 256 changed paths and 8192 source records. Limits are exported for consistent CLI, HTTP and persistence handling. Overflow is rejected with a constant diagnostic; no accepted finding is silently sliced off. Parse diagnostics contain no raw values from rejected input.

The renderer returns complete text. Control applies a comment budget and persists a validated assessment before publishing a protected overflow link. Every report read requires current repository access and a valid session. If storage, access or the known-pattern disclosure screen is unavailable, publication stays incomplete and provisional. Display strings are escaped as literal source data, including mentions, links, HTML, backticks and control characters.

## Verification

The package tests exercise full JSON round trips and rendering of 8192 findings, mismatched refs, missing or duplicate coverage, head-only bounded spans, unchanged importer evidence, copy metadata, unsupported proof claims, null acquisition failures, usage ambiguity, constant diagnostics, readiness recovery, stale/failed suppression and Markdown escaping. They use synthetic source records and do not establish live provider or review-quality acceptance.

Schema implementation uses [Zod's runtime schema API](https://zod.dev/api) with TypeScript types inferred from those schemas. Application integration and release acceptance are tracked in the [V1 execution plan](v1-execution-plan.md).
