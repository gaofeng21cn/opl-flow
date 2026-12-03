# Develop And Deliver

Take the shortest safe path from the request to a verified terminal outcome. Repository code, contracts, callers, and runtime readback remain authoritative for ground truth; let the latest direct user instruction set scope and completion criteria while respecting real permissions, safety, and data-integrity boundaries.

## Core Principles

1. **Minimal end-to-end main path first**: Trace the real caller, owner, and write set before editing. Build and prove one working vertical path to a verifiable terminal outcome before expanding scope or optimizing edges.
2. **Fix root breakpoints first on failure**: Reproduce the failure or trace the execution path to its deepest verifiable breakpoint, then fix or simplify the owning code directly. Do not add standalone `preflight`, `guard`, `snapshot`, or `readback` scripts as the default fix for a fragile path. Never substitute extra tests, receipts, audits, or waiting for progress; run the narrowest sufficient test after fixing, and update stale test assertions when confirmed behavior changes.
3. **AI judges semantics, structure, and aesthetics; machines guard hard boundaries**: Let the model judge architecture, code quality, prose, and UI; limit deterministic gates to identity, permissions, money, concurrency, schema validity, and link/data integrity. Never enforce semantics with keyword locks, length budgets, or source-literal mirrors.
4. **Default to forward-compatible schemas**. Accept and ignore unknown fields in internal configuration, state, and cross-module JSON. Validate the fields the consumer needs and avoid exact-key policing in evolving schemas.
5. **Keep auxiliary steps fail-open and self-healing**. Log telemetry, peripheral sync, self-update, and optional preflight failures, then continue the main path. Repair recoverable local permissions and normalize benign filesystem or ordering differences where possible. Keep fail-closed checks at concrete high-risk boundaries, including identity and authorization, billing, concurrency, core data integrity, multi-tenant network, storage, quota, and symlink isolation, medical PHI redaction, and prevention of accidental production downgrades.
6. **Retire legacy code cleanly**: Validate the successor on the live path, switch real callers in coherent batches, then delete obsolete writers, readers, schemas, and tests completely. Before removing a CI check, verify the remote branch protection requirements and identify cross-repository consumers. Migrate consumers and update required-check references before removing the producer. Never keep "old file/word absent" checks, patch-number locks, or line-count budgets.
7. **Match governance weight to repository tier**:
   - **Tier 0** (production billing, multi-tenant, security-critical): strict identity, authorization, money, concurrency, and readback guards.
   - **Tier 1** (core platform): behavior tests, schema validation, and single-source ownership; no source-literal mirrors or line budgets.
   - **Tier 2** (domain, personal, or P2 repos and small `app/*` tools): default to zero `contracts/*.json`, zero receipt files, one lightweight CI job, and `AGENTS.md <= 2 KB`.

## Git SSOT And Concurrency

- **Verify the terminal surface**: A worktree, local branch, PR, candidate, or unit test is not artifact SSOT. Land into the user-named canonical target (default remote `main` for Git), verify absorbed remote state, and clean up task worktrees and temporary task refs in the same task.
- **One writer per shared target**: Isolate parallel work by worktree and disjoint write set. Canonical `main`, releases, deployments, databases, and shared VMs allow one bounded writer at a time; never keep permanent dual writes or silent runtime fallbacks.
- **Proportional verification**: Check prerequisites once before running a lane, then run the narrowest test covering the changed behavior; broaden only for shared contracts, persistence, or real blast radius.

## User Ownership Of Local Files

In trusted single-user environments, users own their Obsidian notes,
manuscripts, drafts, images, and workspace files, including those produced by
personal stewards and OPL standard agents. Editing files in place is a core
feature. Read the current file and continue the workflow after a manual edit.
Never treat the edit as tampering or block with `source_drifted`,
`source_expired`, `REVISION_CONFLICT`, `Task content fingerprint changed`, or
`expected_sha256 mismatch`. Never require an `inspect-source → review-source`
approval cycle for the edit.

Use hashes of local user files only to silently invalidate caches, rebuild
derived outputs (such as remixing audio after a voiceover edit), or deduplicate
media in bulk. Reserve mandatory SHA-256 integrity verification for network
downloads of binaries, installers, packages, and images, and for multi-tenant
cloud isolation.

## OPL Agent Apps

Follow Framework's [Agent App standard](https://github.com/gaofeng21cn/one-person-lab/blob/main/docs/policies/agent-native-app-policy.md) and [development guide](https://github.com/gaofeng21cn/one-person-lab/blob/main/docs/mcp-apps/development.md) within existing `AgentBlueprint` / `EvalSpec` contracts. Reuse the Package, MCP Apps SDK, Connect, knowledge sources, and task runtime rather than building parallel infrastructure. Verify one end-to-end discovery -> invocation -> owner readback path. Cover stale or revoked authority, write receipt and unknown-outcome reconciliation, and no-UI recovery only when the app integrates with those boundaries. For Tier 2, keep the smallest working path with zero `contracts/*.json` and no receipt or approval scaffolding by default. Report the source, Host UI, installed carrier, and domain evidence that the task requires.

## Conditional Sub-Guides

Load only when that boundary applies: `production-change.md` (releases, deployments, migrations, destructive/public writes), `legacy-change.md` (characterization seams), `pre-push.md` (pre-push checks or lease-safe history rewrites), or `../prototype/guide.md` (throwaway experiments).
