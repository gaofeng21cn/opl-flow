# OPL Fleet Product And Architecture

Owner: `OPL Flow`
Purpose: `fleet_product_target_architecture`
State: `active_target_architecture_ssot`
Machine boundary: Current contracts, source, private Instance policy, and fresh
node/executor readback own implemented behavior and effective fleet state.

## Workflow Flagship

The private Instance selects one approved `flagship_node_id` in its existing
node registry. The flagship is the workflow authoring machine and can change
by explicit user choice. It is independent of execution controllers, runner
roles, node availability, and durable task ownership.

The direction is validated local improvement → semantic projection into Flow
main → reviewed receiver delivery. The authoring task completes that projection
promptly before closing. `fleet.json.workflow_projection` binds the selected
publisher, reviewed local AGENTS fingerprint and immutable Flow commit; it is
private review provenance, not package publication or installed currentness.
The generic engine validates identity and published source ancestry, while the
authoring Agent judges semantics and removes private content from public rules.

The flagship's global instructions are never replaced by reconciliation.
Receivers matching either the published Flow template or the projection's
reviewed `source_agents_sha256` are `CURRENT` without overwriting local private
policies; receivers automatically advance only missing files or exact historical
Flow templates, and other customized files remain intact and report a
semantic-review need.
Fleet invokes Framework's existing user-instructions action for backup,
expected-hash checking and atomic writing. The node reconciler observes local
instructions and continues capability maintenance. All machines retain one
global `AGENTS.md`; no instruction override layer or additional scheduler is
introduced. The CLI and scheduled reconcile share this implementation. During scheduled
`reconcile`, flagship `PROJECTION_REQUIRED` (meaning the owner edited local
`~/.codex/AGENTS.md` before recording a new projection) is treated as a
**fail-open advisory note** rather than a hard `UPDATE_REQUIRED` / exit-1
failure; explicit `opl-fleet workflow status` and `record-projection` remain
the authoring review check. Receiver failures (such as `APPLY_FAILED`,
`UNAPPROVED_NODE`, or missing projection on a receiver) continue to surface as
drift.

`flagship set` uses expected-current selection and the ordinary Instance Git
publication path. Switching leaves the last reviewed projection available to
receivers and invalidates the new flagship's authoring readback until review;
it never migrates task execution or deletes the old flagship's private work.
Operational commands and completion steps are in the
[Fleet guide](../skills/opl-flow/references/fleet/guide.md#flagship-and-workflow-delivery).

## Positioning Decision

OPL Fleet is an open, general Agent-native distributed execution and continuity
control plane, initially optimized for a person's or small team's heterogeneous
machines.

Its practical operating model is deliberately smaller: **OPL Fleet is a
personal heterogeneous runner router, power/lease steward, and Agent execution
glue layer**, optimized for mixed personal devices where standard datacenter
schedulers fall short—Apple Silicon macOS (Unified Memory, Tart, signing),
Windows/WSL2 RTX workstations (Hyper-V, PortProxy, WoL wake, idle S4 sleep,
living-room gaming yield), and Linux nodes.

| Community tool | Strength | Gap on a mixed personal fleet |
| --- | --- | --- |
| Slurm | Datacenter Linux HPC batch scheduling | `slurmd` does not run on macOS or Windows compute nodes; no Apple Silicon, gaming-occupancy yield, or WoL/S4 power loop (keep lab HPC as a thin Slurm adapter) |
| dstack (`ssh-fleet`) / SkyPilot | Lightweight Linux + Docker GPU fleets and cloud bursting | Assumes always-on Linux + Docker workers; macOS/Windows are client-only |
| Ray | Distributed Python actors and tasks | Python-runtime scope only; does not manage system services, Git worktrees, or host power |
| HashiCorp Nomad | Lightweight cross-OS binary scheduler | Generic orchestrator with no AI VRAM handoff, human-occupancy yield, or WoL/sleep loops |

Router manages
attention, Worker performs a bounded execution slice, Fleet supplies continuity
and capacity, and the Ledger keeps the one durable task truth. A Worker, Session,
or machine is an execution carrier, not the identity of the objective. This is
the direction that guides incremental implementation; source and runtime
readback must still distinguish current behavior from target behavior.

### Active Core vs. Frozen / Retiring Surface (72-Repo Consumer Audit)

A workspace audit across 72 Git repositories (plus `10,000` hot rows in
`run_history.sqlite3`) distinguishes what delivers daily value from speculative
scheduler code with zero external consumers:

| Surface | Modules / Commands | External consumers (72 repos) | Status |
| --- | --- | --- | --- |
| Runner Pool & Execution | `run`, `select`, `runs`, `run-record` | `opl-fleet-bridge`, `opl-instance-gaofeng` | **Active core** (invest & harden) |
| Power & Exclusive Locks | `power` (WoL/S4), `lease` (GPU/node locks) | `opl-autocast(.prod)`, `opl-ops-content-matrix(.prod)`, `opl-fleet-bridge`, `opl-instance-gaofeng`, `opl-image-lab` | **Active core** (invest & harden) |
| Workload & Node Ops | `workload`, `discover`, `doctor`, `reconcile`, `workflow`, `flagship`, `analytics`, `matrix` | `opl-ops-content-matrix(.prod)`, `opl-fleet-bridge`, `opl-instance-gaofeng`, `opl-ops-medopl` | **Active core** (freeze observability expansion) |
| Flow Continuity Bridge | `dispatch run/complete/group`, `workspace` | `opl-flow` internal bridges & multi-carrier tests | **Retained bridge** (decouple from queue/attempts) |
| Multi-Slot Queue & Preemption | `queue plan\|admit` (`fleet_queue.py`), `attempt status\|observe\|heartbeat\|preempt-plan\|suspend\|stale-check` (`fleet_attempts.py`) | **0 external repos** | **Frozen / retiring** (prune in convergence pass) |

It turns independently managed computers into one evidence-bound execution
fleet for Agent work. A task can be admitted, executed, checkpointed, recovered,
or moved to another machine without making one conversation, checkout, or host
the task's identity.

The useful era framing is:

| Computing era | Representative control system | Primary managed unit |
| --- | --- | --- |
| HPC | Slurm-class job scheduling | batch job and allocated compute resources |
| Cloud | Kubernetes-class container orchestration | containerized workload and desired service state |
| Agent | OPL Fleet's target control plane | durable Agent objective, execution owner, context boundary, policy, budget, dynamic task graph, and lifecycle |

This is a product framing, not an exhaustive history or a claim that one system
defines an entire era. Agent frameworks, durable workflows, distributed
execution engines, and managed Agent runtimes already exist. Their capabilities
remain fragmented, however, and no open general Agent-native control plane has
yet become a broadly adopted common layer across heterogeneous machines and
execution backends.

OPL Fleet reuses HPC, cloud, container, workflow, CI, SSH, and native Agent
runtimes as execution adapters where appropriate. Its distinct responsibility
is the control state that an Agent task needs across machines:

- a durable objective identity outside any one conversation;
- exactly one current execution owner, with compare-and-swap transfer;
- a reproducible Agent, tool, Skill, repository, and workspace baseline;
- versioned context references and recovery boundaries without centralizing raw
  conversations;
- least-privilege authorization and enforceable time, token, cost, and resource
  budgets;
- a dynamic task graph whose objective truth remains in the Ledger;
- fresh capability and policy admission before execution;
- checkpoint, result, and unknown-outcome semantics;
- evidence that the intended task, not merely a process, reached its terminal
  outcome.

The product opportunity is the missing integration of task truth, Agent runtime
currentness, context continuity, permission and budget enforcement, dynamic
task graphs, heterogeneous machines, owner continuity, and terminal evidence in
one local-first control plane.

### Agent Manages Agent

"Agent manages Agent" means a control Agent can accept natural-language intent,
maintain or refine the Ledger task graph, select an execution strategy, and
supervise worker Agent attempts through Fleet. Deterministic contracts still
guard identity, permission, budget, leases, checkpoints, and terminal readback.
It does not mean unconstrained Agent autonomy.

```text
human natural-language intent
  -> control Agent judgment and dynamic task graph
  -> deterministic Fleet admission, permission, budget, and lifecycle guards
  -> worker Agent execution
  -> checkpoint, evidence, result, and next control decision
```

## Why Agent-Native Is Different

| Concern | Traditional job-oriented system | OPL Fleet responsibility |
| --- | --- | --- |
| Stable identity | Job, command, container, or workflow run | Durable objective plus replaceable execution attempt |
| Owner | Queue, service account, or worker | One current Agent execution owner bound to task/thread/run identity |
| Context | Input files, environment, or workflow state | Versioned context manifest, checkpoint references, provenance, and restore boundary |
| Permission and budget | Account quota, namespace policy, and resource limit | Task-scoped capabilities plus time, token, cost, and resource envelopes |
| Task graph | Job array or workflow DAG | Ledger-owned graph that a control Agent may refine while Fleet executes guarded attempts |
| Environment | Image, module, package, or runner label | Compatible Agent runtime, Profile, Skills, repositories, workspace, and tools |
| Admission | Resources, quota, labels, and policy | Resources plus fresh node state, task policy, workspace currentness, and owner lease |
| Continuity | Retry, requeue, restart, or workflow resume | Checkpoint and execution-owner transfer without requiring conversation migration |
| Completion | Exit status and artifacts | Executor result plus task-level readback from the owning authority |

The systems are complementary. Slurm, Kubernetes, Ray, cloud batch, GitHub
Actions, SSH, and native Codex task connections may all be useful Fleet
adapters. Fleet should not reimplement their strongest primitives.

## Authority Model

```mermaid
flowchart TB
    U["Goals and events"] --> C["Router and current owner: judgment and graph refinement"]
    C <-->|"objective and execution state"| L["OPL Ledger: objective and graph truth"]
    C -->|"when Fleet is needed"| F["OPL Fleet Controller: attempt and capacity control"]
    I["Private OPL Instance: nodes, policy, private routes"] --> F
    F --> D["Fresh doctor and admission"]
    D --> X["Execution adapter"]
    X --> N["Managed node and Worker runtime"]
    N --> R["Checkpoint, result, and sanitized receipt"]
    R --> F
    R --> L
    R -->|"meaningful changes"| C
    G["GitHub and artifact owners"] <--> N
```

This diagram details the Fleet-assisted execution path. Local work can run in
the current task without Fleet. Router and the current owner request execution;
Ledger stores objective and execution state. Worker results return to that
same objective, and meaningful changes reach the responsible owner for the
next decision.

The boundaries are strict:

| Authority | Owns | Must not own |
| --- | --- | --- |
| OPL Ledger / Beads | objective, dynamic task graph, dependencies, current execution owner, context/checkpoint references, budget intent, remaining work, terminal result | machine topology, capacity leases, credentials |
| OPL Fleet Controller | node admission, selection, protected capacity, execution-attempt identity, scoped permission and budget enforcement, adapter invocation, migration safety, sanitized attempt receipts | a second task database, source authority, raw prompts, conversation history |
| Private OPL Instance | approved nodes, personal policy, desired workspace profile, private route references, sanitized receipts | public engine code, live credentials, raw logs |
| Managed node | owner-installed runtimes, local caches, task checkout/worktree, local execution | fleet-wide task truth or another node's private state |
| GitHub and artifact owners | canonical source, checkpoints, delivery evidence, immutable artifacts | task ownership or node admission |
| Fleet Agent / Gateway / Cockpit | node observation and read-only projections | leases, dispatch, owner claims, or completion decisions |

Fleet capacity and execution attempts are not task truth. The Ledger remains the
stable task identity. A Fleet attempt may disappear or be replaced while the
objective remains current and recoverable.

## Agent Task Lifecycle

The target lifecycle is:

```text
declare objective and requirements
  -> prepare compatible workspace
  -> fresh doctor and admit node
  -> acquire owner/capacity lease
  -> execute through one adapter
  -> checkpoint or produce a terminal result
  -> read back task-level evidence
  -> release or reconcile the attempt
```

Cross-machine continuation transfers the execution owner, not necessarily the
conversation:

```text
freeze source writes
  -> publish a recoverable checkpoint
  -> prove target environment and Git currentness
  -> atomically claim the same objective on the target
  -> create or reuse an Agent execution entry
  -> verify target progress and supersede the source owner
```

At most one execution owner may mutate a task's write set at a time. A new
conversation on another machine is a valid execution carrier when it claims the
same objective and checkpoint through this transaction.

## Implemented Control Boundary

1. OPL Flow owns the reusable public engine; the private Instance owns topology
   and personal policy.
2. Static inventory is not availability. Fresh `doctor` evidence precedes
   admission and dispatch.
3. Protected capacity uses owner-bound leases, TTLs, verification, and explicit
   release or reconciliation.
4. Execution adapters are explicit. Local Codex, SSH, GitHub Runner, native
   remote Codex, and lease-only capacity do not pretend to share one execution
   mechanism.
5. Nodes install and update components from their current owners. Fleet does
   not copy controller checkouts, credentials, sessions, or Skill trees.
   Scheduled reconciliation observes missing Skills and reports the declared
   owner action; it does not invoke the Skills CLI's global route or create a
   second user-level Skill root.
6. Beads/Dolt owns durable task truth, GitHub owns delivery evidence, and Fleet
   owns admission/capacity. This prevents a second truth source.
7. Unknown transport outcomes fail closed, and observability products remain
   read-only rather than becoming hidden scheduling authorities.

### Workspace And Owner Continuity

The reusable Codex App owner-migration route is provided by
`manage-codex-tasks` mode `migrate-owner`. It treats the Codex App task as a
replaceable visible executor handle while Beads/Dolt remains objective truth.
The route does not claim availability from SSH or a headless CLI process: the target host,
complete profile repository set, and readable target task must be visible in the
native App before the owner CAS can proceed. Workspace bootstrap/currentness,
CAS migration, and real cross-machine readback remain fail-closed runtime gates;
when those gates are unavailable, the source owner continues locally.

Repository directories may use nested relative paths such as `app/image-tool`.
Bootstrap stages the clone and creates its parent directories before activation.
Traversal, overlapping checkout roots, and symlinks in checkout paths are rejected.
HTTPS and SSH URLs for the same GitHub repository share one source identity.

The workspace profile is declared by the private Instance and binds
nodes, a workspace root, an environment contract, an explicit repository
allowlist, and Automation placement. Missing repositories are staged and cloned
from their canonical owners. Existing repositories admit work only after fresh
fetch/currentness checks; dirty, ahead, diverged, detached, task-branch,
remote-mismatch, active-worktree, or stale-control states fail closed.

The owner migration state machine is implemented by `scripts/opl_task_owner.py`
and exposed by `scripts/opl_workflow.py ledger owner`. Workspace validation,
bootstrap, synchronization, and claim preflight are implemented by
`scripts/fleet/fleet_workspace.py`:

```text
source_checkpointed -> target_preflighted -> target_acknowledged
  -> target_verified -> completed
```

The atomic claim is the only owner mutation. It updates the Ledger execution
owner, thread handle, node, and claim generation after a fresh workspace
preflight. Once the target has claimed the objective, recovery uses a new
reverse migration rather than an automatic rollback that could restore two
writers. Ordinary objective migration does not move Automations. Singleton
Supervisor placement requires old-disabled readback before new-active readback.

Each owner mutation follows pull, exact read, one metadata mutation, push, then
pull/readback. An unknown push outcome is reconciled read-only before any new
write. Repository bytes come from canonical Git remotes; private credentials,
sessions, chat text, worktrees, binaries, caches, logs, and local absolute paths
are not copied between nodes.

## Read-only Workspace Inventory

`scripts/fleet/workspace_inventory.py` discovers normal Git checkouts and linked
worktrees beneath caller-selected local roots. It groups independent clones by
normalized remote identity and distinguishes them from worktrees sharing the
same Git common directory, never returning remote credentials.

The caller supplies its existing maintenance profile and optional custody
receipts. Discovery does not enroll repositories into that profile, fetch,
update, remove, or claim ownership of any checkout. A custody receipt identifies
its recorded owner; it does not establish an actively executing chat.

The scan stops at checkout roots and skips dependency, build, and model trees,
symlinks, and cross-filesystem children, deduplicating overlapping scan roots.
Unreadable or invalid Git checkouts remain explicit failures, while missing
declared paths and unregistered checkouts remain separate findings. Size
measurement is opt-in, uses allocated directory blocks (without estimating
reclaimable space across overlapping hard links or APFS clones), and binds any
later cleanup to a fresh reviewed exact set with source, caller, custody, and
recovery evidence.

Keep one stable primary checkout per maintained repository, and use the native
Codex worktree/Handoff path or Git worktree lifecycle for parallel work. On task
completion, retain useful results and necessary evidence, verify canonical
absorption or explicit retirement, then close the owned worktree. Build output
and evidence belong to their owning project outside worktree pools, and
third-party patch checkouts remain temporary task inputs.

## Remaining Consumer And Runtime Boundaries

Source contracts and reusable engine modules now implement the local control
surfaces listed below (`contracts/worker-handoff.schema.json`,
`contracts/workflow-events.schema.json`, `contracts/fleet-attempt-telemetry.schema.json`,
`scripts/opl_execution.py`, `scripts/opl_supervisor.py`, `scripts/opl_events.py`,
`scripts/fleet/fleet_attempts.py`, `scripts/fleet/fleet_queue.py`, and
`scripts/fleet/fleet_adapter.py`). Cross-repository consumer adoption (such as
`opl-fleet-agent` daemon ingestion, Cockpit UI rendering, and per-node runtime
readback) remains a separate consumer/deployment boundary rather than claimed
installed behavior.

| Capability | Source status in `opl-flow` | Remaining consumer / runtime boundary |
| --- | --- | --- |
| Richer execution admission | Implemented in `opl_execution.py` and `fleet_adapter.py` (`objective_revision`, `write_set`, pre-execution `envelope` gates) | Enforce inside remote host sandboxes and native Codex App carrier hooks |
| Context and artifact restoration | Implemented in `fleet_adapter.py` (`restore_handoff_context` with path-traversal and sha256 digest checks) | Extend remote artifact blob fetchers only if owner-managed Git/files prove insufficient |
| Permission and budget envelope | Implemented in `contracts/worker-handoff.schema.json`, `opl_execution.py`, and `fleet_attempts.py` (`enforce_pre_execution_envelope`, `evaluate_budget_usage`) | Wire host-level token metering from Codex App/CLI runtime |
| Dynamic task groups and fan-out/fan-in | Implemented in `opl_events.py` (`import_task_graph`, `evaluate_control_turn`) and `fleet_adapter.py` (`dispatch group plan|run|status`) | Attach live Codex App thread webhook/hook triggers on target hosts |
| Resumability and preemption contract | Implemented in `fleet_attempts.py` (`heartbeat`, `plan_preemption`, `suspend`, `stale-check`) | Adopt resume commands in long-running external runners |
| Attempt-aware observability | Implemented in `contracts/fleet-attempt-telemetry.schema.json` and `fleet_attempts.observe_attempts` (`attempt observe`) | Ingest `opl_fleet_attempt_telemetry.v1` in `opl-fleet-agent` and Ambient Ops Cockpit |
| Queueing and backpressure | Implemented in `fleet_queue.py` (`queue plan`) over Beads slices and Fleet leases | Tune live workload weights from historical execution duration |
| Cost, energy, locality, and speculative execution | Design goal only | Add policy inputs only after multi-node duration and failure telemetry exist |

## Two-Tier Model Weight Caching Boundary

Large AI model weights (tens to hundreds of GB) stay canonically on NAS as the
single cold source of truth (for example `/Volumes/Personal-Drive/Storage/AI-Models/`
on macOS and the corresponding WSL2/Linux mount), while compute nodes hold only
a disposable, size-bounded local NVMe cache directory. Direct SMB/NFS inference
stalls model loading and risks I/O deadlocks during network jitter, whereas
permanent full copies exhaust local SSDs.

- **OPL Fleet responsibility (thin staging only)**: `opl-fleet model ensure|status|evict`
  (`fleet_model_cache.py`, strictly `<= 250` LOC) handles explicit
  `rsync --partial` staging (with Python fallback), `.staging -> final` atomic
  promotion, fast metadata fingerprinting, and LRU eviction bounded by
  `--max-gb` while refusing to evict models pinned by an active `fleet_lease`.
- **What stays out**: Do not build a custom distributed filesystem, metadata
  database, or P2P model registry. On 1–4 heterogeneous nodes across macOS and
  WSL2, explicit staging outperforms NFS `fscache` (risk of PyTorch I/O stalls
  and no macOS/Windows support) without the operational overhead of JuiceFS.

## What Not To Build

The positioning does not justify:

- a replacement for Kubernetes, Slurm, Ray, dstack, SkyPilot, Temporal, CI, or cloud batch;
- a second DAG/task database beside Beads/Dolt;
- a central prompt, conversation, credential, or raw-log store;
- a custom package manager or controller-to-node software copier;
- exact-version lockstep when component-owner compatibility is sufficient;
- a general artifact service, distributed filesystem, or model registry before
  content-addressed owner references and thin local staging prove insufficient;
- a global multi-slot bin-packing queue, preemption kernel, optimizer, or
  autoscaler before real contention requires it.

**Community handoff inflection point**: Keep university/lab HPC clusters
(such as `hpc.fenggaolab.org`) behind a thin Slurm adapter only. If dedicated
always-on Linux GPU servers ever grow to **3–4+ nodes**, adopt `dstack ssh-fleet`
(or native Slurm) paired with **JuiceFS** (local NVMe block cache over NAS/S3)
underneath as execution and storage adapters rather than expanding OPL Fleet
into a datacenter scheduler.

## Product Acceptance

The positioning is real only when these behaviors are demonstrated:

1. A managed objective can start on one node and continue on another while
   retaining one stable Ledger identity and exactly one current execution owner.
2. The target node reconstructs a compatible Agent/workspace baseline from
   declared owners and canonical Git sources, not from another node's checkout.
3. Dispatch binds the objective revision, requirements, checkpoint, owner,
   context manifest, permission/budget envelope, adapter, lease, and recovery
   route into one verifiable attempt.
4. A known result reaches the task's terminal authority before capacity is
   released; an unknown result is reconciled before retry.
5. Offline, stale, drifted, busy, or incompatible nodes are excluded with an
   explicit reason rather than silently skipped or treated as completed.
6. A control Agent can refine a Ledger-owned task graph and supervise worker
   attempts without bypassing deterministic identity, permission, budget,
   lease, and terminal gates.
7. Fleet receipts and telemetry disclose no prompts, conversations,
   credentials, private routes, raw logs, or exhaustive machine state.

Until cross-repository consumer readback lands, documentation distinguishes
implemented `opl-flow` source contracts from installed node or runtime
acceptance.

## Module And Storage Boundaries

Core non-Fleet engines and the Worker handoff contract belong to
[Workflow architecture](reusable-workflow-architecture.md#implemented-module-boundaries).
Inside the single `opl-flow` repository, Fleet enforces a strict **two-sublayer
dependency boundary** (verified by the AST static import gate in
`tests/test_fleet_boundaries.py`):

1. **Fleet Runner Core (Zero Reverse Dependencies on Flow Business Modules)**:
   `scripts/fleet_inventory.py`, `scripts/fleet/workspace_inventory.py`,
   `scripts/fleet/fleet_common.py`, `scripts/fleet/fleet_features.py`,
   `scripts/fleet/fleet_control.py`, `scripts/fleet/fleet_lease.py`,
   `scripts/fleet/fleet_runner.py`, `scripts/fleet/fleet_telemetry.py`,
   `scripts/fleet/fleet_discover.py`, `scripts/fleet/fleet_dispatch.py`,
   `scripts/fleet/fleet_attempts.py`, `scripts/fleet/fleet_queue.py`, and
   `scripts/fleet/fleet_cli.py` depend only on standard libraries, Pydantic/Typer,
   and shared low-level primitives (`opl_runtime.py`, `opl_state_store.py`).
   They never import `opl_ledger`, `opl_events`, `opl_execution`, `opl_supervisor`,
   carrier bridges, `worktree_*`, or Flow-continuity modules at module load time.
2. **Flow Continuity Bridge (Lazy-Loaded on Demand)**:
   `scripts/fleet/fleet_reconcile.py`, `scripts/fleet/fleet_flow_baseline.py`,
   `scripts/fleet/fleet_workflow.py`, `scripts/fleet/fleet_workspace.py`,
   `scripts/fleet/fleet_adapter.py`, and `scripts/fleet/fleet_execution.py`
   connect Fleet capacity to Flow's `opl_worker_handoff.v1` envelopes, workspace
   profiles, Beads/Dolt ledger sync, and flagship Profile projections when those
   continuity subcommands (`join`, `reconcile`, `workflow`, `flagship`,
   `workspace`, `dispatch run|complete|group`) are invoked. See
   [Worker exchange](reusable-workflow-architecture.md#worker-handoff-and-return)
   for `--handoff-json` payload/lease boundaries.

External consumers such as `OPL Fleet Host` (`opl-fleet-host`, `Remote Compute` MCP) invoke
the standalone `opl-fleet` CLI contract directly without importing internal
Python modules or hardcoding repository source paths:

- Global path overrides: `--instance`, `--instance-pointer`
  (`OPL_FLEET_INSTANCE_POINTER` / `OPL_FLOW_INSTANCE_POINTER`), `--routes`
  (`OPL_FLEET_ROUTES_PATH` / `OPL_FLEET_ROUTES`, strictly read-only without
  `chmod` mutation on external files), and `--state-root`
  (`OPL_FLEET_STATE_ROOT`).
- Standalone lifecycle & Runner operations: `opl-fleet install-cli [--json]`,
  `opl-fleet select`, `opl-fleet run`, `opl-fleet runs`, `opl-fleet run-record`,
  `opl-fleet discover [--sync-routes] [--approve <id>] [--json]`,
  `opl-fleet analytics [--days N] [--json]`, `opl-fleet matrix [--demo]`,
  `opl-fleet lease acquire|renew|release|show`, `opl-fleet power status|wake|sleep [--json]`
  (returning structured `opl_fleet_error.v1` codes such as `active_lease`), and
  optional `--binding-sha256` digest binding on `dispatch acquire|execute`.

Local node identity, routes, leases and receipts share one Instance binding on
canonical node paths. The existing private Instance pointer is checked even for
explicit Instance arguments; a conflicting Instance fails before it can use
that node's state.

## Semi-Automatic Zero-Trust Node Discovery (`discover`)

Fleet intentionally separates **automatic network discovery** from **explicit
admission approval** (analogous to Tailscale Machine Approval combined with
LAN mDNS presence):

- `opl-fleet discover` (and MCP `discover_fleet_nodes`) merges `tailscale status --json`
  peers with bounded non-blocking LAN mDNS browsing (`_opl-fleet-agent._tcp`,
  `_ambient-ops._tcp`, `_ssh._tcp`) and cross-audits against `fleet/nodes.json`
  plus local `routes.json` (`0600`), classifying machines into `enrolled_ready`,
  `enrolled_route_missing`, and `candidate_unregistered` without exposing raw
  IPs or MACs in sanitized output.
- `--sync-routes` atomically heals missing local `routes.json` entries for
  already-approved Instance nodes; `--approve <candidate_id>` performs one-step
  enrollment into `fleet/nodes.json` + local `routes.json` while never granting
  execution rights to unapproved LAN/Tailnet peers automatically.

## Lossless Run Telemetry v2, Capacity Analytics & Matrix Viewport

1. **Lossless Tiered Run Ledger (`opl_fleet_run_history.v2`)**:
   `opl_state_store.py` retains `10,000` hot rows in `controller/run_history.sqlite3`
   and rolls older rows losslessly into monthly `0600` JSONL archives under
   `controller/run_history_archive/YYYY-MM.jsonl`. Every dispatch from
   `opl-fleet run` and `opl-remote-compute` records `opl_fleet_run_record.v2`
   including deterministic 10-bucket `task_category`, advisory `auto_prefer_applied`,
   phase durations (`wake_ms`, `setup_ms`, `exec_ms`), `rusage` peaks
   (`peak_rss_mb`, `cpu_user_ms`, `cpu_sys_ms`, `load_1m`), and contention
   attribution (`blocked_reason`). When callers omit `prefer`, both planes infer
   advisory specialty tags (`gpu`, `apple-gui`, `linux`, `general`) without
   overriding explicit caller preferences.
2. **Capacity Analytics (`opl-fleet analytics` / MCP `fleet_dispatch_analytics`)**:
   Aggregates hot SQLite and cold monthly JSONL records to quantify controller
   local-overload share, per-node & per-category P50/P95 latency, wake/worktree
   overhead, contention bottlenecks, and concrete Runner pool expansion or
   policy-tuning recommendations.
3. **Matrix Live Dispatch Wall (`opl-fleet matrix` / `OPL Fleet Host` `/matrix`)**:
   `opl-agent-daemon` serves a zero-idle-overhead SSE + pure aspect-aware BSP
   (Binary Space Partitioning) Web terminal viewport on loopback (`127.0.0.1:38475/matrix`),
   protected by an isolated read-only `matrix-view.token` (`0600`) that cannot
   invoke `/mcp` or `/matrix/ingest`. Active CLI, Remote Compute, and Agent
   Runner streams dynamically split the viewport, render 60fps ANSI output with
   `\r` progress-bar overwrite, linger for 5s (success) or 8s (failure, pausing
   on pointer hover or 📌 pin), and smoothly collapse back to the Ambient Fleet
   Bridge Radar.

## Runner Pool Scheduling (Filter -> Score -> Reserve/Bind + On-Demand Power)

OPL Fleet schedules heterogeneous machines like a capability-routed self-hosted
runner pool rather than hardcoding node names in user rules:

1. **Filter (Admission Gates)**: Nodes must be approved, unleased, meet
   explicit capability labels (`requires`), memory, and GPU API/VRAM
   requirements, and satisfy availability filters. By default `select` considers
   `CURRENT` nodes with fresh inventory; callers can explicitly opt into
   `on_demand` stale-receipt or `power_control`-wakeable nodes (`--include-on-demand`
   / `--include-wakeable`), which are still verified via live SSH `doctor`
   (`live_run_ready`) before binding capacity.
2. **Score (Deterministic Ranking)**: Eligible candidates are scored
   transparently (`score` + `score_breakdown`) across six orthogonal signals:
   - **Specialty Match** (`preferred_match`, `0..800`): overlap between caller
     `--prefer` tags and the node's declared `scheduling.preferred_for`;
   - **Availability Tier** (`availability_tier`, `online=300`, `on_demand_stale=180`, `wakeable=50`);
   - **Network Locality** (`network_locality`, `lan=120`, `wan=40`, `remote_unreliable=0`):
     resolved from optional `route.network_tier` override, `scheduling.network_tier`,
     or local/LAN route presence (`scheduling.site` records human-readable site grouping);
   - **Idle Headroom** (`idle_headroom`, `0..200`): rewards non-busy, non-interactive
     sessions, non-controller offload nodes, long idle durations, and low
     per-core CPU load;
   - **Node Priority** (`node_priority`, `0..100`): normalized from optional
     `scheduling.priority` (`0..1000`, default `500`);
   - **Resource Headroom** (`resource_headroom`, `0..50`): host RAM and GPU VRAM
     headroom. Ties resolve deterministically by sorted `node_id`.
3. **Reserve/Bind, On-Demand Power & Read-Only Pool View**: `opl-fleet run`
   resolves the best reachable node (automatically preferring private
   `lan_host`/`lan_ssh` over overlay routes when reachable), optionally wakes an
   `on_demand` node via declared `power_control` (`--allow-wake`), performs live
   `doctor`, acquires a short-lived controller lease, executes the structured
   command, records a sanitized execution summary into `run_history.sqlite3`
   (readable via `opl-fleet runs`), releases the lease on known completion (or
   retains it fail-closed on unknown outcome), and supports zero-blocking local
   fallback (`--fallback-local`) when no remote runner is reachable. The OPL Flow
   MiniApp (`decision-dashboard`) projects a sanitized read-only `算力池` view of
   registered nodes, capabilities, active leases, and recent `opl-fleet run`
   history from local Instance snapshots and Controller SQLite stores without
   triggering remote SSH or wake-on-LAN side effects.
