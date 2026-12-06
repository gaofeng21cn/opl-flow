"""Fleet v2 run telemetry, task classification, advisory prefer inference, and capacity analytics.

Runner Core module: zero imports from OPL Flow continuity/ledger layers.
"""

from __future__ import annotations

from collections import Counter, defaultdict
import contextlib
import datetime as dt
import http.client
import json
import math
import os
from pathlib import Path
import re
import shlex
import tempfile
from typing import Any, Callable, Iterable
from urllib.parse import urlparse
import uuid

from . import fleet_common
from .fleet_common import FleetError, normalize_node_id, parse_requirements, parse_utc, utc_now

try:
    from .. import opl_state_store as state_store
except (ImportError, ValueError):  # Direct script execution.
    import opl_state_store as state_store


RUN_RECORD_SCHEMA = "opl_fleet_run_record.v2"
ANALYTICS_SCHEMA = "opl_fleet_analytics.v1"

TASK_CATEGORIES: tuple[str, ...] = (
    "test",
    "build",
    "lint_typecheck",
    "git_sync",
    "docker_container",
    "gpu_ml",
    "media_render",
    "deploy_ops",
    "probe_diag",
    "general",
)

EXTERNAL_RUN_STATUSES = frozenset(
    {"completed", "failed", "started", "unknown", "timed_out", "unavailable"}
)

_CRED_FLAGS = frozenset(
    {"--token", "--api-key", "--apikey", "--password", "--pass", "--secret", "--auth", "--bearer", "-t", "-p"}
)
_CRED_TOKEN_RE = re.compile(
    r"(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{12,}|AKIA[0-9A-Z]{16})"
)
_CRED_ENV_RE = re.compile(
    r"^([A-Za-z0-9_.-]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|APIKEY|AUTH|BEARER)[A-Za-z0-9_.-]*)=(.+)$",
    re.IGNORECASE,
)


def summarize_run_argv(argv: list[str]) -> str:
    """Summarize and redact credentials from a structured argv list."""
    if not argv:
        return ""
    tokens: list[str] = [Path(str(argv[0])).name or str(argv[0])]
    redact_next = False
    for raw in argv[1:7]:
        token = str(raw)
        lowered = token.casefold()
        if redact_next:
            tokens.append("***")
            redact_next = False
            continue
        if lowered in _CRED_FLAGS:
            tokens.append(token)
            redact_next = True
            continue
        if "=" in token:
            flag_part, _, val_part = token.partition("=")
            if flag_part.casefold() in _CRED_FLAGS:
                tokens.append(f"{flag_part}=***")
                continue
            assign_match = _CRED_ENV_RE.match(token)
            if assign_match:
                tokens.append(f"{assign_match.group(1)}=***")
                continue
            if _CRED_TOKEN_RE.search(val_part):
                tokens.append(f"{flag_part}=***")
                continue
        if _CRED_TOKEN_RE.search(token):
            tokens.append("***")
            continue
        tokens.append(token)
    if len(argv) > 7:
        tokens.append("…")
    joined = " ".join(tokens)
    return joined if len(joined) <= 160 else joined[:159] + "…"


def sanitize_command_summary(summary: str) -> str:
    """Redact credentials from an external command summary and bound length."""
    cleaned = str(summary or "").strip()
    if not cleaned:
        return ""
    prefix = ""
    body = cleaned
    repo_prefix = re.match(r"^([A-Za-z0-9._/-]{1,80}):\s+(.+)$", cleaned)
    if repo_prefix:
        prefix = f"{repo_prefix.group(1)}: "
        body = repo_prefix.group(2)
    try:
        tokens = shlex.split(body)
    except ValueError:
        tokens = body.split()
    if not tokens:
        return ""
    sanitized = prefix + summarize_run_argv(tokens)
    return sanitized if len(sanitized) <= 160 else sanitized[:159] + "…"


def classify_task_category(
    command_summary: str = "",
    *,
    argv: Iterable[str] | None = None,
    cwd_label: str | None = None,
    prefer: Iterable[str] | None = None,
    requires: Iterable[str] | None = None,
    explicit_category: str | None = None,
) -> str:
    """Deterministically classify a Fleet task into one of 10 orthogonal workload buckets."""
    if explicit_category:
        normalized = explicit_category.strip().lower().replace("-", "_")
        if normalized in TASK_CATEGORIES:
            return normalized

    joined_argv = " ".join(str(item) for item in (argv or ()))
    text = f"{command_summary} {joined_argv}".lower()
    req_set = {str(x).lower() for x in (requires or ())}
    pref_set = {str(x).lower() for x in (prefer or ())}
    cwd_text = str(cwd_label or "").lower()

    if (
        {"cuda", "gpu"} & req_set
        or "gpu" in pref_set
        or re.search(r"\b(nvidia-smi|nvcc|torchrun|pytorch|vllm|ollama|llama-cli|mlx_lm|comfyui|diffusers|train\.py)\b", text)
    ):
        return "gpu_ml"

    if re.search(r"\b(ffmpeg|ffprobe|blender|magick|imagemagick|remotion|yt-dlp|whisper|kokoro|tts)\b", text) or "视频" in cwd_text:
        return "media_render"

    if "docker" in req_set or re.search(r"\b(docker|podman|orbstack|kubectl|helm|nerdctl|docker-compose|buildx)\b", text):
        return "docker_container"

    if re.search(
        r"\b(pytest|unittest|vitest|jest|playwright|cypress|ctest|go\s+test|cargo\s+test|swift\s+test|flutter\s+test)\b|--test\b|\bnpm\s+(?:run\s+)?test\b|\bpnpm\s+(?:run\s+)?test\b",
        text,
    ):
        return "test"

    if re.search(
        r"\b(tsc|typecheck|mypy|pyright|ruff|eslint|biome|flake8|clippy|golangci-lint|shellcheck|swiftlint)\b",
        text,
    ):
        return "lint_typecheck"

    if re.search(
        r"\b(xcodebuild|swift\s+build|cargo\s+build|go\s+build|vite\s+build|next\s+build|webpack|esbuild|tsup|gradle|gradlew|mvn|cmake|ninja|make|build-app\.sh|build-dmg\.sh)\b|\b(?:npm|pnpm|yarn)\s+run\s+build\b",
        text,
    ):
        return "build"

    if re.search(
        r"\b(deploy|systemctl|launchctl|ansible|terraform|pulumi|gcloud|aws\s+|rsync\s+|scp\s+|opl-fleet-cockpit-deploy|gh\s+release)\b",
        text,
    ):
        return "deploy_ops"

    if re.search(r"^\s*(?:[a-z0-9._/-]+:\s*)?git\s+(?:status|fetch|pull|push|worktree|rev-parse|diff|log|clone|checkout)\b", text):
        return "git_sync"

    if re.search(
        r"^\s*(?:[a-z0-9._/-]+:\s*)?(?:true|uname|hostname|whoami|uptime|df|free|ps|ls|pwd|sw_vers|system_profiler|tailscale\s+status|opl-fleet\s+(?:status|doctor|inventory|nodes))\b",
        text,
    ):
        return "probe_diag"

    return "general"


def infer_advisory_prefer(
    command_summary: str = "",
    *,
    argv: Iterable[str] | None = None,
    requires: Iterable[str] | None = None,
) -> list[str]:
    """Infer non-intrusive specialty `prefer` tags when the caller omitted explicit `prefer`."""
    joined_argv = " ".join(str(item) for item in (argv or ()))
    text = f"{command_summary} {joined_argv}".lower()
    req_set = {str(x).lower() for x in (requires or ())}

    if {"cuda", "gpu"} & req_set or re.search(r"\b(nvidia-smi|nvcc|torchrun|vllm|cuda|pytorch)\b", text):
        return ["gpu"]
    if {"macos", "apple-silicon", "mac-gui", "mac-signing", "tart"} & req_set or re.search(
        r"\b(xcodebuild|xcrun|codesign|notarytool|swift\s+build|swift\s+test|tart\s+)\b", text
    ):
        return ["apple-gui"]
    if {"wsl", "windows", "linux"} & req_set or re.search(r"\b(apt-get|systemctl|wsl\.exe|powershell)\b", text):
        return ["linux"]
    category = classify_task_category(command_summary, argv=argv, requires=requires)
    if category in {"test", "lint_typecheck", "docker_container", "build"}:
        return ["general"]
    return []


def duration_ms_between(started_at: str, finished_at: str) -> int:
    try:
        delta = parse_utc(finished_at) - parse_utc(started_at)
        return max(0, int(round(delta.total_seconds() * 1000)))
    except Exception:
        return 0


def clean_provenance_token(value: Any, *, max_len: int = 64) -> str | None:
    if not isinstance(value, str):
        return None
    cleaned = re.sub(r"[^A-Za-z0-9._:@/-]", "-", value.strip())[:max_len].strip("-")
    return cleaned or None


def detect_origin_provenance(
    *,
    origin_node: str | None = None,
    origin_carrier: str | None = None,
    origin_context: str | None = None,
    cwd: str | None = None,
) -> tuple[str | None, str, str | None]:
    resolved_node = clean_provenance_token(origin_node)
    if not resolved_node:
        try:
            resolved_node = clean_provenance_token(fleet_common.node_identity())
        except Exception:
            resolved_node = None

    resolved_carrier = clean_provenance_token(
        origin_carrier or os.environ.get("OPL_ORIGIN_CARRIER"),
        max_len=32,
    )
    if not resolved_carrier:
        if os.environ.get("CODEX_THREAD_ID") or os.environ.get("CODEX_SANDBOX"):
            resolved_carrier = "codex"
        elif os.environ.get("ANTIGRAVITY_CLI") or os.environ.get("AGY_SESSION_ID"):
            resolved_carrier = "antigravity"
        elif os.environ.get("GEMINI_WORKSPACE_DIR"):
            resolved_carrier = "gemini"
        else:
            resolved_carrier = "cli"

    raw_ctx = origin_context or os.environ.get("OPL_ORIGIN_CONTEXT")
    if not raw_ctx and cwd:
        raw_ctx = Path(os.path.expanduser(str(cwd))).name
    resolved_ctx = clean_provenance_token(raw_ctx, max_len=80)
    return resolved_node, resolved_carrier, resolved_ctx


def infer_blocked_reason(skipped: Iterable[str], *, status: str, fallback: bool) -> str | None:
    """Derive primary scheduling contention/blocker code from skipped candidate entries."""
    items = [str(x) for x in skipped if x]
    if not items and status not in {"unavailable"} and not fallback:
        return None
    joined = " ".join(items).lower()
    if "active-lease" in joined or "leased" in joined or "busy" in joined:
        return "active_lease_or_busy"
    if "wake-failed" in joined:
        return "wake_failed"
    if "offline" in joined:
        return "candidates_offline"
    if "insufficient-memory" in joined:
        return "insufficient_memory"
    if "missing-gpu" in joined:
        return "missing_gpu"
    if "missing-features" in joined:
        return "missing_features"
    if "doctor-not-ready" in joined:
        return "doctor_not_ready"
    if status == "unavailable":
        return "no_matching_candidate"
    return None


def _opt_nonneg_int(val: Any) -> int | None:
    if val is None or isinstance(val, bool):
        return None
    if isinstance(val, (int, float)) and math.isfinite(val):
        return max(0, int(round(val)))
    return None


def _opt_nonneg_float(val: Any) -> float | None:
    if val is None or isinstance(val, bool):
        return None
    if isinstance(val, (int, float)) and math.isfinite(val):
        return round(max(0.0, float(val)), 2)
    return None


def build_run_record_v2(
    *,
    run_id: str,
    source: str,
    status: str,
    executed_on: str | None,
    command_summary: str,
    started_at: str,
    finished_at: str,
    dispatch_id: str | None = None,
    origin_node: str | None = None,
    origin_carrier: str | None = None,
    origin_context: str | None = None,
    route_channel: str | None = None,
    cwd_label: str | None = None,
    requires: Iterable[str] = (),
    prefer: Iterable[str] = (),
    auto_prefer_applied: bool = False,
    task_category: str | None = None,
    score: int | None = None,
    woken: bool = False,
    fallback: bool = False,
    exit_code: int | None = None,
    timed_out: bool = False,
    skipped: Iterable[str] = (),
    blocked_reason: str | None = None,
    wake_ms: int | None = None,
    setup_ms: int | None = None,
    exec_ms: int | None = None,
    peak_rss_mb: float | None = None,
    cpu_user_ms: int | None = None,
    cpu_sys_ms: int | None = None,
    load_1m: float | None = None,
) -> dict[str, Any]:
    req_list = sorted({str(x).strip() for x in requires if str(x).strip()})
    pref_list = sorted({str(x).strip() for x in prefer if str(x).strip()})
    skipped_list = [str(item)[:80] for item in list(skipped)[:12]]
    total_ms = duration_ms_between(started_at, finished_at)
    resolved_wake = _opt_nonneg_int(wake_ms)
    resolved_setup = _opt_nonneg_int(setup_ms)
    resolved_exec = _opt_nonneg_int(exec_ms)
    if resolved_exec is None and status in {"completed", "failed", "timed_out"}:
        overhead = (resolved_wake or 0) + (resolved_setup or 0)
        resolved_exec = max(0, total_ms - overhead)

    resolved_cat = classify_task_category(
        command_summary,
        cwd_label=cwd_label,
        prefer=pref_list,
        requires=req_list,
        explicit_category=task_category,
    )
    resolved_blocked = clean_provenance_token(blocked_reason, max_len=48) or infer_blocked_reason(
        skipped_list, status=status, fallback=fallback
    )

    return {
        "schema": RUN_RECORD_SCHEMA,
        "run_id": str(run_id)[:64],
        "dispatch_id": dispatch_id,
        "source": str(source or "opl-fleet")[:40],
        "origin_node": origin_node,
        "origin_carrier": origin_carrier or "cli",
        "origin_context": origin_context,
        "status": status,
        "executed_on": executed_on,
        "route_channel": clean_provenance_token(route_channel, max_len=32),
        "task_category": resolved_cat,
        "woken": bool(woken),
        "fallback": bool(fallback),
        "command_summary": command_summary[:160],
        "cwd_label": cwd_label[:80] if cwd_label else None,
        "requires": req_list,
        "prefer": pref_list,
        "auto_prefer_applied": bool(auto_prefer_applied),
        "score": score,
        "started_at": started_at,
        "finished_at": finished_at,
        "duration_ms": total_ms,
        "wake_ms": resolved_wake if resolved_wake is not None else (0 if not woken else None),
        "setup_ms": resolved_setup,
        "exec_ms": resolved_exec,
        "peak_rss_mb": _opt_nonneg_float(peak_rss_mb),
        "cpu_user_ms": _opt_nonneg_int(cpu_user_ms),
        "cpu_sys_ms": _opt_nonneg_int(cpu_sys_ms),
        "load_1m": _opt_nonneg_float(load_1m),
        "exit_code": exit_code,
        "timed_out": bool(timed_out),
        "blocked_reason": resolved_blocked,
        "skipped": skipped_list,
    }


def _resolve_daemon_ingest_target() -> tuple[int, str] | None:
    """Locate local OPL Fleet Host loopback port & token for Matrix ingest."""
    if os.environ.get("OPL_DISABLE_MATRIX_INGEST") == "1":
        return None
    env_state = os.environ.get("OPL_BRIDGE_STATE_DIR")
    candidates = [
        Path(env_state) if env_state else (Path(tempfile.gettempdir()) / "opl-gemini-companion"),
        Path.home() / ".local/state/opl-fleet/host",
    ]
    for root in candidates:
        meta_file = root / "daemon.json"
        token_file = root / "mcp-http.token"
        if not meta_file.is_file() or not token_file.is_file():
            continue
        try:
            meta = json.loads(meta_file.read_text(encoding="utf-8"))
            token = token_file.read_text(encoding="utf-8").strip()
            parsed = urlparse(str(meta.get("http_mcp_url") or ""))
            if len(token) >= 32 and parsed.hostname == "127.0.0.1" and parsed.port:
                return int(parsed.port), token
        except (OSError, ValueError):
            continue
    return None


def push_matrix_ingest_best_effort(payload: dict[str, Any]) -> None:
    """Push a sanitized CLI run event to local Matrix bus if daemon is listening (<120ms fail-open)."""
    resolved = _resolve_daemon_ingest_target()
    if not resolved:
        return
    port, token = resolved
    body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=0.12)
    try:
        conn.request(
            "POST",
            "/matrix/ingest",
            body=body,
            headers={
                "Content-Type": "application/json",
                "Authorization": f"Bearer {token}",
            },
        )
        with contextlib.suppress(Exception):
            conn.getresponse().read()
    except OSError:
        pass
    finally:
        with contextlib.suppress(Exception):
            conn.close()


def record_external_run_history(
    *,
    executed_on: str,
    status: str,
    command_summary: str,
    run_id: str | None = None,
    source: str = "external",
    cwd_label: str | None = None,
    exit_code: int | None = None,
    timed_out: bool = False,
    started_at: str | None = None,
    finished_at: str | None = None,
    dispatch_id: str | None = None,
    score: int | None = None,
    requires: str = "",
    prefer: str = "",
    auto_prefer_applied: bool = False,
    task_category: str | None = None,
    origin_node: str | None = None,
    origin_carrier: str | None = None,
    origin_context: str | None = None,
    route_channel: str | None = None,
    woken: bool = False,
    fallback: bool = False,
    blocked_reason: str | None = None,
    wake_ms: int | None = None,
    setup_ms: int | None = None,
    exec_ms: int | None = None,
    peak_rss_mb: float | None = None,
    cpu_user_ms: int | None = None,
    cpu_sys_ms: int | None = None,
    load_1m: float | None = None,
    state_root: Path | None = None,
    _controller_guard: Callable[[], str] | None = None,
) -> dict[str, Any]:
    """Append a sanitized external execution record (e.g. Remote Compute MCP) to run history."""
    if _controller_guard is None:
        from .fleet_runner import controller_guard as _controller_guard

    _controller_guard()
    normalized_node = normalize_node_id(executed_on) if executed_on and executed_on != "none" else None
    normalized_status = str(status or "").strip()
    if normalized_status not in EXTERNAL_RUN_STATUSES:
        raise FleetError(f"unsupported run-record status: {normalized_status}")
    if score is not None and (not isinstance(score, int) or isinstance(score, bool)):
        raise FleetError("run-record score must be an integer")
    now_iso = utc_now().astimezone(dt.timezone.utc).isoformat()
    resolved_started = str(started_at or now_iso)
    resolved_finished = str(finished_at or resolved_started)
    cleaned_source = re.sub(r"[^A-Za-z0-9._-]", "-", str(source or "external").strip())[:40] or "external"
    cleaned_cwd = Path(os.path.expanduser(str(cwd_label))).name[:80] if cwd_label else None
    cleaned_dispatch = (str(dispatch_id).strip()[:128] or None) if dispatch_id is not None else None
    parsed_requires = sorted(parse_requirements(requires)) if requires else []
    parsed_prefer = sorted(parse_requirements(prefer)) if prefer else []
    resolved_origin_node, resolved_carrier, resolved_ctx = detect_origin_provenance(
        origin_node=origin_node,
        origin_carrier=origin_carrier,
        origin_context=origin_context or cleaned_cwd,
    )
    sanitized_summary = sanitize_command_summary(command_summary)
    record = build_run_record_v2(
        run_id=str(run_id or f"ext-{uuid.uuid4().hex[:8]}"),
        dispatch_id=cleaned_dispatch,
        source=cleaned_source,
        origin_node=resolved_origin_node,
        origin_carrier=resolved_carrier,
        origin_context=resolved_ctx,
        status=normalized_status,
        executed_on=normalized_node,
        route_channel=route_channel,
        woken=woken,
        fallback=fallback,
        command_summary=sanitized_summary,
        cwd_label=cleaned_cwd,
        requires=parsed_requires,
        prefer=parsed_prefer,
        auto_prefer_applied=auto_prefer_applied,
        task_category=task_category,
        score=score,
        started_at=resolved_started,
        finished_at=resolved_finished,
        exit_code=exit_code,
        timed_out=bool(timed_out or normalized_status == "timed_out"),
        blocked_reason=blocked_reason,
        wake_ms=wake_ms,
        setup_ms=setup_ms,
        exec_ms=exec_ms,
        peak_rss_mb=peak_rss_mb,
        cpu_user_ms=cpu_user_ms,
        cpu_sys_ms=cpu_sys_ms,
        load_1m=load_1m,
    )
    state_store.append_run_history_sqlite(
        state_root or fleet_common.effective_state_root(),
        record,
        error_cls=FleetError,
    )
    return record


# ---------------------------------------------------------------------------
# Fleet Capacity & Efficiency Analytics Engine (`opl-fleet analytics`)
# ---------------------------------------------------------------------------

def _percentile(sorted_vals: list[float], pct: float) -> float:
    if not sorted_vals:
        return 0.0
    if len(sorted_vals) == 1:
        return round(sorted_vals[0], 1)
    rank = (len(sorted_vals) - 1) * (pct / 100.0)
    low = int(math.floor(rank))
    high = int(math.ceil(rank))
    if low == high:
        return round(sorted_vals[low], 1)
    weight = rank - low
    return round(sorted_vals[low] * (1.0 - weight) + sorted_vals[high] * weight, 1)


def enrich_legacy_record_in_memory(record: dict[str, Any]) -> dict[str, Any]:
    """Backfill task_category and exec_ms on legacy v1 records seamlessly during analytics."""
    out = dict(record)
    if not out.get("task_category"):
        out["task_category"] = classify_task_category(
            str(out.get("command_summary") or ""),
            cwd_label=out.get("cwd_label"),
            prefer=out.get("prefer") or (),
            requires=out.get("requires") or (),
        )
    if out.get("exec_ms") is None and out.get("status") in {"completed", "failed", "timed_out"}:
        dur = int(out.get("duration_ms") or 0)
        wake = int(out.get("wake_ms") or 0)
        setup = int(out.get("setup_ms") or 0)
        out["exec_ms"] = max(0, dur - wake - setup)
    if not out.get("blocked_reason") and (out.get("skipped") or out.get("status") == "unavailable"):
        out["blocked_reason"] = infer_blocked_reason(
            out.get("skipped") or (),
            status=str(out.get("status") or ""),
            fallback=bool(out.get("fallback")),
        )
    return out


def compute_fleet_analytics(
    records: list[dict[str, Any]],
    *,
    controller_node_id: str | None = None,
    registered_nodes: dict[str, Any] | None = None,
    window_days: int | None = None,
) -> dict[str, Any]:
    """Compute Antigravity-style Fleet dispatch efficiency, resource headroom, and capacity recommendations."""
    enriched = [enrich_legacy_record_in_memory(r) for r in records]
    by_run_id: dict[str, dict[str, Any]] = {}
    ordered_runs: list[dict[str, Any]] = []
    for rec in enriched:
        rid = str(rec.get("run_id") or "")
        if not rid:
            ordered_runs.append(rec)
            continue
        prev = by_run_id.get(rid)
        if prev is None:
            by_run_id[rid] = rec
            ordered_runs.append(rec)
        elif prev.get("status") == "started" and rec.get("status") != "started":
            idx = ordered_runs.index(prev)
            ordered_runs[idx] = rec
            by_run_id[rid] = rec

    total = len(ordered_runs)
    terminal_runs = [r for r in ordered_runs if r.get("status") != "started"]
    status_counts = Counter(str(r.get("status") or "unknown") for r in ordered_runs)
    source_counts = Counter(str(r.get("source") or "unknown") for r in ordered_runs)
    carrier_counts = Counter(str(r.get("origin_carrier") or "unknown") for r in ordered_runs)
    channel_counts = Counter(str(r.get("route_channel") or "unspecified") for r in ordered_runs)

    prefer_covered = sum(1 for r in ordered_runs if r.get("prefer"))
    requires_covered = sum(1 for r in ordered_runs if r.get("requires"))
    fallback_count = sum(1 for r in ordered_runs if r.get("fallback"))
    woken_count = sum(1 for r in ordered_runs if r.get("woken"))

    node_buckets: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for r in ordered_runs:
        nid = str(r.get("executed_on") or "unassigned")
        node_buckets[nid].append(r)

    node_stats: list[dict[str, Any]] = []
    for nid, items in sorted(node_buckets.items(), key=lambda kv: (-len(kv[1]), kv[0])):
        durs = sorted(float(x.get("duration_ms") or 0) for x in items if x.get("status") != "started")
        execs = sorted(float(x.get("exec_ms") or 0) for x in items if x.get("exec_ms") is not None)
        rss_vals = [float(x["peak_rss_mb"]) for x in items if isinstance(x.get("peak_rss_mb"), (int, float))]
        ok_cnt = sum(1 for x in items if x.get("status") == "completed")
        fail_cnt = sum(1 for x in items if x.get("status") in {"failed", "timed_out", "unknown"})
        cats = Counter(str(x.get("task_category") or "general") for x in items)
        node_stats.append(
            {
                "node_id": nid,
                "is_controller": bool(controller_node_id and nid in {controller_node_id, "local"}),
                "runs": len(items),
                "share_pct": round((len(items) / total) * 100.0, 1) if total else 0.0,
                "completed": ok_cnt,
                "failed_or_timeout": fail_cnt,
                "success_rate_pct": round((ok_cnt / max(1, ok_cnt + fail_cnt)) * 100.0, 1) if (ok_cnt + fail_cnt) else 100.0,
                "total_duration_sec": round(sum(durs) / 1000.0, 1),
                "p50_duration_ms": _percentile(durs, 50),
                "p95_duration_ms": _percentile(durs, 95),
                "p50_exec_ms": _percentile(execs, 50),
                "max_peak_rss_mb": round(max(rss_vals), 1) if rss_vals else None,
                "top_categories": dict(cats.most_common(4)),
            }
        )

    cat_buckets: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for r in ordered_runs:
        cat_buckets[str(r.get("task_category") or "general")].append(r)

    category_stats: list[dict[str, Any]] = []
    for cat, items in sorted(cat_buckets.items(), key=lambda kv: (-len(kv[1]), kv[0])):
        durs = sorted(float(x.get("duration_ms") or 0) for x in items if x.get("status") != "started")
        setups = [float(x["setup_ms"]) for x in items if isinstance(x.get("setup_ms"), (int, float))]
        wakes = [float(x["wake_ms"]) for x in items if isinstance(x.get("wake_ms"), (int, float)) and x["wake_ms"] > 0]
        ok_cnt = sum(1 for x in items if x.get("status") == "completed")
        fail_cnt = sum(1 for x in items if x.get("status") in {"failed", "timed_out", "unknown"})
        nodes_used = Counter(str(x.get("executed_on") or "unassigned") for x in items)
        category_stats.append(
            {
                "category": cat,
                "runs": len(items),
                "share_pct": round((len(items) / total) * 100.0, 1) if total else 0.0,
                "success_rate_pct": round((ok_cnt / max(1, ok_cnt + fail_cnt)) * 100.0, 1) if (ok_cnt + fail_cnt) else 100.0,
                "p50_duration_ms": _percentile(durs, 50),
                "p95_duration_ms": _percentile(durs, 95),
                "avg_setup_ms": round(sum(setups) / len(setups), 1) if setups else None,
                "avg_wake_ms": round(sum(wakes) / len(wakes), 1) if wakes else None,
                "primary_nodes": dict(nodes_used.most_common(3)),
            }
        )

    blocker_counts: Counter[str] = Counter()
    skipped_node_reasons: Counter[str] = Counter()
    for r in ordered_runs:
        br = r.get("blocked_reason")
        if br:
            blocker_counts[str(br)] += 1
        for sk in r.get("skipped") or ():
            skipped_node_reasons[str(sk)] += 1

    timestamps = sorted(str(r.get("started_at") or "") for r in ordered_runs if r.get("started_at"))
    earliest = timestamps[0] if timestamps else None
    latest = timestamps[-1] if timestamps else None

    recommendations: list[dict[str, Any]] = []
    controller_runs = sum(n["runs"] for n in node_stats if n["is_controller"])
    controller_share = (controller_runs / total * 100.0) if total else 0.0

    offloadable_on_controller = sum(
        1
        for r in ordered_runs
        if controller_node_id
        and r.get("executed_on") in {controller_node_id, "local"}
        and r.get("task_category") in {"test", "build", "lint_typecheck", "docker_container"}
    )
    if total >= 5 and controller_share >= 50.0 and offloadable_on_controller >= 3:
        recommendations.append(
            {
                "id": "offload_controller_compute",
                "priority": "high",
                "title": "主控机承担了过高比例的可卸载构建/测试负载",
                "evidence": (
                    f"主控机 ({controller_node_id or 'local'}) 执行了 {controller_runs}/{total} 次任务 "
                    f"({controller_share:.1f}%)，其中 {offloadable_on_controller} 次属于 test/build/lint/docker 可卸载切片。"
                ),
                "action": "调用 remote_exec / remote_repo_run 时优先传 host='auto'（现已自动推断 prefer=['general']），将测试与构建分流至家庭局域网常开卸载节点（如 gaofeng-mbp-i9）。",
            }
        )

    prefer_pct = (prefer_covered / total * 100.0) if total else 100.0
    if total >= 5 and prefer_pct < 35.0:
        recommendations.append(
            {
                "id": "low_prefer_coverage",
                "priority": "medium",
                "title": "历史投递显式专长标签 (prefer) 覆盖率偏低",
                "evidence": f"仅 {prefer_covered}/{total} ({prefer_pct:.1f}%) 条记录携带 prefer 标签，易导致多机同分回落。",
                "action": "已启用 v2 自动任务分桶与智能 advisory prefer 补全；对重度 GPU/Linux/Xcode 任务建议显式声明 prefer=['gpu'|'linux'|'apple-gui']。",
            }
        )

    if blocker_counts.get("active_lease_or_busy", 0) >= 2:
        recommendations.append(
            {
                "id": "lease_contention_expansion",
                "priority": "high",
                "title": "检测到算力节点租约排队/并发冲突",
                "evidence": f"共有 {blocker_counts['active_lease_or_busy']} 次投递因目标节点存在活动租约或高负载被跳过/阻塞。",
                "action": "建议开启按需节点自动唤醒 (allow_wake=true 唤醒 RTX 4090 工作站) 或为高频类别增加第 2 台常开 general Runner。",
            }
        )

    if blocker_counts.get("candidates_offline", 0) >= 3:
        recommendations.append(
            {
                "id": "offline_wake_policy",
                "priority": "medium",
                "title": "按需算力节点离线跳过偏多",
                "evidence": f"共有 {blocker_counts['candidates_offline']} 次任务因候选节点休眠离线而回退或失败。",
                "action": "对耗时 >30s 的 GPU/WSL 重任务默认传 allow_wake=true，利用家庭局域网 WoL 自动唤醒按需工作站。",
            }
        )

    unused_approved: list[str] = []
    if registered_nodes:
        used_ids = set(node_buckets.keys())
        for nid, pol in sorted(registered_nodes.items()):
            if isinstance(pol, dict) and pol.get("approved") and nid not in used_ids:
                avail = str(pol.get("availability_policy") or "")
                if avail == "always_on":
                    unused_approved.append(nid)
    if unused_approved and total >= 10:
        recommendations.append(
            {
                "id": "underutilized_always_on_nodes",
                "priority": "low",
                "title": "存在零投递的常开 (always_on) 节点",
                "evidence": f"常开节点 {', '.join(unused_approved)} 在当前统计窗口内投递数为 0。",
                "action": "运行 `opl-fleet discover --sync-routes` 与 `opl-fleet doctor <node>` 检查路由与 preferred_for 标签配置。",
            }
        )

    if not recommendations:
        recommendations.append(
            {
                "id": "fleet_healthy_balanced",
                "priority": "info",
                "title": "舰队调度分布健康均衡",
                "evidence": f"共统计 {total} 次任务，成功率 {round((status_counts.get('completed', 0) / max(1, len(terminal_runs))) * 100.0, 1)}%，未发现显著租约阻塞。",
                "action": "保持当前常开节点 + 按需唤醒双层容量配置，定期通过 `opl-fleet analytics` 跟踪月度趋势。",
            }
        )

    return {
        "schema": ANALYTICS_SCHEMA,
        "generated_at": utc_now().astimezone(dt.timezone.utc).isoformat(),
        "window": {
            "requested_days": window_days,
            "earliest_started_at": earliest,
            "latest_started_at": latest,
            "total_runs": total,
            "terminal_runs": len(terminal_runs),
        },
        "summary": {
            "status_counts": dict(status_counts),
            "source_counts": dict(source_counts),
            "carrier_counts": dict(carrier_counts),
            "channel_counts": dict(channel_counts),
            "prefer_coverage_pct": round(prefer_pct, 1),
            "requires_coverage_pct": round((requires_covered / total * 100.0), 1) if total else 0.0,
            "fallback_local_runs": fallback_count,
            "woken_runs": woken_count,
            "controller_node_id": controller_node_id,
            "controller_share_pct": round(controller_share, 1),
        },
        "nodes": node_stats,
        "categories": category_stats,
        "contention": {
            "blocked_reasons": dict(blocker_counts),
            "top_skipped_nodes": dict(skipped_node_reasons.most_common(10)),
        },
        "recommendations": recommendations,
    }


def render_fleet_analytics_markdown(report: dict[str, Any]) -> str:
    """Render a crisp, high-signal Markdown report for `opl-fleet analytics`."""
    win = report["window"]
    summ = report["summary"]
    lines = [
        "# OPL Fleet 算力投递效能与容量规划报告",
        "",
        f"- **统计范围**：`{win['earliest_started_at'] or '-'}` → `{win['latest_started_at'] or '-'}`（共 **{win['total_runs']}** 次投递）",
        f"- **终态分布**：`{json.dumps(summ['status_counts'], ensure_ascii=False)}`",
        f"- **发起载体**：`{json.dumps(summ['carrier_counts'], ensure_ascii=False)}` · **通道分布**：`{json.dumps(summ['channel_counts'], ensure_ascii=False)}`",
        f"- **主控执行占比**：`{summ['controller_share_pct']}%` · **Prefer 覆盖率**：`{summ['prefer_coverage_pct']}%` · **唤醒次数**：`{summ['woken_runs']}` · **本地回退**：`{summ['fallback_local_runs']}`",
        "",
        "## 1. 节点效能与负载分布",
        "",
        "| 节点 | 投递数 (占比) | 成功率 | P50 耗时 | P95 耗时 | 峰值内存 | 主要任务类型 |",
        "| :--- | ---: | ---: | ---: | ---: | ---: | :--- |",
    ]
    for n in report["nodes"]:
        rss = f"{n['max_peak_rss_mb']} MB" if n["max_peak_rss_mb"] is not None else "-"
        cats = ", ".join(f"{k}:{v}" for k, v in n["top_categories"].items())
        lines.append(
            f"| `{n['node_id']}` | {n['runs']} ({n['share_pct']}%) | {n['success_rate_pct']}% | "
            f"{n['p50_duration_ms']}ms | {n['p95_duration_ms']}ms | {rss} | {cats} |"
        )
    lines.extend(
        [
            "",
            "## 2. 任务类型 (Category) 耗时与开销拆解",
            "",
            "| 任务类别 | 次数 (占比) | 成功率 | P50 耗时 | P95 耗时 | 平均建仓开销 | 主要承接节点 |",
            "| :--- | ---: | ---: | ---: | ---: | ---: | :--- |",
        ]
    )
    for c in report["categories"]:
        setup_str = f"{c['avg_setup_ms']}ms" if c["avg_setup_ms"] is not None else "-"
        nodes_str = ", ".join(f"{k}:{v}" for k, v in c["primary_nodes"].items())
        lines.append(
            f"| `{c['category']}` | {c['runs']} ({c['share_pct']}%) | {c['success_rate_pct']}% | "
            f"{c['p50_duration_ms']}ms | {c['p95_duration_ms']}ms | {setup_str} | {nodes_str} |"
        )
    lines.extend(["", "## 3. 扩容与调度优化建议", ""])
    for rec in report["recommendations"]:
        badge = {"high": "[HIGH]", "medium": "[MEDIUM]", "low": "[LOW]"}.get(rec["priority"], "[OK]")
        lines.append(f"- **{badge} {rec['title']}**：{rec['evidence']} → *{rec['action']}*")
    return "\n".join(lines)
