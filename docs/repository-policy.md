# Approved repository policy

Perry reads `.perry.yml` from the pinned base commit. A pull request can propose a policy change, but its head version cannot change the current review's context, deadlines or permissions. The report identifies the approved policy revision and proposed changes.

Start with a small policy:

```yaml
version: 1
review:
  planning_paths:
    - docs/plans/**/*.md
    - docs/adr/**/*.md
    - project idea.md
  max_minutes: 2
```

Commit the policy to the trusted base branch before requesting a review. Planning documents matching these paths are read from that base, including for repository questions. Source code remains tied to the selected head and merge base. A planning document describes intent; it cannot suppress a finding or authorize a tool.

## Paths and limits

Planning paths are repository-relative Markdown paths or bounded glob patterns. Perry rejects traversal, absolute paths, hidden or sensitive locations, ambiguous pattern syntax and non-Markdown paths. Existing source-size, sensitive-content, file-count and context-byte limits still apply. Matching a planning path does not guarantee that every document fits the context budget.

The policy is one strict YAML 1.2 document, version 1, at most 16 KiB. Duplicate or unknown fields, aliases, anchors and excessive nesting are rejected. Diagnostics do not print the rejected configuration. An unreadable or invalid approved policy is a material coverage gap.

`max_minutes` is an integer from 1 to 20 within the host's limit. It can shorten an operation's deadline. Provider, native CLI and runtime checks also retain their own shorter limits. Cancellation stops active work and permits owned-container cleanup; a canceled review remains provisional HOLD at 0/10.

Without a policy, Perry retains its existing planning-file selection and host limits. A newly added policy in the PR is proposed configuration until it becomes approved base content.

## Capability requests

The schema recognizes review and execution profile names, check and experiment selectors, sync preferences and a network-policy request. These fields request installed capabilities. They never become shell commands or grant tools, network access, provider selection or billing authority.

The broader TypeScript web execution profile, dependency preparation, API/browser experiments and repository-specific synchronization are still being built. Requests for unavailable capabilities produce visible material gaps rather than being silently treated as successful checks. Operators can continue selecting the existing isolated Node test through trusted host options.

There is no automatic review on commit or policy edit. Use `@Perry review` for a new source assessment. Same-commit GitHub readiness updates remain separate from source inference.
