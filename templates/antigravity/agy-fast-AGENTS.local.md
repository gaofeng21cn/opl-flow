---
trigger: always_on
---
# Local agy-fast Overrides (Empirically Tuned)

Local complements to `rules/AGENTS.md` (which covers `run_checks` and Swarm `--cli` in `v0.3.1+`):

1. **`apply_edits` batch sizing & fresh read**: Keep batches `<=5` files (`bestEffort: true` for `>=3` files); always `read_file` exact target lines right before editing large/rapidly-changing files or right after context compaction to avoid `target_not_found` mismatches.
2. **Shared state-file concurrency guard (`/teamwork` & multi-agent)**: Never let concurrent subagents `apply_edits` or parallel `edit_file` the same shared file (`BRIEFING.md`, `progress.md`, `GATE_STATUS.md`) against stale snapshots—write per-module shards for a single owner to merge, or append via `write_file(Append: true)`.
3. **Route read-only `git`/`rg` probes to `batch_search`, not `run_checks(full)`**: Never pack multi-repo `git status`/`diff`/`log` or `rg`/`find` probes into `run_checks(outputMode: "full")` (causes 8.8 KB truncation); use `batch_search` (`type: "git"` / `"regex"` / `"glob"` with per-query `path`) instead, and reserve `run_checks` (`compact` default) for build/test/lint/validate commands.
4. **Bounded stdout for `run_command` probes**: Inline `python3 - <<'PY'`, `.venv/bin/python`, `gh` CLI queries, `git show`/`diff`, and shell loops must aggregate in-script, scope with `--stat`/`--json`/`--jq`, or pipe to `| head -n 80` / `| tail -n 60` to prevent `output.txt` spills.
