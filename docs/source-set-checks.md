# Committed multi-file Node checks

The `node-source-set-v1` profile runs one explicitly selected test with up to seven selected source modules. Perry collects the same path set separately at the pinned merge base and head, then stages each revision in a fresh networkless rootless Podman container. It does not read the working tree or discover commands from repository scripts.

Prepare the pinned image using the [isolated Node setup](../README.md#run-an-isolated-node-test). On supported Linux or WSL, select the committed files from Perry's checkout:

```sh
pnpm review:local --repo "/path/to/repo" --base FULL_BASE_SHA --head FULL_HEAD_SHA \
  --test tests/cart.test.mjs \
  --source src/barrel.mjs \
  --source src/total.mjs \
  --json
```

Repeat `--source` for each dependency. The legacy `--module` option remains available for the single-module profile and cannot be combined with `--source`. Invalid paths or duplicate selections fail before source acquisition. Questions do not enable runtime checks, and the control service skips configured execution when it cannot verify a same-repository PR head.

## Approved selection and limits

The owner supplies the file selection on the runner or control host. An optional base policy can request the matching capability:

```yaml
version: 1
execution:
  profile: node-source-set-v1
  checks: [unit]
  network_policy: none
```

Policy alone cannot start execution, select source paths or grant shell/network authority. Head policy edits remain proposed. A requested profile that does not match the host-selected check remains a coverage gap.

The profile accepts at most eight regular UTF-8 `.mjs` files including the test, 128 KiB per file and 512 KiB total source. Paths are bounded, unique and cannot collide as files and directories. Cache, dependency, generated and build paths are excluded. Static relative imports and re-exports must resolve to selected files; known `node:` built-ins are available from the fixed image. Missing dependencies, unsupported syntax, recognizable dynamic loading and exhausted syntax bounds remain unavailable evidence rather than fabricated product regressions.

Syntax admission handles decoded import/export names, destructuring keys and fixed template property names. It is not a proof against every indirect runtime loader. The container remains the execution boundary: no host source mounts, provider credentials, inherited container environment or internet access; fixed argv, user, resource limits, preflight and cleanup apply independently of source contents.

Dependency installation, repository configuration execution, TypeScript compilation, private fixture services, API/browser experiments and public-fork execution remain separate work. No arbitrary PR package script becomes a host command.

## Control and paired runners

For local execution by the control host, set `PERRY_TEST_PATH` and a comma-separated `PERRY_TEST_SOURCES` list without spaces, for example `src/barrel.mjs,src/total.mjs`. Leave `PERRY_TEST_MODULE` unset. In remote mode those selections belong to the paired runner:

```sh
pnpm runner:serve --identity /private/runner.json --cache /private/source-cache \
  --test tests/cart.test.mjs --source src/barrel.mjs --source src/total.mjs
```

Use the existing [pairing guide](runner-pairing.md) for enrollment and identity permissions. Upgrade control and runner together to claim protocol 3. Earlier clients are rejected before a job claim or repository source grant; no re-pairing is required solely for this protocol change.

## Evidence and interpretation

Assessment version `1.1` records the source-set profile, actual revision/SHA, exact test, image and outcome. Its complete `inputs` array contains every materialized path, UTF-8 byte count and SHA-256 digest. Incomplete acquisition has `inputs: null` and an unavailable outcome. Complete source that fails syntax admission can retain its manifest with an unavailable outcome. Legacy `1.0` assessments stay readable with their original shape and version.

A passing process is the selected test's outcome in this fixed environment. Node can exit successfully without running assertions; a pass does not prove assertion coverage, complete repository correctness or a suggested repair. A failing or unavailable baseline cannot establish a newly introduced regression. Check outcomes remain separate from accepted source findings, coverage and live GitHub prerequisites. Suggested fixes remain untested.

## Verification

The public CLI fixtures use real Git and a test-only unavailable engine. They check exact manifests, merge-base/head identity, dirty files, later repairs, replacements, source acquisition, closure and policy without executing fixture code on the host. Core tests simulate engine lifecycle and resource arguments; schema and PostgreSQL tests check transport and authority boundaries.

The Linux sandbox CI job separately runs `tools/compatibility/source-set-live.ts` against the pinned image. It requires an actual three-file baseline pass and broken-head failure, a clean two-pass comparison, exact manifests, deadlines, cancellation after a container is running and disposal. Current acceptance is tracked in the [execution ledger](v1-execution-plan.md#current-handoff).

The separate `tools/compatibility/typescript-live.ts` probe runs only fixed synthetic `.mts` files inside the same pinned image and hardened container. It checks whether the image can run erasable TypeScript syntax, reports its Node patch version, checks a failing assertion and rejects a non-erasable enum. The synthetic passing case contains a deliberate type error: Node strips types and does not typecheck. This probe does not enable TypeScript repository execution or establish support for project configuration, external packages or JSX.
