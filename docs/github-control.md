# GitHub control pilot

The control service is an operator-configured pilot for one GitHub App installation and one repository. It connects signed general-conversation mentions to the local or paired review and question runner. Optional owner sign-in, pairing and protected overflow reports are described below. Complete merge-prerequisite evaluation remains in the execution plan.

Reviews persist an immutable [structured assessment](assessment-contract.md). Scores and comments are derived from validated evidence and current GitHub facts, never recovered by parsing old Markdown. Text-only historical results keep their findings with provisional 0/10 readiness until a new review runs. If owner setup is enabled and a report passes the disclosure screen, an overflow comment links to a protected complete assessment. The summary remains provisional HOLD. Deploy matching control and runner versions; claim protocol 3 rejects older runners before assigning work.

Automated tests simulate GitHub responses. Live private-installation acceptance is still tracked in [#6](https://github.com/Nakul-Sinha/Perry/issues/6); live Anthropic acceptance is separate in [#5](https://github.com/Nakul-Sinha/Perry/issues/5). Do not treat either as verified by the other.

## Supported requests

Post a new general conversation comment beginning with a direct address:

```text
@Perry review
```

In an open PR, that exact command starts a review and updates the two owned summary/findings comments. Case-insensitive `@Peryy` is also accepted. Other addressed text is a question:

```text
@Perry where is TAX_RATE defined?
```

PR questions inspect the PR head. The pilot skips PR requests when the PR is no longer open. Questions in an ordinary issue inspect its repository's default-branch commit. Without a configured model, the answer lists matching committed source excerpts; it is a bounded search, not a general explanation engine. The selected API route can answer using those excerpts and validated citations. A recognized review request in an issue gets a clarification to select a PR.

Only `issue_comment` events with action `created` are processed. The mention must start the direct comment, allowing up to three leading spaces or initial blank lines. Quoted/fenced examples, inline review-thread comments, edits, bots, and empty requests do not trigger work. Review requests include `@Perry review`, `@Perry review this PR` and `@Perry please review the pull request`. A request with additional instructions or questions is treated as a question. Effective repository write, maintain, or admin access is required; installation and comment ownership are checked again before publication.

## Operator prerequisites

- Git and Node.js 24, with dependencies installed using the repository's pinned pnpm version.
- A dedicated PostgreSQL database. Startup creates the pilot's `perry_deliveries`, `perry_mentions`, `perry_slots`, and `perry_review_watches` tables; the configured database role needs that access.
- A development GitHub App installed on the selected repository. The pilot needs Metadata read, Contents read, Pull requests read, and Issues write for source and comments. Readiness observation also uses Checks read and Commit statuses read. Missing observation access leaves readiness unknown.
- A maintainer-selected HTTPS webhook endpoint forwarding `/webhooks/github` to the local service. The service binds only to `127.0.0.1`; it does not provision a public endpoint or TLS termination.
- An operator-owned cache directory outside repositories being reviewed, with restricted filesystem access and an appropriate disk quota.

Subscribe the development App to issue comments. This pilot polls CI and review metadata; it does not consume push, CI, approval, or installation-lifecycle events. The broader permission/event list in `plan.md` describes later work.

## Configuration

Supply configuration through the trusted process environment. Keep actual access values, private key files, database connection details, and signing values out of Git, PR comments, logs, and public issues. The service does not automatically load a `.env` file.

### Optional owner setup

Owner setup is an opt-in pilot for the configured App, installation and repository. Register the exact callback `https://YOUR_ORIGIN/owner/callback` on the App, enable expiring user access tokens, and forward `/owner/` through the same trusted HTTPS termination as the webhook. The control service itself remains bound to loopback. Configure all six settings together:

| Name | Purpose |
|---|---|
| `PERRY_OWNER_ORIGIN` | Canonical public HTTPS origin without a trailing slash or path. |
| `PERRY_OWNER_CLIENT_ID` | GitHub App client ID. |
| `PERRY_OWNER_CLIENT_SECRET` | Runtime-resolved OAuth client secret. |
| `PERRY_OWNER_KEY_ID` | Identifier for the active session encryption key. |
| `PERRY_OWNER_KEY` | Runtime-resolved 32-byte session key encoded as unpadded base64url. |
| `PERRY_OWNER_IDS` | Comma-separated stable GitHub user IDs designated by the operator. |

Resolve sensitive values at runtime using the operator's approved secret mechanism. If using AWS Secrets Manager, pass references through `asm-exec` so values are resolved in the service process. Never place actual values in repository files. The current configuration supports one active encryption key; changing it invalidates existing sessions. Back up and rotate it through an operator-controlled process.

Visit `/owner/login` at the configured origin. After GitHub authorization, `/owner/setup` verifies current App and user access. A designated user with repository admin access can issue a short-lived runner pairing code, view up to 100 scoped runner identities and revoke them. Active identities appear before revoked identities; the page does not show online status. Sessions expire after at most eight hours or 30 minutes of inactivity; sign in again after expiry. The pairing code appears only on the no-store setup response. Automatic installation cleanup remains future work.

If the runner list is truncated, use the [operator CLI](runner-pairing.md#revoke-an-identity) and the runner ID printed during enrollment for identities outside the list. Revocation prevents subsequent server operations; it does not guarantee that code already executing on the runner stops immediately.

Signed App authorization revocations invalidate that user's sessions. GitHub signs the webhook body, while delivery and event headers are not authenticated by that signature. Delivery IDs provide retry deduplication, not proof of freshness; replay of a captured valid revocation can cause another session invalidation. Use a dedicated App webhook secret and treat delivery access accordingly. Live private-App and TLS acceptance remain in [#6](https://github.com/Nakul-Sinha/Perry/issues/6) and [#21](https://github.com/Nakul-Sinha/Perry/issues/21).

| Name | Purpose |
|---|---|
| `DATABASE_URL` | Connection for the dedicated PostgreSQL database. |
| `PERRY_APP_ID` | Numeric development App ID. |
| `PERRY_BOT_ID` | Numeric ID of that App's bot account, used to verify comment ownership. |
| `PERRY_APP_KEY_FILE` | Path to the App private key file, outside the checkout/cache/test environment. |
| `PERRY_WEBHOOK_SECRET` | The signing value configured for the App webhook. |
| `PERRY_INSTALLATION_ID` | Numeric installation ID accepted by this process. |
| `PERRY_REPOSITORY_ID` | Numeric repository ID accepted by this process. |
| `PERRY_CACHE_DIR` | Operator-owned local cache root. |
| `PERRY_TEST_PATH` | Optional operator-selected `.test.mjs` path for each PR review on a rootless Linux host. |
| `PERRY_TEST_MODULE` | Optional `.mjs` dependency imported by that test, relative to the repository root. |
| `PERRY_EXECUTION_MODE` | `local` by default, or `remote` for a paired outbound runner. |
| `PERRY_PORT` | Optional localhost port, default `3000`. |
| `PERRY_DAILY_ASSESSMENT_LIMIT` | Optional limit from `1` to `1000000` admitted assessments per UTC day for this repository. Unset means unlimited. |
| `PERRY_ANTHROPIC_MODEL` | Select Anthropic Messages with `ANTHROPIC_API_KEY`. |
| `PERRY_OPENAI_MODEL` | Select OpenAI Responses with `OPENAI_API_KEY`. |
| `PERRY_OPENCODE_CHAT_MODEL` | Select OpenCode Console Chat Completions with `OPENCODE_API_KEY`. |
| `PERRY_CLAUDE_CLI_MODEL` | Select the native Claude Code pilot on the Linux/WSL host with its own supported login. |

Configure at most one model variable. Start with all model variables unset for static reviews and excerpt answers. Supply the chosen API route's key privately in the service environment. The runner receives only that route's key. The native Claude route uses its own login and receives no API keys. See the [native CLI guide](native-cli.md) for its version, platform and account restrictions. Provider selection applies to both reviews and questions.

The allowlist is one installation/repository pair per process. Other signed installation/repository events are not queued. Changing the allowlist does not migrate another installation's pending work or grant access to it.

### Daily assessment allowance

When a daily limit is configured, PostgreSQL reserves one admission after requester authorization and source revision selection, before source acquisition or remote dispatch. Reviews and questions share the allowance, including static assessments. Concurrent requests cannot exceed the configured daily count. Replaying a stored assessment or the same admitted request does not reserve again. Reservations remain charged if later assessment fails or is canceled.

Exhaustion publishes provisional `HOLD | 0/10` with a reason, or a separate question reply, without starting assessment work. An accounting failure also stops assessment. Post a new mention after the UTC reset or an operator limit increase; redelivery preserves the original result. Unlimited mode does not record admissions. These counts are assessment admissions, not tokens, model calls, subscription usage or a currency budget.

Inspect the current UTC count using only database and installation/repository configuration:

```sh
pnpm dev:control --usage
```

The command reports admissions recorded while a limit was enabled and the currently configured limit. It does not need App or provider setup. Changing the limit applies to new admission decisions; already admitted requests remain eligible for recovery.

Start from the repository root after configuring the process:

```sh
pnpm install --frozen-lockfile
pnpm dev:control
```

Or build first and use the packaged entry point:

```sh
pnpm build
pnpm --filter @perry/control start
```

Both workspace apps must remain together because control invokes the matching runner entry point. The default local worker runs on the service host. Set `PERRY_EXECUTION_MODE=remote` to dispatch assessments to a [paired runner](runner-pairing.md). Closing the service stops new intake; PostgreSQL preserves accepted pending work for restart.

## Health and accepted work

- `GET /health/live` returns `200` when the HTTP process can respond.
- `GET /health/ready` returns `200` when its database query succeeds and `503` when unavailable. It does not validate the App, webhook endpoint, repository access, model, or billing account.
- `POST /webhooks/github` validates the raw-body signature and delivery identity. An accepted matching mention is persisted before acknowledgment. Invalid signatures are rejected; a persistence error remains retryable.

An accepted webhook response is not proof of requester authorization, a successful model call, or published comments. The worker rechecks current installation scope, repository identity, effective user permission, and the original comment's current intent. An edited/deleted request or revoked access can be skipped rather than assessed.

## Source and result behavior

The worker resolves full base/head IDs from an open PR or the default branch for issue questions. It fetches into a Perry-owned bare cache under the configured installation/repository scope and verifies the pinned objects. It uses repository-scoped read-only source access for acquisition and strips that access before starting the local runner.

The local runner reads committed source. Static review is the default. An operator can set `PERRY_TEST_PATH` and optionally `PERRY_TEST_MODULE` in the service environment to exercise a specific runtime check on PR reviews. For example, `tests/total.test.mjs` can import `../src/total.mjs` when `src/total.mjs` is the chosen module. Use a non-root Linux service account, rootless Podman with cgroup v2, and the preloaded Node image listed in the README. Each revision gets a separate container with private temporary storage, disabled networking, and no host mounts. Test output records the outcome for each pinned revision. An unavailable runtime, missing file, or missing dependency limits what the result establishes. Only a PR with a verified head in the installed repository can run this profile. Fork and unavailable head repositories get source review and an explicit skipped-check note. PR comments cannot choose paths or commands. Questions only read source.

Each loaded sandbox module permits only one check at a time; a simultaneous request to that instance is unavailable and is not queued. If container disposal cannot be confirmed, that module instance refuses later checks and writes a fixed warning to its stderr. Another module instance in the same process does not share these guards. For a selected runtime check, control and paired runners wait briefly for the child to exit after cancellation and forward that fixed warning to local stderr. The same bounded termination applies when the runner exceeds its deadline. A child killed or lost after its grace period, or terminated abnormally, produces a fixed warning that cleanup is unconfirmed. This does not fence other processes or restarts; a killed parent, host failure or storage failure can still prevent the warning. [Issue #91](https://github.com/Nakul-Sinha/Perry/issues/91) tracks durable reporting and recovery.

After stopping the affected services, an operator can use the read-only [sandbox inspection](sandbox-inspection.md) to observe a private journal and the current local Podman namespace. Its counts do not establish cleanup or permit restarting sandbox work.

PR reports include a numeric rating and either `HOLD` or `DO NOT MERGE`. Before final publication, control observes mergeability, draft/review state, active branch rulesets, and required checks on the effective head or test-merge commit. A verified required failure or conflict can tighten an assessed review to `DO NOT MERGE` with a score capped at 4. Failed or wholly unassessed reviews keep provisional `HOLD | 0/10`. Missing permissions, ambiguous reruns and incomplete check inventories remain explicit gaps.

Classic required-check evidence is read when the App already has the optional [Administration read permission](https://docs.github.com/en/rest/branches/branch-protection#get-status-checks-protection). Missing access or ambiguous protection remains unknown, and context-only policies do not identify their required App. Other classic protection and actor-specific merge restrictions are not verified. Successful observed checks cannot establish the full required-check inventory or all prerequisites, so the pilot never recommends `MERGE`. Readiness changes retain source findings and coverage; they cannot complete a partial source assessment. See GitHub's [required-check behavior](https://docs.github.com/en/pull-requests/how-tos/merge-and-close-pull-requests/troubleshooting-required-status-checks), [branch rules](https://docs.github.com/en/rest/repos/rules#get-rules-for-a-branch), [check access](https://docs.github.com/en/rest/checks/runs#list-check-runs-for-a-git-reference), and [status access](https://docs.github.com/en/rest/commits/statuses#list-commit-statuses-for-a-reference).

Perry reads required-check rules and classic status-check protection on both sides of its check observation, then rechecks the PR refs. A changed, unreadable or unavailable policy leaves check status unknown instead of keeping an earlier blocker. A reported required failure also needs a compatible explicit policy and check source. These reads are not transactional; a policy can still change between matching reads or after the observation.

While the service is running, a published review becomes due for a metadata check every five minutes. Queue load and GitHub backoff can delay it. A changed base, changed head, or closed PR sets the existing summary to provisional `HOLD | 0/10` and marks its findings stale. Perry records the reviewed and observed commits. An interrupted update resumes on the same two comments. Request a new review to assess updated source. Questions keep their own replies.

For unchanged commits, new CI or review facts update only the summary from the immutable source assessment, without fetching source or calling a model. A recovered CI check can restore the original source score while preserving source blockers and unknown prerequisites. An unchanged fact fingerprint skips publication. Each published revision identifies the observation time and effective check commit. Uncertain writes retain their exact body and comment ID across restart and block newer reviews until reconciled. Maintenance rechecks the installation, repository, owned comment and source revisions; it continues if the original human mention was later edited or deleted.

## Reruns and interrupted publication

A new direct `@Perry review` comment requests a new assessment of current commits. The existing owned summary/findings slots are reused. Redelivering the same event or request does not create another assessment. A question uses a separate answer slot per triggering comment.

The worker persists an assessment before publishing its final comments. It sets the summary to provisional HOLD, writes findings, and then writes the final summary after another freshness check. Stored App ownership and slot markers identify existing comments; user-authored lookalike markers cannot be adopted.

Failures retry with bounded backoff, up to five attempts. A failed oldest request quarantines that thread, so newer requests cannot overtake an uncertain old publication. Other threads can continue. A process restart resumes pending work using recorded results and comment receipts where available.

If a write timed out after reaching GitHub, recovery looks for the matching owned receipt before creating a comment. When a previous creation intent has no visible receipt, the pilot stops rather than blindly posting another comment. An operator must inspect the actual App-owned comments and recorded state before retrying. Do not delete slot records or manually clear creation intent just to bypass the duplicate-write guard.

After fixing the underlying problem and reconciling the external write, queue an existing failed request with:

```sh
pnpm dev:control --retry INSTALLATION_ID REPOSITORY_ID ISSUE_NUMBER COMMENT_ID
```

The built equivalent is:

```sh
pnpm --filter @perry/control start --retry INSTALLATION_ID REPOSITORY_ID ISSUE_NUMBER COMMENT_ID
```

Replace the uppercase placeholders with the original numeric identifiers. The configured installation/repository IDs must match. This command needs `DATABASE_URL`, `PERRY_INSTALLATION_ID`, and `PERRY_REPOSITORY_ID`; it requeues only a matching failed request, preserves its stored result/slots, and exits. A running configured service then processes it. No match exits with failure. The command does not resolve ambiguous external state itself.

Oversized results remain explicitly incomplete in the PR comments. When owner setup is enabled, Perry first stores the validated assessment and, if it passes a known-pattern disclosure screen, publishes a bounded finding index with a protected report link. The report remains available without the runner, displays escaped historical assessment data and does not establish current PR status. Every read rechecks current repository access and the session fence. A report ID is only a locator. If setup, storage or screening is unavailable, no link is published and the summary remains HOLD. The screen detects selected known token patterns; it cannot guarantee that every secret or sensitive value is found. Use the local command on the recorded commits when protected access is unavailable.

## Verification and remaining gates

### Disconnect and remove scoped control data

Stop every control process for the configured installation/repository and allow active work to finish or cancel. With only `DATABASE_URL`, `PERRY_INSTALLATION_ID` and `PERRY_REPOSITORY_ID` configured, run:

```sh
pnpm dev:control --disconnect
```

The command refuses while a service, publisher or other scoped operation still holds an active repository lease. On success it transactionally removes that repository's requests, assessments, comment receipts, freshness watches, remote jobs, runner identities, enrollment codes, usage state and mapped delivery receipts. A persistent disconnected marker prevents service startup, new mentions and pairing issuance. Repeating the command is safe. Another repository's records are preserved.

To pause a repository without deleting its stored data, stop and fully drain every control process and scoped operation for that repository, then run:

```sh
pnpm dev:control --suspend
```

The command fails immediately if a repository lifecycle lease is still held; it does not wait for or cancel work. Compatible Perry control services and scoped operations cannot start while suspended. Run `pnpm dev:control --resume` after verifying upstream access to clear the suspension. Disconnect and suspension are independent: reconnect does not clear a suspension, and resume does not reconnect a disconnected repository. The access-change signal remains an unverified diagnostic and is not cleared by either command.

This is an operator-controlled pause, not automatic revocation. Stop and upgrade every control process: older versions do not enforce the suspension. A lost database lease may release the lock before a failing process finishes unwinding, and direct store calls outside the supported control entry points do not all take this fence. Reconcile already-issued GitHub tokens, remote runner work, copied source, external writes and uncertain receipts separately. Do not rely on this command to cancel them.

Explicitly reconnect before starting control again:

```sh
pnpm dev:control --connect
```

Reconnect clears the disconnected marker only. Issue a new enrollment code and pair again; old runner identities and results are not restored. New mentions request fresh work.

Published GitHub comments, provider/client retention, database backups, already issued GitHub source grants and local files have separate lifetimes. Legacy delivery rows created before repository mapping contain only delivery UUIDs and cannot be assigned to a scope for this purge. While control is running, it attempts to remove up to 100 expired pairing codes for its configured repository about every five minutes; live codes and runner identities are retained. Automatic uninstall handling and scheduled result retention remain pending.

Control records a persistent, scoped access-change signal for signed payloads presented as installation deletion or repository removal events. Run `pnpm dev:control --access-status` to inspect it. The signal is unverified: the event header is not signed and older signed payloads can be replayed. A signal can therefore be false or stale, and its absence does not prove access. It only emits a diagnostic warning; it does not stop intake, running jobs, publication, owner actions or remote claims, and readiness remains unchanged. Verify current GitHub installation access separately. Oversized webhook payloads remain subject to the 256 KiB intake limit.

The signal retains the installation and repository IDs and first-observed timestamp through disconnect and reconnect until explicitly acknowledged. Before acknowledging, stop and fully drain every control process and upgrade it to a version that refreshes signal revisions; older processes do not refresh them. The acknowledgement refuses while a compatible service or scoped operation holds the repository lifecycle lease, but cannot prevent an old process from restarting afterward or fence direct database writers. Inspect `--access-status`, investigate current upstream access and pass the displayed revision to `pnpm dev:control --acknowledge-access REVISION`. A later event changes the revision, so a stale acknowledgement is rejected. An old signed payload can be replayed and create another signal after acknowledgement. Acknowledgement does not confirm access, resume a suspension or reconnect a repository. Stop control and use the suspension or disconnect procedure as appropriate; reconcile upstream grants, active or uncertain external writes, local caches and backups separately. GitHub signs the [payload contents](https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries), not the event header.

Control also records when it first observes already-completed requests, scanning a limited number of mention IDs per pass. The scan traverses the shared mention table for each repository, so a large backlog can delay observation for weeks. This does not delete review data or establish a 30-day deletion deadline. A future retention policy must account for database clock changes and recovery requirements before using these observations.

For a read-only sample of the configured repository's retention state, run `pnpm dev:control --retention-preview`. On an older database, initialize the upgraded lifecycle schema by starting the updated control service before running the preview. Pass the returned `nextCursor` as an argument to inspect another page. The cursor and scanned count reflect the shared database's global ID sequence, so keep this diagnostic with trusted database operators. Pages can change while work is running; a new scan can find late commits missed by an earlier pass. Counts older than 30 days are apparent ages only. The preview does not inspect all recovery protections and does not authorize deletion.

A trusted database operator can select stored question IDs for the configured installation and repository with this parameterized query, binding `$1` to `PERRY_INSTALLATION_ID`, `$2` to `PERRY_REPOSITORY_ID` and `$3` to `0` for the first page or the last returned ID for the next page:

```sql
SELECT id, comment_id FROM perry_mentions
WHERE request->>'installationId' = $1 AND request->>'repoId' = $2
  AND request->>'kind' = 'question' AND state = 'done' AND id > $3::bigint
ORDER BY id LIMIT 100;
```

This is a list of possible selections, not proof that a question can be retired. After stopping and fully draining every control process and upgrading every writer, an operator can run `pnpm dev:control --retire-question ID` for one selected record. The command immediately removes that question's stored request and result and its correctly scoped mapped delivery receipts, while atomically recording a replay tombstone. It requires a valid saved answer receipt and refuses uncertain identity, target reports or watches, matching remote jobs, inconsistent delivery mapping, busy lifecycle or thread locks, and missing required schemas. It leaves the saved answer slot, GitHub comment, unmapped receipts and other requests, reports and watches intact. There is no age check: the operator selects when to retire a record, and this does not provide automatic 30-day retention or verify that the GitHub comment still exists.

All compatible services and their external work must be fully stopped and drained before retirement. The locks cannot fence older writers, direct database mutations, already-issued source tokens, remote work or external writes. A lost database lease can precede completion of in-flight effects. Tombstones prevent the same comment from being recreated while the repository stays connected; explicit disconnect purges them, so a captured signed webhook may recreate the request after reconnect. Treat local caches, GitHub comments and backups separately.

The disconnect purge also removes scoped request deduplication records. After an explicit reconnect, a captured valid webhook may be accepted again, including with a different delivery ID. Keep webhook secrets private and rotate a compromised secret before reconnecting. Automatic review-data retirement is not enabled; future retirement must preserve deduplication while the repository remains connected and must not run alongside older control versions that ignore those records.

On each stopped control/runner device, identify the exact owned cache at `CACHE_ROOT/INSTALLATION_ID/REPOSITORY_ID.git` and the selected private runner identity file. Resolve and verify those paths inside the intended private directory before removing them using the device's normal file tools. Never delete a developer's working clone as cache cleanup. Apply the documented backup expiry policy and review any published comments separately. Cleanup after a lost service lease aborts active assessment and source requests before releasing healthy publication fences.

### Repeatable checks

Run the workspace checks and the local fixture entry point:

```sh
pnpm typecheck
pnpm test
pnpm build
pnpm review:fixture
```

Set `PERRY_TEST_DATABASE_URL` through the test runtime to a dedicated disposable PostgreSQL database to include the store and signed-mention flow integration cases. Those cases are skipped when the variable is absent. Tests create isolated schemas and exercise real temporary Git history, persisted requests, duplicate delivery, independent answers, and publication recovery with simulated GitHub responses.

Live verification remains a separate maintainer task in #6: choose a private test repository and development installation, verify authorization, actual owned comments, a question reply, and redelivery/recovery. Record sanitized results. #5 separately verifies actual Anthropic review quality and billing-route acceptance on the synthetic fixture set. Neither issue closes solely because this pilot's automated tests pass.

Automatic uninstall handling, scheduled report retention, complete readiness rules, inline conversations and managed execution remain outside this pilot. Follow the [V1 execution plan](v1-execution-plan.md) before exposing it as a general public multi-tenant review service.
