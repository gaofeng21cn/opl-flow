---
name: manage-codex-tasks
description: "Coordinate Codex tasks, integrate worktrees, recover interrupted work or transfer ownership. Skip ordinary single-task execution and history lookup."
---

# Manage Codex Tasks

Manage the native Codex task control plane without creating duplicate writers
or treating task state as product completion. Use exactly one mode.

## Choose One Mode

| Mode | Use when | Load |
| --- | --- | --- |
| `coordinate` | Assign owners and write sets across multiple tasks, repositories, worktrees, agents, or machines. | `references/coordinate.md` |
| `integrate` | Absorb prepared work against fresh canonical state and close owned temporary surfaces. | `references/coordinate.md` |
| `recover` | A Codex task is missing, interrupted, hidden, or unreadable after a restart or failure. | `references/recover.md` |
| `migrate-owner` | Move a durable task owner to a native, user-visible Codex App task on another machine. | `references/migrate-owner.md` |
| `archive-readiness` | Determine whether completed tasks have canonical absorption, empty remaining work, and no lifecycle obligation. | `references/coordinate.md` |

Native task tools are the task/thread authority. Git owns source currentness and
recoverable checkpoints; product/runtime owners own their terminal state. A
title, spinner, callback, test, branch, or task receipt does not prove any of
those other surfaces.

Keep the current task and Ledger owner when switching Workers, worktrees
or machines. Use `$opl-flow fleet` for node admission, workspace continuity
or protected capacity. Resume an existing task when possible. Never archive a
task without fresh user approval.

## Worker exchange

For a delegated or resumed slice, use the shared handoff and result contracts
in `contracts/worker-handoff.schema.json` and `contracts/worker-result.schema.json`
at the Package root. Validate them with `scripts/opl_workflow.py worker handoff`
or `worker result`. Pass the handoff to the native executor; managed Fleet
acquire/execute accepts `--handoff-json @file` and binds the same attempt.
Return evidence to the current Ledger owner for acceptance. Capacity receipts,
Worker completion, and worktree custody cannot change the objective's owner or
terminal status by themselves. Simple current-session work needs no extra file.
