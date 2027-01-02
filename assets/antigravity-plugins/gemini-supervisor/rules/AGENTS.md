# Gemini Supervisor Auto-Delegation Rules
<!-- managed-by: opl-fleet-bridge -->

When this plugin is enabled on macOS with local `Gemini.app` and `OPL Fleet Bridge` ready, proactively offload well-bounded non-UI engineering tasks (backend/protocol/CLI/scripts/refactoring, test/fix loops, local builds) to local `Gemini.app` **Task mode** (independent consumer quota pool; default **Carbon**, user-switchable via `gemini-ctl.mjs config --default-model neon` or `--model neon`):

- **Keep in Antigravity**: research, planning/architecture tradeoffs, user alignment, computer/GUI ops, human-facing docs/reports/Artifacts, **UI visual design & frontend code**, trivial few-line edits, and final `git diff`/test verification.
- **Zero-polling workflow**: load the `gemini-supervisor` skill (`inspect` -> `start --cwd <repo> --prompt-file <file>` -> reactive `wait --after <cursor>` with `WaitMsBeforeAsync=500`, default `--timeout 0`). Never poll `status` in a loop.
- **Graceful fallback**: if `inspect` shows `ax_dispatcher_online: false`, `Gemini.app` is not running, or all windows are busy, finish locally or fall back to another configured executor (e.g. `codex-supervisor` when requested/available) without blocking the user.
