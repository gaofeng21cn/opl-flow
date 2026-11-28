<p align="center">
  <img src="assets/branding/opl-flow-logo.png" alt="OPL Flow logo" width="132" />
</p>

<p align="center"><strong>English</strong> | <a href="./README.zh-CN.md">中文</a></p>

<h1 align="center">OPL Flow</h1>

<p align="center"><strong>Cross-carrier, cross-machine personal work control plane and engineering methodology package</strong></p>

<p align="center">
  <img src="assets/branding/opl-flow-coordination.png" alt="OPL Flow routes goals and events through Router and Worker to outcomes, with Ledger preserving ongoing work and Fleet providing execution support when needed" width="100%" />
</p>

OPL Flow is delivered as a **single-repo, two-layer package** (see
[architecture vision](docs/architecture-vision.md)):

- **Layer 1 · Lightweight Baseline**: concise user Profile (`AGENTS.md` / `TASTE.md`),
  three router Skills (`$opl-flow`, `$software-development`, `$manage-codex-tasks`),
  workflow capability policy, and optional AntiGravity baseline templates—usable with
  zero daemon or private ledger setup.
- **Layer 2 · Full Control Plane & Fleet Engine** (opt-in, non-degraded): private
  Beads/Dolt Ledger with Obsidian + Bases archive and optional Linear projection,
  zero-token unified event router across **Codex, AntiGravity, and OPL DSH**, Fleet
  cross-machine continuity/leases/worktree custody, and the canonical `decision-dashboard`
  MCP App.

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
| Admit remote capacity and continue work across machines | `$opl-flow fleet` |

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

When running the unified background event router (`opl-flow up`, defaulting to
`--bridge auto`), Codex, AntiGravity, and OPL DSH conversations share one
Beads/Dolt Ledger with zero-token local session discovery (`opl-flow sessions`,
`opl-flow ps`) and automatic workspace collision protection.

Setup deploys capabilities. Explicit `$opl-flow start` additionally creates or
reuses the Ledger Dashboard, Bead, Linear projection, and one hourly
`OPL Flow Supervisor`. Core usage needs neither Linear nor Fleet.

Flow's personal workflow norms and Full offline bundle tool policy are declared in
[workflow-policy.json](contracts/workflow-policy.json). Explicit user choices
win; OPL App owns Auto model resolution and compatible fallback from the live
Codex catalog without runtime policy projection coupling. Flow does not inject
a hidden prompt.

## Ownership

| Component | Responsibility |
| --- | --- |
| Codex / AntiGravity / OPL DSH | Peer execution carriers for reasoning, tools, native sessions, and worktree execution |
| OPL Flow | Two-layer personal control plane: Profile/Skills baseline, zero-token multi-carrier Router, Beads/Dolt Ledger adapter, Fleet engine, Worktree custody/absorption audit, and canonical `decision-dashboard` MCP App |
| OPL Framework (`one-person-lab`) | Generic `opl pack` lifecycle, `opld` / `Runway` / application-scoped refs-only `packages/ledger`, Profile template readback, and build-time Full capability lock compiler |
| OPL App (`one-person-lab-app`) & Studio / DSH Hosts | Desktop product truth, Auto default model authority, Full bundle assembly, and thin host shell integration for the Flow MCP App |
| OPL Fleet Agent (`app/opl-fleet-agent`) | Read-only local token accounting, sanitized telemetry, and host doctor (no scheduling or lease authority) |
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

## Develop

```bash
scripts/verify.sh
scripts/verify.sh full
```

Package content-lock encoding comes from Framework's generated portable helper,
`skills/opl-flow/scripts/_opl_package_content_lock.py`. Regenerate it with
Framework's `scripts/materialize-python-support.mjs --module package_content_lock
--target /path/to/opl-flow/skills/opl-flow/scripts/_opl_package_content_lock.py`;
`scripts/verify.sh full --framework-root /path/to/one-person-lab` checks byte parity.

These checks validate source contracts; they do not install, publish, or certify
a user's machine. [The documentation index](docs/README.md) routes architecture,
installation, protocol, and maintainer guidance to their owning documents.

## License

[Apache-2.0](LICENSE). Adapted third-party methods and notices are recorded in
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
