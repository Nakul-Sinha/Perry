# Verified renamed-source reviews

Perry can compare a changed file with its old merge-base path when the pinned Git diff detects a rename at the existing 50 percent similarity threshold. For example, moving `legacy/cart.mjs` to `src/cart.mjs` and removing the reduction's initial zero can support a finding at the new head path with prior behavior cited from the old path.

The host verifies the mapping before either model pass uses it. It requires one uncopied old/new pair, the old source at the merge base, the new source at head, absence of the old head path and absence of the new merge-base path. Source bytes, paths and commit IDs must match the selected context. A model response cannot create, replace or replay that host proof.

## Evidence and limits

The investigator and fresh verifier must independently cite the changed head cause and the exact attested old-path prior. The finding's primary evidence remains the new head path and SHA; its explanation names the actual old path and merge-base SHA. The public regression control updates its caller to the new path and supplies that head source to both passes. Rename attestation itself does not validate general runtime reachability.

An unchanged body move does not turn an existing defect into an introduced one. A cause line already present in the old source is rejected. Exact copies, forged mappings, ambiguous origins, missing context and unavailable source do not provide a rename baseline. Actual proof gaps stay visible and prevent unqualified readiness.

Verification stays within the existing context limits: at most six changed head files, 24 selected files and 48 KiB of context, with 12 KiB per source file. It adds no repository commands, model tools or execution authority. Accepted evidence remains `static_supported`; repairs remain suggestions labeled `suggested_not_run`.

Git rename detection and compiler relationships are bounded retrieval aids. This feature does not track arbitrary function moves, establish newly exposed behavior on unchanged lines, follow every modified copy or complete deleted-provider review. A rename alone never establishes a bug. Wider investigation and repository execution remain separate V1 work.

[Historical source](pre-change-history.md) remains separate context. Its older excerpts cannot replace the current head cause, the attested merge-base prior or an added-file absence proof.

## Reproduce the controls

After the [local setup](../README.md#local-setup), run these focused fixtures from Perry's checkout:

```sh
pnpm build:review
node --test --test-concurrency=1 apps/runner/test/model-renamed.test.ts apps/runner/test/model-renamed-cli.test.ts
```

The public CLI controls use actual temporary Git repositories and simulated provider responses. They cover an introduced regression, an unchanged pre-existing defect, a retained-source exact copy, a forged provider mapping and source withheld by bounds. The regression updates its caller to the new module path. Later fixes, dirty files, branch switches and Git replacement objects must not change the pinned evidence.

The final focused audit at `40cb461` passed 44 cases. [PR #30](https://github.com/Nakul-Sinha/Perry/pull/30) merged as `f47b280` after CI passed 430 tests with three platform skips and the Linux sandbox checks. Frozen install, actual TS7 typecheck, build and a compiled CLI regression also passed. These fixtures do not establish live model quality or competitor parity.
