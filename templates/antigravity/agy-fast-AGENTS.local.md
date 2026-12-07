---
trigger: always_on
---
# Local agy-fast Overrides (Empirically Tuned)

Local complements to `rules/AGENTS.md` (which covers `run_checks` and Swarm `--cli` in `v0.3.1+`):

1. **`apply_edits` batch sizing & fresh read**: Keep batches `<=5` files (`bestEffort: true` for `>=3` files); always `read_file` exact target lines right before editing large/rapidly-changing files or right after context compaction to avoid `target_not_found` mismatches.
2. **Shared state-file concurrency guard (`/teamwork` & multi-agent)**: Never let concurrent subagents `apply_edits` or parallel `edit_file` the same shared file (`BRIEFING.md`, `progress.md`, `GATE_STATUS.md`) against stale snapshots—write per-module shards for a single owner to merge, or append via `write_file(Append: true)`.
3. **Route `run_checks` strictly to `>=2` pass/fail checks (`compact` default) & route probes to `batch_search`**: `run_checks` is ONLY for `>=2` independent build/test/lint/typecheck commands and MUST default to `outputMode: "compact"`. Use `run_command` for any single command (including single `python3`, `ssh`, `gh`, `cargo`, or `set -eu` invocations), `batch_search` (`type: "git"` / `"regex"` / `"glob"`) for read-only repo/code probes, and reserve `outputMode: "full"` strictly for exit-0 runs where compiler/lint warnings are needed.
4. **Bounded stdout for `run_command` probes**: Inline `python3 - <<'PY'`, `.venv/bin/python`, `ssh`, `set -eu`, `gh` CLI queries, `git show`/`diff`, and shell loops must aggregate inside the script, scope with `--stat`/`--json`/`--jq`, or pipe to `| head -n 60` / `| tail -n 60` to avoid `output.txt` spills.
