# Inspect sandbox recovery state

This read-only command helps an operator inspect a private sandbox journal and the local rootless Podman namespace. It does not change containers or journal entries, clear incidents, rearm a broker, or authorize future sandbox work. The journal is not yet connected to production sandbox execution.

Stop and drain all Perry control and paired-runner processes before inspecting. Use the same non-root Linux account, trusted PATH, Podman configuration and namespace that ran the checks. The journal directory must already exist, belong to that account and have no group or other permissions. Its path is trusted operator input and must not come from a repository or PR. With Node 24, run from the Perry checkout:

```sh
node apps/runner/src/sandbox-inspect.ts /absolute/path/to/private-journal
```

On success, the JSON reports the number of unresolved journal entries, unrecognized names and matching `perry-check-` containers. Recognition is based only on the entry name and file type: the command does not check marker contents, ownership, link count or authenticity, and does not validate an entry for removal. Every entry is unresolved regardless of its name. It does not print names, source, output or paths. An `unavailable` result and nonzero exit mean that the journal or engine could not be completely inspected within the bounds. Unsupported hosts, an unavailable rootless cgroup v2 engine, malformed container names, excessive output and more than 100 journal entries are unavailable.

Counts are a point-in-time observation, not proof of cleanup or a release decision. Journal entries can represent checks that never created a container, and a missing entry cannot prove disposal after a storage failure. The command is not locked against other same-user processes, alternate Podman namespaces or old Perry versions. The before and after scans cannot detect every concurrent replacement, including one unrecognized entry replaced by another. A host restart, failed sync or uncertain removal still requires stopped-host reconciliation by an operator. Do not delete entries merely because this command reports no matching containers. Durable fencing and recovery remain open in [issue #91](https://github.com/Nakul-Sinha/Perry/issues/91).
