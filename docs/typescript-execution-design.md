# TypeScript runtime feasibility

The compatibility probe checks fixed synthetic TypeScript against Perry's existing pinned Node image and rootless sandbox. It does not enable repository TypeScript execution. A passing probe establishes only the tested runtime behavior for that image; it does not establish TypeScript type safety or compatibility with a project's build.

## Candidate boundary

A future profile could accept an owner-selected `.test.mts` file and a bounded set of explicitly selected `.mts` files. It would acquire the same paths independently at the merge base and head, validate regular UTF-8 blobs and private paths, and record each input's path, byte count and digest before staging it into a fresh sandbox. Each revision must use its actual pinned files; missing or ambiguous files are unavailable, not successful checks.

The profile would support a closed graph of static relative imports with explicit extensions and narrowly approved `node:` built-ins. It must reject unsupported syntax and loaders before execution, with fixed budgets and no repository-controlled compiler options or callbacks. The existing `.mjs` admission uses Acorn and does not accept TypeScript; a bounded TypeScript-aware admission worker and adversarial tests are prerequisites. Node's runtime type stripping is not a replacement for that admission and is not typechecking. See the [Node TypeScript documentation](https://nodejs.org/download/docs/v24.11.0/api/typescript.html).

The execution boundary must retain the current exact image digest, rootless Podman and cgroup checks, no network, no host mounts, fixed argv, cleared environment, resource and wall-clock limits, disposable writable tmpfs, and confirmed disposal. Do not install dependencies, read repository configuration, run package scripts or permit PR content to choose tools or flags. External packages, JSX, path aliases, transformed TypeScript syntax and project-specific build behavior remain unavailable in this candidate profile.

## Evidence and integration

The existing schema accepts only `.mjs` manifests for `node-source-set-v1`. A new profile needs a distinct versioned evidence contract, bounded `.mts` input manifest and renderer, with old assessments still readable. The owner-facing CLI, policy and paired-runner configuration must agree on selection and capability; remote protocol negotiation must reject incompatible versions before a claim or source grant. A result must retain exact revision and image identity and distinguish unavailable execution from a successfully started process. A process exit of one is a runtime failure, not proof that a particular assertion failed or that a bug was introduced. A successful process does not prove that assertions ran.

Unsupported or uncertain syntax, missing imports, cancellation, unavailable engines, absent capabilities and failed disposal must remain explicit gaps. Production output should continue to discard repository-controlled process output. Suggested fixes are not verified by this profile unless a separately authorized check actually tests them.

## Required verification

The synthetic probe runs in Linux sandbox CI against the exact current image. Before exposing a profile, add real pinned Git and Linux container cases for a passing baseline and failing head, clean controls, missing and changed sources, type-stripping failures, path and import escapes, dynamic loaders, secrets, network isolation, timeouts, cancellation after startup and disposal. Check schema and protocol round trips, stale or mismatched evidence, owner-only selection, privacy filters and Windows unavailable behavior. Live WSL setup and owner acceptance remain separate from automated Linux CI.
