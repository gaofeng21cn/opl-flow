---
name: swarm-code-worker-brief
description: >-
  Use before spawning Antigravity Swarm workers (`swarm add`) or choosing between
  `/teamwork` and `/swarm` for parallel coding, refactoring, or multi-module audits
  to prevent serial edit_file storms, board/script spills, and missing agy-fast CLI syntax.
---

# Swarm Code Worker Brief Template

Antigravity does **not** mount MCP servers, `user_rules`, or `SessionStart` snapshots into Swarm workers. Without explicit CLI and board-hygiene instructions, workers fall back to slow serial `edit_file` splits and verbose `run_command` / `read_board` calls that spill to `output.txt`.

## `/teamwork` vs `/swarm` Selection Rule

- **Default to `/teamwork`** for single- or multi-module deep coding, exploration, review, and testing: subagents inherit `agy-fast` MCP and run ~43% fewer turns per 10 logical ops.
- **Use `/swarm`** only when you genuinely need isolated `worktree`/`share` long-running parallel writers, shared-board cross-worker coordination, or heterogeneous model specialization.

## Workspace & Isolation Rules

- **Concurrent writers/builders**: always pass `workspace: "share"` (or `"branch"` for full isolation) and assign disjoint file/directory ownership per worker.
- **Pure readers/verifiers**: keep default `workspace: "inherit"`.
- **Landing before kill**: merge or verify each worker's changes **before** calling `swarm kill` (killing permanently deletes a `share`/`branch` workspace).

## Mandatory Brief Block (Copy into `swarm add` `brief`)

To emit a `< 1 KB` host-agnostic CLI cheat sheet dynamically, run `node "$HOME/.gemini/config/plugins/agy-fast/scripts/install.mjs" swarm-brief`. Or include the following block verbatim alongside the worker's owned files and acceptance criteria:

```text
## Tooling & Hygiene Rules (Swarm Worker — No MCP Mounted)
- File reading: use parallel `read_file` for 1–2 unknown files `<=800` lines (whole file) or `<=200`-line pinpoint / `400–800`-line contiguous ranges for large files. Avoid blind full-file reads of `>800`-line files.
- Batch search, outlines, multi-file edits, and concurrent checks via `agy-fast --cli` in `run_command` (keeps output <=8.8 KB, zero output.txt spills). Never store `node ... --cli` in a single scalar variable (fails with exit 127 on macOS `zsh`), and place per-query modifiers (`--path`, `--file-type`) BEFORE the query they scope to:
  Set `CLI="$HOME/.gemini/config/plugins/agy-fast/dist/mcp-server.mjs"` (or invoke `node "<plugin>/dist/mcp-server.mjs" --cli ...` directly on any OS)
  - Search (modifiers precede their query; supports `--text`/`--regex`/`--symbol`/`--related`/`--glob`/`--git`):
    `node "$CLI" --cli search --path src --text "symbol" --symbol "fnName" --git "status --short"`
  - Outline (>800-line or >=3 >300-line files; optional `--skeleton`):
    `node "$CLI" --cli outline src/a.ts src/b.ts`
  - Slice small ranges, symbol bodies (`path::sym`), or outlines:
    `node "$CLI" --cli slice src/a.ts:1-60,120-160 --symbol src/a.ts::fnName --outline src/b.ts`
  - Atomic edit (+ optional `--verify`):
    - Zero-JSON inline single-file edits (`--path`/`--old`/`--new`, optional `--replace-all`/`--start-line`/`--end-line`):
      `node "$CLI" --cli edit --path src/a.ts --old 'old' --new 'new'`
    - Multi-hunk / multi-file batch (`--from-file`, `--json-b64`, or `--stdin <<'EOF'`):
      `node "$CLI" --cli edit --best-effort --verify "npm run typecheck" --stdin <<'EOF'`
      `{"edits":[{"path":"src/a.ts","hunks":[{"target":"old","replacement":"new"}]}]}`
      `EOF`
  - Concurrent checks (default compact; use `--full` only for bounded exit-0 stdout):
    `node "$CLI" --cli check --compact "cmd1" "cmd2"`
- Edit-mismatch hygiene: keep `--cli edit` batches `<=5` files with `--best-effort`, omit `startLine`/`endLine` on unique blocks, and `read_file` target ranges right before editing.
- Bounded ad-hoc script stdout: inline `python3 - <<'PY'`, `.venv/bin/python`, or `for` probes must aggregate counts in-script or pipe through `| head -n 80` / `| tail -n 60`.
- Keep <=10s shell commands synchronous (`WaitMsBeforeAsync: 5000-10000`).
- Board post budget: keep every `post_message` `<=15 lines` / `<=1.5 KB` (modified files, one-line verification summary, blockers); write long logs or diffs to scratch/artifact files and post only the file path (prevents `read_board` `output.txt` spills).
```

## Validation

- Confirm every worker brief specifies: (1) owned paths, (2) the `--cli` + board-budget block above, and (3) concrete done criteria & verification command.
