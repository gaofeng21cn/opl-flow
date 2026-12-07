<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/branding/opl-flow-logo-dark.webp" />
    <source media="(prefers-color-scheme: light)" srcset="assets/branding/opl-flow-logo.webp" />
    <img src="assets/branding/opl-flow-logo.webp" alt="OPL Flow logo" width="132" decoding="async" />
  </picture>
</p>

<p align="center"><strong>English</strong> | <a href="./README.zh-CN.md">中文</a></p>

<h1 align="center">OPL Flow</h1>

<p align="center"><strong>Personal cross-carrier objective ledger &amp; session coordinator, with an in-repo self-hosted capability runner pool (OPL Fleet)</strong></p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/branding/opl-flow-coordination-dark.webp" />
    <source media="(prefers-color-scheme: light)" srcset="assets/branding/opl-flow-coordination.webp" />
    <img src="assets/branding/opl-flow-coordination.webp" alt="OPL Flow routes goals and events through Router and Worker to outcomes, with Ledger preserving ongoing work and Fleet providing execution support when needed" width="100%" decoding="async" loading="lazy" />
  </picture>
</p>

OPL Flow coordinates **Codex and AntiGravity** around one durable objective
ledger and collision-safe local workspaces, while housing **OPL Fleet** as a
zero-reverse-dependency self-hosted capability runner pool in the same
repository (see [architecture vision](docs/architecture-vision.md)):

- **Layer 1 · Lightweight Baseline (Zero Daemon)**: Keep your personal
  instructions (`AGENTS.md` / `TASTE.md`), three focused workflow skills
  (`$opl-flow`, `$software-development`, `$manage-codex-tasks`), capability
  guardrails, and optional AntiGravity templates portable across tools—ready
  to use with no background service or private tracking repo.
- **Layer 2A · Flow Control Core (Opt-in)**: Turn on durable goal tracking
  across sessions (backed by a private Beads/Dolt Ledger, readable Obsidian +
  Bases archives, and optional Linear cards), zero-token local session discovery
  and git worktree anti-collision across **Codex and AntiGravity**, and a single
  canonical visual cockpit (`decision-dashboard` MCP App).
- **Layer 2B · OPL Fleet Runner Core &amp; Continuity Bridge (In-Repo Decoupled)**:
  Isolates node inventory, capability scoring (`select`), leased runner-pool
  execution (`run` / `run-record`), CAS leases (`lease`), on-demand power
  transitions (`power --json`), and sanitized attempt telemetry with zero
  reverse dependencies on Flow business modules—callable directly via
  `opl-fleet` (`--instance-pointer`, read-only `--routes`, `--state-root`) by
  external consumers such as `Remote Compute` MCP, while lazily loading Flow
  continuity bridges only when cross-machine handoff is requested.

Flow is optional. Its absence does not block Codex, OPL Base, the App, another
Package, or domain work. A missing recommended capability degrades the
experience and offers repair while Flow remains usable.

## Choose A Workflow

| Need | Entry |
| --- | --- |
| Inspect, set up, tune, or update the Codex or AntiGravity baseline | `$opl-flow` |
| Develop, review, improve architecture, govern docs, or deliver software | `$software-development` |
| Coordinate native Codex tasks, integrate work, recover, or migrate an owner | `$manage-codex-tasks` |
| Keep durable objectives and an optional Linear portal | `$opl-flow start` |
| Connect remote machines and continue work across devices | `$opl-flow fleet` |

The Plugin exposes three router Skills. Each loads its focused references only
when needed; ordinary small changes remain model-native. Independent
non-development workflows live in
[OPL Skills](https://github.com/gaofeng21cn/opl-skills). Third-party capabilities
use their own installation and update channels.

## Coordination model

OPL Flow coordinates four responsibilities. Router chooses the method and finds
the current owner; Worker advances the work, verifies artifacts, and returns
results or checkpoints. For ongoing work, Ledger preserves the objective, owner, and
progress across execution attempts. Fleet supplies environment, capacity, and
handoff support when needed. Work can start in the current local task and add
persistence or execution resources as its needs grow.

```text
goals/events -> Router -> current owner / Worker -> artifacts + evidence
                 ^                  |
                 +----- Ledger <----+  (ongoing work)
Fleet -- when needed --> Worker environment, capacity, and handoff
```

Ledger keeps the single durable task truth and links it to owner-managed
artifacts and evidence. Obsidian + Bases provides the complete human archive;
Linear optionally projects active goals. Replacing a Worker, session, or machine
preserves the same objective.
The [workflow architecture](docs/reusable-workflow-architecture.md) details this
coordination model; its automated handoffs evolve through real use while
preserving owner and write-set boundaries.

The OPL Flow whitepaper explains how consistent task intake, automated
delivery, and recoverable execution turn Agent capabilities into continuous
work: [read online (Chinese)](https://gaofeng21cn.github.io/one-person-lab/latest/whitepapers/opl-flow-whitepaper.html),
[PDF](https://gaofeng21cn.github.io/one-person-lab/latest/whitepapers/opl-flow-whitepaper.pdf),
or [source](docs/whitepapers/opl-flow-whitepaper.md).

## Get Started

Follow [new machine setup](docs/new-machine-codex-setup.md) to install through
the configured carrier and verify discovery in a new Codex task. Then use:

```text
Use $opl-flow setup to establish or repair my Codex baseline.
```

To inspect or directly configure a Google AntiGravity environment (`~/.gemini/`)
from the reusable baseline templates, follow
[AntiGravity setup](docs/antigravity-setup.md) or run:

```bash
python3 scripts/opl_workflow.py antigravity doctor --json
python3 scripts/opl_workflow.py antigravity apply --dry-run --json
python3 scripts/opl_workflow.py antigravity apply --json
```

To coordinate live chats on one machine, start the unified background event
router (`opl-flow up`, defaulting to `--bridge auto`): Codex and AntiGravity
conversations share one durable task ledger (Beads/Dolt) with
zero-token local session discovery (`opl-flow sessions`, `opl-flow ps`) and
automatic workspace collision protection.

Setup deploys capabilities. Explicit `$opl-flow start` additionally creates or
reuses the Ledger Dashboard, Bead, Linear projection, and one hourly
`OPL Flow Supervisor`. Core usage needs neither Linear nor Fleet.

Flow's personal workflow norms and Full offline bundle tool policy are declared in
[workflow-policy.json](contracts/workflow-policy.json). Explicit user choices
win; OPL App owns Auto model resolution and compatible fallback from the live
Codex catalog without runtime policy projection coupling. Flow does not inject
a hidden prompt.

## Ownership

OPL Flow keeps its scope focused on your personal cross-carrier control plane—leaving
app UI hosting, package distribution, and domain verdicts to their owning
repositories, and keeping credentials, sessions, and private paths out of public
packages.

<details>
<summary>Architecture & Cross-Repository Ownership</summary>

| Component | Responsibility |
| --- | --- |
| Codex / AntiGravity | Peer execution carriers for reasoning, tools, native sessions, and worktree execution |
| OPL Flow | Two-layer personal control plane: Profile/Skills baseline, zero-token multi-carrier Router, Beads/Dolt Ledger adapter, Fleet engine, Worktree custody/absorption audit, and canonical `decision-dashboard` MCP App |
| OPL Framework (`one-person-lab`) | Generic `opl pack` lifecycle, `opld` / `Runway` / application-scoped refs-only `packages/ledger`, Profile template readback, and build-time Full capability lock compiler |
| OPL App (`one-person-lab-app`) & Studio / DSH Hosts | Desktop product truth, Auto default model authority, Full bundle assembly, and thin host shell integration for the Flow MCP App |
| OPL Fleet Host & Link (`app/opl-fleet-host`, `app/opl-fleet-link`) | Privileged desktop host daemon, primary `OPL Fleet Bridge` status bar (`priority=100`), 45s live probes (`live_probes.json`), remote job reaper, and multi-Harness E2EE computer companion |
| OPL Fleet Agent (`app/opl-fleet-agent`) | Read-only local token accounting, pluggable fail-open 3-pool fuel gauges, sanitized telemetry, and host doctor (no scheduling or lease authority) |
| OPL Release & Catalog (`opl-release`, `opl-catalog`) | Horizontal multi-product release automation, standard receipts, and package catalog trust root |
| Standard Agents (`mas`, `mag`, `rca`, `oma`, `obf`, `med-autocast`) | Domain facts, quality verdicts, artifact authority, owner receipts, and human gates |
| OPL Ledger / Beads + Obsidian + Linear | Durable personal objectives (Beads/Dolt), complete human archive (Obsidian + Bases), and optional active-goal portal (Linear) |
| Private OPL Instance | Private Ledger, topology, policy, operations, and personal overlays |

Fleet workspace and owner-migration contracts are implemented in source.
The [read-only checkout inventory](docs/opl-fleet-architecture.md#read-only-workspace-inventory) discovers
independent clones, linked worktrees, and undeclared sources without enrolling
them into maintenance or changing Git state.
A particular node, migration, or installed Package still requires its own fresh
readback. Broader Fleet capabilities remain explicitly identified as design
work in the [Fleet architecture](docs/opl-fleet-architecture.md).

Credentials, sessions, conversation contents, logs, caches, private paths, and
lease secrets are not public package content or node-to-node synchronization
payloads.

The [human archive and active projection](skills/opl-flow/references/ledger-human-archive.md)
keep completed history readable without requiring a Linear card for every
session or historical Bead. Archive readback and actual workspace quota are
separate acceptance surfaces.

</details>

## Develop

```bash
scripts/verify.sh
scripts/verify.sh full
```

Generic v2 Package preparation, OCI publication, and content-lock encoding belong
to Framework (`one-person-lab`: `opl pack` and `scripts/package-release-cli.py`)
and `opl-release`. Pass `--framework-root /path/to/one-person-lab` to check that
Framework's canonical package release CLI is present alongside OPL Flow's contracts.

These checks validate source contracts; they do not install, publish, or certify
a user's machine. [The documentation index](docs/README.md) routes architecture,
installation, protocol, and maintainer guidance to their owning documents.

## License

[Apache-2.0](LICENSE). Adapted third-party methods and notices are recorded in
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
