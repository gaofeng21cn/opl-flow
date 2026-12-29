# OPL Flow Architecture Vision & Cross-Repo Boundaries

Owner: `opl-flow`  
State: `active`

This document defines the canonical north star, two-layer packaging boundary,
multi-carrier parity model, single-UI ownership, and cross-repository boundaries
for OPL Flow. Executable behavior remains governed by `contracts/`, source,
tests, and fresh readback; planned convergence items are explicitly separated
from currently implemented behavior.

## 1. One-Sentence Positioning

**OPL Flow is a human-sovereign personal objective ledger and cross-carrier
session coordinator, paired in-repo with a zero-reverse-dependency self-hosted
capability runner pool (`OPL Fleet`)**: delivered as a single repository with
two user-facing layers (a lightweight zero-daemon baseline plus an opt-in
persistent control plane), centered on a private Beads/Dolt ledger,
Obsidian + Linear projections, zero-token local multi-session coordination and
worktree collision protection across Codex and AntiGravity, a single canonical
`decision-dashboard` MCP App, and a clean standalone `opl-fleet` CLI contract
usable by external callers (such as `Remote Compute` MCP) without coupling to
Flow's business modules.

## 2. Single-Repository Packaging & Internal Module Boundaries

| Layer / Sub-Plane | Purpose | Runtime Prerequisite | Core Contents |
| :--- | :--- | :--- | :--- |
| **Layer 1 · Lightweight Baseline** | Portable personal instructions, engineering methods, and capability intent usable on any machine | Zero background daemon and zero private instance repository required | `profile/manifest.json` -> `templates/AGENTS.md` / `TASTE.md`; 3 router Skills (`opl-flow`, `software-development`, `manage-codex-tasks`); `contracts/workflow-policy.json`; optional AntiGravity baseline templates |
| **Layer 2A · Flow Control Core** | Personal cross-carrier objective ledger, readable human archives, and single-machine multi-session anti-collision | Opt-in via `$opl-flow start` / `opl-flow up` and a private `opl-instance-<owner>` repository | Zero-token event router (`opl_events.py`, `opl_service.py`), local session discovery (`opl_session_discovery.py`), carrier bridges (`opl_{codex,antigravity,dsh}_bridge.py`), Beads/Dolt & Obsidian/Linear sync (`opl_ledger.py`, `opl_supervisor.py`), Worktree custody/absorption audit (`worktree_*.py`), and `decision-dashboard` MCP App |
| **Layer 2B · Fleet Runner Core + Continuity Bridge** | Personal heterogeneous runner router, power/lease steward, and Agent execution glue (`opl-fleet`) with zero reverse dependencies on Flow business modules, thin NAS→local NVMe model staging, plus lazy-loaded Flow continuity bridges (speculative multi-slot queueing/preemption surfaces are frozen/retiring) | Standalone via `opl-fleet` (`--instance-pointer`, `--routes`, `--state-root`) or Instance-backed | **Runner Core** (`fleet_inventory.py`, `workspace_inventory.py`, `fleet_{common,features,control,lease,runner,dispatch,model_cache,cli}.py`, enforced by AST import gate in `tests/test_fleet_boundaries.py`) + **Continuity Bridge** (`fleet_{reconcile,flow_baseline,workflow,workspace,adapter,execution}.py`, `opl_execution.py`, `opl_task_owner.py`) |

## 3. Core Architectural Principles

1. **Three Peer Carriers (`Codex` / `AntiGravity` / `OPL DSH`)**:
   - Read-only zero-token session discovery (`opl_session_discovery.py`), workspace collision protection, and `--bridge auto` control hooks (`CONTROL_BRIDGES`, `PEER_CONTROL_BRIDGES`, `opl_{codex,antigravity,dsh}_bridge.py`) treat Codex, AntiGravity, and OPL DSH as peer first-class carriers.
2. **Single Canonical Decision Dashboard (`MCP App`)**:
   - `opl-flow` owns the single canonical `decision-dashboard/` MCP App (`ui://opl-flow/decision-dashboard.html`) and `scripts/opl_app_contribution.py` (`opl-flow.decision.v1#dashboard`, `#ui_resource`, and confirmed action refs).
   - OPL Studio and OPL DSH mount this canonical MCP App inside thin host shell slots and translate `opl_flow_host_navigation_intent.v1` intents into native conversation/workspace jumps, replacing duplicate hand-written React panels.
3. **Decoupled from Framework/App Runtime Special Cases**:
   - Auto model selection belongs exclusively to `one-person-lab-app`. Generic package dependency presence belongs to `one-person-lab` (`opl-package.v2`).
   - OPL Flow keeps only two explicit cross-repo integration touchpoints with Framework/App:
     1. `profile/manifest.json` (`templates/AGENTS.md`) read by Framework `codex-personalization` for explicit user instruction restoration;
     2. `contracts/workflow-policy.json` compiled at build time into the Full offline tool lock (`opl_flow_capability_build_lock.v1`).
   - Deprecated runtime projections (`model_projection`, `capability_strategy`, `flow_dependencies`) are retired rather than re-introduced into `opld`.
4. **Horizontal Release Ownership**:
   - Generic OCI package build/publish/content-lock mechanics live in `one-person-lab` (`opl pack`, `scripts/package-release-cli.py`, and `publish-package.yml`); cross-product release observation and daily orchestration belong to `opl-release`.
   - `opl-flow` declares `.opl-release.json` (`opl.release.v1`), is observed via `opl-catalog` without circular dependencies, and keeps `skills/opl-flow/references/package-release.md` strictly as an Agent-facing release methodology and acceptance guide.
5. **Fleet Continuity Without Legacy Dual Tracks**:
   - All Fleet capabilities (cross-machine CAS task owner migration, carrier-neutral handoff/result sanitization, node doctor/leases/queue/inventory, and worktree custody/CodeGraph WAL isolation/absorption proof) remain non-degraded.
   - Fleet config/state paths default to `~/.config/opl-flow/fleet/` and `~/.local/state/opl-flow/fleet/` (with read-only fallback to legacy `~/.config/codex-fleet/`), control-repo runners isolate inside `~/.local/state/opl-flow/fleet/runner/` without copying into `~/.codex/skills/` (plus native baseline mode when no external runner is configured), worktree custody uses `opl_state_store.py` ACID SQLite WAL with synced JSON projection, and node telemetry aligns directly with `app/opl-fleet-agent` (`opl_fleet_agent_telemetry.v1` / `opl_fleet_agent_provider.v1`).

## 4. Eight-Repo Orthogonal Boundary Matrix

| Repository / Role | Exclusive Ownership | Must Not Own | Legal Interface with `opl-flow` |
| :--- | :--- | :--- | :--- |
| **`opl-flow`** | Personal cross-carrier/cross-machine control plane, Beads/Dolt ledger & Obsidian/Linear sync, zero-token router, Fleet scheduling/leases/handoff, worktree custody/absorption audit, personal Profile/Skills, single `decision-dashboard` MCP App | App Auto model authority, generic family release platform, Framework domain pipeline runtime, host hardware telemetry collection, domain agent verdicts | `opl.package.v2`, `profile/manifest.json`, `decision-dashboard` MCP App, `opl_app_contribution.py`, build-time `workflow-policy.json` |
| **`one-person-lab` (Framework v2)** | Local `opld` JSON-RPC + `opl.db`, `Pack`/`Workspace`/`Connect`/`Runway`/`packages/ledger` (application-scoped refs-only stage ledger) | Private Beads/Dolt ledger, circular deps on `opl-flow`, runtime Flow-specific model/dependency projections | Generic `opl pack` lifecycle, `codex-personalization`, `ContributionDispatcher`, build-time `compile-opl-flow-capability-projections.mjs` |
| **`one-person-lab-app` (OPL App)** | Desktop product truth, GUI/Settings contracts, Auto default model authority, Full offline bundle assembly | Direct parsing of `workflow-policy.json`, distributing `opl-flow` via Standard updater/Docker/Homebrew | Build-time `flow-capability-build-lock.ts`; engineering release hygiene reuses `worktree_absorption_audit.py` |
| **`opl-studio`** | Desktop/WebUI/Docker Application Host, DSH/Cordis container, native Codex integration, 4 orthogonal sidebar surfaces | Parallel hand-written Flow dashboard business logic once MCP App host slot reaches parity | Mounts `opl-flow` MCP App + handles native thread/workspace jump; Settings reads `opl_flow_default_user_agents` |
| **`app/opl-dsh`** | Lightweight official DSH enhancement, Team/Coordinator, official `ctx.worktrees` + narrow `writeScope` | Duplicate Flow React panel or duplicate worktree ledger; incompatible `instance.json` pointer schema | Peer carrier in discovery & auto-routing; thin MCP App host reading standard `instance.json#path` & passing `OPL_INSTANCE` |
| **`app/opl-fleet-agent`** | Local Codex/AntiGravity token accounting, sanitized telemetry (`opl_fleet_agent_telemetry.v1`), local doctor (`opl_fleet_agent_provider.v1`) | Node admission, scheduling, leases, dispatch, or task completion verdicts | Read-only node telemetry consumed by Fleet Controller and Ambient Ops |
| **`opl-release` + `opl-catalog`** | Horizontal multi-product release control, standard receipts (`opl.release-receipt.v1`), read-only observation, catalog trust root | Personal workflow rules or private ledger operations | Observes and orchestrates `opl-flow` releases alongside peer OPL products |
| **Standard Agents (`mas`/`mag`/`rca`/`oma`/`obf`/`med-autocast`)** | Domain facts, quality verdicts, artifact authority, owner receipts, and human gates | Cross-repo personal task ledger or multi-carrier workstation custody | Orthogonal: domain stages run on Framework `Runway`; cross-project human goals may optionally be tracked in Flow |
