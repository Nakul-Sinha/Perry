# Deleted module exposure

The local static reviewer can flag deletion of a simple `.mjs` provider when an unchanged head module still imports one of its named exports. For example, removing `prices.mjs` while `invoice.mjs` still imports `{price}` can produce one finding for the deleted provider.

The check requires actual pinned absence at head, a regular readable provider with a known export at the merge base, and the same supported import in the unchanged consumer at both revisions. Missing source, unreadable source and unsupported export sets remain different states. A pre-existing invalid binding does not become a new deletion finding.

The finding cites the surviving head consumer's import line. It never invents head source for the deleted file. Multiple supported bindings and consumers share one provider root cause. The suggested repair is to restore the provider or update its consumers; it remains `suggested_not_run`.

## Supported scope

This check follows direct named relative `.mjs` imports under ordinary Node ESM resolution. Default, namespace, quoted, URL-suffixed and forwarded bindings do not establish this proof. Unsupported named imports in the baseline keep the result uncertain. Consumer updates, consumer deletion and uncertain baseline exports produce no invented exposure finding.

It shares the existing import-check budgets: 24 changed eligible modules, 32 unchanged head candidates, 64 cached revision/module reads, 512 KiB of parsed source, 64 KiB per module and 128 named bindings. Missing inventory and exhausted bounds remain visible limitations. Other stacks, aliases, custom loaders, dynamic imports and deleted behavior without a supported surviving importer remain open investigation work.

A positive finding is static evidence that loading the cited consumer in the supported profile fails module linking. It does not establish production deployment reachability or execute the repository. Coverage stays partial or unassessed, and local mode has no positive GitHub merge authorization.

## Reproduce

After the [local setup](../README.md#local-setup), run:

```sh
pnpm build:review
node --test --test-concurrency=1 apps/runner/test/module-imports.test.ts apps/runner/test/module-imports-audit.test.ts apps/runner/test/deleted-provider-cli.test.ts
```

The 29 focused controls include actual Node baseline failures and six public CLI scenarios using real temporary Git history. They cover deletion, updated or removed consumers, pre-existing broken bindings, ambiguous exports and bounded source. Later repairs, dirty files, branch switches and replacement objects cannot change the pinned result. These checks use no model or external account.
