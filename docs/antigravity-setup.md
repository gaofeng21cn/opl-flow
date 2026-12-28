# AntiGravity Baseline Setup

OPL Flow can inspect and directly configure a machine's Google AntiGravity
environment (`~/.gemini/`) using the reusable templates in
`templates/antigravity/` and the `opl_workflow.py antigravity` CLI.

## What Gets Configured

| Layer | Target | Policy |
| --- | --- | --- |
| Global hygiene rules | `~/.gemini/GEMINI.md` | Managed marker block (`OPL_FLOW_AGY_BASELINE`), covering progress/cache hygiene, screenshot-to-coding handoff (`>=150k` strict zero direct image reads), `~200k` milestone compaction, `mergeStateStatus: CLEAN` PR flow, proactive role-based Codex Supervisor delegation (keeping UI frontend, docs, planning, and user interaction strictly in AntiGravity), and stall pullback; backs up and preserves all user rules outside markers; never overwrites overlapping unmarked sections. |
| Optional PreToolUse guard | `~/.gemini/config/scripts/agy-pretool-guard.mjs` + `config/hooks.json` | Enabled with `--with-pretool-guard`; fast fail-open (<15ms) deterministic guard blocking interactive terminal traps (`brew update`, `--cask` without `HOMEBREW_ASK=0`, `gh pr merge --admin`, interactive `sudo`) and auto-rewriting `run_checks` `outputMode: "full"` to `"compact"` for standard build/test/lint/typecheck commands (including `set -eu` / `export` prefixes). |
| Progressive-disclosure Skills | `~/.gemini/config/skills/{swarm-code-worker-brief,third-party-audit-triage,project-vision-and-gap-review,opl-flow-dual-carrier}/SKILL.md` + optional `impeccable` symlink | Materializes bundled workflow & dual-carrier Skills and links `~/.agents/skills/impeccable` when present; flags duplicate `modern-web-guidance` only inside `~/.gemini/config/skills/` if the official plugin is enabled (never flagging or removing cross-harness shared skills in `~/.agents/skills/`). |
| Core & optional plugins (opt-in install) | `agy-fast` (required, bundled baseline `0.4.1`) + optional `codex-supervisor` & `modern-web-guidance-plugin` | Bundled `agy-fast` (`0.4.1`, including single-file multi-hunk edit routing, ObjC/Lua/Makefile outliners, auto-lazy ACP isolation, outline cache, failure-first `run_checks` overflow, subagent `SessionStart` isolation, `.gitignore`-aware snapshots, optional `--rules-profile compact` / `--bin-shim`, `dist/benchmark.mjs`, `dist/updater.mjs`, `swarm-brief`, and inline `--cli edit` `--path/--old/--new` & `--json-b64`) and `codex-supervisor` are installed offline from `assets/antigravity-plugins/`; `doctor` reports outdated bundled plugins and `apply` upgrades older installations in-place while preserving `mcp_config.json`, `rules/AGENTS.local.md`, and `update-state.json` (never downgrading newer versions). Upstream `--install-plugins` is only needed as a fallback when a bundled payload is absent. |
| Weekly audit & optimization anchor (opt-in) | `~/.gemini/config/sidecars/weekly-agy-env-audit/sidecar.json` + `~/.gemini/config/agy-workflow-baseline.json` | Created only with `--with-weekly-audit`; read-only by default, or autonomous local apply + sanitized `opl-flow` PR sync when `--auto-optimize` is also passed. Anchors telemetry via `--since-last-optimization` (falling back to `--days 7`) and delegates historical session archiving/pruning to a unified restorable archive (e.g., `agent-session-vault`). Equivalent Codex weekly workflow audit is available via `opl_workflow.py codex doctor|apply|stamp-baseline`. |

## Commands

```bash
# 1. Inspect current AntiGravity baseline, rule budgets (<24KB), and 7-day telemetry
python3 scripts/opl_workflow.py antigravity doctor --json

# 2. Preview safe template updates without writing files
python3 scripts/opl_workflow.py antigravity apply --dry-run --json

# 3. Apply templates, overrides, PreToolUse guard, and bundled Skills (with automatic backup)
python3 scripts/opl_workflow.py antigravity apply --with-pretool-guard --json

# 4. Full new-machine setup including agy-fast plugin install, PreToolUse guard, and opt-in weekly audit
#    Add --auto-optimize to both commands when autonomous weekly self-optimization + opl-flow PR sync is desired
python3 scripts/opl_workflow.py antigravity apply --install-plugins --with-pretool-guard --with-weekly-audit --tz Asia/Shanghai --json
python3 scripts/opl_workflow.py codex apply --with-weekly-audit --tz Asia/Shanghai --json
```

Start a new AntiGravity session after applying changes so updated global rules
and skills are discovered cleanly. If `--with-weekly-audit` was requested,
enable the `AntiGravity Weekly Environment Audit` and/or `Codex Weekly Workflow Optimization` automations manually from the
Automations dashboard (`sidecar://dashboard`).

## Unified Multi-Carrier Event Routing (`auto`: Codex + AntiGravity + OPL DSH)

Once local carriers are installed (`opl-flow status --json` reports `codex.available`, `antigravity.available`, and/or `dsh.available`), OPL Flow runs **one unified zero-token background Router** (`--bridge auto` by default) that discovers active local chats and dynamically routes Codex, AntiGravity, and OPL DSH work against the same Beads/Dolt Ledger:

```bash
# Start one unified background router (defaults to --bridge auto)
opl-flow up

# Discover active local sessions across Codex, AntiGravity, and OPL DSH (agy + Gemini, etc.)
opl-flow sessions

# Override to a single explicit bridge only when needed
opl-flow up --bridge antigravity
opl-flow up --bridge codex

# Submit a task targeting AntiGravity or OPL DSH (optionally bound to an active session)
opl-flow send "Implement UI polish" --executor antigravity --write-set decision-dashboard/app.js
opl-flow send "Run DSH dual-model review" --executor dsh --session dsh:<session-id>

# Dispatch bounded worker slices directly across adapters
python3 scripts/opl_fleet.py dispatch run --adapter local-antigravity \
  --owner-task <objective-id> --handoff-json @handoff.json --use-antigravity-bridge
python3 scripts/opl_fleet.py dispatch run --adapter local-dsh \
  --owner-task <objective-id> --handoff-json @handoff.json --use-dsh-bridge
```

Unbound interactive chats detected by `opl-flow sessions` are surfaced for visibility and automatic workspace collision protection (`worktree_required_active_local_session`), without auto-creating Beads or consuming LLM tokens.

See [antigravity-baseline.md](../skills/opl-flow/references/antigravity-baseline.md)
for the full operational specification and safety boundaries.
