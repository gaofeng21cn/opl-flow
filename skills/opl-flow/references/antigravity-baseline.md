# AntiGravity Experience Baseline

Use this reference for `doctor`, `setup`, `tune`, and `update` when the request
targets Google AntiGravity (`~/.gemini/`).

## Design Principles

AntiGravity imposes concrete runtime budgets and isolation boundaries:

1. **Rule budgets**: Always-on rules are capped at `24 KB` per file and share a
   `20,000`-token aggregate budget. Keep `~/.gemini/GEMINI.md` lean and limited
   to cross-project durable hygiene; keep repo facts in each repository's
   `AGENTS.md` and repeated multi-step runbooks in progressive-disclosure Skills.
2. **Minimal resident plugins and eager MCPs**: Every `eager: true` MCP tool is
   injected into every session's system prompt and competes in tool routing.
   Keep global resident plugins minimal (`agy-fast` for batched search/outline/edit/checks
   and `SessionStart` snapshots, plus `modern-web-guidance-plugin` for web work).
   Do not double-load a standalone `modern-web-guidance` skill or symlink under
   `~/.gemini/config/skills/` when the official plugin is enabled (cross-harness
   shared copies under `~/.agents/skills/` for Codex/DSH are separate and must
   not be flagged for removal by AntiGravity).
3. **Prompt Cache and multimodal hygiene**:
   - Avoid unnecessary Plan Mode toggling inside implementation loops (changing
     the system prefix is a primary Prompt Cache miss driver).
   - Keep visual inspections strictly out of `>=150k`-token main sessions (zero direct `read_file` on images) by delegating to short-lived `research` subagents; after diagnosing a user-pasted troubleshooting screenshot, output a <=5-line text handoff and prompt for a fresh pure-text session (or `/compact`) before multi-file coding.
   - Recommend `/compact` or a fresh session at major milestones (and offload pure non-UI execution slices to Codex) to keep the main session `<200k` tokens and prevent repeated auto-compactions.
4. **Unified session archival & baseline backflow**:
   - Never delete historical sessions blindly or spin up ad-hoc per-client backup tarballs; route archival, deep verification, staging restore, and cold pruning through a unified restorable multi-client session archive (such as `agent-session-vault` backed by deduplicated `restic` snapshots and periodic deterministic scheduling).
   - After approved weekly optimizations pass verification, synchronize sanitized, machine-agnostic rule, guard, and documentation improvements back to `opl-flow` and stamp `~/.gemini/config/agy-workflow-baseline.json` so all machines benefit on the next `apply`.
5. **Swarm worker isolation**: AntiGravity does not mount MCP servers,
   `user_rules`, or `SessionStart` snapshots into Swarm workers. Coordinator
   briefs for coding/audit workers must include owned paths, explicit
   `agy-fast --cli` syntax (`--text`/`--regex`/`--symbol`/`--related`/`--glob`/`--git`,
   `outline`, `slice`, `edit --path/--old/--new` / `--json-b64` / `--best-effort --stdin`,
   `check --compact`, or generated via `install.mjs swarm-brief`), and acceptance commands.
6. **Proactive role-based Codex Supervisor delegation & stall-pullback discipline**:
   AntiGravity may proactively delegate well-bounded pure non-UI code
   implementation, test/fix loops, local/remote terminal operations, and
   deployments to `codex-supervisor` without waiting for explicit user opt-in.
   Strictly keep user interaction, intent clarification, solution planning/architecture
   tradeoffs, docs/PRD/README/reports, interaction logic, **UI visual design and
   frontend UI code implementation/polish**, and final user-facing reporting in
   AntiGravity. Pass multi-line or Chinese prompts via `--prompt-file`, rely on
   reactive `wait` (`--timeout 0` unlimited wait) + `[Codex Supervisor]` hook reminders instead of polling
   `status` in a loop, and if progress slows markedly or stalls, send one
   concise `steer` if recoverable or `interrupt` and pull the work back into
   AntiGravity rather than waiting passively.

## Authoritative Baseline Assets

The machine-readable AntiGravity baseline lives in `templates/antigravity/`:

- `templates/antigravity/baseline-manifest.json` — declarative plugin (core
  `agy-fast` plus optional `codex-supervisor` and `modern-web-guidance-plugin`),
  skill, rule, budget, duplicate-avoidance, and optional weekly-audit
  specification.
- `templates/antigravity/GEMINI.md` — reusable global AntiGravity rules block.
- `templates/antigravity/agy-pretool-guard.mjs` — optional deterministic `PreToolUse`
  guard installed with `--with-pretool-guard` to block non-interactive hangs and
  enforce `compact` mode on pass/fail build/test/typecheck `run_checks` calls.
- `templates/antigravity/skills/swarm-code-worker-brief/SKILL.md` — bundled progressive-disclosure
  Skill materialized into `~/.gemini/config/skills/swarm-code-worker-brief/SKILL.md`.
- `templates/antigravity/skills/opl-flow-dual-carrier/SKILL.md` — bundled progressive-disclosure
  Skill materialized into `~/.gemini/config/skills/opl-flow-dual-carrier/SKILL.md` for
  unified Codex + AntiGravity + OPL DSH Ledger coordination (`--bridge auto`,
  `opl-flow sessions`, `--executor`, `--session`), `local-antigravity` / `local-dsh`
  worker dispatch, and dual-writer conflict prevention.

Personal credentials, private repository maps, private GitHub owner rules, and
machine-specific overlays remain user-owned and outside Flow's public templates.

## Direct Commands

Inspect the effective AntiGravity environment (plugins, rules, budgets, skills,
duplicate checks, and recent local telemetry):

```bash
python3 scripts/opl_workflow.py antigravity doctor --json
```

Preview planned changes without writing any file:

```bash
python3 scripts/opl_workflow.py antigravity apply --dry-run --json
```

Apply the safe AntiGravity template baseline (backs up modified files under
`~/.gemini/.opl-flow-backups/<timestamp>/`, updates only managed marker blocks,
preserves all user content outside markers, and refuses to duplicate overlapping
unmarked headings):

```bash
python3 scripts/opl_workflow.py antigravity apply --json
```

Apply installs missing `agy-fast` (bundled baseline `0.4.1`, including single-file multi-hunk edit routing, ObjC/Lua/Makefile outliners, auto-lazy ACP isolation, outline cache, failure-first `run_checks` overflow, subagent `SessionStart` isolation, `.gitignore`-aware snapshots, `dist/benchmark.mjs`, and `dist/updater.mjs`) and `codex-supervisor` from the Package, and upgrades older installed bundled plugins in-place while preserving `mcp_config.json`, `rules/AGENTS.local.md`, and `update-state.json` (never downgrading newer versions). `antigravity doctor` reports version drift against the bundled baseline.
To allow upstream downloads for plugins whose bundled payload is unavailable:

```bash
python3 scripts/opl_workflow.py antigravity apply --install-plugins --json
```

Optionally install the read-only weekly environment audit automation (strictly
opt-in, never auto-enabled in `config.json`; user enables it manually in
AntiGravity Automations):

```bash
python3 scripts/opl_workflow.py antigravity apply --with-weekly-audit --tz Asia/Shanghai --json
```

## Safety Boundaries

- Never overwrite an existing unmarked `GEMINI.md` with
  overlapping sections; when `sync_status` is `merge_required`, review and merge
  semantically while preserving every user preference.
- Never auto-enable scheduled automations in `~/.gemini/config/config.json` or
  grant wildcard tool permissions (`command(*)`, `read_file(*)`, `write_file(*)`).
- Never uninstall or disable user plugins automatically; report unused or
  duplicate entries and let the user decide.
