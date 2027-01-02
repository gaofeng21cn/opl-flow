---
name: opl-flow-dual-carrier
description: >-
  Coordinate tasks across Codex, Google AntiGravity, and OPL DSH using one
  unified OPL Flow Beads/Dolt Ledger and zero-token auto router: inspect inbox
  and active local sessions, submit or bind tasks targeting codex, antigravity,
  or dsh, claim active slices to prevent dual-writer conflicts, and emit
  worker_callback receipts upon completion or checkpoint.
---

# OPL Flow Multi-Carrier Coordination (Codex + AntiGravity + OPL DSH)

OPL Flow runs **one unified zero-token background Router** (`opl-flow up`, defaulting to `--bridge auto`) over **one Beads/Dolt Ledger** across Codex, AntiGravity, and OPL DSH (such as `agy + Gemini` harness combinations). Keep one writer per attempt so carriers never modify the same write set concurrently.

## 1. Inspect Shared Queue, Active Sessions & Router Status

```bash
opl-flow ps
opl-flow sessions
opl-flow status --json
```

`opl-flow sessions` (and `opl-flow ps` / Decision Dashboard's `活跃对话` tab) discovers active local sessions across Codex, AntiGravity, and OPL DSH from local metadata without reading chat contents or consuming LLM tokens. Unbound free chats automatically enable workspace collision protection (`worktree_required_active_local_session`) without interrupting chats or auto-creating Beads.

## 2. Unified Background Router (`--bridge auto`)

```bash
# Recommended: single unified background router dynamically selecting Codex or AntiGravity per objective/event
opl-flow up

# Pin a single explicit control bridge only when overriding auto routing
opl-flow up --bridge antigravity
opl-flow up --bridge codex
```

Idle ticks invoke zero LLM turns regardless of bridge configuration.

## 3. Submit Tasks or Bind Active Sessions

```bash
# Route a slice to AntiGravity (`local-antigravity`)
opl-flow send "Implement UI polish and verify build" --executor antigravity --write-set decision-dashboard/app.js

# Route a slice to OPL DSH (`local-dsh`), optionally binding an active DSH session
opl-flow send "Cross-check component layout" --executor dsh --session dsh:<session-id>

# Route a slice to Codex (`local-codex`)
opl-flow send "Refactor ledger sync tests" --executor codex --write-set scripts/opl_ledger.py,tests/test_opl_ledger.py
```

## 4. Prevent Dual-Writer Collisions When Working Interactively

When picking up a registered Bead manually inside an interactive AntiGravity or DSH conversation:

1. **Claim an async launch envelope** inside the OPL Flow repository before editing so the Router and sibling carriers see the active owner and `write_set` lock:

```bash
python3 scripts/opl_fleet.py dispatch run \
  --adapter local-antigravity --mode envelope \
  --owner-task <bead-id> \
  --owner-thread "antigravity:${ANTIGRAVITY_CONVERSATION_ID}" \
  --handoff-json @handoff.json
```

2. **Work only within `handoff.write_set`** (or an isolated `git worktree` when another slice or active local chat overlaps).
3. **Return `opl_worker_result.v1` and emit `worker_callback`** when finished, checkpointed, or blocked:

```bash
python3 scripts/opl_fleet.py dispatch complete \
  --attempt-id <attempt-id> \
  --handoff-json @handoff.json \
  --result-json @result.json \
  --callback-state-dir ~/.local/state/opl-flow/events/<instance-hash>
```

For headless DSH worker slices, Fleet invokes `scripts/opl_dsh_bridge.py` (`--adapter local-dsh --use-dsh-bridge --dsh-combination <id>`). The Ledger owner always verifies canonical readback before accepting or closing a Bead.

## 5. Carrier Division of Labor & Stall Pullback

- **Host-adaptive & efficiency-based delegation**: AntiGravity proactively delegates well-bounded tasks based on live host capabilities reported by `opl-flow antigravity doctor --json`:
  - **Gemini App + Fleet Bridge ready (`effective_backend_executor: "gemini-supervisor"`)**: Both AntiGravity and `Gemini.app` run frontier Gemini models, so split by **tool & workflow efficiency** rather than model capability. Proactively dispatch well-bounded backend/protocol/CLI/scripts/refactoring, **frontend UI pages & styling**, **long-form docs/reports/READMEs**, test/fix loops, and batch builds to local `Gemini.app` **Task mode** (default **`Carbon`**, user-switchable to `Neon` via `gemini-ctl.mjs config --default-model neon` or `--model neon`) via `OPL Fleet Bridge`'s zero-focus-steal AX dispatcher and zero-popup `opl-host-exec` / `OPL Remote Compute` full-disk access. Keep user alignment & planning tradeoffs, rapid research, **computer/GUI & browser automation**, **interactive debugging / tight feedback loops**, trivial few-line edits, and final real verification (`git diff`, tests, visual/browser checks) in AntiGravity. Keep `codex-supervisor` for explicit user invocation or fallback when Gemini App is busy/unavailable.
  - **Codex-only hosts (`effective_backend_executor: "codex-supervisor"`)**: When `Gemini.app` is absent or unavailable, preserve the original non-UI-only GPT/Codex split: proactively delegate pure non-UI backend/CLI/refactoring/tests to `codex-supervisor`, and strictly keep human-facing docs (PRD/design docs/README/reports/Artifacts), interaction logic, and **UI visual design or frontend UI implementation/polish** in AntiGravity.
  - **Neither available**: Fall back to local execution, `/teamwork`, or remote Fleet compute. Keep trivial few-line edits in AntiGravity directly.
- **Actively supervise with low polling and unlimited/long waits**: Pass multi-line or Chinese prompts via `--prompt-file` to avoid shell escaping errors, include Progress First + strict file-scope + acceptance commands at the top of every brief, and rely on reactive `wait` (`--timeout 0` unlimited by default, or `>=3600`s if bounded) + hook reminders instead of polling `status` in a loop. When progress stalls or fails, inspect `status`/`history` once and send one concise `steer`/`send` if recoverable; if still stuck, blocked on judgment/interaction, or faster to finish directly, `interrupt` immediately and pull the work back into AntiGravity.
