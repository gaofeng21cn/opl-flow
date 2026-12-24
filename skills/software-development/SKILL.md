---
name: software-development
description: "Implement, review or deliver software, architecture and developer docs. Use for CI, PRs, deployments or requested Grok Build work. Skip routine edits."
---

# Software Development

Route non-trivial software work to one focused guide. Keep ordinary reasoning,
small edits, and repository-local decisions model-native. Repository
instructions, contracts, source, callers, tests, and runtime readback remain
authoritative.

Keep the current owner and objective across retries and machine changes.
Use Fleet only for node admission, protected capacity or workspace continuity.

## Choose One Mode

Load only the reference named by the selected mode and any explicitly required
sub-guide.

| Mode | Use when | Load |
| --- | --- | --- |
| `delivery` | Implement, refactor, validate, or deliver a software change. | `references/delivery/guide.md` |
| `grok-build` | The user explicitly requests Grok Build implementation or recovery of an existing Grok session. | `references/grok-build/guide.md` |
| `review` | Review a PR, branch, commit range, or worktree without editing by default. | `references/review.md` |
| `architecture` | Map, improve, simplify, or pressure-test a codebase or design. | `references/architecture/guide.md` |
| `systems` | Distributed-data correctness or production failure semantics materially affect the change. | One file under `references/systems/` |
| `docs` | Govern developer documentation, decision records, sites, prose, or a bilingual pair. | `references/docs/governance.md`, then one focused docs reference |
| `github` | Patrol GitHub state or land an official pull-request stack. | One guide under `references/github/` |
| `prototype` | Build a disposable logic or UI experiment to answer a concrete question. | `references/prototype/guide.md` |
| `browser-evidence` | Record and verify a real browser interaction artifact. | `references/browser-evidence/guide.md` |

Within `delivery`, load `legacy-change.md`, `pre-push.md`,
`production-change.md`, or `evidence-bound-closeout.md` (`scripts/fresh_artifact_closeout.py`) only when that exact boundary is present. Within
`architecture`, load only the requested map, improvement, simplification,
grilling, `external-learning-landing.md`, or named lens reference.

For an OPL Agent App or generated Agent, use the Framework-owned
[Agent App standard](https://github.com/gaofeng21cn/one-person-lab/blob/main/docs/policies/agent-native-app-policy.md)
and [development guide](https://github.com/gaofeng21cn/one-person-lab/blob/main/docs/mcp-apps/development.md)
in the selected delivery or architecture mode. The delivery guide's
[OPL Agent Apps section](references/delivery/guide.md#opl-agent-apps) connects those sources to the existing Blueprint and
evaluation path; Flow does not define another app format.

## Boundaries

- Use `$manage-codex-tasks` when the work requires multiple Codex tasks,
  worktree integration, task recovery, or execution-owner transfer.
- Use `$opl-flow` for OPL Flow Profile, Package, Ledger, or Fleet operations.
- Use platform or domain Skills for their actual implementation domain; this
  router owns the development path, not every technology manual.
- Follow the existing design. For interface critique or polish, use
  `impeccable` when helpful. Verify the affected interactions in the target UI.
- A release, deployment, migration, public write, or destructive mutation loads
  `references/delivery/production-change.md` before the first real mutation.
- Do not load neighboring guides pre-emptively or turn this router into a
  planner/executor role system.

## Finish

Verify in proportion to the changed behavior and report the real requested
terminal surface. A plan, test pass, local commit, task branch, or queued action
is evidence only for its own layer.

For delegated work, use the [worker exchange](../manage-codex-tasks/SKILL.md#worker-exchange)
and return the result to the current owner. Ordinary local work needs no handoff.
