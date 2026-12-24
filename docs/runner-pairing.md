# Register a local runner

The operator can enroll a runner for the installation and repository configured on the control service. The runner claims work over outbound HTTPS and reviews pinned Git commits using its own local cache and selected model connection.

Use Linux or a Linux filesystem inside WSL for the identity files. The client verifies owner-only file permissions. Native Windows enrollment needs a later ACL implementation.

## Issue an enrollment code

On the configured control host, create a private directory and issue a code to a new file.

```sh
mkdir -m 700 /path/to/private-perry
pnpm dev:control --issue-pairing /path/to/private-perry/code
```

The operator command requires the configured database, installation ID and repository ID. It writes a single-use code valid for ten minutes. Transfer that file privately to the runner machine with mode 600. The control database stores the code digest. An expired or consumed code requires a new issuance.

## Enroll and check status

On the runner machine, create a private directory, place the code file there, and select a new identity file.

```sh
pnpm runner:pair --server https://your-perry-host.example --code-file /path/to/private-perry/code --identity /path/to/private-perry/identity
pnpm runner:status --identity /path/to/private-perry/identity
```

The server must be the HTTPS origin of the control service. Loopback HTTP is supported for local development. Forward the `/runners/` routes through the existing HTTPS proxy. Enrollment writes the private bearer identity directly to disk and prints its runner and repository identifiers. Remove the consumed code file after successful enrollment.

The client preserves an existing identity. Status checks verify its original server and scope. If an enrollment response is lost before the identity is saved, issue a new code and enroll again.

## Run reviews on the paired device

Set `PERRY_EXECUTION_MODE=remote` on the control host before starting it. Configure the selected API or native CLI model and runtime checks on the runner. The control service needs its database and GitHub App configuration.

After pairing, create a private cache directory on the runner device and start polling.

```sh
mkdir -m 700 /path/to/private-perry/cache
pnpm runner:serve --identity /path/to/private-perry/identity --cache /path/to/private-perry/cache
```

Choose one model flag, such as `--openai-model MODEL_ID`, and supply that provider's key privately to the runner process. Omitting model flags uses static review and source excerpts. Add `--test tests/total.test.mjs --module src/total.mjs` to use the supported rootless Node check for a verified same-repository PR.

For an eligible native Claude login on the paired Linux/WSL device, choose `--claude-cli-model MODEL_ID` instead of an API model flag. Complete the [native CLI setup](native-cli.md) on that device first. The control service does not receive the login session.

Keep both workspace applications together when building or distributing Perry. The runner reuses the cache and assessment implementations from the matching control package. It has no database connection or GitHub comment-writing identity. The service releases a repository-scoped read grant after checking the request and lease.

Upgrade control and runner together. Claim protocol version 3 supports structured runtime manifests and rejects older clients before assigning work or releasing a source grant. The service validates commit binding and regenerates both comments from the assessment. Existing text-only stored reviews retain their findings with provisional 0/10 readiness. An uncertain write is reconciled with its original body before that conservative update. Questions keep their separate answer format.

Use repeated `--source` flags with `--test` for the [committed multi-file profile](source-set-checks.md). The configured source set stays on the owner-selected runner; a mention or repository policy cannot choose host commands or enable fork execution.

Two control workers can process different PRs. Each PR retains its publication lock. Jobs have a 20-minute deadline, and leased work must renew every 15 seconds. A 90-second missed renewal makes the attempt stale. On a transient result-upload failure, the runner retries the same stored result within the attempt. Source or lease changes fence its result before publication.

A retry reuses a remote job only when the entire stored request and same-repository fact still match. If either differs for the same comment and commits, Perry refuses the conflicting job rather than publishing another request's result. This can happen after metadata changes or when a previously unknown same-repository fact becomes known. Perry publishes a provisional failed review or a source-assessment failure answer. A fresh mention creates a new request; the original remote job and its completion receipt remain available for recovery. If it is still pending, a runner can claim it and incur provider usage. This check does not establish consumption or permit deletion of remote result receipts.

For new remote results, the control service records a validated association to the saved mention in the same database transaction. The association requires matching request, revisions and normalized result. Legacy saved results and failure fallbacks remain unbound. This record does not establish that a job or its retry receipt can be deleted; scoped disconnect removes the associated records.

A stopped runner leaves work available until its deadline. Restart it with the same identity to continue polling. The service marks an expired assessment incomplete. Request a fresh review to try again. Shutdown aborts the active child and leaves the durable job available for recovery.

## Revoke an identity

On the control host, use the runner ID reported by enrollment.

```sh
pnpm dev:control --revoke-runner RUNNER_UUID
```

Revocation applies only within the configured installation and repository. Subsequent status checks reject the identity. The operator can then remove the private identity file from the runner.

To disconnect the entire repository, stop its control processes and use the [operator disconnect flow](github-control.md#disconnect-and-remove-scoped-control-data). It removes all scoped runner identities and enrollment codes. Reconnecting requires new pairing; remove the old private identity file and owned cache separately after verifying their exact locations.
