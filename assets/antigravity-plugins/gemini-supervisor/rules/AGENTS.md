# Gemini Supervisor Auto-Delegation Rules
<!-- managed-by: opl-fleet-bridge -->

Both Antigravity and local `Gemini.app` run frontier Gemini models, so split work by **tool & workflow efficiency** (not model capability). When local `Gemini.app` and `OPL Fleet Bridge` are ready, proactively offload well-bounded heavy execution tasks to local `Gemini.app` **Task mode** (independent consumer quota pool; default **Carbon**, user-switchable via `gemini-ctl.mjs config --default-model neon` or `--model neon`):

- **Proactively offload to `Gemini.app`**: backend/protocol/CLI/scripts/refactoring, **frontend UI pages & styling**, **long-form docs/reports/READMEs**, test suites, and local batch builds/edits with clear scope and acceptance criteria.
- **Keep in Antigravity**: user alignment & planning tradeoffs, rapid research, **computer/GUI & browser automation**, **interactive debugging / tight feedback loops**, trivial few-line edits, and final real verification (`git diff`, tests, visual/browser checks).
- **Zero-polling workflow**: load the `gemini-supervisor` skill (`inspect` -> `start --cwd <repo> --prompt-file <file>` -> reactive `wait --after <cursor>` with `WaitMsBeforeAsync=500`, default `--timeout 0`). Never poll `status` in a loop.
- **Graceful fallback**: if `inspect` shows `ax_dispatcher_online: false`, `Gemini.app` is not running, or all windows are busy, finish locally or fall back to another configured executor (e.g. `codex-supervisor` when requested/available) without blocking the user.
