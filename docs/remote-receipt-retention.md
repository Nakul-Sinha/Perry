# Remote receipt retirement design

This is a proposed design. No job compaction, retry expiry or scheduled deletion is enabled by it.

## Current behavior

Remote enqueue uses the installation, repository, comment and base/head commits as a unique key. It returns the existing job only when the stored request and same-repository fact match. Deleting that job permits the same key to create a new job, changing deduplication behavior.

A successful completion keeps its runner identity, lease digest and complete result. The winning active runner can retry an identical result after losing the acknowledgement, including after the original job deadline. There is currently no completion-retry expiry. A consumption association proves that a new mention result was saved from the matching remote result; it does not prove that the runner received its acknowledgement or that the job can be deleted. Legacy results and fallbacks can be unbound.

## Proposed contract

Introduce a versioned compact receipt that preserves the job ID, unique enqueue key, request-equality authority, same-repository fact, winning runner and lease identity, and enough bounded evidence to determine whether a retried completion is identical. The current completion path compares validated results as PostgreSQL JSONB, not raw HTTP bytes. A replacement must preserve that semantic across validation and schema changes. Exact representation and the privacy implications of retaining that evidence require review before implementation. Do not replace exact equality with an unchecked approximation. Retain the consumption association and the saved mention result independently. The current association cascades when its remote job is deleted, so conversion must retain the parent row or migrate the association atomically.

An owner selects an explicit completion-retry horizon from supported values. Before the horizon, the same authorized winning retry must have the same outcome as before compaction; different bodies, runners and leases must not be accepted. After the horizon, return an explicit expired-receipt outcome. The original enqueue key must still resolve to the retired identity or an explicit retired outcome, never silently create a fresh job. Document the behavior as a protocol change, not an interpretation of the existing deadline. No current age timestamp alone establishes a safe horizon.

Unbound, inconsistent, active, uncertain or missing records stay untouched. A consumption association alone is insufficient. Preserve any result needed by an unfinished mention, publication, protected report, outstanding acknowledgement or recovery operation. A runner's external work and a GitHub request already issued are outside database locks. Explicit disconnect and its separate replay boundary remain distinct from retirement.

## Conversion and compatibility

Stop and fully drain all control processes and runners for the scoped repository before operator-initiated conversion. Verify every writer and runner understands the new version and retry outcome; an older writer can ignore the compact receipt or recreate work. A lock alone cannot prevent an old process restarting, direct database access, or a process still unwinding after losing its lease. Specify and test a version fence before enabling conversion. Fail closed if compatibility cannot be established.

Within one bounded transaction, take the existing exclusive repository lifecycle lock, then the applicable thread and job locks in a documented global order. Re-read the exact scope, request, revisions, result, consumption and publication protections under the locks. Atomically create the compact receipt and remove only the payload whose replacement is proven durable; verify row counts and roll back on uncertainty. No inference or network operation runs while holding the transaction. A retry after an ambiguous commit must find either the unchanged original or the complete compact state, never an intermediate state. Never expose raw source, result or lease material in diagnostics.

Migrate schema with serialized, repeatable initialization and retain existing jobs without inferring a consumption or retirement date. Gate writers and readers before any new representation is used. A stopped-service rollback plan must preserve every receipt and deduplication key; reject rollback to an incompatible version once compaction has occurred unless a tested restoration path exists.

A future age policy needs a conservative post-commit observation, a trustworthy treatment of database clock jumps and restart, and a documented basis for the selected horizon. If time, observation or version evidence is unavailable, do not compact. Manual selection does not establish the planned 30-day guarantee.

## Verification and open decisions

Use real PostgreSQL and actual worker/runner entry points with synthetic data. Cover identical and divergent completion retries before, at and after the horizon; lost acknowledgements; enqueue with the same key after compaction and restart; stale or revoked runners; canceled and unbound jobs; concurrent claim, complete, enqueue and conversion; cross-scope isolation; rollback between writes and lost commit acknowledgement; old-version refusal; and backward or discontinuous clocks. Verify preserved mentions, watches, reports, publication receipts and later explicit disconnect behavior.

Before implementation, decide the supported retry horizons and explicit expired response, the exact compact equality representation, trusted clock and observation requirements, the deployment/version fence, operator authorization and the lifecycle of compact deduplication keys. Until those decisions and tests are complete, keep existing remote jobs and completion receipts.
