# Perry

Hiii, This is Perry, A code review and audit tool i'm building

Perry reviews ur PRs using the surrounding repository elements, planning files, tests, and relevant history. Mention `@Perry review` in a PR to get a concise review, a rating out of 10, a merge recommendation, and bugs with suggested fixes. You will also be able to ask questions in the PR conversation. Let Perry be senior Software Dev that finds your mistakes and guides u through them :) 


## Features

### V1: being built

- On-demand GitHub PR reviews and repository questions through mentions.
- Context from relevant code, unchanged callers, plans, schemas, tests, and history.
- A maintained local repository cache with a clean, commit-pinned sandbox for each review.
- Targeted checks and reproductions, followed by a separate verification pass for suspected bugs.
- Two PR comments: summary, numeric rating, and merge status; then bugs and suggested fixes.
- API access through Anthropic, OpenAI, or an eligible OpenCode connection.
- Eligible local Claude Code or Codex CLI connections using the user's own supported login.
- Clear coverage limits, usage limits, and stale-review handling.

The rating measures merge readiness. A 10/10 is not a promise of bug-free code, and Perry will not automatically modify or merge your PR it will suggest you and  you will decide what to do.

### V2: possible additions

- Inline review conversations and optional automatic re-reviews.
- Suggested fix patches and configurable review checks.
- GitLab and Bitbucket integrations.

### V3: possible additions

- Cross-repository context and team collaboration.
- Managed execution environments and scheduled audits.
- Optional fix PRs with human approval.


## Local setup

The first working feature is a local review preview. It reads committed source, compares it with the merge base, and prints the summary and bugs comments to your terminal. Install [Git](https://git-scm.com/downloads) (tested with 2.49) and [Node.js 24 LTS](https://nodejs.org/en/download), then run:

```sh
npm install --global pnpm@12.18.0
git clone https://github.com/Nakul-Sinha/Perry.git
cd Perry
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
pnpm build
pnpm review:fixture
```

The fixture removes a script that another script still calls, introduces a syntax error, and imports a name that an unchanged module never exported. Try `pnpm review:fixture clean` for the matching control. Both commands use temporary Git commits and work without an account or API key.

To review a real change, run this from Perry's checkout. Replace the path and both IDs with your values. Get the IDs with `git rev-parse <branch>` inside the repository you want to review.

```sh
pnpm review:local --repo "/path/to/your/repo" --base FULL_BASE_SHA --head FULL_HEAD_SHA
```

Use a trusted local repository root with complete history. The preview reads up to 256 changed paths. Its checks cover package manifest JSON, direct npm script calls, Node 24 syntax for `.mjs`, and selected named imports between local `.mjs` files. When an export disappears, Perry also searches up to 32 unchanged modules for callers and cites the import that breaks. A narrow CommonJS check also detects a deleted simple `.cjs` provider still required by the first statement of an unchanged `.cjs` consumer, under explicitly stated clean-checkout and standard-loader assumptions. It ignores working-tree edits and lists gaps in coverage. Without live GitHub prerequisites, a local review can flag a blocker or recommend holding a PR.

For eligible changed `.ts` and `.tsx` files, a bounded TypeScript 6.0.3 syntax profile can also report a provisional diagnostic code and line against pinned source. It does not read the repository's compiler configuration, typecheck the project or establish that its actual build fails. Those paths remain incomplete until broader review is available.

The same bounded importer scan can detect a [deleted module still used by an unchanged consumer](docs/deleted-provider-review.md), citing the surviving head import. Unknown source and already-broken baseline bindings cannot establish that finding.

Run `pnpm check:baseline` to measure the static reviewer on all 20 synthetic comparisons. The [baseline guide](docs/static-baseline.md) explains the labels and how to inspect individual misses. The [offline evaluation guide](docs/evaluation.md) also covers scoring saved structured fixture reports as development proxies.

Package summaries describe dependency additions, removals and numeric version changes. Custom URLs and local dependency locations are withheld from those summaries.

[Source summaries](docs/source-summaries.md) also describe supported same-path `.mjs`, `.js`, `.ts` and `.tsx` declaration changes, such as a named function becoming async or changing its parameter count. These bounded syntax facts do not establish runtime module mode or project compiler compatibility, raise the readiness score or imply a verified bug.

Commit an optional [`.perry.yml` policy](docs/repository-policy.md) to the trusted base branch to select approved planning paths and lower the review deadline. Perry reads that pinned policy for reviews and questions. A PR's policy edits remain proposed changes, and unavailable profile or check requests remain explicit coverage gaps.

Add `--json` to a local review for the versioned [structured assessment](docs/assessment-contract.md), including coverage, source spans, check outcomes and provenance. Control stores that assessment and recomputes readiness from GitHub facts. Older text-only results retain historical findings with a provisional 0/10 until reviewed again. With owner setup enabled, eligible overflow comments link to an access-checked complete assessment; otherwise publication stays incomplete and provisional.

The [agent workflow](docs/agent-workflow.md) tracks implementation order, test evidence, and the next handoff.

The [V1 execution plan](docs/v1-execution-plan.md) tracks remaining work and the owner acceptance checklist. Operators can [disconnect a repository and remove scoped control data](docs/github-control.md#disconnect-and-remove-scoped-control-data) after stopping its control processes.

### GitHub control pilot

The single-repository control pilot accepts direct `@Perry review` comments in an open PR and direct questions in a PR or issue. It verifies signed deliveries and requester access, keeps work in PostgreSQL, fetches pinned source into an owned cache, and publishes two review comments or a separate answer. Without a model, questions return matching committed source excerpts.

Explicit questions such as "Which files changed in this PR?" use the pinned Git change inventory without a model call. Counts describe changed path entries, so a rename has source and destination entries. Exact added, modified or deleted file questions use the same pinned inventory; renames and type changes are excluded from those filtered results, and copies count as additions. Sensitive names and oversized lists may be withheld. Issue comments do not have a PR inventory. Paired runners check native Claude login when a job needs the model.

An exact request such as "What changed in this PR?" returns the pinned changed-path inventory and supported declaration facts without a model call. It is a partial summary: unsupported files, function bodies, behavior and other changes may be omitted. This request is unavailable in issues.

An explicit question such as "What version of react is declared in package.json?" reads that exact manifest at the pinned head without a model call. Supported numeric specifications, `*`, `latest` and short workspace selectors are reported by dependency group. They are declarations, not installed or resolved versions; unsupported specifications and ambiguous or invalid manifests are withheld. Installed, resolved, transitive, historical and multipart manifest-version questions return an unavailable answer.

PR comparisons currently support one named, modified source file with one contiguous block of up to eight changed nonblank lines. Pure inserted or removed lines also need a unique unchanged adjacent line. Broader, multipart, added, deleted, or renamed-file comparisons return an unavailable answer. The pinned merge-base and head excerpts do not establish the behavior of the whole PR.

Configure the pilot as described in [GitHub control](docs/github-control.md), then start it from this checkout:

```sh
pnpm dev:control
```

Operators can set `PERRY_DAILY_ASSESSMENT_LIMIT` to share a daily allowance between reviews and questions, then inspect it with `pnpm dev:control --usage`. Exhaustion stops new assessment work and leaves a clear provisional review or question reply. The limit counts admitted assessments, including static reviews; it does not measure provider tokens or money.

Only newly created general conversation comments are supported. Perry periodically checks reviewed PRs. A changed commit or closed PR marks the existing pair stale. Required CI failures, conflicts and review changes update readiness for unchanged commits without another model call. Request a new review to assess new code. Inline review threads remain pending. The pilot reports `HOLD` or `DO NOT MERGE`; missing classic protection or actor-specific prerequisites prevent `MERGE`. Operators can enable a rootless Podman check for reviews. Automated tests use simulated GitHub responses; live private-installation acceptance remains open in [#6](https://github.com/Nakul-Sinha/Perry/issues/6). Live Anthropic acceptance is tracked separately in [#5](https://github.com/Nakul-Sinha/Perry/issues/5).

### Run an isolated Node test

On Linux with rootless Podman and cgroup v2, prepare the pinned Node image once. Select a self-contained committed ES module test from a repository you control. Perry runs its merge-base and head versions separately and prints both outcomes.

```sh
podman pull docker.io/library/node@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5
pnpm review:local --repo "/path/to/your/repo" --base FULL_BASE_SHA --head FULL_HEAD_SHA --test tests/total.test.mjs
```

To exercise an application module, add `--module src/total.mjs` if the test imports that file. Perry copies the committed test and selected module into a fresh container for each revision, preserving their relative paths. The profile supports Node built-ins and this single dependency. The report records missing files or runtime support. A failure describes the selected test in this isolated profile.

For a small committed module graph, use repeated `--source` options instead of `--module`, such as `--source src/barrel.mjs --source src/total.mjs`. The [source-set guide](docs/source-set-checks.md) covers closed imports, exact input manifests, owner selection and the remaining execution limits.

For PR mentions, configure `PERRY_TEST_PATH` and optionally `PERRY_TEST_MODULE` on the control host. See the [operator guide](docs/github-control.md).

### CLI login mode

API keys are not always easy to keep at your disposal, so Perry includes a native Claude Code pilot using your own supported login on Linux or WSL. It requires Claude Code `2.1.325` and an explicit canonical model ID. Install that version using the [official setup instructions](https://code.claude.com/docs/en/setup), then authenticate directly:

```sh
claude --version
claude auth login
pnpm review:fixture empty-cart --claude-cli-model MODEL_ID
```

Add `--claude-cli-model MODEL_ID` to a local review, question or paired runner command. For the local control host, configure `PERRY_CLAUDE_CLI_MODEL` instead. Select one connection at a time. Perry checks native account status and the reported model, starts independent tool-disabled review passes, and does not fall back to API billing.

The [native CLI guide](docs/native-cli.md) covers restrictions, host policy and validation limits. Native Windows and the Codex adapter remain unavailable pending verified startup and tool isolation. `codex login` signs into Codex itself and does not connect Perry. Live account acceptance remains in [#7](https://github.com/Nakul-Sinha/Perry/issues/7). Perry does not copy login caches or pool account allowances.

### Bring your own key

For Anthropic, use a key scoped to the intended workspace. Choose one API route and supply its key to the Perry process through your local secret store. Use a model ID available on that account. The following commands review synthetic Git history.

| Route | Runtime key | Model flag |
| --- | --- | --- |
| Anthropic Messages | `ANTHROPIC_API_KEY` | `--anthropic-model` |
| OpenAI Responses | `OPENAI_API_KEY` | `--openai-model` |
| OpenCode Console Chat Completions | `OPENCODE_API_KEY` | `--opencode-chat-model` |

```sh
pnpm review:fixture empty-cart --anthropic-model MODEL_ID
pnpm review:fixture empty-cart --openai-model MODEL_ID
pnpm review:fixture empty-cart --opencode-chat-model MODEL_ID
```

Add the same flag to `pnpm review:local` or `pnpm ask:local` for your own checkout. Reviews send selected committed source, base plans and callers to the chosen provider for investigation and independent verification. Questions send the question and selected excerpts. With no model flag, assessment stays local. Perry uses the selected billing route for both passes and identifies incomplete or unavailable results.

Review context follows local imports, named symbols, unchanged callers and related tests for up to three relationship hops. A review can investigate up to two batches of six changed paths, with up to four model calls in total. Each batch includes at most four approved base plans, 24 numbered files and 48 KiB of source. When changed paths are outside a batch, Perry also sends bounded, pinned peer changes, including eligible Markdown, package manifests and small npm package-lock files, as untrusted counterevidence. These peer records are not citable and are limited to 24 KiB; the complete change inventory is limited to 12 paths for this check. Lockfiles must use supported JSON versions, fit the 12 KiB per-file limit and use only recognized public npm registry tarball URLs. Local links, private registries and other resolutions are withheld. Dependency names and versions in an accepted lockfile are sent to the selected model provider. Changed planning documents, other JSON and YAML configuration are not sent as peer evidence, so reviews requiring them skip the model pass. Unsupported, unavailable, sensitive or oversized peer data also prevents that pass. The sensitive-content screen covers known patterns and cannot guarantee every secret is detected. Split reviews remain incomplete and may miss cross-batch behavior. A [bounded compiler index](docs/typescript-context.md) resolves local JavaScript/TypeScript aliases, barrels and symbol references, with heuristic fallback. External packages, dynamic calls, inherited configuration and Git history remain limited or unresolved.

If a changed path or rename origin matches a known credential pattern or a credential-designated component, Perry returns a provisional HOLD without a structured source snapshot. This includes `.env.example` and `tests/fixtures/password.json`, even when their contents are harmless. Hidden and fixture paths are not blocked solely for being hidden or fixtures. Sensitive-looking script, dependency and declaration names are withheld from supported static findings and summaries; a selected runtime path matching the filter is not run. Q&A also screens known sensitive literals and identifier-shaped names in excerpts and answers. It checks pairs and ordered runs of bounded fragments for known credential patterns, but cannot detect every way a value might be split. These screens are heuristic and can miss sensitive information or withhold ordinary names.

SQL review context is limited to changed files in `migration` or `migrations` directories containing a narrow unquoted, comment-free schema DDL subset. SQL with literals, numeric constants, data operations or other unsupported syntax is withheld and prevents the model pass. This heuristic cannot prove that identifiers are public; accepted identifiers are sent to the selected model provider. Perry does not execute SQL or establish its dialect, database state, migration order or application reachability, and SQL coverage remains incomplete.

For Python, bounded lexical hints can retrieve files that mention changed function or class names. These matches do not establish that a call executes, and ambiguous source is reported as a limitation.

[Pre-change history](docs/pre-change-history.md) can supply bounded source comparisons from at or before the pinned merge base. Later local fixes, commit messages and author metadata stay outside that lookup. Historical answers use explicit historical commit and line citations; history cannot replace current finding evidence or raise merge readiness.

New-file findings require a verified missing merge-base entry and an independent explanation of the introduced defect, trigger, impact and counterevidence. Exact copies and detected renames do not qualify as new-file absence evidence. Deleted-file model findings remain outside the current head-citation contract.

For a [changed Git-detected rename](docs/renamed-source-review.md), the host can bind the new head file to its old merge-base path. Both model passes must use that verified mapping and actual source citations. An unchanged move, an exact copy or a model-declared mapping cannot establish an introduced defect. Arbitrary function moves and unavailable source remain explicit limits.

The OpenAI route sends stateless requests with response storage disabled. The OpenCode route supports eligible models served by its Chat Completions endpoint. Its free-tier chat models require the OpenCode client. Provider integration tests use simulated responses. Live validation is tracked in [#5](https://github.com/Nakul-Sinha/Perry/issues/5) and [#7](https://github.com/Nakul-Sinha/Perry/issues/7). [OpenAI Responses API](https://developers.openai.com/api/reference/resources/responses/methods/create), [OpenCode inference API](https://opencode.ai/docs/console/api/inference/).

Until the connection flow ships, you can give your coding agent this prompt:

```text
Read AGENTS.md, docs/project idea.md, and docs/plan.md.
Check which setup and model connection features actually exist.
Help me configure a supported CLI login or BYOK connection if available.
Keep credentials out of tracked files and test processes.
If the connection is not implemented, explain what is missing and stop.
Do not invent commands or start implementing features without asking.
```

The [runner pairing guide](docs/runner-pairing.md) covers enrollment, private identity files and revocation. Set `PERRY_EXECUTION_MODE=remote` on control and run `pnpm runner:serve` on the paired device to execute reviews there.

The workspace starts with `apps/control` for GitHub integration and `apps/runner` for local execution. Shared configuration lives in `config/`, and the project documents live in `docs/`.

## References and inspiration

- [CodeRabbit](https://www.coderabbit.ai/) and [Greptile](https://www.greptile.com/) for the review workflow.
- [Google review practices](https://google.github.io/eng-practices/review/reviewer/) and [Trail of Bits skills](https://github.com/trailofbits/skills) for review and audit procedures.
- [Claude Code authentication](https://code.claude.com/docs/en/authentication) and [Codex authentication](https://learn.chatgpt.com/docs/auth?surface=cli) for supported login flows.

## Open to suggestions

If you have ideas, useful review examples, or a workflow Perry should handle, open an issue. Suggestions are welcome.
