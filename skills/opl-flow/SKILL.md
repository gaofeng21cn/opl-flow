---
name: opl-flow
description: "Diagnose or tune OPL Flow profiles, model and Skill baselines. Manage Flow packages, Ledger and Fleet. Use for explicit OPL Flow requests."
---

# OPL Flow

OPL Flow is an optional workflow-profile Package. Flow owns its reusable
Profile, capability intent, Ledger routes, and generic Fleet engine. Framework
owns installation and effective projections; App owns product UI and user
choices; a private OPL Instance owns personal Ledger and Fleet state.

Use the current task unless the request needs a handoff. The background router
(`opl-flow up`) serves Codex, AntiGravity and OPL DSH. Fleet can change
the execution node or Worker. Ledger retains the objective, dependencies,
owner, checkpoints and terminal result. Preserve the write set and avoid
starting a second executor.

Choose one product action and load only its named references.

| Action | Use when | Load |
| --- | --- | --- |
| `doctor` | Inspect the effective Codex or AntiGravity baseline, Profile, Package, model, capabilities, Ledger, or Fleet. | `references/codex-baseline.md` (and `references/antigravity-baseline.md` for AntiGravity), then `references/terminal-readback.md` |
| `setup` | Establish or repair the owner-supported Codex or AntiGravity baseline on this machine. | `references/setup-update.md`, `references/package-lifecycle.md` (and `references/antigravity-baseline.md` for AntiGravity) |
| `tune` | Tune the local workflow from observed model or Skill behavior. | `references/codex-baseline.md` (or `references/antigravity-baseline.md`). Add `references/app-integration.md` for model, context or App changes. |
| `update` | Update Flow and configured Codex/AntiGravity components through their owners and verify effective discovery. | `references/setup-update.md`, `references/package-lifecycle.md` (and `references/antigravity-baseline.md` for AntiGravity) |
| `release-package` | Prepare, publish, or locally activate one first-party OPL Package. | `references/package-release.md` |
| `start` | Bind the owner's Ledger Dashboard, Bead, Linear projection, and Supervisor. | `references/ledger-start.md` |
| `supervise` | Run one bounded episode of an existing Ledger Supervisor. | `references/ledger-supervisor.md`, then `references/terminal-readback.md` |
| `fleet` | Inspect, admit, select, lease, synchronize, dispatch, or recover Fleet work. | `references/fleet/guide.md` |

Keep package operation, experience baseline, and specialized capability status
separate. Installation deploys capabilities only; it never starts a Ledger.
Read completion from the actual owner surface and load
`references/terminal-readback.md` after every mutation.

Use `$software-development` for software artifacts and
`$manage-codex-tasks` for native Codex task coordination, recovery,
integration, or owner migration. Never archive a Codex task without fresh user
approval.

For delegated work, use the [worker exchange](../manage-codex-tasks/SKILL.md#worker-exchange)
and return the result to the current owner. Ordinary local work needs no handoff.
