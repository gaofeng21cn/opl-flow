#!/usr/bin/env python3
"""Read-only Codex workflow telemetry doctor and weekly audit configurator for OPL Flow."""

from __future__ import annotations

import argparse
import datetime
import json
import os
import re
import shutil
import sys
import tomllib
from collections import Counter, defaultdict
from pathlib import Path
from typing import Any

try:
    from . import opl_runtime as runtime
except ImportError:  # Direct script execution.
    import opl_runtime as runtime


BASELINE_STATE_REL = Path("codex-workflow-baseline.json")
WEEKLY_AUDIT_SCRIPT_REL = Path("scripts/codex-weekly-audit.py")
WEEKLY_AUDIT_SIDECAR_ID = "weekly-codex-workflow-audit"
DEFAULT_CRON_TZ = "Asia/Shanghai"
DEFAULT_WEEKLY_SCHEDULE = "30 9 * * 1"
DISPLAY_NAME = "Codex Weekly Workflow Optimization"

RULE_CAP_BYTES = 24576
RULE_WARN_BYTES = 16384
MEMORY_SUMMARY_CAP_BYTES = 24576
MEMORY_SUMMARY_WARN_BYTES = 16384
MEMORY_SUMMARY_DORMANT_BYTES = 32768
MEMORY_MD_WARN_BYTES = 131072

RETIRED_OR_HEAVY_MCPS = (
    "opl-connect",
    "opl-desktop-control",
    "cua-driver",
    "playwright",
    "mailx-idle-bridge",
)

_AUTOMATION_PREFIXES = ("Automation:", "每日", "每周", "每两周", "每月", "每季度")
_EXEC_CMD_RE = re.compile(r'cmd\s*:\s*(?:"((?:\\.|[^"\\])*)"|\'((?:\\.|[^\'\\])*)\'|`((?:\\.|[^`\\])*)`)')


def flow_root() -> Path:
    return Path(__file__).resolve().parents[1]


def default_codex_home() -> Path:
    env_home = os.environ.get("CODEX_HOME", "").strip()
    if env_home:
        return Path(env_home).expanduser().resolve()
    return (Path.home() / ".codex").resolve()


def default_gemini_home() -> Path:
    env_home = os.environ.get("GEMINI_HOME", "").strip()
    if env_home:
        return Path(env_home).expanduser().resolve()
    return (Path.home() / ".gemini").resolve()


def default_agents_home(codex_home: Path) -> Path:
    return (codex_home.parent / ".agents").resolve()


def atomic_write_text(target: Path, content: str) -> None:
    runtime.atomic_write_text(target, content, mode=0o644, preserve_mode=True, fsync=True)


def _parse_iso(value: Any) -> float | None:
    if not isinstance(value, str) or not value:
        return None
    try:
        return datetime.datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp()
    except Exception:
        return None


def _iso_utc(ts: float) -> str:
    return datetime.datetime.fromtimestamp(ts, datetime.timezone.utc).isoformat().replace("+00:00", "Z")


def _load_workflow_baseline(codex_home: Path) -> dict[str, Any] | None:
    path = codex_home / BASELINE_STATE_REL
    if not path.is_file():
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else None
    except Exception:
        return None


def stamp_workflow_baseline(
    *,
    codex_home: Path | None = None,
    at: str | None = None,
    note: str = "",
) -> dict[str, Any]:
    """Record the latest Codex workflow optimization timestamp."""
    chome = (codex_home or default_codex_home()).resolve()
    target = chome / BASELINE_STATE_REL
    if at:
        ts = _parse_iso(at)
        if ts is None:
            raise ValueError(f"invalid ISO-8601 timestamp for --at: {at!r}")
        iso_str = _iso_utc(ts)
    else:
        iso_str = _iso_utc(datetime.datetime.now(datetime.timezone.utc).timestamp())
    payload = {
        "schema": "opl_flow_codex_workflow_baseline.v1",
        "last_optimized_at": iso_str,
        "note": note,
    }
    atomic_write_text(target, json.dumps(payload, ensure_ascii=False, indent=2) + "\n")
    return {"status": "stamped", "path": str(target), **payload}


def _extract_output_text(out: Any) -> str:
    if isinstance(out, str):
        return out
    if isinstance(out, list):
        parts = [
            item.get("text", "")
            for item in out
            if isinstance(item, dict) and isinstance(item.get("text"), str)
        ]
        return "\n".join(parts)
    if out is None:
        return ""
    return json.dumps(out, ensure_ascii=False)


def _classify_session_role(originator: str, source: str, first_user: str) -> str:
    if source.startswith("subagent"):
        return "subagent"
    if originator == "agy-codex-supervisor":
        return "agy-supervisor"
    if originator == "opl-fleet-host":
        return "opl-fleet-host"
    if originator == "codex_exec" or source == "exec":
        return "codex_exec"
    if originator == "Codex Desktop":
        if first_user.startswith(_AUTOMATION_PREFIXES):
            return "desktop-automation"
        return "desktop-interactive"
    return "other"


def inspect_recent_codex_telemetry(
    codex_home: Path,
    days: int = 7,
    *,
    since: str | None = None,
    since_last_optimization: bool = False,
) -> dict[str, Any]:
    """Scan recent Codex session JSONL logs by exact event timestamp."""
    now = datetime.datetime.now(datetime.timezone.utc).timestamp()
    window_mode = "rolling_days"
    window_since_iso: str | None = None
    cutoff: float | None = None

    if since:
        parsed_since = _parse_iso(since)
        if parsed_since is None:
            raise ValueError(f"invalid ISO-8601 timestamp for since: {since!r}")
        cutoff = parsed_since
        window_mode = "since"
        window_since_iso = _iso_utc(parsed_since)
    elif since_last_optimization:
        baseline = _load_workflow_baseline(codex_home)
        parsed_base = _parse_iso(baseline.get("last_optimized_at")) if baseline else None
        if parsed_base is not None:
            cutoff = parsed_base
            window_mode = "since_last_optimization"
            window_since_iso = _iso_utc(parsed_base)

    if cutoff is None:
        cutoff = now - max(0, days) * 86400
        if days > 0:
            window_since_iso = _iso_utc(cutoff)

    window_meta = {
        "mode": window_mode,
        "since": window_since_iso,
        "days_fallback": days,
    }

    sessions_dir = codex_home / "sessions"
    empty_health = {
        "same_turn_cache_drops_lt5m": 0,
        "write_stdin_total": 0,
        "write_stdin_empty": 0,
        "wait_calls": 0,
        "wait_still_running": 0,
        "sleep_calls": 0,
        "sleep_total_sec": 0.0,
        "out_ge_10kb": 0,
        "out_ge_30kb": 0,
        "out_total_chars": 0,
        "exec_js_errors": 0,
        "apply_patch_fails": 0,
        "rtk_used": 0,
        "raw_exec_cmds": 0,
        "memory_reads": 0,
    }
    if (days <= 0 and window_mode == "rolling_days") or not sessions_dir.is_dir():
        return {
            "window": window_meta,
            "scanned": False,
            "totals": {"sessions": 0, "api_calls": 0, "in_tok": 0, "cached_tok": 0, "uncached_tok": 0, "cache_hit_rate": 0.0, "out_tok": 0, "reasoning_tok": 0, "compactions": 0, "aborts": 0},
            "roles": {},
            "workflow_health": empty_health,
        }

    by_role: dict[str, dict[str, int]] = defaultdict(
        lambda: {
            "sessions": 0,
            "api_calls": 0,
            "in_tok": 0,
            "cached_tok": 0,
            "out_tok": 0,
            "reasoning_tok": 0,
            "max_ctx_tok": 0,
            "calls_ge_200k": 0,
            "calls_ge_300k": 0,
            "compactions": 0,
            "aborts": 0,
            "exec_calls": 0,
            "exec_1op_calls": 0,
        }
    )
    health: dict[str, Any] = dict(empty_health)

    for jsonl_path in sorted(sessions_dir.rglob("*.jsonl")):
        try:
            if jsonl_path.stat().st_mtime < cutoff:
                continue
        except OSError:
            continue

        originator = ""
        source = "unknown"
        first_user = ""
        has_event_in_window = False
        sess = defaultdict(int)
        prev_call: tuple[float | None, str | None, int, str | None] | None = None
        last_model: str | None = None
        pending_cmp = False
        cid_to_name: dict[str, str] = {}

        with jsonl_path.open("r", encoding="utf-8", errors="ignore") as fh:
            for line in fh:
                if not line.strip():
                    continue
                try:
                    obj = json.loads(line)
                except Exception:
                    continue
                if not isinstance(obj, dict):
                    continue
                ts = _parse_iso(obj.get("timestamp"))
                ev_type = obj.get("type")
                pl = obj.get("payload")

                if ev_type == "session_meta" and isinstance(pl, dict):
                    originator = str(pl.get("originator") or originator)
                    src = pl.get("source")
                    if isinstance(src, dict):
                        key = next(iter(src.keys()), "dict")
                        if key == "subagent":
                            source = "subagent"
                        else:
                            source = str(key)
                    elif isinstance(src, str) and src:
                        source = src
                elif ev_type == "turn_context" and isinstance(pl, dict):
                    if pl.get("model"):
                        last_model = str(pl["model"])
                elif ev_type == "event_msg" and isinstance(pl, dict) and pl.get("type") == "user_message" and not first_user:
                    first_user = str(pl.get("message") or "").strip()[:120]

                if ts is None or ts < cutoff:
                    if ev_type == "token_usage_record" and isinstance(pl, dict):
                        usage = pl.get("usage") or {}
                        prev_call = (
                            ts,
                            pl.get("turn_id"),
                            int(usage.get("input_tokens") or 0),
                            str(pl.get("model") or last_model or ""),
                        )
                    continue

                has_event_in_window = True
                if ev_type == "compacted" or (ev_type == "event_msg" and isinstance(pl, dict) and pl.get("type") == "context_compacted"):
                    sess["compactions"] += 1
                    pending_cmp = True
                    continue
                if not isinstance(pl, dict):
                    continue

                if ev_type == "event_msg":
                    pt = pl.get("type")
                    if pt == "turn_aborted":
                        sess["aborts"] += 1
                    elif pt == "patch_apply_end" and pl.get("success") is False:
                        health["apply_patch_fails"] += 1
                elif ev_type == "token_usage_record":
                    usage = pl.get("usage") or {}
                    inp = int(usage.get("input_tokens") or 0)
                    cin = int(usage.get("cached_input_tokens") or 0)
                    out = int(usage.get("output_tokens") or 0)
                    rea = int(usage.get("reasoning_output_tokens") or 0)
                    model = str(pl.get("model") or last_model or "unknown")
                    turn_id = pl.get("turn_id")
                    if inp > 0 or out > 0:
                        sess["api_calls"] += 1
                        sess["in_tok"] += inp
                        sess["cached_tok"] += cin
                        sess["out_tok"] += out
                        sess["reasoning_tok"] += rea
                        sess["max_ctx_tok"] = max(sess["max_ctx_tok"], inp)
                        if inp >= 200000:
                            sess["calls_ge_200k"] += 1
                        if inp >= 300000:
                            sess["calls_ge_300k"] += 1
                        if prev_call is not None:
                            pts, ptid, _, pm = prev_call
                            dt = (ts - pts) if pts is not None else 0.0
                            hit = (cin / inp) if inp else 1.0
                            if inp >= 30000 and hit < 0.65 and dt < 300 and not pending_cmp and ptid == turn_id and pm == model:
                                health["same_turn_cache_drops_lt5m"] += 1
                        pending_cmp = False
                        prev_call = (ts, turn_id, inp, model)
                elif ev_type == "response_item":
                    pt = pl.get("type")
                    if pt in ("function_call", "custom_tool_call"):
                        name = str(pl.get("name") or "unknown")
                        cid = str(pl.get("call_id") or "")
                        args_str = str(pl.get("arguments") or pl.get("input") or "")
                        if cid:
                            cid_to_name[cid] = name
                        if name == "exec":
                            sess["exec_calls"] += 1
                            sub_ops = re.findall(r"\btools\.([a-zA-Z0-9_]+)\s*\(", args_str)
                            if len(sub_ops) <= 1:
                                sess["exec_1op_calls"] += 1
                            for wm in re.finditer(r"tools\.write_stdin\s*\((\{[^}]*\})\)", args_str):
                                health["write_stdin_total"] += 1
                                compact_blk = wm.group(1).replace(" ", "")
                                if 'chars:""' in compact_blk or "chars:''" in compact_blk or "chars" not in compact_blk:
                                    health["write_stdin_empty"] += 1
                            for cm in _EXEC_CMD_RE.finditer(args_str):
                                cmd_txt = cm.group(1) or cm.group(2) or cm.group(3) or ""
                                health["raw_exec_cmds"] += 1
                                if re.match(r"^\s*rtk\b", cmd_txt):
                                    health["rtk_used"] += 1
                                if "MEMORY.md" in cmd_txt:
                                    health["memory_reads"] += 1
                        elif name == "exec_command":
                            try:
                                cmd_txt = str(json.loads(args_str).get("cmd") or "")
                            except Exception:
                                cmd_txt = args_str
                            health["raw_exec_cmds"] += 1
                            if re.match(r"^\s*rtk\b", cmd_txt):
                                health["rtk_used"] += 1
                            if "MEMORY.md" in cmd_txt:
                                health["memory_reads"] += 1
                        elif name == "write_stdin":
                            health["write_stdin_total"] += 1
                            try:
                                if not json.loads(args_str).get("chars"):
                                    health["write_stdin_empty"] += 1
                            except Exception:
                                pass
                        elif name == "wait":
                            health["wait_calls"] += 1
                        elif name == "sleep":
                            health["sleep_calls"] += 1
                            try:
                                ad = json.loads(args_str)
                                for k in ("duration_ms", "ms", "timeout_ms"):
                                    if k in ad:
                                        health["sleep_total_sec"] += float(ad[k]) / 1000.0
                                for k in ("duration_s", "seconds", "secs", "duration_seconds"):
                                    if k in ad:
                                        health["sleep_total_sec"] += float(ad[k])
                            except Exception:
                                pass
                    elif pt in ("function_call_output", "custom_tool_call_output"):
                        cid = str(pl.get("call_id") or "")
                        tname = cid_to_name.get(cid, "unknown")
                        out_txt = _extract_output_text(pl.get("output"))
                        olen = len(out_txt)
                        health["out_total_chars"] += olen
                        if olen >= 10000:
                            health["out_ge_10kb"] += 1
                        if olen >= 30000:
                            health["out_ge_30kb"] += 1
                        if tname == "wait" and "Script running with cell ID" in out_txt:
                            health["wait_still_running"] += 1
                        if tname == "exec":
                            if "Script failed" in out_txt or "SyntaxError" in out_txt or "TypeError:" in out_txt:
                                health["exec_js_errors"] += 1
                            if "apply_patch verification failed" in out_txt or "Failed to find expected lines" in out_txt:
                                health["apply_patch_fails"] += 1

        if not has_event_in_window:
            continue

        role = _classify_session_role(originator, source, first_user)
        dst = by_role[role]
        dst["sessions"] += 1
        for key in (
            "api_calls",
            "in_tok",
            "cached_tok",
            "out_tok",
            "reasoning_tok",
            "calls_ge_200k",
            "calls_ge_300k",
            "compactions",
            "aborts",
            "exec_calls",
            "exec_1op_calls",
        ):
            dst[key] += sess[key]
        dst["max_ctx_tok"] = max(dst["max_ctx_tok"], sess["max_ctx_tok"])

    roles_out: dict[str, Any] = {}
    tot = Counter()
    for role, st in by_role.items():
        in_tok = st["in_tok"]
        cached = st["cached_tok"]
        exec_c = st["exec_calls"]
        roles_out[role] = {
            **st,
            "uncached_tok": max(0, in_tok - cached),
            "cache_hit_rate": round(100.0 * cached / in_tok, 1) if in_tok else 0.0,
            "exec_1op_rate": round(100.0 * st["exec_1op_calls"] / exec_c, 1) if exec_c else 0.0,
        }
        for k in ("sessions", "api_calls", "in_tok", "cached_tok", "out_tok", "reasoning_tok", "compactions", "aborts"):
            tot[k] += st[k]

    health["sleep_total_sec"] = round(float(health["sleep_total_sec"]), 1)
    tot_in = tot["in_tok"]
    tot_cached = tot["cached_tok"]
    return {
        "window": window_meta,
        "scanned": True,
        "totals": {
            "sessions": tot["sessions"],
            "api_calls": tot["api_calls"],
            "in_tok": tot_in,
            "cached_tok": tot_cached,
            "uncached_tok": max(0, tot_in - tot_cached),
            "cache_hit_rate": round(100.0 * tot_cached / tot_in, 1) if tot_in else 0.0,
            "out_tok": tot["out_tok"],
            "reasoning_tok": tot["reasoning_tok"],
            "compactions": tot["compactions"],
            "aborts": tot["aborts"],
        },
        "roles": roles_out,
        "workflow_health": health,
    }


def _budget_entry(label: str, path: Path, cap: int, warn: int) -> dict[str, Any]:
    if not path.is_file():
        return {"label": label, "path": str(path), "present": False, "bytes": 0, "status": "missing"}
    size = path.stat().st_size
    status = "over_cap" if size > cap else ("warn" if size > warn else "ok")
    return {
        "label": label,
        "path": str(path),
        "present": True,
        "bytes": size,
        "cap_ratio": round(size / cap, 3),
        "status": status,
    }


def _inspect_skills_hygiene(codex_home: Path, agents_home: Path) -> dict[str, Any]:
    codex_skills = codex_home / "skills"
    agents_skills = agents_home / "skills"
    broken_symlinks: list[str] = []
    duplicates: list[str] = []

    shared_names = (
        {p.name for p in agents_skills.iterdir() if not p.name.startswith(".")}
        if agents_skills.is_dir()
        else set()
    )
    codex_names: list[str] = []
    if codex_skills.is_dir():
        for entry in sorted(codex_skills.iterdir()):
            if entry.name.startswith("."):
                continue
            codex_names.append(entry.name)
            if entry.is_symlink() and not entry.exists():
                broken_symlinks.append(str(entry))
            if entry.name in shared_names and not (entry.is_symlink() and entry.resolve() == (agents_skills / entry.name).resolve()):
                duplicates.append(entry.name)
    return {
        "codex_skills_count": len(codex_names),
        "shared_skills_count": len(shared_names),
        "broken_symlinks": broken_symlinks,
        "duplicate_names": sorted(duplicates),
    }


def _dir_storage_stats(root: Path, suffix: str | None = None) -> dict[str, Any]:
    if not root.is_dir():
        return {"present": False, "files": 0, "bytes": 0}
    files = 0
    total_bytes = 0
    for item in root.rglob("*"):
        if item.is_file() and (suffix is None or item.name.endswith(suffix)):
            files += 1
            try:
                total_bytes += item.stat().st_size
            except OSError:
                pass
    return {"present": True, "files": files, "bytes": total_bytes}


def codex_doctor(
    *,
    codex_home: Path | None = None,
    gemini_home: Path | None = None,
    agents_home: Path | None = None,
    days: int = 7,
    since: str | None = None,
    since_last_optimization: bool = False,
) -> dict[str, Any]:
    """Inspect Codex configuration, budgets, skills hygiene, and recent workflow telemetry."""
    chome = (codex_home or default_codex_home()).resolve()
    ghome = (gemini_home or default_gemini_home()).resolve()
    ahome = (agents_home or default_agents_home(chome)).resolve()

    config_path = chome / "config.toml"
    cfg: dict[str, Any] = {}
    config_error: str | None = None
    if config_path.is_file():
        try:
            parsed = tomllib.loads(config_path.read_text(encoding="utf-8"))
            if isinstance(parsed, dict):
                cfg = parsed
        except Exception as exc:
            config_error = str(exc)

    mcp_raw = cfg.get("mcp_servers") if isinstance(cfg.get("mcp_servers"), dict) else {}
    enabled_mcps = sorted(
        k for k, v in mcp_raw.items() if isinstance(v, dict) and v.get("enabled", True) is not False
    )
    disabled_mcps = sorted(
        k for k, v in mcp_raw.items() if isinstance(v, dict) and v.get("enabled", True) is False
    )
    active_retired_or_heavy = sorted(k for k in enabled_mcps if k in RETIRED_OR_HEAVY_MCPS)

    memories_cfg = cfg.get("memories") if isinstance(cfg.get("memories"), dict) else {}
    features_cfg = cfg.get("features") if isinstance(cfg.get("features"), dict) else {}
    use_memories = memories_cfg.get("use_memories")
    generate_memories = memories_cfg.get("generate_memories")
    multi_agent_v2 = features_cfg.get("multi_agent_v2")

    agents_budget = _budget_entry("global:AGENTS.md", chome / "AGENTS.md", RULE_CAP_BYTES, RULE_WARN_BYTES)
    summary_budget = _budget_entry(
        "memories:memory_summary.md",
        chome / "memories" / "memory_summary.md",
        MEMORY_SUMMARY_CAP_BYTES,
        MEMORY_SUMMARY_WARN_BYTES,
    )
    memory_md_budget = _budget_entry(
        "memories:MEMORY.md",
        chome / "memories" / "MEMORY.md",
        MEMORY_MD_WARN_BYTES * 2,
        MEMORY_MD_WARN_BYTES,
    )

    skills_hygiene = _inspect_skills_hygiene(chome, ahome)
    sessions_storage = _dir_storage_stats(chome / "sessions", ".jsonl")
    memories_storage = _dir_storage_stats(chome / "memories")

    audit_script = chome / WEEKLY_AUDIT_SCRIPT_REL
    sidecar_path = ghome / "config" / "sidecars" / WEEKLY_AUDIT_SIDECAR_ID / "sidecar.json"
    baseline_path = chome / BASELINE_STATE_REL

    telemetry = inspect_recent_codex_telemetry(
        chome,
        days=days,
        since=since,
        since_last_optimization=since_last_optimization,
    )

    findings: list[str] = []
    recommended_actions: list[str] = []
    if config_error:
        findings.append(f"Failed to parse {config_path}: {config_error}")
    if active_retired_or_heavy:
        joined = ", ".join(active_retired_or_heavy)
        findings.append(f"Retired or heavy redundant MCP server(s) enabled in config.toml: {joined}.")
        recommended_actions.append(f"Disable or remove [{joined}] in {config_path} and route via lean CLI/Skills.")
    if agents_budget["present"] and agents_budget["status"] != "ok":
        findings.append(f"Global AGENTS.md is {agents_budget['bytes']} B ({agents_budget['status']} vs 24KB cap).")

    memories_active = use_memories is True or (use_memories is None and bool(features_cfg.get("memories", False)))
    if summary_budget["present"] and summary_budget["bytes"] > MEMORY_SUMMARY_WARN_BYTES and memories_active:
        findings.append(
            f"memories/memory_summary.md is {summary_budget['bytes']} B with auto-injection enabled, inflating cold-start tokens."
        )
        recommended_actions.append(
            f"Set `[memories] use_memories = false` and `generate_memories = false` in {config_path}, or prune memories/memory_summary.md <= 16 KB."
        )
    elif summary_budget["present"] and summary_budget["bytes"] > MEMORY_SUMMARY_DORMANT_BYTES:
        findings.append(
            f"Dormant memories/memory_summary.md occupies {summary_budget['bytes']} B on disk (>32KB)."
        )
    if memory_md_budget["present"] and memory_md_budget["bytes"] > MEMORY_MD_WARN_BYTES and memories_active:
        findings.append(f"memories/MEMORY.md is {memory_md_budget['bytes']} B (>128KB).")

    if skills_hygiene["broken_symlinks"]:
        findings.append(f"Broken skill symlink(s): {', '.join(skills_hygiene['broken_symlinks'])}.")
        recommended_actions.append("Remove broken symlinks from ~/.codex/skills.")
    if skills_hygiene["duplicate_names"]:
        findings.append(f"Duplicate skills in ~/.codex/skills vs ~/.agents/skills: {', '.join(skills_hygiene['duplicate_names'])}.")
        recommended_actions.append("Keep a single physical copy in ~/.agents/skills and remove duplicates in ~/.codex/skills.")

    wh = telemetry["workflow_health"]
    if wh["write_stdin_empty"] >= 25:
        findings.append(f"High empty write_stdin polling count ({wh['write_stdin_empty']}/{wh['write_stdin_total']}).")
        recommended_actions.append("Use single blocking wait/watch commands instead of repeated empty write_stdin polls.")
    if wh["same_turn_cache_drops_lt5m"] >= 5:
        findings.append(
            f"Frequent mid-turn cache hit drops (<5m gap, {wh['same_turn_cache_drops_lt5m']} times): inspect gateway sticky-session affinity and avoid concurrent marathon sessions."
        )

    degraded = bool(config_error or active_retired_or_heavy or skills_hygiene["broken_symlinks"])
    return {
        "schema": "opl_flow_codex_doctor.v1",
        "codex_home": str(chome),
        "status": "degraded" if degraded else "ready",
        "runtime_surface": {
            "config_toml_present": config_path.is_file(),
            "enabled_mcp_servers": enabled_mcps,
            "disabled_mcp_servers": disabled_mcps,
            "active_retired_or_heavy_mcps": active_retired_or_heavy,
            "memories": {
                "use_memories": use_memories,
                "generate_memories": generate_memories,
                "effective_auto_inject": memories_active,
            },
            "multi_agent_v2": multi_agent_v2,
            "weekly_audit_script_present": audit_script.is_file(),
            "weekly_audit_sidecar_present": sidecar_path.is_file(),
            "workflow_baseline_present": baseline_path.is_file(),
        },
        "budgets": {
            "agents_md": agents_budget,
            "memory_summary_md": summary_budget,
            "memory_md": memory_md_budget,
        },
        "skills_hygiene": skills_hygiene,
        "storage": {
            "sessions": {**sessions_storage, "mb": round(sessions_storage["bytes"] / (1024 * 1024), 2)},
            "memories": {**memories_storage, "kb": round(memories_storage["bytes"] / 1024, 1)},
        },
        "telemetry": telemetry,
        "findings": findings,
        "recommended_actions": recommended_actions,
    }


def _standalone_weekly_audit_script(codex_home: Path, gemini_home: Path) -> str:
    return (
        "#!/usr/bin/env python3\n"
        '"""Read-only weekly Codex workflow audit entrypoint materialized by OPL Flow."""\n'
        "from __future__ import annotations\n"
        "import argparse, json, sys\n"
        "from pathlib import Path\n\n"
        f"FLOW_SCRIPTS = Path({str(flow_root() / 'scripts')!r})\n"
        "if str(FLOW_SCRIPTS) not in sys.path:\n"
        "    sys.path.insert(0, str(FLOW_SCRIPTS))\n"
        "import opl_codex  # noqa: E402\n\n"
        "def main() -> int:\n"
        "    ap = argparse.ArgumentParser()\n"
        "    ap.add_argument('--days', type=int, default=7)\n"
        "    ap.add_argument('--since', default=None)\n"
        "    ap.add_argument('--since-last-optimization', action='store_true')\n"
        "    args = ap.parse_args()\n"
        f"    report = opl_codex.codex_doctor(codex_home=Path({str(codex_home)!r}), gemini_home=Path({str(gemini_home)!r}), days=args.days, since=args.since, since_last_optimization=args.since_last_optimization)\n"
        "    print(json.dumps(report, ensure_ascii=False, indent=2))\n"
        "    return 0\n\n"
        "if __name__ == '__main__':\n"
        "    raise SystemExit(main())\n"
    )


def _build_weekly_codex_audit_sidecar(
    *,
    codex_home: Path,
    gemini_home: Path,
    script_path: Path,
    cron_tz: str,
    schedule: str,
    display_name: str,
    auto_optimize: bool = False,
) -> dict[str, Any]:
    config_toml = codex_home / "config.toml"
    agents_md = codex_home / "AGENTS.md"
    baseline_json = codex_home / BASELINE_STATE_REL
    workflow_py = flow_root() / "scripts" / "opl_workflow.py"
    flow_repo = flow_root()

    if auto_optimize:
        prompt = (
            "Run the weekly Codex workflow audit AND autonomously apply safe, verified optimizations on this machine, "
            "then synchronize sanitized general improvements back to OPL Flow.\n"
            f"1. Run `python3 {script_path} --since-last-optimization --days 7` as a standalone command.\n"
            f"2. Read `{config_toml}`, `{agents_md}`, and `{baseline_json}` (if present), and search official OpenAI Codex CLI docs/releases for recent runtime improvements.\n"
            "3. Back up targets before editing and apply only evidence-backed low-risk fixes locally (e.g., removing broken skill symlinks, duplicate skills, retired/heavy redundant MCPs, stale missing `[projects.*]`, oversized dormant memory files, or concise AGENTS.md efficiency rules), then verify via a fresh `codex` readback.\n"
            f"4. Sync reusable, sanitized improvements into `{flow_repo}` using an isolated git worktree (keep `templates/AGENTS.md` and `profile/modules/01-user-preferences.md` byte-identical, never commit secrets/personal paths/hosts), run `python3 scripts/verify.py core`, open a PR, wait for required CI (`mergeStateStatus: CLEAN`), merge with `gh pr merge --merge --delete-branch` (never `--admin`), pull `main`, and remove the worktree.\n"
            f"5. Refresh the optimization anchor with `python3 {workflow_py} codex stamp-baseline --note \"weekly auto-optimization\"`.\n"
            "6. Never alter production multi-tenant gateway/billing boundaries or expose secrets; report high-risk items for human approval.\n"
            "Output a concise Chinese summary table covering telemetry delta, local changes applied, OPL Flow PR link, and remaining items."
        )
        access_grants = [
            f"command(python3 {script_path})",
            f"command(python3 {workflow_py})",
            "command(python3 scripts/verify.py core)",
            "command(codex mcp list --json)",
            "command(codex features list)",
            "command(git -C)",
            "command(git status)",
            "command(git diff)",
            "command(git add)",
            "command(git commit)",
            "command(git push)",
            "command(git pull)",
            "command(git worktree)",
            "command(gh pr create)",
            "command(gh pr checks)",
            "command(gh pr view)",
            "command(gh pr merge --merge --delete-branch)",
            f"read_file({codex_home})",
            f"write_file({config_toml})",
            f"write_file({agents_md})",
            f"write_file({baseline_json})",
            f"write_file({codex_home / 'config-backups'})",
            f"read_file({flow_repo})",
            f"write_file({flow_repo})",
        ]
        workspace_uris = [flow_repo.as_uri()]
        description = (
            f"Runs on '{schedule}' ({cron_tz}) to audit Codex workflow telemetry, apply safe local optimizations, "
            "and sync sanitized baseline improvements back to OPL Flow."
        )
    else:
        prompt = (
            "Run a strictly read-only weekly Codex workflow audit and official practice review. "
            "Do NOT modify local configuration, rules, memories, or repositories automatically.\n"
            f"1. Run `python3 {script_path} --since-last-optimization --days 7` as a standalone command.\n"
            f"2. Read `{config_toml}`, `{agents_md}`, and `{baseline_json}` (if present) to verify MCP surface, memory budgets, and rule size (<24KB).\n"
            "3. Search official OpenAI Codex CLI releases/docs for relevant workflow improvements.\n"
            "Output a concise Chinese scorecard and at most 3-5 prioritized proposals awaiting user approval."
        )
        access_grants = [
            f"command(python3 {script_path})",
            "command(codex mcp list --json)",
            "command(codex features list)",
            f"read_file({config_toml})",
            f"read_file({agents_md})",
            f"read_file({baseline_json})",
        ]
        workspace_uris = []
        description = (
            f"Runs on '{schedule}' ({cron_tz}) for a read-only weekly Codex workflow telemetry, budget, and hygiene digest."
        )

    payload: dict[str, Any] = {
        "builtin": "schedule",
        "args": [
            f"CRON_TZ={cron_tz} {schedule}",
            "agentapi",
            "new-conversation",
            "--",
            prompt,
        ],
        "restart_policy": "always",
        "display_name": display_name,
        "description": description,
        "agent_permissions": {
            "access_grants": access_grants,
        },
    }
    if workspace_uris:
        payload["agent_permissions"]["workspace_uris"] = workspace_uris
    return payload


def _backup_if_needed(target: Path, root: Path, backup_root: Path, backups: list[str]) -> None:
    if not target.exists() or target.is_symlink():
        return
    try:
        rel = target.resolve().relative_to(root.resolve())
    except ValueError:
        rel = Path(target.name)
    dst = backup_root / rel
    dst.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(target, dst)
    backups.append(str(dst))


def codex_apply(
    *,
    codex_home: Path | None = None,
    gemini_home: Path | None = None,
    agents_home: Path | None = None,
    dry_run: bool = False,
    with_weekly_audit: bool = False,
    auto_optimize: bool = False,
    cron_tz: str | None = None,
    schedule: str | None = None,
) -> dict[str, Any]:
    """Materialize the Codex weekly audit script and optional scheduled sidecar."""
    chome = (codex_home or default_codex_home()).resolve()
    ghome = (gemini_home or default_gemini_home()).resolve()
    ahome = (agents_home or default_agents_home(chome)).resolve()

    ts = datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    backup_root = chome / ".opl-flow-backups" / ts
    backups: list[str] = []
    actions: list[dict[str, Any]] = []

    script_path = chome / WEEKLY_AUDIT_SCRIPT_REL
    script_text = _standalone_weekly_audit_script(chome, ghome)
    if script_path.is_file() and script_path.read_text(encoding="utf-8") == script_text:
        actions.append({"target": "codex_weekly_audit:script", "action": "unchanged", "path": str(script_path)})
    else:
        if not dry_run:
            _backup_if_needed(script_path, chome, backup_root, backups)
            atomic_write_text(script_path, script_text)
            os.chmod(script_path, 0o755)
        actions.append(
            {
                "target": "codex_weekly_audit:script",
                "action": "create" if not script_path.is_file() else "update",
                "path": str(script_path),
            }
        )

    if with_weekly_audit:
        eff_tz = cron_tz or DEFAULT_CRON_TZ
        eff_sched = schedule or DEFAULT_WEEKLY_SCHEDULE
        sidecar_path = ghome / "config" / "sidecars" / WEEKLY_AUDIT_SIDECAR_ID / "sidecar.json"
        sidecar_payload = json.dumps(
            _build_weekly_codex_audit_sidecar(
                codex_home=chome,
                gemini_home=ghome,
                script_path=script_path,
                cron_tz=eff_tz,
                schedule=eff_sched,
                display_name=DISPLAY_NAME,
                auto_optimize=auto_optimize,
            ),
            ensure_ascii=False,
            indent=2,
        ) + "\n"
        if sidecar_path.is_file() and sidecar_path.read_text(encoding="utf-8") == sidecar_payload:
            actions.append(
                {
                    "target": "codex_weekly_audit:sidecar",
                    "action": "unchanged",
                    "path": str(sidecar_path),
                    "auto_optimize": auto_optimize,
                }
            )
        else:
            if not dry_run:
                _backup_if_needed(sidecar_path, ghome, backup_root, backups)
                atomic_write_text(sidecar_path, sidecar_payload)
            actions.append(
                {
                    "target": "codex_weekly_audit:sidecar",
                    "action": "create" if not sidecar_path.is_file() else "update",
                    "path": str(sidecar_path),
                    "auto_optimize": auto_optimize,
                    "auto_enabled": False,
                }
            )

    readback = codex_doctor(codex_home=chome, gemini_home=ghome, agents_home=ahome, days=0)
    return {
        "schema": "opl_flow_codex_apply_receipt.v1",
        "dry_run": dry_run,
        "codex_home": str(chome),
        "gemini_home": str(ghome),
        "backup_dir": str(backup_root) if backups else None,
        "backups": backups,
        "actions": actions,
        "doctor_readback": readback,
    }


def add_codex_subparser(subparsers: Any) -> None:
    cx = subparsers.add_parser(
        "codex",
        help="inspect or configure Codex workflow telemetry audit and baseline",
    )
    cx_sub = cx.add_subparsers(dest="codex_action", required=True)

    doc = cx_sub.add_parser("doctor", help="inspect Codex config, memory/rule budgets, skills, and telemetry")
    doc.add_argument("--codex-home", type=Path)
    doc.add_argument("--gemini-home", type=Path)
    doc.add_argument("--agents-home", type=Path)
    doc.add_argument("--days", type=int, default=7)
    doc.add_argument("--since")
    doc.add_argument("--since-last-optimization", action="store_true")
    doc.add_argument("--json", action="store_true", help="emit JSON output (default)")

    app = cx_sub.add_parser("apply", help="materialize Codex weekly audit script and optional sidecar")
    app.add_argument("--codex-home", type=Path)
    app.add_argument("--gemini-home", type=Path)
    app.add_argument("--agents-home", type=Path)
    app.add_argument("--dry-run", action="store_true")
    app.add_argument("--with-weekly-audit", action="store_true")
    app.add_argument("--auto-optimize", action="store_true")
    app.add_argument("--tz", dest="cron_tz")
    app.add_argument("--schedule")
    app.add_argument("--json", action="store_true", help="emit JSON output (default)")

    stamp = cx_sub.add_parser("stamp-baseline", help="record the latest Codex workflow optimization timestamp")
    stamp.add_argument("--codex-home", type=Path)
    stamp.add_argument("--at")
    stamp.add_argument("--note", default="")
    stamp.add_argument("--json", action="store_true", help="emit JSON output (default)")


def dispatch_codex(args: argparse.Namespace) -> dict[str, Any]:
    if args.codex_action == "doctor":
        return codex_doctor(
            codex_home=args.codex_home,
            gemini_home=args.gemini_home,
            agents_home=args.agents_home,
            days=args.days,
            since=args.since,
            since_last_optimization=args.since_last_optimization,
        )
    if args.codex_action == "apply":
        return codex_apply(
            codex_home=args.codex_home,
            gemini_home=args.gemini_home,
            agents_home=args.agents_home,
            dry_run=args.dry_run,
            with_weekly_audit=args.with_weekly_audit,
            auto_optimize=args.auto_optimize,
            cron_tz=args.cron_tz,
            schedule=args.schedule,
        )
    if args.codex_action == "stamp-baseline":
        return stamp_workflow_baseline(
            codex_home=args.codex_home,
            at=args.at,
            note=args.note,
        )
    raise ValueError(f"unsupported codex action: {args.codex_action}")


def main(argv: list[str] | None = None) -> int:
    root_parser = argparse.ArgumentParser(description=__doc__)
    sub = root_parser.add_subparsers(dest="command", required=True)
    add_codex_subparser(sub)
    ns = root_parser.parse_args(["codex", *(argv if argv is not None else sys.argv[1:])])
    result = dispatch_codex(ns)
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
