# Codex Experience Baseline

Use this reference for `doctor` and `tune`.

## Local Workflow Before Distribution

For a request to optimize this machine and then synchronize the result into
Flow, start with the user's effective local instructions, Skills, configuration,
and actual execution. Validate that local result first; Flow then carries the
reusable deployment projection for other machines. A package recommendation
does not override local preferences or prove that local behavior improved.

## Authority

- Flow owns the recommended profile, model policy, and capability intent.
- Framework compiles Flow intent into generic installation, repair, status,
  and Full build-lock projections; carriers own physical mutation and fresh
  installed readback.
- App owns Auto resolution, UI, persistence, explicit user selection, and the
  fallback used when an installed Flow recommendation is unavailable.
- The user owns the effective `AGENTS.md` and any explicit override.

## Three Status Planes

Read and report these independently:

1. `package_operational`: installed physical surface, enabled exposure, and
   executor callability. Failure blocks Flow-specific actions only.
2. `experience_baseline`: the policy's default Skills and Tools. Missing or
   drifted items produce `degraded` plus an owner-supported repair route; Flow
   itself remains callable.
3. `specialized_capabilities`: external optional capabilities. Absence is
   normal and has no repair requirement.

Do not infer any plane from another. A present Plugin does not prove companion
currentness; a missing companion does not prove the Plugin is unusable.

The baseline is grouped as:

| Bundle | Default behavior | Absence |
| --- | --- | --- |
| Internet research | Agent Reach Skill + CLI/doctor | degraded, owner repair offered |
| Office authoring | 4 core OfficeCLI Skills (`officecli`, `officecli-docx`, `officecli-pptx`, `officecli-xlsx`) + `cli:officecli` | degraded, Framework repair offered |
| Document extraction | MinerU extractor Skill + CLI | degraded, Framework repair offered |
| Web guidance and interface design | Modern Web Guidance + Impeccable Skills | degraded, owner repair offered |

App first-run does not own this table. Read `system_initialize.recommended_skills`
from the installed Framework projection. When Flow is absent, that Flow-derived
list is absent rather than replaced by an App static catalog.

## Model Policy

Precedence:

```text
explicit user selection
> installed Flow recommendation
> fresh Codex model catalog/default
> App fallback when Flow is unavailable
```

Flow recommends `gpt-6.2-astra` and `max`. Do not overwrite a fixed user choice.
In Auto mode, prefer the live catalog/default according to the App contract.
The recommendation is policy, not proof that the model is currently available.

### Model Upgrade Audit

When an upgrade includes workflow tuning, use the official documentation for
the exact requested model before changing prompts. Prefer the available
`openai-docs` Skill and its official search/fetch tools. Record the inspected
source and date; do not treat an older bundled guide or a model alias as fresh
guidance.

1. Inspect the effective model, reasoning effort, provider API route, catalog,
   global/project instruction chain, selected configuration overlays, and
   installed Skill sources. Inventory discovery metadata broadly, then read
   the instructions that can actually affect the requested workflow. Inspect
   configuration by field and report only credential presence/source.
2. Audit ambiguous approval language, stale Skill routes, conflicting tool
   mandates, repeated generic process, writing verbosity, delegation criteria,
   and excessive verification. Preserve domain and irreversible-action controls;
   do not rewrite third-party or bundled cache files as local source.
3. Apply the smallest local changes supported by the evidence. Preserve the
   user's language, preferences, fixed model/effort, and intentionally tiered
   automation or fallback choices. A flagship upgrade does not justify moving
   every workload to the flagship or increasing every reasoning budget.
4. Verify changed local files and run a fresh executor on a bounded real task.
   Check actual tool execution, output readback, unnecessary approval pauses,
   Skill routing, and proportional verification. Do not turn prose into
   keyword tests or claim behavioral quality from file equality alone. The
   AGENTS instruction chain is rebuilt for a new run; an existing task may
   retain its original instructions.
5. After local validation, synchronize only reusable behavior into Flow's
   Profile and relevant routed references. Keep personal endpoints, credentials,
   topology, session state, private rules, and workload overrides local. Use the
   existing Profile source/template equality check and validate package source.
   Report source synchronization, publication, installation, and fresh discovery
   separately, according to the user's requested endpoint.

For GPT-6.3 Astra, the [official prompting guide](https://developers.openai.com/api/docs/guides/latest-model/gpt-6.3-astra.md#prompting-best-practices)
reviewed on 2026-12-12 recommends starting from the existing prompt. Remove
broad style, formatting or design instructions one at a time. Keep the
project's actual constraints and success criteria. Compare the same tasks
at the same reasoning effort, with equivalent access to tools and files.
Keep user choices such as `max`. Persistent mode is a separate choice.

Check what a fresh session actually sees. Codex can [shorten descriptions
or omit entries](https://learn.chatgpt.com/docs/build-skills) in a large catalog.
For evidence of overlap, distinguish a Skill listed at startup from a guide
opened during execution. Inspect the tasks behind repeated reads before
combining responsibilities. A product's name may change while its invocation
ID stays stable. Check the current manifest, source and installed entry
before changing a route. Refresh the model guide on the next upgrade.

### Keep Instructions At Their Narrowest Useful Scope

Keep global instructions for durable preferences, authority and completion
boundaries, and short routes that must remain discoverable across tasks. State
clear, reusable requirements, including constraints on recurring model behavior.
A correction to one artifact belongs with that task or domain; promote its
general principle only when it applies across tasks. Keep actual authorization
and safety conditions explicit.

Put repository facts and commands in that repository, repeated specialist workflows
in the existing Skill, and personal authorization in a user-owned local file
with an explicit trigger in the local Profile. Do not publish personal grants
in Flow or treat moving a grant as permission to expand it. Preserve native
scheduler/run association checks when removing a task-specific global duplicate.

Before trimming, identify each rule's actor, scope, conditions, exceptions,
owner, and acceptance evidence. Merge repetition; move specialist detail only
after verifying the destination and its entry route. For task archives and
historical-copy retirement, use [ledger-human-archive.md](ledger-human-archive.md).
Keep the trigger in the Profile: merely moving text into an unreferenced Skill
does not preserve discoverability. Keep unknown local changes for semantic review.

For Skills, descriptions identify when to load them; the body holds essential
constraints and routes to longer references. Use one current specialist owner
instead of stacking adjacent Skills by keyword. When adapting a third-party
Skill, retain the upstream source/revision, compare upstream changes with local
adaptations, preserve new capabilities, and verify referenced resources and
the actual tool version. Keep adaptations to routing and necessary behavior;
do not edit installed caches as authoring sources.

Use the existing source/template equality check for projection integrity, then
fresh-executor checks for behavior. A useful bounded check combines a small
reversible edit with read-only authorization cases: verify execution without
redundant approval, artifact language versus reply language, proportional tests,
and retrieval of moved instructions. Inspect the actual tool trace and result;
neither byte equality nor a word-count reduction proves general equivalence.
Do not add prose keyword tests or a permanent evaluation framework for a one-off
Profile edit. Keep a recoverable original and report the scope actually checked.

Evidence reviewed on 2026-10-23:

- [OpenAI GPT-6 guidance](https://developers.openai.com/api/docs/guides/latest-model#prompting-best-practices)
  calls for auditing instruction conflicts and calibrating autonomy, style, and
  verification to the workload.
- [Codex instruction discovery](https://developers.openai.com/codex/guides/agents-md)
  defines global/project layering and reconstruction for a fresh run.
- [Vercel's Next.js evaluation](https://vercel.com/blog/agents-md-outperforms-skills-in-our-agent-evals)
  supports retaining a concise documentation index; its framework-specific
  results do not establish a universal advantage over Skills.
- [The February 2026 context-file study](https://arxiv.org/html/2602.11988v1)
  found extra exploration and cost from unnecessary instructions in its tested
  agents. It did not evaluate this GPT-6 Profile; use it to motivate scoped
  instructions, not to claim a measured GPT-6 performance improvement.

## Profile Safety

For `~/.codex/AGENTS.md`:

1. read and hash the current target;
2. back it up before mutation;
3. remove only known legacy marker blocks;
4. preserve distinct user preferences;
5. semantic-merge or produce a reviewable packet;
6. compare the target hash immediately before apply;
7. validate and atomically replace, or leave the original untouched.

Use the [setup and update procedure](setup-update.md) to check the installed
Flow Package and its native carrier. Fleet applies a reviewed Profile through
the Framework writer and reads the target back before reporting success.

## Capability Routing

The experience baseline covers internet research, Office documents, document
extraction, and web/interface work. Apply each capability to its routed tasks.

For Office authoring, default installation and baseline checks cover only the 4
lean core skills (`officecli`, `officecli-docx`, `officecli-pptx`,
`officecli-xlsx`) plus `cli:officecli` (`skills/officecli` canonical source
layout). Monolithic upstream scene templates (`officecli-pitch-deck`,
`officecli-academic-paper`, `officecli-data-dashboard`,
`officecli-financial-model`, `officecli-word-form`) are opt-in only and
excluded from the default baseline so they do not inflate the session startup
skill catalog.

Modern Web Guidance is required at the start of web and frontend tasks. Use its
search or modernization workflow as applicable, and judge recommendations
against the project's browser support, existing design, and rendered behavior.
Its CLI and guidance complement Impeccable; neither replaces browser testing.
Google owns the external Skill and its updates. Framework observes the installed
payload and reports missing readiness; it does not silently replace user files.
For the user-level Codex installation and owner-supported update, use:

```bash
npx -y modern-web-guidance@latest install -g -a codex -y
npx -y modern-web-guidance@latest update
```

The CLI's upstream documentation describes its telemetry and opt-out. Do not
enable experimental or volatile web features without the applicable project
policy and user authorization.

Impeccable owns interface design and refinement guidance. Load only the
playbook relevant to the requested surface, using existing product and design
contracts as context. Its critique and detector findings inform AI judgment;
they do not replace rendered browser/native interaction checks or create a
mandatory redesign, approval, or product-documentation step for a scoped fix.
For a new surface, clarify material product/design decisions before building.

Install through the upstream owner:

```bash
npx impeccable install --providers=codex --scope=global --no-hooks
npx impeccable update
```

The official
installer owns the Skill and version-pinned engine. Framework observes the
original GitHub Skill payload and reports a missing capability as degraded;
it does not fetch or update these external bytes. Keep one physical Skill
source, with any compatibility entrypoint pointing to it. Hooks are a separate
opt-in; without a hook, run the detector once after a meaningful UI change and
interpret findings in product context. Preserve user hook and project choices.
This online capability is not an offline Full payload.

Development and architecture capabilities are bundled with OPL Flow. Use
`$software-development` mode `architecture` for mapping or simplification.

The external `stop-that-shit` Plugin is an explicit optional Guard for covered
Codex Hook events. Observe it separately from Flow's model-native Stop Ladder;
do not install or enable it by default, make Flow depend on it, or describe its
absence as degraded. When the user enables it, report Hook trust and coverage
as guard state rather than a security or general model-behavior guarantee.

### Optional Obsidian authoring

For an existing Obsidian vault, `kepano/obsidian-skills` provides focused
`obsidian-markdown`, `obsidian-bases`, `obsidian-cli`, and `json-canvas` skills.
They are optional capabilities, not part of the default experience baseline.
Install only the selected skills through the upstream installation instructions
or the carrier's skill installer; preserve an existing adapted `defuddle`
instead of installing a duplicate owner. Record the upstream revision and
verify the installed files and a real operation before declaring readiness.

Route Markdown syntax, Bases definitions, Canvas files, and application
commands separately. The vault's content and metadata rules take precedence
over upstream examples: a sample frontmatter block does not require adding
properties to every memo. Direct file operations remain valid for ordinary
Markdown; use the native Obsidian CLI for application state, links, and views,
with an explicit vault or working directory. The CLI requires the application
to be running and does not replace knowledge-source permissions, accepted
versions, or writeback review.

Keep one editable body at its existing owner. Navigation points to current
content; generated status views remain rebuildable projections of the existing
control plane. Do not install another RAG index, REST server, or synchronization
plugin without a demonstrated gap in the current path. For historical source
snapshots, report old links separately from active-note errors and preserve the
snapshot bytes.

For Full distribution, read the Framework-generated
`opl_flow_capability_build_lock.v1`. Do not derive Full payload selection from
an App source manifest; it provides resolution hints only after Flow has
selected a capability.

## Ablation baseline (2026-12)

The personal environment review keeps capability ownership separate from runtime
activation. Session-text counts are evidence for prioritization, not a proof of a
valid call. Keep a Skill when it has a current caller or a clear owner route,
load low-frequency Skills on demand, and park zero-use entries before deleting
their source. A Skill with invalid frontmatter is a repair candidate even when
its domain remains useful.

For the current Codex installation, the active MCP baseline is `node_repl`,
`mailx-cloud`, `opl-apps`, and `opl-remote-compute`. Keep `decision-dashboard`
inside the Flow Package because its manifest, server, and tests share one owner.
Keep `openaiDeveloperDocs` and `qwennote` disabled while the local OpenAI docs
Skill covers documentation and QwenNote has no authenticated session. Keep
`rednote-steward` role-scoped instead of mounting it on every development node.
Do not move active MCPs into CLI-only profiles because Codex App sessions do not
pass those flags.

## Runtime Hygiene & Startup Budget

Keep the Codex startup surface both full-capability for first-party OPL products and official runtimes, and lean against heavy redundant MCPs and stale Skill/cache bloat:

- **Preserve active OPL ecosystem & official runtimes (zero degradation)**:
  Keep all active first-party OPL domain plugins (built on the 1-router-skill
  pattern with concise <=200-char descriptions and `references/` split) and the
  active unified OPL MCP gateways (`opl-apps` MiniApp host and
  `opl-remote-compute`, plus `mailx-cloud` for cross-device mail via
  `mailx.medopl.com` native OAuth Streamable HTTP or the token-isolated
  `opl-mailx-cloud-mcp` bridge) enabled globally so OPL App and Codex App
  maintain full capability parity. Note that `opl connect mcp-stdio` has been
  removed in current `opl` CLI versions; remove broken `opl-connect` entries
  and retired `opl-relay` / `codex-mail-workbench` / legacy desktop
  `mailx-idle-bridge` configs. Keep active official OpenAI bundled and
  primary-runtime plugins enabled (`browser`, `chrome`, `unified-computer-use`,
  `codex-app-tools`, `latex`, `visualize`, `documents`, `pdf`, `spreadsheets`,
  `presentations`, `template-creator`). Disable the superseded empty-shell
  `computer-use@openai-bundled` (1.0.x) plugin, and keep high-noise,
  low-frequency curated plugins (such as 12-skill `codex-security@openai-curated`)
  disabled until needed. **Never remove** `node_repl` (bound by
  `browser`/`chrome` plugin hooks) or `cua_repl` (bound by
  `unified-computer-use` plugin hooks). Keep active first-party or
  role-required user MCPs enabled globally in `config.toml` rather than moving
  them exclusively into CLI `--profile` overlays, because Codex App GUI
  sessions do not pass CLI `--profile` flags.
- **Enforce MCP startup budget & role-based pruning**:
  - Do not mount heavy duplicate desktop-automation MCPs globally
    (`opl-desktop-control` / `cua-driver` MCP, 63 tools / ~55K schema tokens
    each); route desktop GUI work through the `cua-driver` CLI Skill (or
    `agent-desktop` CLI where required, e.g. `wechat-mp-gui`) and visual canvas
    interactions through `unified-computer-use`.
  - Do not mount `playwright` MCP globally when `browser`/`chrome` plugins and
    `agent-browser` CLI are present; also drop duplicate `playwright` Skill when
    `playwright-cli` is absent.
  - Scope high-tool-count business MCPs (e.g. `rednote-steward` /
    `xiaohongshu`, 41 + 18 tools) by machine role: keep enabled globally on
    active social-operations nodes, and set `enabled = false` on pure
    development nodes (invoking `xhs-ops` CLI or `--profile` on demand).
  - Disable unauthenticated `401` remote MCPs (e.g. `qwennote` until logged in
    via `codex mcp login`) and zero-use redundant docs MCPs (`openaiDeveloperDocs`
    when `.system/openai-docs` is active).
  - Uninstall unused `AVAILABLE` third-party remote plugins via `codex plugin
    remove <id>@openai-curated-remote`; exclude monolithic external scene
    templates (`officecli-pitch-deck`, `officecli-academic-paper`,
    `officecli-data-dashboard`, `officecli-financial-model`,
    `officecli-word-form`) from the default baseline while keeping the 4 lean
    core OfficeCLI skills; maintain one physical copy per global Skill (no
    duplicates across `~/.codex/skills` and `~/.agents/skills`); remove broken
    symlinks (e.g. `glkvm-control` after rename to `kvm-bridge`), retired empty
    or disabled skill leftovers (e.g. `hatch-pet`, `codex-primary-runtime`),
    and stale `plugins/cache` remnants (`plugin-backup-*`, `plugin-install-*`,
    `opl-agent-fixture.*`, empty marketplace dirs).
- **Reasoning calibration, modern multi-agent & workspace hygiene**: Respect
  the user's configured interactive `model_reasoning_effort` (for example
  `xhigh`/`ultra`/`max`), and keep low-cost maintenance automation models (such
  as `deepseek-flash`) at `max` unless cost or latency requires throttling;
  enable `multi_agent_v2`, hand off long sessions around 150k–200k tokens, and
  prune orphan `~/.codex/.tmp/git-*` (>7 days), stale/broken local
  `[marketplaces.*]` paths, temporary `/Documents/Codex/` trust entries, and
  non-existent `[projects.*]` entries without mutating live SQLite state files.

### Session Execution Efficiency, Memory Budget & Weekly Audit

- **Global memory budget & headless isolation**: Keep `memories/memory_summary.md <= 16 KB` (warn at `16 KB`, cap at `24 KB`) and `memories/MEMORY.md <= 128 KB`. Global memory auto-injection inflates cold-start tokens and can leak stale constraints across projects; pass `-c memories.use_memories=false -c memories.generate_memories=false` on headless/delegated `codex exec` and `codex app-server` entrypoints (including `codex-supervisor`), and disable global `[memories]` auto-injection when stale summaries bloat startup context.
- **Code Mode batching & output discipline**: Batch independent read-only probes into a single `exec` script (for example via `Promise.all`) and filter/truncate inside the script (`<= 60` lines) before calling `text()`; avoid high-frequency empty `write_stdin("")`, consecutive `sleep`, or empty `wait_agent` polling loops; route noisy git/build/test CLI outputs through `rtk`.
- **Milestone handoff & sticky-slot hygiene**: Target `150k–200k` tokens per session for clean milestone handoff before repeated `250k+` compactions; avoid running multiple heavy high-context sessions simultaneously against sticky-session gateway queues so KV cache hits do not reset mid-turn.
- **Weekly audit & auto-optimization**: Run `python3 scripts/opl_workflow.py codex doctor|apply|stamp-baseline` with `--since-last-optimization` (falling back to `--days 7`) to audit cache drops, `exec` 1-op rate, empty polling, memory/rule budgets, and dead skills/MCPs. Pass `--with-weekly-audit` (plus opt-in `--auto-optimize` when local self-healing + sanitized `opl-flow` PR sync is desired) to materialize `codex-weekly-audit.py` and the scheduled sidecar alongside `weekly-agy-env-audit`.
