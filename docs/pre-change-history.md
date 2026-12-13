# Bounded pre-change history

Perry can inspect a small source-history window anchored to the pinned merge base. That window describes code already present before the proposed change. A later fix stored in the same local repository cannot become review context through this history API.

The source reader owns the anchor. Callers select safe source paths, not revisions or branch names. It examines at most eight first-parent transitions, four selected paths and two historical changes. Each side is a regular UTF-8 blob of at most 8 KiB, with a 32 KiB aggregate source limit and a three-second operation deadline. Caller cancellation also stops Git work.

History acquisition reads no commit messages, authors, notes, review comments or labels. It uses the same pinned-object protections as other source reads: no replacement objects, lazy fetching, external diffs, text conversion or working-tree source. Following renames within that history window, other merge parents, deeper ancestry and unavailable objects remain explicit limits.

## Review evidence

Historical excerpts stay separate from the current numbered source files. They carry actual commit IDs, paths and whole-line ranges and are labeled as historical. They can help investigate an earlier behavior or refute a proposed regression.

A finding still needs its current changed-head cause and merge-base evidence, including an attested old path for a [verified changed rename](renamed-source-review.md), or the existing verified-added-file absence proof. Historical text cannot satisfy those witnesses, create absence proof or change approved policy. It grants no execution, publishing, model or billing authority.

The model payload keeps at most 8 KiB of serialized history within the existing request budget. Optional history is dropped first when it would overflow, with a visible limitation. Historical secrets and unsafe paths are withheld before model payloads or rendered answers.

## Questions and limits

Historical questions can cite the fetched historical source with its own commit and line range. Current-state questions continue to prefer current head source. A source change can establish earlier behavior; it cannot establish an author's motivation.

Missing and unavailable historical files are distinct. Partial history does not imply a complete search of repository history, and finding history never upgrades review coverage, rating or merge readiness. No extra model connection is selected and no fallback billing route is introduced.

The bounded traversal follows Git's [first-parent revision rules](https://git-scm.com/docs/git-rev-list). Acquisition retains the [global pinned-object options](https://git-scm.com/docs/git) and explicit [diff-tree restrictions](https://git-scm.com/docs/git-diff-tree).
