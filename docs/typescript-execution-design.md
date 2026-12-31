# TypeScript runtime feasibility

The compatibility probe checks fixed synthetic TypeScript against Perry's existing pinned Node image and rootless sandbox. It does not enable repository TypeScript execution. A passing probe establishes only the tested runtime behavior for that image; it does not establish TypeScript type safety or compatibility with a project's build.

A separate execution primitive is available for development tests. It repeats bounded TypeScript admission, uses the fixed Node image and the existing rootless sandbox, and discards test output. It is not wired into reviews, repository policy, evidence or the remote protocol. The runtime strips supported syntax; it does not typecheck. An exit code of one is a failed process, not proof that an assertion failed. Live Linux sandbox CI is required to validate execution, deadlines and disposal.

Production integration remains blocked on a way to surface an unconfirmed container disposal when cancellation occurs. The current cancellation path can mask cleanup failure, and a canceled remote lease cannot submit an ordinary result. This requires a separately designed and tested incident reporting and recovery path.

## Candidate boundary

A future profile could accept an owner-selected `.test.mts` file and a bounded set of explicitly selected `.mts` files. It would acquire the same paths independently at the merge base and head, validate regular UTF-8 blobs and private paths, and record each input's path, byte count and digest before staging it into a fresh sandbox. Each revision must use its actual pinned files; missing or ambiguous files are unavailable, not successful checks.

The profile would support a closed graph of static relative imports with explicit extensions and narrowly approved `node:` built-ins. It must reject unsupported syntax and loaders before execution, with fixed budgets and no repository-controlled compiler options or callbacks. The existing `.mjs` admission uses Acorn and does not accept TypeScript. Node's runtime type stripping is not a replacement for TypeScript-aware admission and is not typechecking. See the [Node TypeScript documentation](https://nodejs.org/download/docs/v24.11.0/api/typescript.html).

## Isolated admission primitive

An unconnected admission primitive now checks a copied, owner-selected `.test.mts` and up to eight `.mts` files in a bounded worker using the pinned TypeScript parser. It accepts only explicit relative imports present in the selected set and the `node:test`, `node:assert` and `node:assert/strict` built-ins. It rejects credential-designated paths and conservatively rejects loader-related and unsupported syntax, including computed property names and dynamic element access. Its fixed limits may reject otherwise valid projects. It reads no repository configuration and does not run or emit the supplied code.

This check is defense in depth, not proof of runtime safety or a complete TypeScript compatibility check. Reflection can bypass static loader checks, and accepted syntax may still fail at runtime. The fixed sandbox isolation described below remains mandatory. The primitive is not connected to production execution, owner selection, evidence, or remote protocol negotiation; the remaining integration and verification work below still applies.

The execution boundary must retain the current exact image digest, rootless Podman and cgroup checks, no network, no host mounts, fixed argv, cleared environment, resource and wall-clock limits, disposable writable tmpfs, and confirmed disposal. Do not install dependencies, read repository configuration, run package scripts or permit PR content to choose tools or flags. External packages, JSX, path aliases, transformed TypeScript syntax and project-specific build behavior remain unavailable in this candidate profile.

## Evidence and integration

The existing schema accepts only `.mjs` manifests for `node-source-set-v1`. A new profile needs a distinct versioned evidence contract, bounded `.mts` input manifest and renderer, with old assessments still readable. The owner-facing CLI, policy and paired-runner configuration must agree on selection and capability; remote protocol negotiation must reject incompatible versions before a claim or source grant. A result must retain exact revision and image identity and distinguish unavailable execution from a successfully started process. A process exit of one is a runtime failure, not proof that a particular assertion failed or that a bug was introduced. A successful process does not prove that assertions ran.

Unsupported or uncertain syntax, missing imports, cancellation, unavailable engines, absent capabilities and failed disposal must remain explicit gaps. Production output should continue to discard repository-controlled process output. Suggested fixes are not verified by this profile unless a separately authorized check actually tests them.

## Required verification

The synthetic probe runs in Linux sandbox CI against the exact current image. Before exposing a profile, add real pinned Git and Linux container cases for a passing baseline and failing head, clean controls, missing and changed sources, type-stripping failures, path and import escapes, dynamic loaders, secrets, network isolation, timeouts, cancellation after startup and disposal. Check schema and protocol round trips, stale or mismatched evidence, owner-only selection, privacy filters and Windows unavailable behavior. Live WSL setup and owner acceptance remain separate from automated Linux CI.

## Isolated source collection

An unconnected collector accepts one selected `.test.mts` and up to seven additional `.mts` paths, then reads the same selected paths separately from the pinned merge base and head. It relies on the snapshot's regular, bounded UTF-8 Git blob reads, rejects private and unsupported paths, and returns complete per-revision byte counts and SHA-256 digests or an unavailable result with no partial files or manifest. Dirty working-tree files and Git replacements do not supply these inputs. Collection neither validates TypeScript syntax nor authorizes execution, and it has no production entry point.

The collector checks cancellation before and after each read. Its signal is not forwarded through the snapshot read interface, so cancellation can wait for an in-flight read to settle. The Git snapshot uses up to two subprocess calls per blob, each with a ten-second timeout. Pass the same signal when opening the snapshot to allow its Git subprocesses to observe cancellation directly. Do not log source files or include their contents in diagnostics.

The proposed assessment 1.2 contract is implemented as an isolated candidate parser. It is not exported by the review package, accepted by the production assessment parser, negotiated by remote runners, or connected to execution. Its TypeScript results describe process outcomes only and retain the pinned image and per-revision manifest. The candidate image identity must change with any future sandbox image update. The candidate renderer ignores the detail field: future integrations must not surface it unfiltered, because it may contain untrusted text or unsupported claims. Integration must wire capability negotiation and revalidate the complete contract before use.
