#!/usr/bin/env python3
"""Sanitized OPL App contribution and MCP App backend adapter for OPL Flow."""

from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor
import datetime as dt
import hashlib
import json
import os
import re
import subprocess
import sys
import uuid
from pathlib import Path
from typing import Any

if __package__:
    from . import opl_runtime as runtime
    from . import opl_events, opl_ledger, opl_service, opl_session_discovery, opl_state_store, opl_workflow
else:
    SCRIPT_DIR = Path(__file__).resolve().parent
    if str(SCRIPT_DIR) not in sys.path:
        sys.path.insert(0, str(SCRIPT_DIR))
    import opl_runtime as runtime
    import opl_events
    import opl_ledger
    import opl_service
    import opl_session_discovery
    import opl_state_store
    import opl_workflow


SCHEMA_DASHBOARD = "opl_flow_decision_dashboard.v1"
DASHBOARD_REF = "opl-flow.decision.v1#dashboard"
UI_RESOURCE_REF = "opl-flow.decision.v1#ui_resource"
UI_RESOURCE_URI = "ui://opl-flow/decision-dashboard.html"
UI_RESOURCE_MIME_TYPE = "text/html;profile=mcp-app"
MAX_MESSAGE_CHARS = 4000
MAX_TITLE_CHARS = 120
MAX_APPROVER_CHARS = 120
_DEFAULT_SUPERVISOR_SNAPSHOT = opl_workflow.supervisor_snapshot


def _package_version() -> str:
    pkg_root = Path(__file__).resolve().parents[1]
    for candidate in (pkg_root / "opl-package.json", pkg_root / "decision-dashboard" / "package.json"):
        try:
            parsed = json.loads(candidate.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            continue
        if isinstance(parsed, dict):
            identity = parsed.get("identity")
            ver = identity.get("version") if isinstance(identity, dict) else parsed.get("version")
            if isinstance(ver, str) and ver.strip():
                return ver.strip()
    return "0.1.98"


def read_ui_resource(input_data: dict[str, Any] | None = None) -> dict[str, Any]:
    _ = input_data
    pkg_root = Path(__file__).resolve().parents[1]
    html_path = pkg_root / "decision-dashboard" / "index.html"
    if not html_path.is_file():
        return {
            "ok": False,
            "state": "unavailable",
            "error": {
                "code": "ui_resource_missing",
                "message": "规范 OPL Flow MCP App 资源 decision-dashboard/index.html 缺失，请重新构建或更新包。",
            },
        }
    try:
        raw_html = html_path.read_text(encoding="utf-8")
    except OSError as exc:
        return {
            "ok": False,
            "state": "error",
            "error": {"code": "ui_resource_unreadable", "message": str(exc)},
        }
    version = _package_version()
    html = raw_html.replace('"__OPL_FLOW_INSTALLED_VERSION__"', json.dumps(version))
    return {
        "ok": True,
        "state": "ready",
        "data": {
            "uri": UI_RESOURCE_URI,
            "mimeType": UI_RESOURCE_MIME_TYPE,
            "version": version,
            "text": html,
            "_meta": {
                "ui": {
                    "prefersBorder": True,
                    "csp": {"connectDomains": [], "resourceDomains": []},
                }
            },
        },
    }


def _utc_now_iso() -> str:
    return runtime.iso_utc(runtime.utc_now(), drop_microseconds=True)


def _clean_text(value: Any, *, max_len: int = MAX_MESSAGE_CHARS) -> str:
    if not isinstance(value, str):
        return ""
    cleaned = value.replace("\r\n", "\n").replace("\r", "\n").strip()
    cleaned = "".join(ch for ch in cleaned if ch == "\n" or ch == "\t" or ord(ch) >= 32)
    return cleaned[:max_len]


def _resolve_instance(input_data: dict[str, Any]) -> tuple[Path | None, str | None]:
    explicit = input_data.get("instance_path")
    if isinstance(explicit, str) and explicit.strip():
        candidate = Path(explicit.strip()).expanduser().resolve()
        if not candidate.is_dir():
            return None, "指定的 OPL Flow 实例目录不存在或不可读取。"
        return candidate, None
    try:
        resolved = opl_workflow.instance_root(None)
    except opl_workflow.WorkflowError:
        return None, "尚未绑定 OPL Flow 实例目录，请先运行 $opl-flow start 或设置 ~/.config/opl-flow/instance.json。"
    if not resolved.is_dir():
        return None, "已绑定的 OPL Flow 实例目录不存在，请先运行 $opl-flow start 重新核对。"
    return resolved, None


def _sanitize_service(svc: dict[str, Any]) -> dict[str, Any]:
    raw_bridge = svc.get("bridge")
    bridge = raw_bridge if raw_bridge in ("auto", "codex", "antigravity", "dsh", "custom") else None
    return {
        "schema": svc.get("schema", "opl_router_service_status.v1"),
        "platform": str(svc.get("platform") or ""),
        "label": str(svc.get("label") or ""),
        "installed": bool(svc.get("installed")),
        "running": bool(svc.get("running")),
        "bridge": bridge,
    }


def _resolve_tick_control_dispatch(
    input_data: dict[str, Any],
    root: Path,
    *,
    dry_run: bool,
) -> tuple[list[str] | None, Any | None, str]:
    if input_data.get("run_control_hook") is False:
        return None, None, "none"
    raw_bridge = _clean_text(input_data.get("bridge"), max_len=32).lower()
    if raw_bridge in ("none", "off", "deterministic"):
        return None, None, "none"
    bridge = raw_bridge or "auto"
    if bridge == "auto":
        resolver = opl_events.build_auto_control_hook_resolver(
            instance_root=root,
            flow_root=opl_workflow.flow_root(),
            dry_run=dry_run,
        )
        return None, resolver, "auto"
    if bridge in opl_events.CONTROL_BRIDGES:
        hook_argv = opl_events.default_control_hook(
            bridge=bridge,
            instance_root=root,
            flow_root=opl_workflow.flow_root(),
            dry_run=dry_run,
        )
        return hook_argv, None, bridge
    raise opl_events.EventControlError(f"unsupported control bridge: {bridge!r}")


def _sanitize_entry(
    entry: dict[str, Any],
    *,
    category: str,
    include_local_navigation: bool = False,
    host_carrier: str | None = None,
    bound_session: dict[str, Any] | None = None,
    issue_workspace_path: str | None = None,
) -> dict[str, Any]:
    remaining = entry.get("remaining") if isinstance(entry.get("remaining"), list) else []
    sanitized_remaining = [_clean_text(str(item), max_len=300) for item in remaining if str(item).strip()][:20]
    bead_id = _clean_text(str(entry.get("bead_id") or ""), max_len=128)
    title = _clean_text(str(entry.get("title") or bead_id), max_len=240)
    first_blocker = _clean_text(str(entry.get("first_blocker") or ""), max_len=500) or None
    next_action = _clean_text(str(entry.get("next_action") or ""), max_len=500) or None
    carrier = _clean_text(str(entry.get("execution_carrier") or ""), max_len=32) or None
    if not carrier and bound_session:
        carrier = _clean_text(str(bound_session.get("carrier") or ""), max_len=32) or None
    preferred_adapter = _clean_text(str(entry.get("preferred_adapter") or ""), max_len=64) or None
    bound_session_ref = (
        _clean_text(str(bound_session.get("session_ref") or ""), max_len=128) or None
        if bound_session
        else None
    )
    out: dict[str, Any] = {
        "bead_id": bead_id,
        "title": title,
        "status": _clean_text(str(entry.get("status") or ""), max_len=64),
        "execution_mode": _clean_text(str(entry.get("execution_mode") or ""), max_len=64) or None,
        "execution_carrier": carrier,
        "preferred_adapter": preferred_adapter,
        "bound_session_ref": bound_session_ref,
        "category": category,
        "first_blocker": first_blocker,
        "next_action": next_action,
        "remaining": sanitized_remaining,
        "remaining_count": len(sanitized_remaining),
        "archive_performed": bool(entry.get("archive_performed", False)),
        "user_approval_required": bool(entry.get("user_approval_required", category == "safe_to_archive")),
    }
    if include_local_navigation:
        ws_path = (
            _clean_text(str((bound_session or {}).get("cwd") or ""), max_len=500)
            or _clean_text(str(issue_workspace_path or ""), max_len=500)
            or None
        )
        raw_sid = _clean_text(str((bound_session or {}).get("session_id") or ""), max_len=160) or None
        sess_carrier = _clean_text(str((bound_session or {}).get("carrier") or ""), max_len=32).lower() or None
        out["workspace_path"] = ws_path
        out["session_id"] = raw_sid
        out["thread_id"] = raw_sid if sess_carrier == "codex" and raw_sid else None
        if host_carrier:
            if bound_session and sess_carrier == host_carrier and raw_sid:
                out["jump_mode"] = "native_switch"
            elif (bound_session and sess_carrier and sess_carrier != host_carrier) or (
                carrier and carrier != host_carrier and ws_path is None
            ):
                out["jump_mode"] = "external_focus_only"
            else:
                out["jump_mode"] = "launch_new"
    return out


def _sanitize_event(event: dict[str, Any]) -> dict[str, Any]:
    payload = event.get("payload") if isinstance(event.get("payload"), dict) else {}
    summary = _clean_text(str(payload.get("summary") or payload.get("signal") or ""), max_len=300)
    return {
        "event_id": _clean_text(str(event.get("event_id") or ""), max_len=128),
        "event_type": _clean_text(str(event.get("event_type") or ""), max_len=64),
        "objective_id": _clean_text(str(event.get("objective_id") or ""), max_len=128),
        "parent_objective_id": _clean_text(str(event.get("parent_objective_id") or ""), max_len=128) or None,
        "source": _clean_text(str(event.get("source") or ""), max_len=128),
        "status": _clean_text(str(event.get("status") or ""), max_len=64),
        "created_at": _clean_text(str(event.get("created_at") or ""), max_len=64),
        "summary": summary,
    }


def _category_label(category: str) -> str:
    labels = {
        "needs_action": "需你拍板",
        "safe_to_archive": "待批归档",
        "active_objectives": "进行中",
        "active_sessions": "活跃对话",
        "blocked": "外部阻塞",
        "backlog": "待排期",
    }
    return labels.get(category, category)


SCHEMA_FLEET_OVERVIEW = "opl_flow_fleet_overview.v1"
_VALID_NETWORK_TIERS = ("lan", "wan", "remote_unreliable")


def _parse_ts_utc(value: Any) -> dt.datetime | None:
    if not isinstance(value, str) or not value.strip():
        return None
    try:
        parsed = dt.datetime.fromisoformat(value.strip().replace("Z", "+00:00"))
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=dt.timezone.utc)
    return parsed.astimezone(dt.timezone.utc)


def _newer_ts(candidate: Any, current: Any) -> bool:
    cand_dt = _parse_ts_utc(candidate)
    if cand_dt is None:
        return False
    curr_dt = _parse_ts_utc(current)
    return curr_dt is None or cand_dt > curr_dt


def _read_json_dict(path: Path) -> dict[str, Any] | None:
    try:
        loaded = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None
    return loaded if isinstance(loaded, dict) else None


def _load_git_state_snapshots(root: Path) -> tuple[dict[str, dict[str, Any]], dict[str, dict[str, Any]]]:
    """Read cached node receipts and inventories from local git state refs without network calls."""
    receipts: dict[str, dict[str, Any]] = {}
    inventories: dict[str, dict[str, Any]] = {}
    git = ["git", "-C", str(root)]
    active_ref: str | None = None
    for candidate_ref in ("refs/remotes/origin/state", "refs/heads/state"):
        try:
            probe = subprocess.run(
                [*git, "rev-parse", "--verify", "--quiet", candidate_ref],
                capture_output=True,
                timeout=3,
                check=False,
            )
        except (OSError, subprocess.SubprocessError):
            return receipts, inventories
        if probe.returncode == 0:
            active_ref = candidate_ref
            break
    if not active_ref:
        return receipts, inventories

    try:
        ls_proc = subprocess.run(
            [*git, "ls-tree", "-r", "--name-only", active_ref, "nodes"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=3,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return receipts, inventories
    if ls_proc.returncode != 0 or not ls_proc.stdout.strip():
        return receipts, inventories

    targets: list[tuple[str, str, str]] = []
    for raw_path in ls_proc.stdout.splitlines():
        rel = raw_path.strip()
        parts = rel.split("/")
        if len(parts) == 3 and parts[0] == "nodes" and parts[2] in ("receipt.json", "inventory.json"):
            targets.append((rel, parts[1], parts[2]))
    if not targets:
        return receipts, inventories

    batch_input = "".join(f"{active_ref}:{rel}\n" for rel, _, _ in targets).encode("utf-8")
    try:
        cat_proc = subprocess.run(
            [*git, "cat-file", "--batch"],
            input=batch_input,
            capture_output=True,
            timeout=3,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return receipts, inventories
    if cat_proc.returncode != 0:
        return receipts, inventories

    raw = cat_proc.stdout
    pos = 0
    for _, node_id, filename in targets:
        nl = raw.find(b"\n", pos)
        if nl == -1:
            break
        header = raw[pos:nl].decode("utf-8", errors="replace").strip()
        pos = nl + 1
        header_parts = header.split()
        if len(header_parts) == 3 and header_parts[1] == "blob":
            size = int(header_parts[2])
            blob_bytes = raw[pos : pos + size]
            pos += size
            if pos < len(raw) and raw[pos : pos + 1] == b"\n":
                pos += 1
            try:
                parsed = json.loads(blob_bytes.decode("utf-8"))
            except (UnicodeDecodeError, json.JSONDecodeError):
                parsed = None
            if isinstance(parsed, dict):
                if filename == "receipt.json":
                    receipts[node_id] = parsed
                else:
                    inventories[node_id] = parsed
        else:
            # Missing entry outputs "<spec> missing" with no body.
            continue
    return receipts, inventories


def _resolve_fleet_state_root(explicit: Any) -> Path:
    if isinstance(explicit, Path):
        return explicit.expanduser()
    if isinstance(explicit, str) and explicit.strip():
        return Path(explicit.strip()).expanduser()
    env_dir = os.environ.get("OPL_FLEET_STATE_ROOT")
    if env_dir and env_dir.strip():
        return Path(env_dir.strip()).expanduser()
    canonical = Path.home() / ".local/state/opl-flow/fleet"
    legacy = Path.home() / ".local/state/codex-fleet"
    if not canonical.exists() and legacy.exists():
        return legacy
    return canonical


def _resolve_fleet_routes_path(explicit: Any) -> Path:
    if isinstance(explicit, Path):
        return explicit.expanduser()
    if isinstance(explicit, str) and explicit.strip():
        return Path(explicit.strip()).expanduser()
    env_path = os.environ.get("OPL_FLEET_ROUTES")
    if env_path and env_path.strip():
        return Path(env_path.strip()).expanduser()
    canonical = Path.home() / ".config/opl-flow/fleet/routes.json"
    legacy = Path.home() / ".config/codex-fleet/routes.json"
    if not canonical.is_file() and legacy.is_file():
        return legacy
    return canonical


def _extract_route_flags(routes_path: Path) -> dict[str, dict[str, Any]]:
    payload = _read_json_dict(routes_path)
    if not payload or not isinstance(payload.get("routes"), dict):
        return {}
    flags: dict[str, dict[str, Any]] = {}
    for node_id, route in payload["routes"].items():
        if not isinstance(route, dict):
            continue
        raw_tier = route.get("network_tier")
        flags[str(node_id)] = {
            "is_local": route.get("local") is True,
            "has_lan_route": bool(route.get("lan_host") or route.get("lan_ssh")),
            "wake_capable": bool(route.get("power_control")),
            "route_network_tier": str(raw_tier) if raw_tier in _VALID_NETWORK_TIERS else None,
        }
    return flags


def _short_cpu_label(raw_cpu: str) -> str:
    text = re.sub(r"Intel\(R\)\s*Core\(TM\)\s*", "", raw_cpu)
    text = re.sub(r"\d+(?:th|st|nd|rd)\s+Gen\s+", "", text)
    text = text.replace(" CPU", "").split(" @")[0].strip()
    return _clean_text(text, max_len=40)


def _short_gpu_label(raw_gpu: str) -> str:
    text = raw_gpu.replace("NVIDIA GeForce ", "").replace("AMD Radeon ", "Radeon ").strip()
    return _clean_text(text, max_len=36)


def _format_hardware_summary(inventory: dict[str, Any] | None) -> str:
    if not isinstance(inventory, dict):
        return ""
    hardware = inventory.get("hardware") if isinstance(inventory.get("hardware"), dict) else {}
    parts: list[str] = []
    cpu_raw = str(hardware.get("cpu_model") or "").strip()
    if cpu_raw:
        parts.append(_short_cpu_label(cpu_raw))
    mem_bytes = hardware.get("memory_bytes")
    if isinstance(mem_bytes, (int, float)) and mem_bytes > 0:
        parts.append(f"{round(float(mem_bytes) / (1024**3))} GiB")
    gpu_names: list[str] = []
    for raw_gpu in hardware.get("gpus") or []:
        if not isinstance(raw_gpu, dict):
            continue
        gname = str(raw_gpu.get("name") or raw_gpu.get("model") or "").strip()
        if not gname or "UHD Graphics" in gname:
            continue
        short_g = _short_gpu_label(gname)
        if short_g and short_g not in gpu_names and (not cpu_raw or short_g.casefold() != cpu_raw.casefold()):
            gpu_names.append(short_g)
    if gpu_names:
        parts.append(", ".join(gpu_names[:2]))
    return " · ".join(parts)


def _extract_capabilities(policy: dict[str, Any], inventory: dict[str, Any] | None) -> list[str]:
    caps: set[str] = set()
    for lbl in policy.get("labels") or []:
        if isinstance(lbl, str) and lbl.strip() and lbl not in ("controller", "development"):
            caps.add(lbl.strip())
    if isinstance(inventory, dict):
        execution = inventory.get("execution") if isinstance(inventory.get("execution"), dict) else {}
        for key in ("kind", "architecture"):
            if execution.get(key):
                caps.add(str(execution[key]))
        host = inventory.get("host") if isinstance(inventory.get("host"), dict) else {}
        system = str(host.get("system") or "").lower()
        hardware = inventory.get("hardware") if isinstance(inventory.get("hardware"), dict) else {}
        gpus = hardware.get("gpus") or []
        if isinstance(gpus, list) and gpus:
            caps.add("gpu")
            for raw_gpu in gpus:
                if not isinstance(raw_gpu, dict):
                    continue
                gname = str(raw_gpu.get("name") or raw_gpu.get("model") or "").casefold()
                if any(tok in gname for tok in ("nvidia", "rtx", "quadro")):
                    caps.add("cuda")
            if system == "darwin" or execution.get("kind") == "macos":
                caps.add("metal")
        baseline = inventory.get("baseline") if isinstance(inventory.get("baseline"), dict) else {}
        if isinstance(baseline.get("codex"), dict) and baseline["codex"].get("ready"):
            caps.add("codex")
        if isinstance(baseline.get("tailscale"), dict) and baseline["tailscale"].get("online"):
            caps.add("tailscale")
        software = inventory.get("software") if isinstance(inventory.get("software"), dict) else {}
        for tool in ("docker", "gh", "git", "node", "python", "uv"):
            detail = software.get(tool)
            if isinstance(detail, dict) and detail.get("present"):
                caps.add(tool)
        inv_caps = inventory.get("capabilities") if isinstance(inventory.get("capabilities"), dict) else {}
        android_emu = inv_caps.get("android_emulator") if isinstance(inv_caps.get("android_emulator"), dict) else {}
        if android_emu.get("present") is True:
            caps.add("android-emulator")
        virt = inv_caps.get("virtualization") if isinstance(inv_caps.get("virtualization"), dict) else {}
        for vkey in ("tart", "vmware", "wsl"):
            vdetail = virt.get(vkey)
            if isinstance(vdetail, dict) and vdetail.get("present") is True:
                caps.add(vkey)
        hv = virt.get("hyper_v")
        if isinstance(hv, dict) and hv.get("present") is True:
            caps.add("hyperv")
    return sorted(caps)[:16]


def _sanitize_run_record(raw: dict[str, Any]) -> dict[str, Any]:
    requires = [
        _clean_text(str(item), max_len=40)
        for item in (raw.get("requires") or [])
        if str(item).strip()
    ][:10]
    prefer = [
        _clean_text(str(item), max_len=40)
        for item in (raw.get("prefer") or [])
        if str(item).strip()
    ][:10]
    skipped = [
        _clean_text(str(item), max_len=80)
        for item in (raw.get("skipped") or [])
        if str(item).strip()
    ][:8]
    raw_exit = raw.get("exit_code")
    exit_code = int(raw_exit) if isinstance(raw_exit, int) and not isinstance(raw_exit, bool) else None
    raw_score = raw.get("score")
    score = int(raw_score) if isinstance(raw_score, int) and not isinstance(raw_score, bool) else None
    raw_dur = raw.get("duration_ms")
    duration_ms = max(0, int(raw_dur)) if isinstance(raw_dur, (int, float)) and not isinstance(raw_dur, bool) else 0
    return {
        "run_id": _clean_text(str(raw.get("run_id") or ""), max_len=64),
        "dispatch_id": _clean_text(str(raw.get("dispatch_id") or ""), max_len=64) or None,
        "source": _clean_text(str(raw.get("source") or ""), max_len=40) or None,
        "origin_node": _clean_text(str(raw.get("origin_node") or ""), max_len=64) or None,
        "origin_carrier": _clean_text(str(raw.get("origin_carrier") or ""), max_len=32) or None,
        "origin_context": _clean_text(str(raw.get("origin_context") or ""), max_len=80) or None,
        "status": _clean_text(str(raw.get("status") or ""), max_len=32),
        "executed_on": _clean_text(str(raw.get("executed_on") or ""), max_len=64) or None,
        "route_channel": _clean_text(str(raw.get("route_channel") or ""), max_len=32) or None,
        "woken": bool(raw.get("woken", False)),
        "fallback": bool(raw.get("fallback", False)),
        "command_summary": _clean_text(str(raw.get("command_summary") or ""), max_len=160),
        "cwd_label": _clean_text(str(raw.get("cwd_label") or ""), max_len=80) or None,
        "requires": requires,
        "prefer": prefer,
        "score": score,
        "started_at": _clean_text(str(raw.get("started_at") or ""), max_len=64),
        "finished_at": _clean_text(str(raw.get("finished_at") or ""), max_len=64),
        "duration_ms": duration_ms,
        "exit_code": exit_code,
        "timed_out": bool(raw.get("timed_out", False)),
        "skipped": skipped,
    }


def _load_live_probes(
    state_root: Path,
    now_dt: dt.datetime,
    *,
    max_age_seconds: int = 180,
) -> dict[str, dict[str, Any]]:
    payload = _read_json_dict(state_root / "live_probes.json")
    if not payload or not isinstance(payload.get("nodes"), dict):
        return {}
    probes: dict[str, dict[str, Any]] = {}
    for nid, item in payload["nodes"].items():
        if not isinstance(item, dict):
            continue
        probed_at = _clean_text(str(item.get("probed_at") or ""), max_len=64)
        probed_dt = _parse_ts_utc(probed_at)
        if probed_dt is None or (now_dt - probed_dt).total_seconds() > max_age_seconds:
            continue
        probes[str(nid)] = {
            "online": bool(item.get("online", False)),
            "channel": _clean_text(str(item.get("channel") or ""), max_len=32) or None,
            "tailscale_online": item.get("tailscale_online") if isinstance(item.get("tailscale_online"), bool) else None,
            "probed_at": probed_at,
        }
    return probes


def _build_fleet_overview(
    root: Path,
    *,
    fleet_state_root: Any = None,
    fleet_routes_path: Any = None,
) -> dict[str, Any]:
    empty_counts = {
        "total_nodes": 0,
        "ready": 0,
        "running": 0,
        "on_demand": 0,
        "drift": 0,
        "offline": 0,
        "wakeable": 0,
        "active_leases": 0,
        "active_attempts": 0,
        "recent_runs": 0,
    }
    nodes_path = root / "fleet" / "nodes.json"
    nodes_doc = _read_json_dict(nodes_path) if nodes_path.is_file() else None
    registered = nodes_doc.get("nodes") if isinstance(nodes_doc, dict) else None
    if not isinstance(registered, dict):
        return {
            "schema": SCHEMA_FLEET_OVERVIEW,
            "available": False,
            "reason": "当前实例未配置 Fleet 节点注册表（fleet/nodes.json）。",
            "observed_at": _utc_now_iso(),
            "counts": empty_counts,
            "nodes": [],
            "active_leases": [],
            "active_attempts": [],
            "recent_runs": [],
        }

    fleet_doc = _read_json_dict(root / "fleet" / "fleet.json") or {}
    inv_cfg = fleet_doc.get("inventory") if isinstance(fleet_doc.get("inventory"), dict) else {}
    try:
        max_age_hours = max(1, int(inv_cfg.get("max_age_hours", 36)))
    except (TypeError, ValueError):
        max_age_hours = 36

    flagship_node_id = _clean_text(str(nodes_doc.get("flagship_node_id") or ""), max_len=64) or None
    raw_roles = nodes_doc.get("runner_roles") if isinstance(nodes_doc.get("runner_roles"), dict) else {}
    roles_by_node: dict[str, list[str]] = {}
    for role_name, role_nodes in raw_roles.items():
        if not isinstance(role_nodes, list):
            continue
        for nid in role_nodes:
            roles_by_node.setdefault(str(nid), []).append(_clean_text(str(role_name), max_len=64))

    now_dt = runtime.utc_now()
    receipts, inventories = _load_git_state_snapshots(root)

    state_root = _resolve_fleet_state_root(fleet_state_root)
    local_receipt = _read_json_dict(state_root / "receipt.json")
    if isinstance(local_receipt, dict) and isinstance(local_receipt.get("node_id"), str):
        lnid = local_receipt["node_id"]
        if lnid in registered and _newer_ts(local_receipt.get("updated_at"), (receipts.get(lnid) or {}).get("updated_at")):
            receipts[lnid] = local_receipt
    local_inv = _read_json_dict(state_root / "inventory.json")
    if isinstance(local_inv, dict) and isinstance(local_inv.get("node_id"), str):
        lnid = local_inv["node_id"]
        if lnid in registered and _newer_ts(local_inv.get("observed_at"), (inventories.get(lnid) or {}).get("observed_at")):
            inventories[lnid] = local_inv

    routes_path = _resolve_fleet_routes_path(fleet_routes_path)
    route_flags = _extract_route_flags(routes_path) if routes_path.is_file() else {}

    active_leases: list[dict[str, Any]] = []
    leases_by_node: dict[str, dict[str, Any]] = {}
    try:
        lease_store = opl_state_store.read_lease_sqlite_store(
            state_root,
            empty_factory=lambda: {"schema": "codex_fleet_leases.v3", "generation": 0, "leases": {}, "lease_records": {}, "audit": []},
            validator=lambda payload: payload,
            error_cls=RuntimeError,
        )
    except Exception:
        lease_store = {"leases": {}, "lease_records": {}}
    raw_lease_entries = list(
        (lease_store.get("lease_records") or lease_store.get("leases") or {}).values()
    )
    raw_lease_entries.sort(
        key=lambda item: (
            str((item or {}).get("node_id") or ""),
            -int(bool((item or {}).get("exclusive_node", True))),
            -int((item or {}).get("priority") or 0),
            int((item or {}).get("generation") or 0),
            str((item or {}).get("lease_id") or ""),
        )
    )
    for lease in raw_lease_entries:
        if not isinstance(lease, dict):
            continue
        expires_dt = _parse_ts_utc(lease.get("expires_at"))
        if expires_dt is None or expires_dt <= now_dt:
            continue
        node_key = _clean_text(str(lease.get("node_id") or ""), max_len=64)
        ttl_remaining = max(0, int((expires_dt - now_dt).total_seconds()))
        sanitized_lease = {
            "node_id": node_key,
            "lease_id": _clean_text(str(lease.get("lease_id") or ""), max_len=64),
            "workload_class": _clean_text(str(lease.get("workload_class") or ""), max_len=32),
            "priority": int(lease.get("priority") or 0),
            "owner_task": _clean_text(str(lease.get("owner_task") or ""), max_len=128),
            "role": _clean_text(str(lease.get("role") or ""), max_len=64) or None,
            "dispatch_adapter": _clean_text(str(lease.get("dispatch_adapter") or "lease-only"), max_len=32),
            "phase": _clean_text(str(lease.get("phase") or ""), max_len=32),
            "slots": int(lease.get("slots") or 1),
            "exclusive_node": bool(lease.get("exclusive_node", True)),
            "exclusive_tags": [
                _clean_text(str(tag), max_len=40)
                for tag in (lease.get("exclusive_tags") or [])
                if str(tag).strip()
            ][:10],
            "acquired_at": _clean_text(str(lease.get("acquired_at") or ""), max_len=64),
            "expires_at": _clean_text(str(lease.get("expires_at") or ""), max_len=64),
            "ttl_remaining_seconds": ttl_remaining,
        }
        leases_by_node.setdefault(node_key, sanitized_lease)
        active_leases.append(sanitized_lease)

    active_attempts: list[dict[str, Any]] = []
    attempts_by_node: dict[str, dict[str, Any]] = {}
    try:
        attempt_store = opl_state_store.read_attempt_sqlite_store(state_root, error_cls=RuntimeError)
    except Exception:
        attempt_store = {"attempts": {}}
    for att in (attempt_store.get("attempts") or {}).values():
        if not isinstance(att, dict) or att.get("state") not in {"admitted", "running", "checkpointed"}:
            continue
        node_key = _clean_text(str(att.get("node_id") or ""), max_len=64)
        sanitized_att = {
            "attempt_id": _clean_text(str(att.get("attempt_id") or ""), max_len=64),
            "node_id": node_key,
            "objective_id": _clean_text(str(att.get("objective_id") or ""), max_len=128),
            "adapter": _clean_text(str(att.get("adapter") or ""), max_len=32),
            "state": _clean_text(str(att.get("state") or ""), max_len=32),
            "phase": _clean_text(str(att.get("phase") or ""), max_len=32),
            "started_at": _clean_text(str(att.get("started_at") or ""), max_len=64),
            "updated_at": _clean_text(str(att.get("updated_at") or ""), max_len=64),
        }
        active_attempts.append(sanitized_att)
        if node_key and node_key not in attempts_by_node:
            attempts_by_node[node_key] = sanitized_att
    active_attempts.sort(key=lambda item: item.get("updated_at") or "", reverse=True)

    try:
        raw_runs = opl_state_store.read_run_history_sqlite(state_root, limit=20, error_cls=RuntimeError)
    except Exception:
        raw_runs = []
    recent_runs = [_sanitize_run_record(item) for item in raw_runs if isinstance(item, dict)]
    live_probes = _load_live_probes(state_root, now_dt)

    nodes_out: list[dict[str, Any]] = []
    status_counts = {"ready": 0, "running": 0, "on_demand": 0, "drift": 0, "offline": 0}
    wakeable_count = 0
    for node_id, policy in registered.items():
        if not isinstance(policy, dict):
            continue
        sched = policy.get("scheduling") if isinstance(policy.get("scheduling"), dict) else {}
        labels = [
            _clean_text(str(item), max_len=40)
            for item in (policy.get("labels") or [])
            if str(item).strip()
        ]
        preferred_for = sorted(
            {
                _clean_text(str(item), max_len=40)
                for item in (sched.get("preferred_for") or [])
                if str(item).strip()
            }
        )
        raw_prio = sched.get("priority")
        priority = int(raw_prio) if isinstance(raw_prio, int) and not isinstance(raw_prio, bool) else 500
        availability = str(policy.get("availability_policy") or "always_on")
        if availability not in ("always_on", "on_demand"):
            availability = "always_on"

        rflags = route_flags.get(node_id) or {}
        is_local = bool(rflags.get("is_local", False))
        has_lan_route = bool(rflags.get("has_lan_route", False))
        wake_capable = bool(rflags.get("wake_capable", False))
        if wake_capable:
            wakeable_count += 1

        policy_tier = sched.get("network_tier")
        route_tier = rflags.get("route_network_tier")
        if route_tier in _VALID_NETWORK_TIERS:
            network_tier = route_tier
        elif policy_tier in _VALID_NETWORK_TIERS:
            network_tier = str(policy_tier)
        elif is_local or has_lan_route:
            network_tier = "lan"
        else:
            network_tier = "wan"
        site = _clean_text(str(sched.get("site") or ""), max_len=40) or None

        rec = receipts.get(node_id)
        inv = inventories.get(node_id)
        receipt_state = str((rec or {}).get("state") or "NO_RECEIPT")
        drift_items: list[str] = []
        if isinstance(rec, dict):
            for field in ("drift", "owner_actions"):
                for entry in rec.get(field) or []:
                    cleaned = _clean_text(str(entry), max_len=120)
                    if cleaned and cleaned not in drift_items:
                        drift_items.append(cleaned)
        drift_items = drift_items[:6]

        rec_ts = (rec or {}).get("updated_at")
        inv_ts = (inv or {}).get("observed_at")
        last_seen_at = rec_ts if _newer_ts(rec_ts, inv_ts) else (inv_ts or rec_ts)
        inv_dt = _parse_ts_utc(inv_ts)
        inventory_fresh = bool(inv_dt is not None and 0 <= (now_dt - inv_dt).total_seconds() <= max_age_hours * 3600)

        platform_str = ""
        if isinstance(rec, dict) and rec.get("platform"):
            arch = str(rec.get("architecture") or "").strip()
            platform_str = f"{rec['platform']}/{arch}" if arch else str(rec["platform"])
        elif isinstance(inv, dict) and isinstance(inv.get("execution"), dict):
            ex = inv["execution"]
            kind = str(ex.get("kind") or "").strip()
            arch = str(ex.get("architecture") or "").strip()
            platform_str = f"{kind}/{arch}" if (kind and arch) else (kind or arch)

        active_lease = leases_by_node.get(node_id)
        active_attempt = attempts_by_node.get(node_id)
        live_probe = live_probes.get(node_id)
        if active_lease is not None or active_attempt is not None:
            runner_status = "running"
        elif live_probe is not None:
            if live_probe["online"]:
                runner_status = "drift" if receipt_state in ("UPDATE_REQUIRED", "EXTERNAL_BLOCKER") else "ready"
            elif wake_capable or availability == "on_demand":
                runner_status = "on_demand"
            else:
                runner_status = "offline"
        elif receipt_state == "CURRENT" and inventory_fresh:
            runner_status = "ready"
        elif availability == "on_demand" and receipt_state != "NO_RECEIPT":
            runner_status = "on_demand"
        elif receipt_state in ("UPDATE_REQUIRED", "EXTERNAL_BLOCKER"):
            runner_status = "drift"
        else:
            runner_status = "offline"
        status_counts[runner_status] += 1

        nodes_out.append(
            {
                "node_id": node_id,
                "display_name": _clean_text(str(policy.get("display_name") or node_id), max_len=80),
                "approved": bool(policy.get("approved", False)),
                "is_flagship": node_id == flagship_node_id,
                "is_controller": "controller" in labels,
                "is_local": is_local,
                "availability_policy": availability,
                "site": site,
                "network_tier": network_tier,
                "priority": priority,
                "preferred_for": preferred_for,
                "labels": labels,
                "runner_roles": sorted(roles_by_node.get(node_id) or []),
                "capabilities": _extract_capabilities(policy, inv),
                "hardware_summary": _format_hardware_summary(inv),
                "platform": _clean_text(platform_str, max_len=40),
                "receipt_state": receipt_state,
                "drift": drift_items,
                "last_seen_at": _clean_text(str(last_seen_at or ""), max_len=64) or None,
                "inventory_fresh": inventory_fresh,
                "wake_capable": wake_capable,
                "has_lan_route": has_lan_route,
                "live_probe": live_probe,
                "active_lease": active_lease,
                "active_attempt": active_attempt,
                "runner_status": runner_status,
            }
        )

    nodes_out.sort(key=lambda item: (-int(item["priority"]), str(item["node_id"])))
    counts = {
        "total_nodes": len(nodes_out),
        **status_counts,
        "wakeable": wakeable_count,
        "active_leases": len(active_leases),
        "active_attempts": len(active_attempts),
        "recent_runs": len(recent_runs),
    }
    return {
        "schema": SCHEMA_FLEET_OVERVIEW,
        "available": True,
        "observed_at": _utc_now_iso(),
        "counts": counts,
        "nodes": nodes_out,
        "active_leases": active_leases,
        "active_attempts": active_attempts,
        "recent_runs": recent_runs,
    }


def _extract_issue_hints(snap: dict[str, Any]) -> tuple[dict[str, str], dict[str, str]]:
    issue_titles: dict[str, str] = {}
    issue_workspaces: dict[str, str] = {}
    for issue in snap.get("issues", []) or []:
        if not isinstance(issue, dict) or not issue.get("id"):
            continue
        bid = str(issue["id"])
        title = _clean_text(str(issue.get("title") or ""), max_len=240)
        if title:
            issue_titles[bid] = title
        meta = issue.get("metadata") if isinstance(issue.get("metadata"), dict) else {}
        for key in ("workspace_path", "cwd", "repo_root"):
            candidate = meta.get(key)
            if isinstance(candidate, str) and candidate.strip():
                issue_workspaces[bid] = candidate.strip()[:500]
                break
    return issue_titles, issue_workspaces


def build_dashboard(input_data: dict[str, Any]) -> dict[str, Any]:
    root, err = _resolve_instance(input_data)
    if root is None:
        return {"ok": True, "state": "unavailable", "reason": err}
    include_local_navigation = bool(input_data.get("include_local_navigation", False))
    raw_host = _clean_text(input_data.get("host_carrier"), max_len=32).lower()
    host_carrier = raw_host if raw_host in ("codex", "antigravity", "dsh") else None
    def _read_snap(bd_bin: str) -> dict[str, Any]:
        if opl_workflow.supervisor_snapshot is _DEFAULT_SUPERVISOR_SNAPSHOT:
            return opl_workflow.supervisor_snapshot(root, bd_bin, "git", include_aux=False)
        return opl_workflow.supervisor_snapshot(root, bd_bin, "git")

    try:
        bd = opl_workflow.executable("bd", None)
        with ThreadPoolExecutor(max_workers=3) as pool:
            snap_future = pool.submit(_read_snap, bd)
            svc_future = pool.submit(opl_service.router_service_status, root)
            fleet_future = pool.submit(
                _build_fleet_overview,
                root,
                fleet_state_root=input_data.get("fleet_state_root"),
                fleet_routes_path=input_data.get("fleet_routes_path"),
            )
            snap = snap_future.result()
            svc = _sanitize_service(svc_future.result())
            fleet_overview = fleet_future.result()
        ev_dir = opl_events.default_event_state_dir(root)
        active_dir = ev_dir if opl_events.inbox_exists(ev_dir) else None
        raw_inbox = opl_events.list_inbox_summary(snap, state_dir=active_dir)
        discovery = opl_session_discovery.discover_local_sessions(issues=snap.get("issues"))
        issue_titles, issue_workspaces = _extract_issue_hints(snap)
        sanitized_sessions = opl_session_discovery.sanitize_sessions_for_projection(
            discovery,
            include_local_navigation=include_local_navigation,
            host_carrier=host_carrier,
            issue_titles=issue_titles,
        )
    except (
        opl_workflow.WorkflowError,
        opl_events.EventControlError,
        opl_ledger.LedgerError,
        opl_service.ServiceError,
    ) as exc:
        return {"ok": True, "state": "unavailable", "reason": str(exc)}

    bound_sessions_by_bead: dict[str, dict[str, Any]] = {}
    for sess in discovery.get("sessions", []) or []:
        if isinstance(sess, dict) and sess.get("bound_bead_id") and str(sess["bound_bead_id"]) not in bound_sessions_by_bead:
            bound_sessions_by_bead[str(sess["bound_bead_id"])] = sess

    categories = (
        "needs_action",
        "safe_to_archive",
        "active_objectives",
        "blocked",
        "backlog",
    )
    sanitized_inbox: dict[str, list[dict[str, Any]]] = {}
    board_items: list[dict[str, Any]] = []
    for cat in categories:
        entries = []
        for item in raw_inbox.get(cat, []):
            if not isinstance(item, dict) or not item.get("bead_id"):
                continue
            bid = str(item["bead_id"])
            entries.append(
                _sanitize_entry(
                    item,
                    category=cat,
                    include_local_navigation=include_local_navigation,
                    host_carrier=host_carrier,
                    bound_session=bound_sessions_by_bead.get(bid),
                    issue_workspace_path=issue_workspaces.get(bid),
                )
            )
        sanitized_inbox[cat] = entries
        for entry in entries:
            detail_parts = [_category_label(cat)]
            if entry["first_blocker"]:
                detail_parts.append(f"阻塞：{entry['first_blocker']}")
            elif entry["next_action"]:
                detail_parts.append(f"下一步：{entry['next_action']}")
            elif entry["remaining_count"]:
                detail_parts.append(f"剩余 {entry['remaining_count']} 项")
            board_row: dict[str, Any] = {
                "id": entry["bead_id"],
                "bead_id": entry["bead_id"],
                "title": entry["title"],
                "status": cat if cat in ("needs_action", "safe_to_archive", "blocked", "backlog") else (entry["status"] or "active"),
                "category": cat,
                "summary": " · ".join(detail_parts),
                "first_blocker": entry["first_blocker"],
                "next_action": entry["next_action"],
                "remaining_count": entry["remaining_count"],
                "execution_carrier": entry["execution_carrier"],
                "preferred_adapter": entry["preferred_adapter"],
                "bound_session_ref": entry["bound_session_ref"],
            }
            if include_local_navigation:
                board_row["workspace_path"] = entry.get("workspace_path")
                board_row["session_id"] = entry.get("session_id")
                board_row["thread_id"] = entry.get("thread_id")
                if "jump_mode" in entry:
                    board_row["jump_mode"] = entry["jump_mode"]
            board_items.append(board_row)

    pending_events = [
        _sanitize_event(item)
        for item in raw_inbox.get("pending_events", [])
        if isinstance(item, dict) and item.get("event_id")
    ]
    sanitized_inbox["pending_events"] = pending_events
    active_session_list = list(sanitized_sessions.get("sessions") or [])
    sanitized_inbox["active_sessions"] = active_session_list

    fleet_counts = fleet_overview.get("counts") if isinstance(fleet_overview.get("counts"), dict) else {}

    sess_counts = sanitized_sessions.get("counts") if isinstance(sanitized_sessions.get("counts"), dict) else {}
    counts = {
        "needs_action": len(sanitized_inbox["needs_action"]),
        "safe_to_archive": len(sanitized_inbox["safe_to_archive"]),
        "active_objectives": len(sanitized_inbox["active_objectives"]),
        "active_sessions": len(active_session_list),
        "running_sessions": int(sess_counts.get("running_primary") or sum(1 for s in active_session_list if s.get("status") == "active" and not s.get("is_subagent"))),
        "primary_sessions": int(sess_counts.get("primary_total") or sum(1 for s in active_session_list if not s.get("is_subagent"))),
        "subagent_sessions": int(sess_counts.get("subagent_total") or sum(1 for s in active_session_list if s.get("is_subagent"))),
        "unique_occupied_workspaces": int(sess_counts.get("unique_occupied_workspaces") or 0),
        "collision_workspaces": int(sess_counts.get("collision_workspaces") or 0),
        "blocked": len(sanitized_inbox["blocked"]),
        "backlog": len(sanitized_inbox["backlog"]),
        "pending_events": len(pending_events),
        "total_objectives": sum(len(sanitized_inbox[cat]) for cat in categories),
        "fleet_nodes": int(fleet_counts.get("total_nodes") or 0),
        "fleet_active_leases": int(fleet_counts.get("active_leases") or 0),
        "fleet_recent_runs": int(fleet_counts.get("recent_runs") or 0),
        "fleet_wakeable": int(fleet_counts.get("wakeable") or 0),
    }

    return {
        "ok": True,
        "state": "ready",
        "data": {
            "schema": SCHEMA_DASHBOARD,
            "instance_name": root.name,
            "fetched_at": _utc_now_iso(),
            "service": svc,
            "counts": counts,
            "inbox": sanitized_inbox,
            "active_sessions": sanitized_sessions,
            "fleet": fleet_overview,
            "items": board_items,
            "validation_errors": list(snap.get("validation_errors") or [])[:10],
        },
    }


def action_send(input_data: dict[str, Any]) -> dict[str, Any]:
    root, err = _resolve_instance(input_data)
    if root is None:
        return {"ok": False, "state": "unavailable", "error": {"code": "instance_unavailable", "message": err}}
    message = _clean_text(input_data.get("message"), max_len=MAX_MESSAGE_CHARS)
    if not message:
        return {
            "ok": False,
            "state": "error",
            "error": {"code": "invalid_input", "message": "请输入任务内容或回复意见。"},
        }
    objective_id = _clean_text(input_data.get("objective_id"), max_len=128)
    title = _clean_text(input_data.get("title"), max_len=MAX_TITLE_CHARS)
    execution_mode = str(input_data.get("execution_mode") or "active").strip()
    if execution_mode not in ("active", "backlog"):
        execution_mode = "active"
    raw_priority = input_data.get("priority", 2)
    try:
        priority = max(0, min(4, int(raw_priority)))
    except (TypeError, ValueError):
        priority = 2
    run_now = bool(input_data.get("now", False))
    raw_executor = _clean_text(input_data.get("executor"), max_len=32).lower()
    executor = raw_executor if raw_executor in opl_events.EXECUTOR_ADAPTER_MAP else None
    raw_session_ref = _clean_text(input_data.get("session_ref"), max_len=160) or None
    exec_thread, exec_carrier = opl_workflow._resolve_execution_binding(executor, raw_session_ref)
    if exec_carrier in opl_events.EXECUTOR_ADAPTER_MAP and executor is None:
        executor = exec_carrier
    request_id = _clean_text(input_data.get("request_id"), max_len=100) or uuid.uuid4().hex[:12]

    try:
        bd = opl_workflow.executable("bd", None)
        ev_dir = opl_events.default_event_state_dir(root)
        if objective_id:
            digest = hashlib.sha256(f"{objective_id}:{request_id}:{message}".encode("utf-8")).hexdigest()[:12]
            res = opl_events.emit_event(
                ev_dir,
                event_type="human_comment",
                objective_id=objective_id,
                source="miniapp:decision-dashboard",
                idempotency_key=f"miniapp-comment:{objective_id}:{digest}",
                payload={"signal": "miniapp_human_comment", "summary": message[:200]},
            )
            action_kind = "reply"
            bead_id = objective_id
            event_id = str(res["event"]["event_id"])
            summary_text = f"已向目标 {bead_id} 投递回复指示。"
        else:
            auto_title = title or message.splitlines()[0][:60]
            reqs = (
                {
                    "schema": "opl_execution_requirements.v1",
                    "adapter": opl_events.EXECUTOR_ADAPTER_MAP[executor],
                }
                if executor
                else None
            )
            extra_kwargs: dict[str, Any] = {}
            if exec_thread is not None:
                extra_kwargs["execution_thread"] = exec_thread
            if exec_carrier is not None:
                extra_kwargs["execution_carrier"] = exec_carrier
            res = opl_events.intake_objective(
                root,
                bd,
                title=auto_title,
                scope=message,
                priority=priority,
                execution_mode=execution_mode,
                requirements=reqs,
                state_dir=ev_dir,
                runner=opl_workflow.run,
                **extra_kwargs,
            )
            action_kind = "create"
            bead_id = str(res["bead"]["id"])
            event_id = str(res["event"]["event"]["event_id"])
            summary_text = f"已创建目标 {bead_id}《{auto_title}》并进入事件队列。"

        tick_summary = None
        if run_now:
            hook_argv, hook_resolver, resolved_bridge = _resolve_tick_control_dispatch(
                input_data,
                root,
                dry_run=False,
            )
            tick = opl_events.router_tick(
                root,
                bd,
                state_dir=ev_dir,
                snapshot_fn=lambda: opl_workflow.supervisor_snapshot(root, bd, "git"),
                control_hook_argv=hook_argv,
                control_hook_resolver=hook_resolver,
                auto_discover_sessions=bool(input_data.get("discover_sessions", False)),
                runner=opl_workflow.run,
            )
            tick_summary = {
                "status": str(tick.get("status") or ""),
                "bridge": resolved_bridge,
                "wake_agent": bool(tick.get("wake_agent")),
                "hook_invoked": bool(tick.get("hook_invoked", False)),
                "emitted_events": int(tick.get("emitted_events", 0)),
                "turn_count": len(tick.get("turns") or []),
            }
    except (
        opl_workflow.WorkflowError,
        opl_events.EventControlError,
        opl_ledger.LedgerError,
    ) as exc:
        return {"ok": False, "state": "error", "error": {"code": "send_failed", "message": str(exc)}}

    return {
        "ok": True,
        "state": "ready",
        "result": {
            "action": action_kind,
            "bead_id": bead_id,
            "event_id": event_id,
            "message": summary_text,
            "router_tick": tick_summary,
        },
        "readback": {"data_ref": DASHBOARD_REF, "input": {}},
    }


def action_approve(input_data: dict[str, Any]) -> dict[str, Any]:
    root, err = _resolve_instance(input_data)
    if root is None:
        return {"ok": False, "state": "unavailable", "error": {"code": "instance_unavailable", "message": err}}
    if input_data.get("confirmed") is not True:
        return {
            "ok": False,
            "state": "error",
            "error": {"code": "confirmation_required", "message": "批准归档必须经过明确的人工确认。"},
        }
    bead_id = _clean_text(input_data.get("bead_id"), max_len=128)
    approved_by = _clean_text(input_data.get("approved_by"), max_len=MAX_APPROVER_CHARS) or "owner"
    if not bead_id:
        return {
            "ok": False,
            "state": "error",
            "error": {"code": "invalid_input", "message": "缺少待批准归档的目标编号 bead_id。"},
        }
    try:
        bd = opl_workflow.executable("bd", None)
        receipt = opl_events.approve_archive(
            root,
            bd,
            bead_id,
            approved_by=approved_by,
            runner=opl_workflow.run,
        )
    except (
        opl_workflow.WorkflowError,
        opl_events.EventControlError,
        opl_ledger.LedgerError,
    ) as exc:
        return {"ok": False, "state": "error", "error": {"code": "approve_failed", "message": str(exc)}}

    return {
        "ok": True,
        "state": "ready",
        "result": {
            "action": "approve_archive",
            "bead_id": receipt["bead_id"],
            "archive_approved": bool(receipt["archive_approved"]),
            "approved_by": receipt["approved_by"],
            "approved_at": receipt["approved_at"],
            "message": f"已记录人工归档批准：{receipt['bead_id']}（批准人：{receipt['approved_by']}）。",
        },
        "readback": {"data_ref": DASHBOARD_REF, "input": {}},
    }


def action_tick(input_data: dict[str, Any]) -> dict[str, Any]:
    root, err = _resolve_instance(input_data)
    if root is None:
        return {"ok": False, "state": "unavailable", "error": {"code": "instance_unavailable", "message": err}}
    dry_run = bool(input_data.get("dry_run", False))
    discover_sessions = bool(input_data.get("discover_sessions", False))
    try:
        bd = opl_workflow.executable("bd", None)
        ev_dir = opl_events.default_event_state_dir(root)
        hook_argv, hook_resolver, resolved_bridge = _resolve_tick_control_dispatch(
            input_data,
            root,
            dry_run=dry_run,
        )
        tick = opl_events.router_tick(
            root,
            bd,
            state_dir=ev_dir,
            snapshot_fn=lambda: opl_workflow.supervisor_snapshot(root, bd, "git"),
            control_hook_argv=hook_argv,
            control_hook_resolver=hook_resolver,
            auto_discover_sessions=discover_sessions,
            dry_run=dry_run,
            runner=opl_workflow.run,
        )
    except (
        opl_workflow.WorkflowError,
        opl_events.EventControlError,
        opl_ledger.LedgerError,
    ) as exc:
        return {"ok": False, "state": "error", "error": {"code": "tick_failed", "message": str(exc)}}

    bridge_labels = {
        "auto": "全载体自动分配",
        "codex": "Codex",
        "antigravity": "AntiGravity",
        "dsh": "OPL DSH",
        "none": "纯确定性评估",
    }
    bridge_text = bridge_labels.get(resolved_bridge, resolved_bridge)
    hook_invoked = bool(tick.get("hook_invoked", False))
    msg = (
        f"已完成单次调度并派发控制轮（{bridge_text}）。"
        if hook_invoked
        else "已完成单次调度：总账状态已对齐，当前无待派发事件（未消耗 Token）。"
    )
    return {
        "ok": True,
        "state": "ready",
        "result": {
            "action": "router_tick",
            "dry_run": dry_run,
            "bridge": resolved_bridge,
            "status": str(tick.get("status") or ""),
            "wake_agent": bool(tick.get("wake_agent")),
            "hook_invoked": hook_invoked,
            "emitted_events": int(tick.get("emitted_events", 0)),
            "turn_count": len(tick.get("turns") or []),
            "hook_results": list(tick.get("hook_results") or []),
            "message": msg,
        },
        "readback": {"data_ref": DASHBOARD_REF, "input": {}},
    }


def action_service(input_data: dict[str, Any]) -> dict[str, Any]:
    root, err = _resolve_instance(input_data)
    if root is None:
        return {"ok": False, "state": "unavailable", "error": {"code": "instance_unavailable", "message": err}}
    if input_data.get("confirmed") is not True:
        return {
            "ok": False,
            "state": "error",
            "error": {"code": "confirmation_required", "message": "启停后台事件引擎必须经过明确的人工确认。"},
        }
    action = str(input_data.get("action") or "").strip().lower()
    if action not in ("up", "down"):
        return {
            "ok": False,
            "state": "error",
            "error": {"code": "invalid_input", "message": "action 必须为 up 或 down。"},
        }
    dry_run = bool(input_data.get("dry_run", False))
    try:
        if action == "up":
            raw_interval = input_data.get("interval_seconds", 15.0)
            try:
                interval = max(5.0, min(3600.0, float(raw_interval)))
            except (TypeError, ValueError):
                interval = 15.0
            raw_bridge = _clean_text(input_data.get("bridge"), max_len=32).lower()
            if raw_bridge in ("auto", "codex", "antigravity", "dsh"):
                bridge = raw_bridge
                use_codex = bridge == "codex"
            elif "use_codex_bridge" in input_data:
                bridge = None
                use_codex = bool(input_data.get("use_codex_bridge"))
            else:
                bridge = "auto"
                use_codex = False
            res = opl_service.install_router_service(
                root,
                flow_root=opl_workflow.flow_root(),
                interval_seconds=interval,
                use_codex_bridge=use_codex,
                bridge=bridge,
                dry_run=dry_run,
            )
            msg = "后台事件驱动引擎已启动。" if not dry_run else "已生成启动预览（dry-run）。"
        else:
            res = opl_service.uninstall_router_service(root, dry_run=dry_run)
            msg = "后台事件驱动引擎已停止。" if not dry_run else "已生成停止预览（dry-run）。"
        status = _sanitize_service(opl_service.router_service_status(root))
    except opl_service.ServiceError as exc:
        return {"ok": False, "state": "error", "error": {"code": "service_failed", "message": str(exc)}}

    return {
        "ok": True,
        "state": "ready",
        "result": {
            "action": action,
            "dry_run": dry_run,
            "service": status,
            "installed": bool(res.get("installed", status["installed"])),
            "running": bool(res.get("running", status["running"])),
            "message": msg,
        },
        "readback": {"data_ref": DASHBOARD_REF, "input": {}},
    }


def _read_stdin_json() -> dict[str, Any]:
    raw = sys.stdin.read().strip()
    if not raw:
        return {}
    parsed = json.loads(raw)
    if not isinstance(parsed, dict):
        raise ValueError("input payload must be a JSON object")
    return parsed


def framework_contribution(request: dict[str, Any]) -> dict[str, Any]:
    operation = request.get("operation")
    ref = request.get("ref", request.get("action_id"))
    receipt = {
        "schema_version": "opl-package-app-contribution-response.v1",
        "package_id": "opl-flow",
        "operation": operation,
        "ref": ref,
    }
    try:
        if request.get("schema_version") != "opl-package-app-contribution-request.v1" or request.get("package_id") != "opl-flow":
            raise ValueError("请求未绑定 OPL Flow Package。")
        if "ref" in request and "action_id" in request and request["ref"] != request["action_id"]:
            raise ValueError("请求包含不一致的动作标识。")
        if operation == "read" and ref == DASHBOARD_REF:
            handler = build_dashboard
        elif operation == "read" and ref == UI_RESOURCE_REF:
            handler = read_ui_resource
        elif operation == "execute" and isinstance(ref, str):
            handler = {
                "opl-flow.decision.v1#send": action_send,
                "opl-flow.decision.v1#approve": action_approve,
                "opl-flow.decision.v1#tick": action_tick,
                "opl-flow.decision.v1#service": action_service,
            }.get(ref)
            if handler is None or request.get("dry_run", False) is not False:
                raise ValueError("请求未指定可执行的看板动作。")
        else:
            raise ValueError("请求未指定已声明的看板视图或动作。")
        field = "input" if "ref" in request else "payload"
        data = request.get(field)
        if not isinstance(data, dict):
            raise ValueError("看板输入必须为 JSON 对象。")
    except ValueError as exc:
        return {**receipt, "ok": False, "state": "error", "error": {"code": "invalid_request", "message": str(exc)}}
    return {**receipt, **handler(data)}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "operation",
        nargs="?",
        choices=("dashboard", "ui-resource", "send", "approve", "tick", "service"),
    )
    args = parser.parse_args(argv)
    try:
        payload = _read_stdin_json()
    except (json.JSONDecodeError, ValueError) as exc:
        print(
            json.dumps(
                {"ok": False, "state": "error", "error": {"code": "invalid_json", "message": str(exc)}},
                ensure_ascii=False,
            )
        )
        return 1

    if args.operation is None:
        print(json.dumps(framework_contribution(payload), ensure_ascii=False))
        return 0
    handlers = {
        "dashboard": build_dashboard,
        "ui-resource": read_ui_resource,
        "send": action_send,
        "approve": action_approve,
        "tick": action_tick,
        "service": action_service,
    }
    response = handlers[args.operation](payload)
    print(json.dumps(response, ensure_ascii=False))
    return 0 if response.get("ok") is not False else 1


if __name__ == "__main__":
    raise SystemExit(main())
