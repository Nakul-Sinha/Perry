# Perry V1 execution plan

Updated 13 December 2026. This is the executable backlog for completing the V1 specification, starting from main commit `a4408a4`. The [product specification](project%20idea.md) defines the outcome, the [implementation plan](plan.md) supplies the design, and the [agent workflow](agent-workflow.md) governs ownership, review and integration. This document tracks remaining work rather than redefining V1.

## Outcome and completion rules

A repository maintainer can install Perry, connect a local runner and an eligible model connection, request `@Perry review`, receive the two managed comments, ask a cited question, inspect complete findings, recover interrupted work and disconnect with documented deletion behavior. Every review carries an integer 0 to 10, a commit-bound recommendation, coverage and supported evidence. PR contents cannot change host authority, billing or approved policy.

Implementation complete and release accepted are different states. A task is implemented only after its public entry point, counterexample, clean control and recovery cases pass on the integrated branch. Live account, private installation, human quality adjudication and deployment checks are recorded separately. Passing simulated provider tests does not close those checks. No claim of frontier-agent review accuracy or competitor parity precedes a measured evaluation.

Preserve the V1 exclusions: no automatic fixes, approval or merge, slash commands, continuous source reviews after each push, collaboration dashboard, cross-repository reasoning, GitLab/Bitbucket or managed hostile-code fleet.

## Starting checkpoint

Already merged: signed GitHub mentions and requester authorization, two comment slots and independent Q&A replies, PostgreSQL recovery, pinned source/cache, static Node checks, investigator/verifier API adapters, approved plans, bounded compiler context and pre-change history, rootless single-module runtime checks, outbound paired runners, stale-result invalidation, CI metadata revisions, daily admission limits, and a version-gated native Claude pilot.

These are development capabilities. Context remains heuristic and bounded, native/provider calls are not live-qualified, readiness cannot positively recommend MERGE, and full reports, setup pages, retention and release evaluation remain open.

| Existing work | Saved state | Next integration check |
| --- | --- | --- |
| Package dependency summaries | Merged in [#23](https://github.com/Nakul-Sinha/Perry/pull/23) | 23 focused tests and required CI passed, including pinned-version output and withholding of custom locations. |
| Operator disconnect and deletion | Merged in [#24](https://github.com/Nakul-Sinha/Perry/pull/24) | Independent PostgreSQL audit passed 12 tests; integrated control suite passed 107 with one platform skip and required CI passed. |
| Added-source verification | Merged in [#25](https://github.com/Nakul-Sinha/Perry/pull/25) | Fresh audit passed 44 focused tests; copy labels and conservative unassessed summaries pass the public CLI controls. Integrated suite passed 274 with seven platform skips and required CI passed. |

Do not discard or silently reimplement these branches. Confirm their diffs and retain useful tests. Interrupted work is not treated as finished.

## Execution loop

1. Select the earliest ready task below. Record its input/output contract, owned paths, dependencies, assumptions and observable exit check. Keep tracking labels out of commits and PR descriptions.
2. Fetch main, preserve existing work and use a `codex/` branch or isolated worktree. Only delegate independent modules with agreed ownership. The integrator owns shared entry points, manifests, lockfile, CI and documentation unless explicitly handed over.
3. Implement through the real command, HTTP route or worker. Reproduce a failure and a matching clean case. Use real temporary Git, PostgreSQL and isolated processes where those boundaries matter. Keep live model spending and production accounts out of ordinary fixtures.
4. Ask a fresh reviewer to disprove the result. Resolve confirmed defects, run relevant checks, frozen install, typecheck and build, then open one focused PR. Wait for required CI, inspect the final diff and merge when clear.
5. Update the task ledger and handoff with the merged commit/PR, actual commands/results, simulated dependencies and remaining gaps. Start the next ready task without waiting on unrelated human acceptance.
6. If work is interrupted, save reviewable changes on the assigned branch and record the exact next operation here. A later run reads this checkpoint before doing anything. Do not claim work or automatic resumption occurred while execution was unavailable.

Retain the existing Node 24/pnpm workspace, official GitHub integration, application-owned PostgreSQL queue and Node test runner while they meet the required behavior. Do not migrate frameworks, queue libraries or test runners just to match an earlier proposed library table. Introduce a runtime schema, parser or UI dependency only for a concrete boundary and verify its current primary documentation before pinning it.

## Ordered work ledger

Status starts as pending unless a row explicitly says active. Estimates are deliberately omitted until the recovered branches and acceptance gaps are verified.

| Work | State | Depends on | Delivered behavior and evidence |
| --- | --- | --- | --- |
| Integrate saved work | Implemented | Existing main | Scoped disconnect/reconnect, accurate dependency summaries, proved additions, correct copy labels; public CLI and real database tests, independent audit, green merged PRs. |
| Structured assessment and reports | Merged | Saved work | [#26](https://github.com/Nakul-Sinha/Perry/pull/26), commit `ebaa2bd`, adds the shared schema, runner output, immutable control storage, readiness rendering and remote protocol. Integrated tests passed 316 with seven platform skips; independent audit passed 45. Current-head build and sandbox CI passed. Round-trip fixtures retain 8192 findings. Protected overflow access remains a separate task. |
| Approved repository policy | Merged | Assessment contract | [#27](https://github.com/Nakul-Sinha/Perry/pull/27), commit `92b567b`, adds base-only policy, approved planning context and lower operation deadlines. Invalid policy prevents model/native access; missing intent and unavailable capabilities remain material gaps. Integrated suite passed 344 with seven platform skips; fresh audit passed 16. Build and real Linux running-container cancellation/disposal CI passed. |
| TypeScript context and history | Merged | Policy and source contract | Compiler [#28](https://github.com/Nakul-Sinha/Perry/pull/28), commit `7b589fd`, adds bounded compiler context and cited review/Q&A with data-only JSONC aliases; CI passed 382 tests with three platform skips and a fresh 12-test audit. History [#29](https://github.com/Nakul-Sinha/Perry/pull/29), commit `3cbe792`, adds merge-base history with separate model/citation payloads; CI passed 411 tests with three platform skips, plus Linux sandbox checks. |
| Renamed-source investigation | Merged | Assessment and context | [#30](https://github.com/Nakul-Sinha/Perry/pull/30), commit `f47b280`, binds a changed Git rename to its actual old-path merge-base source. Unchanged-body moves, copies, forged mappings and source-table replacement cannot supply an introduced finding. Fresh audit passed 44 cases; frozen install, actual TS7 typecheck/build and compiled CLI passed. Final CI passed 430 tests with three skips and the Linux sandbox checks. |
| Deleted-provider exposure | Merged | Assessment and context | [#31](https://github.com/Nakul-Sinha/Perry/pull/31), commit `aaa1fe7`, detects pinned deletion through a surviving valid named `.mjs` importer. Source-unavailable and pre-existing broken bindings remain distinct. Fresh audit passed 29 focused controls; local integration passed 440 with seven skips. Final CI passed 444 tests with three skips and the Linux sandbox checks. |
| Grounded technical summaries | Merged | Pinned source | [#32](https://github.com/Nakul-Sinha/Perry/pull/32), commit `556acd4`, adds supported same-path `.mjs` async/parameter facts with privacy filters and explicit bounds. Hidden writes, decoded identifier egress and direct eval were reproduced, fixed and re-audited. Independent checks covered 28 focused cases. Local integration passed 468 with seven skips; final CI passed 472 with three skips and the Linux sandbox checks. |
| Investigation quality and summaries | Wider work pending | Assessment and context | Broader introduced/exposed behavior, summary coverage, reachability, counterevidence, severity and root-cause checks remain open. Verify repairs when safely executable; otherwise label them untested. Arbitrary moves, broader deletion reasoning and mixed-stack limits remain visible. |
| Repository execution profile | Multi-file Node merged; wider work pending | Policy and assessment | [#33](https://github.com/Nakul-Sinha/Perry/pull/33), commit `64feea0`, adds bounded explicit source sets and hashed manifests with schema 1.1 and protocol 3. Local suite passed 533 with seven skips; CI passed 537 with three skips and real Linux baseline, regression, clean, timeout and cancellation controls. TypeScript, trusted lockfile preparation, private services and API/browser experiments remain wider work. |
| Owner authentication and setup | Merged; live acceptance pending | Operator lifecycle and policy | [#34](https://github.com/Nakul-Sinha/Perry/pull/34), commit `f3d6320`, adds optional owner sign-in, current GitHub access checks, encrypted sessions and transaction-fenced pairing. Independent audit passed 37 synthetic and four PostgreSQL checks; CI passed 582 tests with three skips and Linux sandbox checks. Live App/TLS acceptance, runner management and broader capability diagnostics remain open. |
| Protected reports and overflow | Active | Assessment and owner access | Build private complete-assessment access with fresh repository authorization on every read and a bounded finding index with protected link on overflow. A disclosure check must cover structured output before publishing a report; existing schema validation alone does not establish redaction. Offline runners do not remove availability. Missing access remains incomplete and provisional. |
| Retention and access lifecycle | Pending | Lifecycle, reports and owner access | Signed uninstall/repository-removal handling fences work and revokes identities; bounded restart-safe cleanup expires results/evidence and mapped receipts after the documented period while preserving active or uncertain writes. Bound source/index caches and protect objects needed by active reviews. Test isolation, interrupted purge and restored-access behavior. |
| Complete merge prerequisites | Pending | Structured assessment and GitHub access | Observe effective required check refs, classic protection and applicable rules/approvals/draft/queue state with explicit authorization limits. Keep unknown prerequisites HOLD; allow MERGE only from a fresh adequately covered assessment with all applicable prerequisites established. Same-SHA updates never rerun source inference. |
| Backend capability and usage | Pending | Structured assessment | Recheck eligible API and native CLI protocols against current official sources, pin tested versions/models, verify cancellation, errors, output limits and actual route/model reporting. Implement a Codex connection only with a verified startup/tool boundary. Unsupported routes stay visibly unavailable with an issue, without hidden downgrade or token extraction. |
| Spend and operating controls | Pending | Backend usage and job contract | Persist actual provider token counts where reported, partial/unavailable accounting otherwise, per-run/monthly/concurrency reservations, hard deadlines and explicit owner price snapshots for currency limits. Account separately for failed attempts and publication-only retries. Add redacted health, queue age, failures and recovery diagnostics. No guessed subscription dollar totals. |
| Domain procedures and evaluation | Pending | Stable reviewer/profile | Version trusted review procedures for the supported frontend/backend stack and scoped security/DevOps/ML cases. Keep external procedures reviewed and licensed, with no runtime authority. Build a frozen snapshot dataset and evaluation harness, strong full-repo and diff-only baselines, fix-validity labels and ablations. Human adjudication remains an acceptance issue. |
| Release packaging and shadow beta | Pending | Engineering checks above | Repeatable clean-checkout installation, compatible migrations/protocol versions, setup/review/question/recovery/disconnect smoke test, support/rollback/deletion runbooks and a shadow-mode release report. Human deployment and quality checks gate enabling the opt-in beta. |

The intended feature coverage is F01 onboarding through owner access and setup; F02 connections through backend capability; F03/F06 maintained execution through the repository profile and cache retention; F04/F05 context and investigation; F07/F08 reports and scoring; F09 merge prerequisites; F10 Q&A through the same authorized source/report contracts; F11 freshness through existing revision fences and new lifecycle hooks; F12 recovery/privacy through lifecycle, budgets and protected reports. Every ledger row must retain the existing two-comment and Q&A invariants.

## Work boundaries and implementation notes

### Assessment, evidence and source

Keep an immutable assessment separate from mutable GitHub readiness and publication receipts. Migrate old stored results conservatively; an older text-only result cannot acquire a fabricated completed coverage state. Validate source existence, refs, line ranges, ownership and unique root causes outside the model. Added-file absence requires an actual pinned Git read; unavailable or omitted source is not absence. Renames and exact copies retain origin metadata. A changed Git rename can use only its host-attested old-path merge-base prior; arbitrary movement is not an attested baseline. Deleted code requires an independently grounded affected execution path, not a head citation invented for a missing file.

Use the installed TypeScript compiler as a bounded read-only analysis tool, without executing repository configuration or plugins. Index identity includes commit and parser/profile version. Read history only at approved reachable commits, bound its size and depth, and exclude later fixes, PR comments and evaluation labels from reviewer input. Never advertise a whole-repository guarantee based on a bounded payload.

The installed TypeScript 7 package exposes analysis APIs separately from older compiler entry points. Verify its local exports and current primary documentation before selecting the context implementation; do not assume a previous compiler API remains available.

### Execution and preparation

Keep source acquisition, model account access, execution and publication in separate authority domains. Owner-approved commands become fixed argv/profile definitions; comments and untrusted config never become host shell commands. Dependency preparation is separate from test execution, has an explicit destination/network policy and excludes provider/App credentials. A changed lockfile invalidates the preparation identity. PR-produced artifacts never become trusted shared dependency layers. Public-fork runtime execution remains unavailable until its stronger boundary is verified.

### Access, reports and deletion

Use GitHub's supported user/App flows rather than trusting callback query parameters or an installation ID. Recheck installation/repository authority for owner actions, downloads and publication. Report IDs and pairing links are not authorization. Render source/model text as data, avoid loading repository HTML, and prevent browser credentials or provider connections from entering test environments.

Start with the specified 30-day beta result/evidence retention and clearly documented local-cache limits; owners may choose a supported shorter period. Operator disconnect is implemented separately from automated uninstall. Disclose what is deleted immediately, what is retained for active recovery, and what external comments, issued upstream grants, backups and provider retention require. Implement and test backup-expiry behavior before claiming complete deletion.

### Connection and cost boundaries

Keep BYOK and native CLI modes explicit and mutually exclusive. Native login stays with the unmodified CLI and the user's eligible account. Do not copy authentication caches or pool allowances. Native host-managed policy remains an explicit trust boundary. Missing provider model IDs, unsupported CLI versions and unknown usage stop or limit that route visibly; they never trigger a billing fallback.

Ordinary engineering uses synthetic access values and simulated provider/GitHub responses. Any real credential task follows the user's secret-safety rules and runtime references. Do not retrieve real secret values into context. Live paid calls, deployment account selection and private installation acceptance belong in the owner checklist with concrete commands and expected evidence prepared first.

## Human acceptance queue

Human input is collected for the end of independent engineering, not used to stop unrelated work. Reuse existing issues rather than opening duplicate blockers. Each issue must explain the needed access or judgment, provide a reproducible script/runbook, show expected observations and leave unchecked items until the observation exists. Never request actual secrets in issue text.

| Acceptance | Existing issue or new checklist | Independent preparation |
| --- | --- | --- |
| Selected Anthropic model and secret reference | [#5](https://github.com/Nakul-Sinha/Perry/issues/5) | Fixture runner, bounded invocation, expected bug/clean controls, redacted result template. |
| Private GitHub App/repository installation | [#6](https://github.com/Nakul-Sinha/Perry/issues/6) | Least-permission manifest/setup guide, signed delivery, review/Q&A/recovery and access-loss script. |
| Other API/native accounts and eligible CLI routes | [#7](https://github.com/Nakul-Sinha/Perry/issues/7) | Capability/version matrix, simulated fixtures, native startup/cancellation probes and explicit unavailable reasons. |
| Frozen holdout labels and quality acceptance | [#13](https://github.com/Nakul-Sinha/Perry/issues/13) | Import/label schema, leakage checks, adjudication worksheet, baseline and metric reports. |
| Deployment, backup recovery and release operation | [#21](https://github.com/Nakul-Sinha/Perry/issues/21) | Concrete deployment/runbooks, retention settings, TLS/storage prerequisites, restore/deletion exercise and rollback evidence. |

The owner release checklist is open in issue #21. Add newly discovered human requirements to that issue or the relevant existing issue as they arise. Technical work, incomplete tests and ordinary implementation choices stay in this ledger rather than being misclassified as user blockers.

## Verification and release gates

- Product correctness: frozen install, strict application typecheck, build, meaningful deterministic tests, real PostgreSQL integration and actual Linux process/sandbox checks. Browser flows have interaction/access tests once introduced. Record platform skips explicitly.
- Operational cases: duplicate delivery, edited/deleted request, denied requester, generation/ref movement, lost write receipt, restart, offline/revoked runner, quota/rate limit, account expiry, oversized output, retained full findings, uninstall and interrupted deletion.
- Security cases: cross-installation lookup, unauthorized reports, CSRF/replay, poisoned instructions/config, hostile CLI startup, dependency scripts, source traversal/symlinks, leaked source/account values and cancellation cleanup.
- Quality: prepare at least 200 frozen PR snapshots with the planned material-bug and clean counts, or narrow the release claim with documented justification. Keep labels and future fixes separate. Measure posted-finding precision, material and high/critical recall, clean false blocks, technical-summary accuracy, repair validity, latency and cost with counts and uncertainty.
- Proposed beta thresholds remain those in plan section 17: at least 90% posted precision, 70% material recall, 80% high/critical recall, at most 10% clean false blocking and no fabricated technical changes in the adjudicated summary sample. Do not lower them silently to make a release appear complete.
- Release: all independent engineering rows implemented and integrated; live acceptance checked by the authorized owner; declared profile passes quality and operational gates; supported connections, deployment, rollback and deletion behavior documented. Open human issues are shown in the release report, not described as passed.

## Current handoff

PR #26 merged at `ebaa2bd`, policy PR #27 at `92b567b`, compiler context PR #28 at `7b589fd`, history PR #29 at `3cbe792`, rename PR #30 at `f47b280`, deletion PR #31 at `aaa1fe7`, source-summary PR #32 at `556acd4`, and source-set PR #33 at `64feea0`. Each passed current-head build and Linux sandbox CI before merge. Source-set CI passed 537 tests with three platform skips. Addition, rename and historical evidence retain separate authority.

Current protected-report checkout: `~/.codex/worktrees/perry-protected-reports/Perry`, branch `codex/protected-review-reports`, based on merged owner sign-in `f3d6320`. Owner sign-in PR #34 passed current-head CI and an independent audit before merge. Human private-App and TLS acceptance remains in issues #6 and #21.

- Execution scope: owner-selected source sets stay networkless and bounded to eight regular files, 128 KiB each and 512 KiB total. The same selected paths are acquired independently at merge base and head; complete manifests retain exact UTF-8 byte counts and SHA-256 hashes. Unsupported closure or acquisition is unavailable evidence. Legacy assessment 1.0 stays exact; new output is 1.1 and both peers use claim protocol 3 before job/source authority.
- Fix/audit loop: normalized quoted imports/re-exports, destructuring keys, static template members and named-default aliases were reproduced and fixed. The independent core re-audit passed 47 cases; a separate integration audit passed 60, including a real loopback HTTP authority probe. Real Git public CLI controls passed 10 with a test-only unavailable engine. No provider or account calls occurred.
- Broad verification: frozen install, actual TS7 typecheck/build and a compiled CLI manifest/unsupported-host smoke check passed. The first local full attempt stopped when C filled and is not counted as passed. After relocating disposable test activity, the serial suite with real PostgreSQL passed 533 tests with seven platform skips and no failures, 540 total. The full log is under the active scratch root recorded in `work/active-fixture.json`. Real Linux source-set execution remains a required current-head CI check before merge.
- Owner-access checkpoint: PR #34 merged at `f3d6320` after 582 CI tests with three skips and Linux sandbox checks. The independent final audit passed 37 synthetic and four real PostgreSQL checks. Current App/user grants, session revocation and pairing are fenced; App/TLS acceptance is not yet live-verified. GitHub delivery/event headers are not signed; delivery deduplication handles retries rather than complete replay prevention.
- Protected-report checkpoint: branch `codex/protected-review-reports` contains disclosure gate `ec3e8cd`, scoped stable report storage `886bb66`, an unmounted owner route and lifecycle purge `11b257f`, and a synthetic modern installation-token filter fix `4174d42`. The route is not wired to the service and no report links are published. A fresh audit found the token-format gap and is testing its fix plus disconnect isolation. The disclosure gate is a known-pattern screen, not proof that every secret is detected.
- Next operation: collect and address the ongoing independent audit; wire durable report creation before overflow publication and authorized retrieval, preserving identical retry links, comment ordering, fresh access/session fencing, stale labels and conservative HOLD when access is unavailable. Add real PostgreSQL and loopback public-route controls, audit the integrated change, then run frozen install, typecheck, full tests, build and current-head CI before merging. Runtime secret values are supplied only through the trusted operator process. Session/revocation retention and wider V1 work remain open.

Keep heavy checks serial on this Windows device: Node 24.22.3, pnpm 12.18.0, `GOMAXPROCS=2`, local test concurrency one and workspace build concurrency one. Runtime TypeScript 6 analysis must never shadow the explicit workspace TypeScript 7 build compiler. Logs are outside the repository under `work/`.

The active disposable PostgreSQL fixture and temp root are recorded in `work/active-fixture.json`. The verified active data is on local G, on loopback port 56134; the prior stopped C copy is retained. Use that record's `activeData` with the existing native `pg_ctl` when stopping or starting the fixture, and its `temp` for `TEMP`/`TMP`. Stop only this fixture when pausing. Owner acceptance remains in issues #5, #6, #7, #13 and #21. V1 is not complete.
