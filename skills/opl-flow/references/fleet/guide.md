# OPL Fleet

OPL Fleet is Flow's Agent-native distributed execution and task-continuity
engine for heterogeneous machines. It consumes an explicit private OPL
Instance and reuses SSH, GitHub Runner, native Codex connections, HPC, cloud,
container, or workflow systems as execution adapters where appropriate.

The durable objective and current execution owner remain in Beads/Dolt.
GitHub owns code currentness, recoverable checkpoints, and delivery evidence.
Fleet owns workspace currentness, node admission, protected capacity, and the
adapter-bound execution attempt. A Codex task or thread is a replaceable
executor handle; Fleet does not own node topology, credentials, personal
policy, private assets, sessions, logs, or runtime databases.

A control Agent may turn natural-language intent into a Ledger-owned dynamic
task graph and supervise worker Agents through Fleet. Fleet manages versioned
context references and recovery boundaries, never raw conversation storage.
For a registered Ledger objective, a fresh authorized user message on its
provenance or execution task is a dispatch/reconciliation event even when the
objective is externally blocked or review-backoff is not due; the controller
must re-read the task and decide whether to reply, repair, or update projection.
Obsidian + Bases preserves the full human task archive; Linear projects only
selected goals for current progression, decision, or acceptance. Fleet consumes
Beads owner/requirements and never derives capacity or task completion from a
Linear card count or a historical card disappearing. See
[Human Archive And Active Projection](../ledger-human-archive.md).
Fleet does not hard-code product exclusions; the Supervisor's dynamic
responsibility registry decides whether a discovered item is personal work,
another owner's work, or still under intake review before any Ledger admission
or dispatch.
Before treating a generic `continue` or `继续` as a dispatch event, fresh-read
the current owner. It advances only that owner and does not authorize a secret,
deployment, release, destructive mutation, or owner transfer. An active owner
remains the sole writer; Fleet must not create a parallel execution attempt.
When a changed Linear issue is an admission or wake-up source, the Supervisor
must read that issue's comments before Fleet selection; an issue delta alone
cannot prove that no authorized direction is waiting.
Deterministic contracts guard identity, scoped permission, time/token/cost and
resource budgets, leases, checkpoints, and terminal readback; "Agent manages
Agent" never grants unconstrained autonomy.

## Operating model

Fleet is the continuity and capacity layer in a Router-led workflow. The
Router decides which responsibility should receive an event, the Ledger names
the current owner and next slice, and Fleet supplies an admitted executor only
when the slice needs managed capacity or cross-machine continuation. A Worker
may be replaced or moved; the objective remains the same Ledger record.

Normal progress is therefore event-led:

```text
event -> Router -> current Ledger owner -> Fleet admission -> Worker slice
      -> checkpoint/result/blocker -> Ledger readback -> next decision
```

Do not use Fleet as a second task database, a global polling loop, or a general
queue before a real workload requires one. When a Worker is waiting for a human
or an external system, preserve its owner and checkpoint while releasing
capacity where the adapter permits it. When the execution result is unknown,
reconcile it before retrying or releasing capacity.

## Route

Use the package-root engine directly or through `opl_workflow.py`:

```bash
python3 scripts/opl_fleet.py --instance <opl-instance> status
python3 scripts/opl_workflow.py fleet --instance <opl-instance> status
```

Choose the narrow command family:

- `status`: read Fleet/controller state.
- `doctor <node_id>`: fresh admission before dispatch.
- `nodes`, `inventory`, `assets`: inspect declared/private resources through
  sanitized contracts.
- `repos status|sync`: verify or reconcile repository currentness.
- `flagship status|set`: inspect or explicitly change the workflow authoring node.
- `workflow status|sync|record-projection`: inspect, receive, or record a reviewed
  Profile projection. See the authoring and delivery boundary below.
- `select`: choose and rank candidate nodes from capabilities, `preferred_for` specialty tags (`--prefer`), network locality (`scheduling.network_tier` / route `network_tier`), live idle headroom, and `scheduling.priority` (with optional `--include-on-demand` / `--include-wakeable`).
- `run`: one-step runner-pool dispatch (`run --requires ... --prefer ... [--allow-wake] [--fallback-local]`), automatically inferring advisory `prefer` (`gpu`, `apple-gui`, `linux`, `general`) when omitted, acquiring a lease around live execution, streaming to `OPL Fleet Matrix` when open, recording sanitized v2 run telemetry (`run_history.sqlite3` + monthly `run_history_archive/YYYY-MM.jsonl`), and falling back locally with zero blocking when no remote node is online.
- `runs`: read recent sanitized execution history (`runs --limit N [--node ...] [--category ...] [--status ...] [--since ...] [--include-archive]`, also projected read-only in the `算力池` tab of the OPL Flow `decision-dashboard` MiniApp).
- `discover`: scan Tailscale Tailnet peers + bounded LAN mDNS (`discover [--sync-routes] [--approve <candidate_id>] [--no-mdns] [--json]`, also exposed via `opl-remote-compute` MCP `discover_fleet_nodes`) to heal missing local `routes.json` entries or approve a discovered machine in one step.
- `analytics`: compute Antigravity-style Fleet dispatch analytics (`analytics [--days N] [--json]`, also exposed via MCP `fleet_dispatch_analytics`) covering node share, controller overload share, 10-bucket P50/P95 latency, wake/setup overhead, peak RSS, and Runner capacity recommendations.
- `matrix`: open the live `OPL Fleet Matrix` BSP tiling terminal wall (`matrix [--demo] [--no-open] [--json]`) served by `OPL Fleet Host` on loopback.
- `power`: inspect or manage `on_demand` node power transitions (`power status|wake|sleep <node_id>`) using private `routes.json` `power_control`.
- `lease`: acquire, verify, renew, release, or reconcile protected capacity.
- `model`: stage NAS model directories into a bounded local NVMe cache (`model ensure|status|evict`) using `rsync --partial`, atomic promotion, and active-lease-protected LRU eviction.
- `dispatch`: plan, acquire, verify, execute, run (single-transaction adapter, supporting `--use-codex-bridge`, `--use-antigravity-bridge`, `--use-dsh-bridge`), complete, group (`plan|run|status`), or release one adapter-bound execution transaction.
- `attempt`: inspect, observe (`opl_fleet_attempt_telemetry.v1`), heartbeat, evaluate preemption (`preempt-plan`), gracefully suspend (`suspend`), or detect stale attempts (`stale-check`).
- `queue`: compute priority queueing and backpressure plans (`queue plan`) over ready slices and active leases.
- `data-job`: run a lightweight per-node task and optionally fetch one
  HOME-relative artifact directory without reserving compute capacity.
- `runner`: execute the guarded runner transaction.
- `join` or `reconcile`: enroll or update node-local behavior through the
  Instance policy and owner routes.

Repository inspection preserves task branches and local edits. The scheduled
reconciler keeps task branches and dirty default branches with no local commits
ahead of upstream in the local repository report. If upstream is ahead, it
defers the fast-forward until the working tree is clean. These states can
coexist with a current node. Local commits ahead of upstream, divergent
branches, failed fetches, and failed updates still require attention.
Workspace admission checks the specific checkout requested by a task.

Local edits outside the Instance's `fleet/` directory can coexist with scheduled
reconciliation when `fleet/` is clean and the Instance is already on the fetched
`origin/main` commit. Updating the Instance checkout still requires a clean tree.

Missing required skills with a reference-only installer appear as owner actions
in the node receipt.

Read `python3 scripts/opl_fleet.py <command> --help` for exact options rather
than guessing flags.

Fleet reads the published asset catalog from the remote `state` branch through
`gh`. Each attempt has a ten-second timeout. A failed or timed-out read gets
up to two retries with a short delay. After three unsuccessful attempts,
Fleet reports the read failure.

## Flagship And Workflow Delivery

The private Instance's `fleet/nodes.json` may select exactly one approved
`flagship_node_id`. This is the main workflow development machine, independent
of the controller label, compute selection, runner roles, and task/automation
execution ownership. There is no automatic election. An Instance without this
field does not automatically distribute global instructions.

For a local workflow optimization, read `flagship status`. Validate the actual
local behavior first. In the same authoring task, semantically review the
improvement and project reusable rules into the Flow Profile source and relevant
Skills; private paths, accounts, and task-specific authorizations stay local.
Publish and read back Flow main, then on the selected flagship run:

```bash
opl-fleet workflow record-projection --flow-commit <exact-published-commit> \
  --source-sha256 <reviewed-local-AGENTS-sha256>
```

This records review provenance in the existing `fleet/fleet.json`, not Profile
bytes or a second package registry. The hash binds the exact local instructions
reviewed; it does not claim local and reusable instructions are identical or
that a machine performed semantic review. Commit and ordinary-push that private
change to Instance main, then run `workflow sync` and read back `CURRENT`.
Later local edits report `PROJECTION_REQUIRED`; they are never overwritten.
Do not finish an optimization task with an unrecorded reusable improvement or
introduce a periodic AI publisher to compensate for incomplete delivery.

The existing scheduled `reconcile` invokes this same workflow sync. Receivers
read the reviewed immutable Flow commit: files matching either that published
template or the projection's reviewed `source_agents_sha256` are `CURRENT`
without mutation; missing files or exact historical templates in that commit's
ancestry auto-upgrade. Other unknown or customized content reports
`LOCAL_CHANGES` and is preserved for semantic review. The
Framework `codex_user_instructions_set` action owns the expected-hash check,
backup and atomic write to the single global `AGENTS.md`. Fleet does not create
an override file, a second writer, or a separate schedule. A targeted
`workflow sync` refreshes Flow/Instance main without running unrelated upgrades.
The current published projection remains usable while a flagship prepares its
next improvement; a failed publication never exposes partial authoring bytes.

Switch explicitly with `flagship set <new-node> --expected-current <old-node>`
(`none` for initial selection), then publish the changed `nodes.json` to Instance
main. The command reports `PUBLISH_REQUIRED` until Git publication; it does not
claim a local edit switched other nodes. Preserve any outstanding local work on
the old flagship and review the new flagship's instructions before recording its
first projection. The previously published projection remains the receiver
version during this transition. An old flagship cannot record another projection
after the selection moves; credentials, sessions and task owners do not move.

Workspace bootstrap/currentness and execution-owner migration are active source
work, not current public behavior. Do not invent their commands or report them
as available until they appear in current `--help` output and pass canonical
source plus real cross-machine readback.

## Dispatch

Python/Fleet CLI examples:

```bash
python3 scripts/opl_fleet.py --instance <opl-instance> select \
  --requires wsl --prefer linux --include-wakeable
python3 scripts/opl_fleet.py --instance <opl-instance> power wake <node-id> --wait 90
python3 scripts/opl_fleet.py --instance <opl-instance> run \
  --requires wsl --prefer linux --fallback-local \
  --argv-json '["pytest", "-q"]'
```

Prefer orthogonal workload buckets in `--prefer` (`general`, `linux`, `gpu`,
`apple-gui`) paired with hardware/runtime capability filters in `--requires`
(`docker`, `x86_64`, `wsl`, `cuda`, `metal`, `tart`, `vmware`, `android-emulator`).

Use the explicit dispatch transaction when a task needs remote or protected
capacity:

```bash
python3 scripts/opl_fleet.py --instance <opl-instance> dispatch plan \
  --requirements-json @execution-requirements.json
python3 scripts/opl_fleet.py --instance <opl-instance> dispatch acquire \
  --requirements-json @execution-requirements.json \
  --owner-task <task-id> --owner-thread <thread-id> --owner-run <run-id>
python3 scripts/opl_fleet.py --instance <opl-instance> dispatch verify <dispatch-id>
python3 scripts/opl_fleet.py --instance <opl-instance> dispatch execute <dispatch-id> \
  --owner-task <task-id> --owner-thread <thread-id> --owner-run <run-id> \
  --argv-json '["command", "argument"]'
python3 scripts/opl_fleet.py --instance <opl-instance> dispatch release <dispatch-id> \
  --owner-task <task-id>
```

Store task intent in the Bead's `metadata.opl_execution_requirements` object,
using `contracts/execution-requirements.schema.json`. Pass that same object to
`plan` and `acquire`; do not create a second dispatch database. For example:

```json
{
  "schema": "opl_execution_requirements.v1",
  "adapter": "ssh-session",
  "requires": ["windows", "wsl"],
  "min_memory_gb": 32,
  "gpu_api": "cuda",
  "min_gpu_memory_gb": 20,
  "gpu_model": "RTX 4090",
  "workload_class": "background",
  "priority": 300,
  "preemptible": true,
  "phase": "interruptible",
  "ttl_seconds": 3600
}
```

`plan` is candidate readback only. `acquire` runs fresh admission and takes the
controller lease; `verify` and `release` use the private lease store and owner
CAS. An offline or ineligible node is skipped, and no eligible node returns
`unavailable` rather than a fabricated execution result.

Adapter boundaries are explicit:

- `local-codex` executes in the current session or via `opl_codex_bridge.py` and takes no Fleet lease;
- `local-antigravity` executes via `opl_antigravity_bridge.py` (`agy --print`) or an interactive envelope launch and takes no Fleet lease;
- `local-dsh` executes via `opl_dsh_bridge.py` wrapping `opl-dsh-official/control.mjs` (supporting `--dsh-combination` / `--model` such as `agy + Gemini`) and takes no Fleet lease;
- `lease-only` reserves capacity for a caller-owned executor;
- `github-runner` uses the existing guarded runner transaction but does not
  submit a GitHub job;
- `ssh-session` runs one structured argv through the Instance's private SSH
  route after lease verification; Windows routes execute inside WSL;
- `remote-codex` requires fresh sanitized Codex desktop-host and login-startup
  readback, then uses the native Codex App task connection after lease
  verification. The Fleet CLI never accepts or stores a pairing code, prompt,
  session, or task result.

For `remote-codex`, do not call `dispatch execute`. After `acquire` and
`verify`, select the matching connected Codex host through the native app. Start
a new task in an existing saved project when the user explicitly requested a
new task; otherwise continue or hand off an existing task on that exact host.
Wait for the remote task's terminal result, read it back, and only then call
`dispatch release`. Device connection, lease acquisition, task creation, and
message acceptance are intermediate states, not workload completion.
A scheduler fire or native task state of `completed` is also insufficient when
the turn contains no tool/result items or its final message is empty. Treat
that attempt as `unavailable`/unknown, retain the current owner and lease,
report the transport blocker, and do not advance the Ledger, release capacity,
retry automatically, or create a parallel executor.

`ssh-session` never accepts a joined shell command. It returns bounded
stdout/stderr and an exit code without storing them in the repository or lease
store. A transport failure is `unknown`: retain the lease, reconcile read-only,
and do not retry automatically. A known result still requires an explicit
owner release.

Use `data-job run` for low-impact fan-out work such as analytics projections
that must cover every current managed node even while the node is interactive:

```bash
python3 scripts/opl_fleet.py --instance <opl-instance> data-job run <node-id> \
  --argv-json '["python3", "-"]' \
  --stdin-file task.py \
  --artifact-path .local/state/example/output \
  --artifact-destination ./imports/<node-id>
```

Data jobs require approved, current nodes with fresh inventory, Python, and a
fresh Fleet SSH/Tailscale route. They deliberately ignore compute scheduling,
interactive-idle, GPU, and protected-capacity gates. Fleet treats argv, stdin,
and the artifact directory as generic task inputs; the caller owns their schema
and terminal interpretation.

## Invariants

1. Resolve one explicit Instance root containing `fleet/fleet.json` and
   `fleet/nodes.json`. Material ambiguity fails closed.
2. Static inventory is desired state, not availability. Run fresh `doctor`
   admission before selection or dispatch.
3. Every protected lease binds adapter, owner task/thread/run identity,
   requirements, GPU constraints, priority, expiry, and a safe
   release/reconciliation route.
4. Pull/fetch current repository state before sync or dispatch. Do not copy a
   controller checkout, installed binary, Skill tree, credential, or session to
   another node.
5. Each node installs and updates components from their current owners and may
   run a different compatible version.
6. Keep Fleet attempts and capacity separate from task truth. Beads/Dolt owns
   the objective and current execution owner; GitHub owns code currentness,
   checkpoints, and delivery evidence; Fleet owns workspace currentness,
   execution admission/capacity, and adapter invocation.
7. Record sanitized receipts in the Instance. Never commit secrets, private
   addresses, exhaustive raw inventory, logs, caches, or runtime databases.
8. Never report a plan, lease, online runner, or dispatch receipt as proof that
   the caller-owned workload executed; require the executor's result readback.

## Terminal Readback

For a read-only request, report the exact Instance, node, fresh admission,
capabilities, repository currentness, and active lease/runner state.

For a mutation, read back the owner-authoritative Instance receipt and target
node state. An accepted command, local process, static node record, or planned
lease is not completion. If a remote result is unknown, reconcile read-only
before any retry.
