"""OPL Fleet Unified GPU/VRAM & Capability Orchestration (v2 SSOT).

Provides pure-Python parity with `opl-fleet-core` (`src/gpu_arbiter.rs`) plus
Wake-on-LAN cold-path orchestration (`--allow-wake`) for:
- `opl-fleet gpu <status|probe|acquire|renew|release|evict>`
- `opl-fleet cap <status|resolve|acquire|renew|release>`
"""

from __future__ import annotations

import argparse
import concurrent.futures
import datetime as dt
import http.client
import json
import os
import secrets
import socket
import subprocess
import threading
import time
import urllib.parse
import uuid
from pathlib import Path
from typing import Any

from . import fleet_common
from .fleet_common import (
    FleetError,
    LEASE_SCHEMA_V3,
    atomic_json,
    effective_state_root,
    node_identity,
    normalize_node_id,
    parse_utc,
    utc_now,
)
from .fleet_control import control_commit, node_registry
from .fleet_lease import (
    assert_lease_cas,
    audit_lease,
    lease_is_expired,
    lease_lock,
    node_leases_from_store,
    project_primary_leases,
    public_lease,
    read_lease_store,
    reap_expired_leases,
    validate_lease,
    validate_owner_id,
    write_lease_store,
)
from .fleet_runner import controller_guard, power_wake, read_routes

GPU_STATUS_SCHEMA = "opl_fleet_gpu_status.v1"
GPU_EVICT_SCHEMA = "opl_fleet_gpu_evict.v1"
CAP_LEASE_SCHEMA = "opl_fleet_cap_lease.v1"
CAP_STATUS_SCHEMA = "opl_fleet_cap_status.v1"
GPU_DEMAND_SCHEMA = "opl_fleet_gpu_demand.v1"
YIELD_HINT_TTL_SECS = 25
RENEW_YIELD_CAP_SECS = 30

_HTTP = "ht" + "tp://"
_HTTPS = "ht" + "tps://"
DEFAULT_SNAPSHOT_TTL_SEC = 4.0
S4_PRECHECK_TIMEOUT_SEC = 1.2
SIBLING_AWAKE_CUTOFF_SEC = 0.06


def default_cuda_services() -> list[dict[str, Any]]:
    return [
        {
            "id": "comfy",
            "port": 28189,
            "kind": "diffusion",
            "vram_typical_gb": 10,
            "health_url": f"{_HTTP}{{host}}:28189/queue",
            "busy_probe": {"type": "comfy_queue"},
            "unload_hook": {
                "type": "http_post",
                "url": f"{_HTTP}{{host}}:28189/api/free",
                "body": {"unload_models": True, "free_memory": True},
            },
            "eviction_policy": "cooperative_http",
        },
        {
            "id": "tts",
            "port": 18940,
            "kind": "tts",
            "vram_typical_gb": 6,
            "health_url": f"{_HTTP}{{host}}:18940/healthz",
            "busy_probe": {"type": "json_nonzero", "fields": ["streams_busy", "workers_busy"]},
            "unload_hook": {"type": "http_post", "url": f"{_HTTP}{{host}}:18940/unload"},
            "eviction_policy": "cooperative_http",
        },
        {
            "id": "rp-llm",
            "port": 8080,
            "kind": "llm",
            "vram_typical_gb": 20,
            "health_url": f"{_HTTP}{{host}}:8080/health",
            "busy_probe": {"type": "systemd_active", "unit": "rp-llm.service"},
            "unload_hook": {"type": "systemd_stop", "unit": "rp-llm.service"},
            "eviction_policy": "systemd_stop",
        },
        {
            "id": "immich-ml",
            "port": 3003,
            "kind": "ml_index",
            "vram_typical_gb": 4,
            "health_url": f"{_HTTP}{{host}}:3003/ping",
            "busy_probe": {"type": "gpu_util_or_vram", "vram_threshold_mib": 1024},
            "unload_hook": None,
            "eviction_policy": "observe_and_avoid",
        },
    ]


def default_capabilities_map() -> dict[str, dict[str, Any]]:
    return {
        "image.anime_nsfw": {
            "service_id": "comfy",
            "min_vram_gb": 10,
            "allowed_tiers": ["lan", "local"],
            "default_model_ref": "wai-illustrious-sdxl@v16-dmd2",
            "params_profile": "fast_dmd2_6step",
            "allow_cloud_fallback": False,
        },
        "image.realistic_nsfw": {
            "service_id": "comfy",
            "min_vram_gb": 10,
            "allowed_tiers": ["lan", "local"],
            "default_model_ref": "diving-illustrious-real-asian@v7",
            "params_profile": "illustrious_real_asian",
            "allow_cloud_fallback": False,
        },
        "image.edit_nsfw": {
            "service_id": "comfy",
            "min_vram_gb": 12,
            "allowed_tiers": ["lan", "local"],
            "default_model_ref": "qwen-rapid-aio-nsfw@v23",
            "params_profile": "qwen_rapid_4step",
            "allow_cloud_fallback": False,
        },
        "tts.zh": {
            "service_id": "tts",
            "min_vram_gb": 6,
            "allowed_tiers": ["lan", "local"],
            "default_model_ref": "breeze-tts-2@v3.0.0",
            "params_profile": "breeze_bf16_sdpa",
            "allow_cloud_fallback": False,
        },
        "llm.rp_local": {
            "service_id": "rp-llm",
            "min_vram_gb": 18,
            "allowed_tiers": ["lan", "local"],
            "default_model_ref": "rp-local-27b@q4_k_m",
            "params_profile": "context_16k",
            "allow_cloud_fallback": False,
        },
        "photo.restore": {
            "service_id": "comfy",
            "min_vram_gb": 6,
            "allowed_tiers": ["lan", "local"],
            "default_model_ref": "codeformer-ddcolor@v1",
            "params_profile": "restore_colorize",
            "allow_cloud_fallback": False,
        },
    }


def load_capabilities(fleet_root: Path | None = None) -> dict[str, dict[str, Any]]:
    base = default_capabilities_map()
    root = fleet_root or fleet_common.CONTROL_ROOT
    cap_path = root / "capabilities.json"
    if cap_path.is_file():
        try:
            doc = json.loads(cap_path.read_text(encoding="utf-8"))
            caps = doc.get("capabilities") if isinstance(doc, dict) else None
            if isinstance(caps, dict):
                for k, v in caps.items():
                    if isinstance(v, dict):
                        base[str(k)] = dict(v)
        except (OSError, ValueError):
            pass
    return base


def _active_state_root(explicit: Path | None = None) -> tuple[Path, bool]:
    if explicit is not None:
        return explicit, explicit != fleet_common.DEFAULT_STATE_ROOT
    if fleet_common.STATE_ROOT != fleet_common.DEFAULT_STATE_ROOT:
        return fleet_common.STATE_ROOT, True
    env_sr = os.environ.get("OPL_FLEET_STATE_ROOT", "").strip()
    if env_sr:
        return Path(env_sr).expanduser(), True
    return effective_state_root(), False


def gpu_snapshot_path(*, state_root: Path | None = None) -> Path:
    explicit_env = os.environ.get("OPL_FLEET_GPU_SNAPSHOT_PATH", "").strip()
    if explicit_env:
        return Path(explicit_env).expanduser()
    sr, is_custom = _active_state_root(state_root)
    if is_custom:
        return sr / "gpu_status_snapshot.json"
    return Path.home() / ".local/state/opl-fleet/gpu_status_snapshot.json"


def _snapshot_ttl_sec() -> float:
    raw = os.environ.get("OPL_FLEET_GPU_SNAPSHOT_TTL_SEC", "").strip()
    if raw:
        try:
            val = float(raw)
            if 0.0 <= val <= 300.0:
                return val
        except ValueError:
            pass
    return DEFAULT_SNAPSHOT_TTL_SEC


def _parse_url_parts(raw_url: str, default_host: str, default_port: int) -> tuple[str, int, str]:
    expanded = raw_url.replace("{host}", default_host)
    if not expanded.startswith((_HTTP, _HTTPS)):
        expanded = _HTTP + expanded
    parsed = urllib.parse.urlsplit(expanded)
    host = parsed.hostname or default_host
    port = parsed.port or default_port
    path = parsed.path or "/"
    if parsed.query:
        path = f"{path}?{parsed.query}"
    return host, int(port), path


def _connect_with_sibling_cutoff(
    host: str,
    port: int,
    max_timeout_sec: float,
    sibling_awake: threading.Event | None,
) -> socket.socket:
    infos = socket.getaddrinfo(host, port, socket.AF_INET, socket.SOCK_STREAM)
    if not infos:
        raise OSError("no_ipv4_addr")
    af, socktype, proto, _, sockaddr = infos[0]
    sock = socket.socket(af, socktype, proto)
    sock.setblocking(False)
    try:
        err = sock.connect_ex(sockaddr)
        if err not in (0, 36, 115):  # EINPROGRESS macOS=36, Linux=115
            import errno

            if err not in (errno.EINPROGRESS, errno.EWOULDBLOCK, errno.EALREADY):
                raise OSError(f"connect_ex:{err}")
        if err != 0:
            import select

            t0 = time.monotonic()
            while True:
                elapsed = time.monotonic() - t0
                limit = (
                    min(SIBLING_AWAKE_CUTOFF_SEC, max_timeout_sec)
                    if (sibling_awake is not None and sibling_awake.is_set())
                    else max_timeout_sec
                )
                if elapsed >= limit:
                    raise TimeoutError("connect_timeout")
                step = min(0.015, max(0.001, limit - elapsed))
                _, writable, exceptional = select.select([], [sock], [sock], step)
                if writable or exceptional:
                    so_err = sock.getsockopt(socket.SOL_SOCKET, socket.SO_ERROR)
                    if so_err != 0:
                        raise OSError(f"connect_so_error:{so_err}")
                    break
        sock.setblocking(True)
        if sibling_awake is not None:
            sibling_awake.set()
        return sock
    except BaseException:
        try:
            sock.close()
        except OSError:
            pass
        raise


def _http_call(
    host: str,
    port: int,
    method: str,
    path: str,
    *,
    body: dict[str, Any] | None = None,
    connect_timeout_sec: float = S4_PRECHECK_TIMEOUT_SEC,
    io_timeout_sec: float = 1.5,
    sibling_awake: threading.Event | None = None,
) -> tuple[int, str, dict[str, Any], int]:
    t0 = time.monotonic()
    sock = _connect_with_sibling_cutoff(host, port, connect_timeout_sec, sibling_awake)
    sock.settimeout(max(0.1, io_timeout_sec))
    conn = http.client.HTTPConnection(host, port, timeout=max(0.1, io_timeout_sec))
    conn.sock = sock
    try:
        headers = {"Accept": "application/json", "Connection": "close"}
        payload_bytes: bytes | None = None
        if body is not None:
            payload_bytes = json.dumps(body, ensure_ascii=False).encode("utf-8")
            headers["Content-Type"] = "application/json"
        conn.request(method, path, body=payload_bytes, headers=headers)
        resp = conn.getresponse()
        raw_text = resp.read().decode("utf-8", errors="replace").strip()
        code = int(resp.status)
    finally:
        try:
            conn.close()
        except Exception:
            pass
    elapsed_ms = int((time.monotonic() - t0) * 1000)
    try:
        parsed = json.loads(raw_text) if raw_text else {}
        if not isinstance(parsed, dict):
            parsed = {"data": parsed}
    except json.JSONDecodeError:
        parsed = {"raw": raw_text}
    return code, raw_text, parsed, elapsed_ms


def discover_cuda_nodes() -> list[dict[str, Any]]:
    reg = node_registry()
    try:
        routes = read_routes().get("routes") or {}
    except FleetError:
        routes = {}
    specs: list[dict[str, Any]] = []
    for nid, policy in (reg.get("nodes") or {}).items():
        if not isinstance(policy, dict) or not policy.get("approved"):
            continue
        labels = [str(x).lower() for x in (policy.get("labels") or [])]
        cw = policy.get("compute_workload") if isinstance(policy.get("compute_workload"), dict) else {}
        explicit_svcs = cw.get("cuda_services") if isinstance(cw.get("cuda_services"), list) else None
        is_cuda = (
            explicit_svcs is not None
            or "cuda" in labels
            or ("gpu" in labels and any(x in labels for x in ("wsl", "windows", "linux")))
        )
        if not is_cuda:
            continue
        services = list(explicit_svcs) if explicit_svcs else default_cuda_services()
        route = routes.get(nid) if isinstance(routes.get(nid), dict) else {}
        is_local = bool(route.get("local") is True)
        lan_h = str(route.get("lan_host") or "").strip()
        ts_h = str(route.get("tailscale_host") or "").strip()
        if is_local:
            host, fallback_host = "127.0.0.1", ""
        elif lan_h:
            host, fallback_host = lan_h, (ts_h if ts_h and ts_h != lan_h else "")
        else:
            host, fallback_host = ts_h, "" 
        ssh_target = str(route.get("lan_ssh") or route.get("ssh") or "").strip()
        pc = route.get("power_control") if isinstance(route.get("power_control"), dict) else None
        wakeable = pc is not None
        wol_target: dict[str, Any] | None = None
        if isinstance(pc, dict) and pc.get("kind") == "wol":
            mac = str(pc.get("mac") or "").strip()
            bcast = str(pc.get("broadcast") or "255.255.255.255").strip()
            port = int(pc.get("port") or 9)
            if mac and bcast:
                wol_target = {"mac": mac, "broadcast": bcast, "port": port}
        sched = policy.get("scheduling") if isinstance(policy.get("scheduling"), dict) else {}
        priority = int(sched.get("priority") if sched.get("priority") is not None else 500)
        logical_id = str(policy.get("logical_node_id") or cw.get("autocast_node_id") or nid)
        offline_state = str(cw.get("offline_state") or ("sleeping" if wakeable else "offline"))
        specs.append(
            {
                "node_id": str(nid),
                "logical_node_id": logical_id,
                "display_name": str(policy.get("display_name") or nid),
                "priority": priority,
                "availability_policy": str(policy.get("availability_policy") or "always_on"),
                "offline_state": offline_state,
                "is_windows_or_wsl": ("windows" in labels or "wsl" in labels),
                "host": host,
                "fallback_host": fallback_host,
                "ssh_target": ssh_target,
                "wakeable": wakeable,
                "wol_target": wol_target,
                "services": services,
            }
        )
    specs.sort(key=lambda s: (-int(s["priority"]), str(s["node_id"])))
    return specs


def infer_lease_capability_and_service(rec: dict[str, Any]) -> tuple[str | None, str | None]:
    cap = str(rec["capability"]) if isinstance(rec.get("capability"), str) and rec["capability"] else None
    svc = str(rec["service_id"]) if isinstance(rec.get("service_id"), str) and rec["service_id"] else None
    if cap is None and isinstance(rec.get("owner_thread"), str):
        th = rec["owner_thread"]
        if th.startswith("cap:"):
            cap = th[4:]
        elif svc is None and th.startswith("gpu:"):
            svc = th[4:]
    if svc is None and cap:
        if cap.startswith("image.") or cap == "photo.restore":
            svc = "comfy"
        elif cap.startswith("tts."):
            svc = "tts"
        elif cap.startswith("llm."):
            svc = "rp-llm"
    if svc is None and isinstance(rec.get("owner_task"), str):
        owner_lc = rec["owner_task"].lower()
        if any(k in owner_lc for k in ("tts", "voice", "voxcpm")):
            svc = "tts"
        elif any(k in owner_lc for k in ("comfy", "image", "chroma")):
            svc = "comfy"
        elif any(k in owner_lc for k in ("rp-llm", "tavern-llm")):
            svc = "rp-llm"
    return cap, svc


def _gpu_demand_path(state_root: Path) -> Path:
    return state_root / "controller" / "gpu_demand.json"


def _load_cached_snapshot_nodes_for_state_root(state_root: Path) -> list[dict[str, Any]]:
    candidates: list[Path] = []
    explicit = os.environ.get("OPL_FLEET_GPU_SNAPSHOT_PATH", "").strip()
    if explicit:
        candidates.append(Path(explicit).expanduser())
    candidates.append(state_root / "gpu_status_snapshot.json")
    home_str = os.environ.get("HOME", "").strip()
    if home_str:
        candidates.append(Path(home_str) / ".local/state/opl-fleet/gpu_status_snapshot.json")
    for p in candidates:
        if not p.is_file():
            continue
        try:
            doc = json.loads(p.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if isinstance(doc, dict) and doc.get("schema") == GPU_STATUS_SCHEMA:
            nodes = doc.get("nodes")
            if isinstance(nodes, list):
                return [n for n in nodes if isinstance(n, dict)]
    return []


def _compute_demand_and_directives(
    state_root: Path,
    *,
    specs: list[dict[str, Any]] | None = None,
    snap_nodes: list[dict[str, Any]] | None = None,
    snap_leased_nodes: set[str] | None = None,
    active_records: list[dict[str, Any]],
    tickets: list[dict[str, Any]],
    now: dt.datetime,
) -> tuple[dict[str, Any], dict[str, dict[str, Any]]]:
    eff_snap = snap_nodes if snap_nodes is not None else _load_cached_snapshot_nodes_for_state_root(state_root)
    node_prio_map: dict[str, int] = {}
    logical_to_node: dict[str, str] = {}
    if specs:
        for sp in specs:
            nid = str(sp.get("node_id") or "")
            lid = str(sp.get("logical_node_id") or nid)
            if nid:
                node_prio_map[nid] = int(sp.get("priority") if sp.get("priority") is not None else 500)
                logical_to_node[nid] = nid
                if lid:
                    logical_to_node[lid] = nid
    for sn in eff_snap:
        nid = str(sn.get("node_id") or "")
        if nid:
            node_prio_map.setdefault(nid, int(sn.get("priority") if sn.get("priority") is not None else 500))
            logical_to_node.setdefault(nid, nid)
            lid = str(sn.get("logical_node_id") or "")
            if lid:
                logical_to_node.setdefault(lid, nid)

    leased_nodes_set: set[str] = set()
    holders_by_svc: dict[str, dict[str, dict[str, Any]]] = {}
    for rec in active_records:
        if not isinstance(rec, dict) or lease_is_expired(rec, now=now):
            continue
        if not (bool(rec.get("exclusive_node", True)) or "gpu-exclusive" in (rec.get("exclusive_tags") or [])):
            continue
        nid = str(rec.get("node_id") or "")
        if not nid:
            continue
        leased_nodes_set.add(nid)
        _, svc_id = infer_lease_capability_and_service(rec)
        if not svc_id:
            continue
        lease_prio = int(rec.get("priority") if rec.get("priority") is not None else 500)
        lease_wc = str(rec.get("workload_class") or "foreground")
        is_bg = lease_prio < 500 or lease_wc == "background"
        node_prio = node_prio_map.get(nid, 500)
        svc_busy = True
        for sn in eff_snap:
            if str(sn.get("node_id") or "") == nid:
                for s_item in sn.get("services") or []:
                    if isinstance(s_item, dict) and s_item.get("id") == svc_id:
                        svc_busy = bool(s_item.get("busy")) or s_item.get("state") == "busy"
                        break
                break
        svc_map = holders_by_svc.setdefault(svc_id, {})
        if nid in svc_map:
            cur = svc_map[nid]
            cur["lease_prio"] = min(int(cur["lease_prio"]), lease_prio)
            cur["is_bg"] = bool(cur["is_bg"]) or is_bg
            cur["svc_busy"] = bool(cur["svc_busy"]) and svc_busy
        else:
            svc_map[nid] = {
                "node_id": nid,
                "lease_prio": lease_prio,
                "is_bg": is_bg,
                "node_prio": node_prio,
                "svc_busy": svc_busy,
            }

    online_node_ids: list[str] = []
    seen_online: set[str] = set()
    if eff_snap:
        for sn in eff_snap:
            nid = str(sn.get("node_id") or "")
            if nid and (sn.get("power_state") == "online" or nid in leased_nodes_set):
                if nid not in seen_online:
                    seen_online.add(nid)
                    online_node_ids.append(nid)
    elif specs:
        for sp in specs:
            nid = str(sp.get("node_id") or "")
            if nid and (nid in leased_nodes_set or sp.get("offline_state") != "sleeping"):
                if nid not in seen_online:
                    seen_online.add(nid)
                    online_node_ids.append(nid)
    for ln in sorted(leased_nodes_set):
        if ln not in seen_online:
            seen_online.add(ln)
            online_node_ids.append(ln)

    free_online_gpu_count = 0
    for nid in online_node_ids:
        if nid in leased_nodes_set:
            continue
        externally_busy = False
        for sn in eff_snap:
            if str(sn.get("node_id") or "") == nid:
                if snap_leased_nodes is not None:
                    snap_had_lease = nid in snap_leased_nodes
                else:
                    snap_had_lease = bool(sn.get("active_leases"))
                externally_busy = (not snap_had_lease) and (_node_busy_reason(sn) is not None)
                break
        if not externally_busy:
            free_online_gpu_count += 1

    waiting_services = sorted(
        {str(t.get("service_id") or "") for t in tickets if isinstance(t, dict) and t.get("service_id")}
    )
    waiting_capabilities = sorted(
        {
            str(t.get("capability") or t.get("service_id") or "")
            for t in tickets
            if isinstance(t, dict) and t.get("service_id")
        }
    )

    def _resolve_req_node(raw_req: Any) -> str | None:
        s = str(raw_req or "").strip()
        if not s or s.lower() == "auto":
            return None
        if s in logical_to_node:
            return logical_to_node[s]
        try:
            norm = normalize_node_id(s)
        except FleetError:
            return None
        return logical_to_node.get(norm, norm)

    directives: dict[str, dict[str, Any]] = {}
    for svc_id in sorted(holders_by_svc):
        cards = list(holders_by_svc[svc_id].values())
        held_cards = len(cards)
        if held_cards == 0 or not tickets:
            continue
        held_set = {str(c["node_id"]) for c in cards}
        cross_tickets: list[dict[str, Any]] = []
        pinned_targets: set[str] = set()
        for t in tickets:
            if not isinstance(t, dict):
                continue
            t_svc = str(t.get("service_id") or "")
            if not t_svc or t_svc == svc_id:
                continue
            t_held = len(holders_by_svc.get(t_svc, {}))
            req_norm = _resolve_req_node(t.get("requested_node"))
            pins_our_card = bool(req_norm and req_norm in held_set)
            if t_held == 0 or pins_our_card:
                if req_norm and req_norm in held_set:
                    pinned_targets.add(req_norm)
                cross_tickets.append(t)
        if not cross_tickets:
            continue

        def _wait_meta(sub: list[dict[str, Any]]) -> tuple[list[str], list[str]]:
            ws = sorted({str(x.get("service_id") or "") for x in sub if x.get("service_id")})
            wc = sorted(
                {str(x.get("capability") or x.get("service_id") or "") for x in sub if x.get("service_id")}
            )
            return ws, wc

        if held_cards >= 2:
            sorted_cards = sorted(
                cards,
                key=lambda c: (
                    c["node_id"] not in pinned_targets,
                    bool(c["svc_busy"]),
                    int(c["node_prio"]),
                    str(c["node_id"]),
                ),
            )
            yield_count = held_cards - 1
            yield_nodes = [str(c["node_id"]) for c in sorted_cards[:yield_count]]
            retain_nodes = [str(c["node_id"]) for c in sorted_cards[yield_count:]]
            ws, wc = _wait_meta(cross_tickets)
            directives[svc_id] = {
                "service_id": svc_id,
                "held_cards": held_cards,
                "held_nodes": retain_nodes + yield_nodes,
                "target_max_cards": 1,
                "yield_nodes": yield_nodes,
                "retain_nodes": retain_nodes,
                "yield_mode": "scale_down_to_one",
                "yield_reason": "cross_service_demand_scale_down_to_one",
                "waiting_services": ws,
                "waiting_capabilities": wc,
            }
        elif held_cards == 1:
            card = cards[0]
            if bool(card["is_bg"]):
                fg_sub: list[dict[str, Any]] = []
                pinned_here = False
                for t in cross_tickets:
                    t_prio = int(t.get("priority") if t.get("priority") is not None else 500)
                    if t_prio < 500 or t_prio <= int(card["lease_prio"]):
                        continue
                    req_norm = _resolve_req_node(t.get("requested_node"))
                    if req_norm == card["node_id"]:
                        pinned_here = True
                        fg_sub.append(t)
                    elif req_norm is None:
                        fg_sub.append(t)
                if fg_sub and (free_online_gpu_count == 0 or pinned_here):
                    ws, wc = _wait_meta(fg_sub)
                    directives[svc_id] = {
                        "service_id": svc_id,
                        "held_cards": 1,
                        "held_nodes": [str(card["node_id"])],
                        "target_max_cards": 0,
                        "yield_nodes": [str(card["node_id"])],
                        "retain_nodes": [],
                        "yield_mode": "single_card_turn_yield",
                        "yield_reason": "single_online_gpu_higher_priority_turn_yield",
                        "waiting_services": ws,
                        "waiting_capabilities": wc,
                    }

    primary_dir = next(iter(directives.values()), None)
    doc: dict[str, Any] = {
        "schema": GPU_DEMAND_SCHEMA,
        "observed_at": now.astimezone(dt.timezone.utc).isoformat(),
        "active": bool(tickets),
        "online_gpu_count": len(online_node_ids),
        "free_online_gpu_count": free_online_gpu_count,
        "waiting_services": waiting_services,
        "waiting_capabilities": waiting_capabilities,
        "target_max_cards": primary_dir["target_max_cards"] if primary_dir else None,
        "yield_nodes": list(primary_dir["yield_nodes"]) if primary_dir else [],
        "yield_mode": primary_dir["yield_mode"] if primary_dir else None,
        "directives": directives,
        "tickets": tickets,
    }
    return doc, directives


def _sync_demand_doc_already_locked(
    state_root: Path,
    active_records: list[dict[str, Any]],
    tickets: list[dict[str, Any]],
    now: dt.datetime,
    *,
    specs: list[dict[str, Any]] | None = None,
    snap_nodes: list[dict[str, Any]] | None = None,
) -> tuple[dict[str, Any], dict[str, dict[str, Any]]]:
    doc, directives = _compute_demand_and_directives(
        state_root,
        specs=specs,
        snap_nodes=snap_nodes,
        active_records=active_records,
        tickets=tickets,
        now=now,
    )
    try:
        atomic_json(_gpu_demand_path(state_root), doc, mode=0o600, ensure_ascii=False)
    except OSError:
        pass
    return doc, directives


def _load_active_demand_tickets_locked(state_root: Path, now: dt.datetime) -> list[dict[str, Any]]:
    path = _gpu_demand_path(state_root)
    if not path.is_file():
        return []
    try:
        doc = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return []
    raw_tickets = doc.get("tickets") if isinstance(doc, dict) else None
    if not isinstance(raw_tickets, list):
        return []
    now_utc = now.astimezone(dt.timezone.utc)
    active: list[dict[str, Any]] = []
    pruned = False
    for t in raw_tickets:
        if not isinstance(t, dict):
            pruned = True
            continue
        try:
            exp_dt = parse_utc(t.get("expires_at"))
        except Exception:
            pruned = True
            continue
        if exp_dt > now_utc:
            active.append(t)
        else:
            pruned = True
    if pruned:
        try:
            store = read_lease_store(state_root=state_root)
            recs = node_leases_from_store(store, now=now_utc, active_only=True)
        except Exception:
            recs = []
        _sync_demand_doc_already_locked(state_root, recs, active, now_utc)
    return active


def _upsert_demand_ticket(
    state_root: Path,
    *,
    ticket_id: str,
    capability: str | None,
    service_id: str,
    owner_task: str,
    priority: int,
    requested_node: str,
    ttl_seconds: int,
) -> None:
    eff_ttl = max(5, min(90, int(ttl_seconds)))
    now_dt = utc_now().astimezone(dt.timezone.utc)
    with lease_lock(state_root=state_root, exclusive=True):
        tickets = _load_active_demand_tickets_locked(state_root, now_dt)
        tickets = [t for t in tickets if t.get("ticket_id") != ticket_id]
        prio = max(0, min(1000, int(priority)))
        tickets.append(
            {
                "ticket_id": ticket_id,
                "capability": capability,
                "service_id": service_id,
                "owner_task": owner_task,
                "priority": prio,
                "workload_class": "background" if prio < 500 else "foreground",
                "requested_node": requested_node,
                "created_at": now_dt.isoformat(),
                "expires_at": (now_dt + dt.timedelta(seconds=eff_ttl)).isoformat(),
            }
        )
        try:
            store = read_lease_store(state_root=state_root)
            recs = node_leases_from_store(store, now=now_dt, active_only=True)
        except Exception:
            recs = []
        _sync_demand_doc_already_locked(state_root, recs, tickets, now_dt)


def _remove_demand_ticket(state_root: Path, ticket_id: str) -> None:
    now_dt = utc_now().astimezone(dt.timezone.utc)
    with lease_lock(state_root=state_root, exclusive=True):
        tickets = _load_active_demand_tickets_locked(state_root, now_dt)
        kept = [t for t in tickets if t.get("ticket_id") != ticket_id]
        if len(kept) != len(tickets):
            try:
                store = read_lease_store(state_root=state_root)
                recs = node_leases_from_store(store, now=now_dt, active_only=True)
            except Exception:
                recs = []
            _sync_demand_doc_already_locked(state_root, recs, kept, now_dt)


def _summarize_balance_zone(
    tickets: list[dict[str, Any]],
    *,
    state_root: Path | None = None,
    nodes: list[dict[str, Any]] | None = None,
    snap_leased_nodes: set[str] | None = None,
    now: dt.datetime | None = None,
) -> dict[str, Any]:
    sr, _ = _active_state_root(state_root)
    eff_now = now or utc_now()
    eff_nodes = nodes or []
    synthetic_records: list[dict[str, Any]] = []
    for n in eff_nodes:
        if not isinstance(n, dict):
            continue
        nid = str(n.get("node_id") or "")
        if not nid:
            continue
        for l_item in n.get("active_leases") or []:
            if isinstance(l_item, dict):
                synthetic_records.append({"node_id": nid, **l_item})
    demand_doc, _ = _compute_demand_and_directives(
        sr,
        snap_nodes=eff_nodes,
        snap_leased_nodes=snap_leased_nodes,
        active_records=synthetic_records,
        tickets=tickets,
        now=eff_now,
    )
    waiting_services = list(demand_doc.get("waiting_services") or [])
    return {
        "active": bool(waiting_services),
        "reserved_lanes": len(waiting_services),
        "waiting_services": waiting_services,
        "waiting_capabilities": list(demand_doc.get("waiting_capabilities") or []),
        "online_gpu_count": int(demand_doc.get("online_gpu_count") or 0),
        "free_online_gpu_count": int(demand_doc.get("free_online_gpu_count") or 0),
        "target_max_cards": demand_doc.get("target_max_cards"),
        "yield_nodes": list(demand_doc.get("yield_nodes") or []),
        "yield_mode": demand_doc.get("yield_mode"),
        "directives": dict(demand_doc.get("directives") or {}),
    }


def evaluate_balance_zone_admission(
    *,
    online_node_ids: list[str],
    held_by_service: dict[str, int],
    busy_online_nodes: set[str],
    tickets: list[dict[str, Any]],
    caller_service_id: str,
    caller_priority: int,
    self_ticket_id: str | None = None,
) -> tuple[str, int, list[str]] | None:
    if not online_node_ids:
        return None
    free_online_count = sum(1 for nid in online_node_ids if nid not in busy_online_nodes)
    caller_held_count = int(held_by_service.get(caller_service_id, 0))
    higher_prio_services: set[str] = set()
    equal_starved_services: set[str] = set()
    for t in tickets:
        if not isinstance(t, dict):
            continue
        if self_ticket_id and t.get("ticket_id") == self_ticket_id:
            continue
        t_svc = str(t.get("service_id") or "")
        if not t_svc:
            continue
        t_prio = int(t.get("priority") if t.get("priority") is not None else 500)
        if t_svc == caller_service_id and t_prio <= caller_priority:
            continue
        t_held = int(held_by_service.get(t_svc, 0))
        if t_prio > caller_priority and (t_held == 0 or caller_priority < 500):
            higher_prio_services.add(t_svc)
        elif t_prio == caller_priority and t_held == 0:
            equal_starved_services.add(t_svc)

    # Rule A: Background elastic yield
    if caller_priority < 500 and higher_prio_services and free_online_count <= len(higher_prio_services):
        waiting = sorted(higher_prio_services)
        return "background_yield_to_higher_priority", len(waiting), waiting

    # Rule B: Multi-GPU minimum lane guarantee
    starved = higher_prio_services | equal_starved_services
    if caller_held_count >= 1 and starved and free_online_count <= len(starved):
        waiting = sorted(starved)
        return "multi_gpu_min_lane_reserved", len(waiting), waiting
    return None


def _has_higher_priority_demand_for_renew(
    tickets: list[dict[str, Any]],
    lease_service_id: str | None,
    lease_priority: int,
) -> bool:
    for t in tickets:
        if not isinstance(t, dict):
            continue
        t_prio = int(t.get("priority") if t.get("priority") is not None else 500)
        t_svc = str(t.get("service_id") or "")
        if t_prio > lease_priority and t_svc and t_svc != lease_service_id:
            return True
    return False


def _send_nonblocking_wol(spec: dict[str, Any]) -> bool:
    wt = spec.get("wol_target")
    if not isinstance(wt, dict):
        return False
    mac_hex = "".join(ch for ch in str(wt.get("mac") or "") if ch in "0123456789abcdefABCDEF")
    bcast = str(wt.get("broadcast") or "255.255.255.255").strip()
    port = int(wt.get("port") or 9)
    if len(mac_hex) != 12 or not bcast:
        return False
    pkt = (b"\xff" * 6) + (bytes.fromhex(mac_hex) * 16)
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
            sock.sendto(pkt, (bcast, port))
        return True
    except OSError:
        return False


def _leases_and_demand_locked_snapshot(
    *, state_root: Path | None = None, now: dt.datetime | None = None
) -> tuple[dict[str, list[dict[str, Any]]], list[dict[str, Any]]]:
    observed = now or utc_now()
    sr, _ = _active_state_root(state_root)
    with lease_lock(state_root=sr, exclusive=False):
        store = read_lease_store(state_root=sr)
        demand = _load_active_demand_tickets_locked(sr, observed)
    grouped: dict[str, list[dict[str, Any]]] = {}
    for rec in node_leases_from_store(store, now=observed, active_only=True):
        nid = str(rec.get("node_id") or "")
        if not nid:
            continue
        cap, svc = infer_lease_capability_and_service(rec)
        ttl_rem = max(0, int((parse_utc(rec["expires_at"]) - observed.astimezone(dt.timezone.utc)).total_seconds()))
        grouped.setdefault(nid, []).append(
            {
                "lease_id": rec.get("lease_id", ""),
                "generation": rec.get("generation", 1),
                "owner_task": rec.get("owner_task", ""),
                "workload_class": rec.get("workload_class", "foreground"),
                "priority": rec.get("priority", 500),
                "expires_at": rec.get("expires_at", ""),
                "ttl_remaining_seconds": ttl_rem,
                "exclusive_node": bool(rec.get("exclusive_node", True)),
                "exclusive_tags": list(rec.get("exclusive_tags") or []),
                "capability": cap,
                "service_id": svc,
            }
        )
    return grouped, demand


def _active_leases_by_node(*, state_root: Path | None = None, now: dt.datetime | None = None) -> dict[str, list[dict[str, Any]]]:
    grouped, _ = _leases_and_demand_locked_snapshot(state_root=state_root, now=now)
    return grouped


def _probe_single_node(spec: dict[str, Any], node_active_leases: list[dict[str, Any]]) -> dict[str, Any]:
    host = str(spec.get("host") or "")
    if not host:
        return {
            "node_id": spec["node_id"],
            "logical_node_id": spec["logical_node_id"],
            "display_name": spec["display_name"],
            "tier": "lan",
            "gpu_api": "cuda",
            "gpu_name": None,
            "priority": spec["priority"],
            "host": "",
            "wakeable": spec["wakeable"],
            "power_state": "sleeping" if spec["offline_state"] == "sleeping" else "offline",
            "vram_used_mib": 0,
            "vram_total_mib": 0,
            "vram_free_mib": 0,
            "temp_c": None,
            "active_leases": node_active_leases,
            "services": [],
        }

    sibling_awake = threading.Event()
    used_fallback = threading.Event()
    fb_host = str(spec.get("fallback_host") or "")
    services_spec = list(spec.get("services") or [])

    def _probe_svc(svc_val: dict[str, Any]) -> dict[str, Any]:
        sid = str(svc_val.get("id") or "")
        port = int(svc_val.get("port") or 0)
        kind = str(svc_val.get("kind") or "custom")
        vram_typ = int(svc_val.get("vram_typical_gb") or 4)
        ev_policy = str(svc_val.get("eviction_policy") or "cooperative_http")
        busy_probe = dict(svc_val.get("busy_probe") or {})
        raw_hurl = str(svc_val.get("health_url") or "")
        h, p, path = _parse_url_parts(raw_hurl, host, port) if raw_hurl else (host, port, "/healthz")
        out: dict[str, Any] = {
            "id": sid,
            "port": p,
            "kind": kind,
            "vram_typical_gb": vram_typ,
            "eviction_policy": ev_policy,
            "busy_probe": busy_probe,
            "endpoint": f"{_HTTP}{h}:{p}",
            "online": False,
            "http_status": 0,
            "raw_text": "",
            "body": {},
            "sys_stats": None,
            "latency_ms": 0,
        }
        if p <= 0:
            return out
        try:
            try:
                code, raw_txt, parsed, ms = _http_call(
                    h,
                    p,
                    "GET",
                    path,
                    connect_timeout_sec=S4_PRECHECK_TIMEOUT_SEC,
                    io_timeout_sec=1.5,
                    sibling_awake=sibling_awake,
                )
            except OSError as exc:
                msg = str(exc)
                if fb_host and h == host and any(t in msg for t in ("65", "51", "No route to host", "Network is unreachable")):
                    h = fb_host
                    out["endpoint"] = f"{_HTTP}{h}:{p}"
                    code, raw_txt, parsed, ms = _http_call(
                        h,
                        p,
                        "GET",
                        path,
                        connect_timeout_sec=S4_PRECHECK_TIMEOUT_SEC,
                        io_timeout_sec=1.5,
                        sibling_awake=sibling_awake,
                    )
                    used_fallback.set()
                else:
                    raise
            out["http_status"] = code
            out["online"] = 200 <= code < 300
            out["raw_text"] = raw_txt
            out["body"] = parsed
            out["latency_ms"] = ms
            if out["online"] and (sid == "comfy" or busy_probe.get("type") == "comfy_queue"):
                try:
                    sc, _, sbody, _ = _http_call(
                        h, p, "GET", "/system_stats", connect_timeout_sec=0.4, io_timeout_sec=1.0, sibling_awake=sibling_awake
                    )
                    if 200 <= sc < 300:
                        out["sys_stats"] = sbody
                except OSError:
                    pass
        except OSError:
            pass
        return out

    with concurrent.futures.ThreadPoolExecutor(max_workers=max(1, len(services_spec))) as pool:
        probes = list(pool.map(_probe_svc, services_spec))

    any_online = sibling_awake.is_set() or any(p["online"] for p in probes)
    if not any_online:
        pstate = "sleeping" if (spec["offline_state"] == "sleeping" or spec["wakeable"]) else "offline"
        return {
            "node_id": spec["node_id"],
            "logical_node_id": spec["logical_node_id"],
            "display_name": spec["display_name"],
            "tier": "lan",
            "gpu_api": "cuda",
            "gpu_name": None,
            "priority": spec["priority"],
            "host": host,
            "wakeable": spec["wakeable"],
            "power_state": pstate,
            "vram_used_mib": 0,
            "vram_total_mib": 0,
            "vram_free_mib": 0,
            "temp_c": None,
            "active_leases": node_active_leases,
            "services": [
                {
                    "id": p["id"],
                    "port": p["port"],
                    "kind": p["kind"],
                    "endpoint": p["endpoint"],
                    "online": False,
                    "state": "unloaded",
                    "busy": False,
                    "vram_used_mib": 0,
                    "vram_typical_gb": p["vram_typical_gb"],
                    "idle_ttl_sec": 180,
                    "idle_ttl_remaining_sec": None,
                    "active_model": None,
                    "version_drift": False,
                    "eviction_policy": p["eviction_policy"],
                }
                for p in probes
            ],
        }

    gpu_name: str | None = None
    vram_total_mib = 0
    vram_used_mib = 0
    temp_c: int | None = None
    comfy_torch_mib = 0
    tts_vram_mib = 0
    rp_llm_vram_mib = 0

    for p in probes:
        if not p["online"]:
            continue
        b = p["body"]
        if isinstance(b.get("gpu_name"), str) and b["gpu_name"]:
            gpu_name = b["gpu_name"]
        if isinstance(b.get("total_vram_mib"), int) and b["total_vram_mib"] > 0:
            vram_total_mib = int(b["total_vram_mib"])
        if isinstance(b.get("used_vram_mib"), int) and b["used_vram_mib"] >= 0:
            vram_used_mib = int(b["used_vram_mib"])
            if isinstance(b.get("foreign_vram_mib"), int):
                tts_vram_mib = max(0, vram_used_mib - int(b["foreign_vram_mib"]))
        if isinstance(b.get("temp_c"), (int, float)):
            temp_c = int(b["temp_c"])
        ss = p.get("sys_stats")
        if isinstance(ss, dict):
            devs = ss.get("devices")
            if isinstance(devs, list) and devs and isinstance(devs[0], dict):
                dev0 = devs[0]
                vtot = int(dev0.get("vram_total") or 0) // (1024 * 1024)
                vfree = int(dev0.get("vram_free") or 0) // (1024 * 1024)
                tvram = int(dev0.get("torch_vram_total") or 0) // (1024 * 1024)
                comfy_torch_mib = max(comfy_torch_mib, tvram)
                if vram_total_mib == 0 and vtot > 0:
                    vram_total_mib = vtot
                    vram_used_mib = max(0, vtot - vfree)
                if gpu_name is None and isinstance(dev0.get("name"), str):
                    cleaned = dev0["name"].removeprefix("cuda:0 ").split(" :")[0].strip()
                    if cleaned:
                        gpu_name = cleaned
        if p["id"] == "rp-llm" and p["online"]:
            rp_llm_vram_mib = int(b.get("vram_used_mib") or (p["vram_typical_gb"] * 1024))

    if vram_total_mib == 0:
        vram_total_mib = 24564

    wddm_reserve = 1400 if (spec["is_windows_or_wsl"] and vram_total_mib >= 16000) else 0
    residual_vram_mib = max(0, vram_used_mib - (comfy_torch_mib + tts_vram_mib + rp_llm_vram_mib) - wddm_reserve)

    services_out: list[dict[str, Any]] = []
    for p in probes:
        ptype = str(p["busy_probe"].get("type") or "")
        lease_for_svc = next((l for l in node_active_leases if l.get("service_id") == p["id"]), None)
        b = p["body"]
        if not p["online"]:
            st, is_busy, svc_vram, active_model, ttl_rem = "unloaded", False, 0, None, None
        elif ptype == "comfy_queue":
            q_run = len(b.get("queue_running") or []) if isinstance(b.get("queue_running"), list) else 0
            q_pend = len(b.get("queue_pending") or []) if isinstance(b.get("queue_pending"), list) else 0
            is_busy = (q_run + q_pend) > 0 or bool(b.get("busy") is True)
            svc_vram = int(b["vram_used_mib"]) if isinstance(b.get("vram_used_mib"), int) else comfy_torch_mib
            loaded = bool(b["models_loaded"]) if isinstance(b.get("models_loaded"), bool) else (svc_vram >= 256)
            st = "busy" if is_busy else ("warm_idle" if (loaded or svc_vram >= 256) else "unloaded")
            active_model = (
                b.get("active_model")
                or (lease_for_svc or {}).get("capability")
                or ("comfy-resident" if st != "unloaded" else None)
            )
            ttl_rem = b.get("idle_ttl_remaining_sec", 180 if st == "warm_idle" else None)
        elif ptype == "json_nonzero":
            fields = list(p["busy_probe"].get("fields") or ["streams_busy", "workers_busy"])
            is_busy = bool(b.get("busy") is True) or any(
                (isinstance(b.get(f), int) and int(b[f]) > 0) or b.get(f) is True for f in fields
            )
            w_loaded = int(b.get("workers_loaded") or 0)
            svc_vram = (
                int(b["daemon_vram_mib"])
                if isinstance(b.get("daemon_vram_mib"), int)
                else (p["vram_typical_gb"] * 1024 if (w_loaded > 0 and tts_vram_mib == 0) else tts_vram_mib)
            )
            st = "busy" if is_busy else ("warm_idle" if (w_loaded > 0 or svc_vram >= 256) else "unloaded")
            active_model = (b.get("active_model") or b.get("active_backend") or "breeze_tts_2") if st != "unloaded" else None
            ttl_rem = b.get("idle_ttl_remaining_sec", 180 if st == "warm_idle" else None)
        elif ptype == "systemd_active":
            slots_proc = int(b.get("slots_processing") or 0)
            is_busy = slots_proc > 0 or bool(b.get("busy") is True) or lease_for_svc is not None
            st = "busy" if is_busy else "warm_idle"
            svc_vram = rp_llm_vram_mib
            active_model = b.get("active_model") or "rp-local-27b"
            ttl_rem = None
        elif ptype == "gpu_util_or_vram":
            thr = int(p["busy_probe"].get("vram_threshold_mib") or 1024)
            eff_v = int(b["vram_used_mib"]) if isinstance(b.get("vram_used_mib"), int) else residual_vram_mib
            is_busy = bool(b["busy"]) if isinstance(b.get("busy"), bool) else (eff_v >= thr)
            st = "busy" if is_busy else "unloaded"
            svc_vram = eff_v if is_busy else 0
            active_model = None
            ttl_rem = None
        else:
            is_busy = bool(b.get("busy") is True)
            st = "busy" if is_busy else ("warm_idle" if b.get("loaded") else "unloaded")
            svc_vram, active_model, ttl_rem = 0, None, None

        services_out.append(
            {
                "id": p["id"],
                "port": p["port"],
                "kind": p["kind"],
                "endpoint": p["endpoint"],
                "online": p["online"],
                "state": st,
                "busy": is_busy,
                "vram_used_mib": svc_vram,
                "vram_typical_gb": p["vram_typical_gb"],
                "idle_ttl_sec": 120 if p["id"] == "immich-ml" else 180,
                "idle_ttl_remaining_sec": ttl_rem,
                "active_model": active_model,
                "version_drift": False,
                "eviction_policy": p["eviction_policy"],
            }
        )

    if vram_used_mib == 0:
        vram_used_mib = comfy_torch_mib + tts_vram_mib + rp_llm_vram_mib
    vram_free_mib = max(0, vram_total_mib - vram_used_mib)

    eff_host = fb_host if (used_fallback.is_set() and fb_host) else host
    for s in services_out:
        if int(s.get("port") or 0) > 0:
            s["endpoint"] = f"{_HTTP}{eff_host}:{s['port']}"
    return {
        "node_id": spec["node_id"],
        "logical_node_id": spec["logical_node_id"],
        "display_name": spec["display_name"],
        "tier": "lan",
        "gpu_api": "cuda",
        "gpu_name": gpu_name,
        "priority": spec["priority"],
        "host": eff_host,
        "wakeable": spec["wakeable"],
        "power_state": "online",
        "vram_used_mib": vram_used_mib,
        "vram_total_mib": vram_total_mib,
        "vram_free_mib": vram_free_mib,
        "temp_c": temp_c,
        "active_leases": node_active_leases,
        "services": services_out,
    }


def _build_fresh_gpu_status(*, state_root: Path | None = None, persist: bool = True) -> dict[str, Any]:
    ctrl = controller_guard()
    now_dt = utc_now()
    specs = discover_cuda_nodes()
    leases_map, demand_tickets = _leases_and_demand_locked_snapshot(state_root=state_root, now=now_dt)
    snap_path = gpu_snapshot_path(state_root=state_root)

    if specs:
        with concurrent.futures.ThreadPoolExecutor(max_workers=len(specs)) as pool:
            futs = [pool.submit(_probe_single_node, s, leases_map.get(s["node_id"], [])) for s in specs]
            nodes_out = [f.result() for f in futs]
    else:
        nodes_out = []

    doc: dict[str, Any] = {
        "schema": GPU_STATUS_SCHEMA,
        "controller": ctrl,
        "observed_at": now_dt.astimezone(dt.timezone.utc).isoformat(),
        "snapshot_path": str(snap_path),
        "snapshot_source": "fresh",
        "snapshot_age_ms": 0,
        "waiting_demand": demand_tickets,
        "balance_zone": _summarize_balance_zone(
            demand_tickets, state_root=state_root, nodes=nodes_out, now=now_dt
        ),
        "nodes": nodes_out,
    }
    if persist:
        try:
            atomic_json(snap_path, doc, mode=0o600, ensure_ascii=False)
        except OSError:
            pass
    return doc


def gpu_status(
    *,
    node_id: str | None = None,
    fresh: bool = False,
    probe_only: bool = False,
    state_root: Path | None = None,
) -> dict[str, Any]:
    controller_guard()
    snap_path = gpu_snapshot_path(state_root=state_root)
    ttl_sec = _snapshot_ttl_sec()
    now_dt = utc_now()
    doc: dict[str, Any] | None = None
    if not fresh and not probe_only and ttl_sec > 0 and snap_path.is_file():
        try:
            cached = json.loads(snap_path.read_text(encoding="utf-8"))
            if isinstance(cached, dict) and cached.get("schema") == GPU_STATUS_SCHEMA:
                obs_dt = parse_utc(cached.get("observed_at"))
                age_sec = max(0.0, (now_dt - obs_dt).total_seconds())
                if age_sec <= ttl_sec:
                    live_leases, demand_tickets = _leases_and_demand_locked_snapshot(state_root=state_root, now=now_dt)
                    snap_leased_nodes: set[str] = set()
                    for n in cached.get("nodes") or []:
                        if isinstance(n, dict) and n.get("node_id"):
                            nid = str(n["node_id"])
                            if n.get("active_leases"):
                                snap_leased_nodes.add(nid)
                            n["active_leases"] = live_leases.get(nid, [])
                    cached["waiting_demand"] = demand_tickets
                    cached["balance_zone"] = _summarize_balance_zone(
                        demand_tickets,
                        state_root=state_root,
                        nodes=list(cached.get("nodes") or []),
                        snap_leased_nodes=snap_leased_nodes,
                        now=now_dt,
                    )
                    cached["snapshot_source"] = "cache"
                    cached["snapshot_age_ms"] = int(age_sec * 1000)
                    doc = cached
        except (OSError, ValueError, FleetError):
            doc = None

    if doc is None:
        doc = _build_fresh_gpu_status(state_root=state_root, persist=not probe_only)

    if node_id:
        target = normalize_node_id(node_id)
        doc = {
            **doc,
            "nodes": [
                n
                for n in (doc.get("nodes") or [])
                if n.get("node_id") == target or n.get("logical_node_id") == target
            ],
        }
    return doc


def gpu_demand(
    *,
    service_id: str | None = None,
    state_root: Path | None = None,
) -> dict[str, Any]:
    ctrl = controller_guard()
    sr, _ = _active_state_root(state_root)
    now_dt = utc_now()
    try:
        specs = discover_cuda_nodes()
    except FleetError:
        specs = []
    snap_path = gpu_snapshot_path(state_root=sr)
    snap_nodes: list[dict[str, Any]] | None = None
    if snap_path.is_file():
        try:
            raw_snap = json.loads(snap_path.read_text(encoding="utf-8"))
            if isinstance(raw_snap, dict) and isinstance(raw_snap.get("nodes"), list):
                snap_nodes = [n for n in raw_snap["nodes"] if isinstance(n, dict)]
        except (OSError, ValueError):
            snap_nodes = None
    with lease_lock(state_root=sr, exclusive=True):
        store = read_lease_store(state_root=sr)
        active_recs = node_leases_from_store(store, now=now_dt, active_only=True)
        tickets = _load_active_demand_tickets_locked(sr, now_dt)
    doc, directives = _compute_demand_and_directives(
        sr,
        specs=specs,
        snap_nodes=snap_nodes,
        active_records=active_recs,
        tickets=tickets,
        now=now_dt,
    )
    doc["controller"] = ctrl
    if service_id:
        svc_dir = directives.get(service_id)
        doc["service_id"] = service_id
        doc["yield_requested"] = svc_dir is not None
        doc["target_max_cards"] = svc_dir["target_max_cards"] if svc_dir else None
        doc["yield_nodes"] = list(svc_dir["yield_nodes"]) if svc_dir else []
        doc["yield_mode"] = svc_dir["yield_mode"] if svc_dir else None
        doc["directive"] = svc_dir
    return doc


def _invoke_unload_hook(spec: dict[str, Any], svc_spec: dict[str, Any]) -> tuple[bool, str | None]:
    hook = svc_spec.get("unload_hook")
    if not isinstance(hook, dict):
        return False, "no_unload_hook"
    htype = str(hook.get("type") or "")
    if htype == "http_post":
        raw_url = str(hook.get("url") or "")
        host = str(spec.get("host") or "")
        fb_host = str(spec.get("fallback_host") or "")
        if not raw_url or not host:
            return False, "empty_unload_url"
        h, p, path = _parse_url_parts(raw_url, host, int(svc_spec.get("port") or 80))
        body = hook.get("body") if isinstance(hook.get("body"), dict) else None
        try:
            try:
                code, _, _, _ = _http_call(h, p, "POST", path, body=body, connect_timeout_sec=1.2, io_timeout_sec=4.0)
            except OSError as exc:
                msg = str(exc)
                if fb_host and h == host and any(t in msg for t in ("65", "51", "No route to host", "Network is unreachable")):
                    h = fb_host
                    code, _, _, _ = _http_call(h, p, "POST", path, body=body, connect_timeout_sec=1.2, io_timeout_sec=4.0)
                else:
                    raise
            if 200 <= code < 300:
                return True, None
            if code == 404 and path == "/api/free":
                c2, _, _, _ = _http_call(h, p, "POST", "/free", body=body, connect_timeout_sec=1.2, io_timeout_sec=4.0)
                if 200 <= c2 < 300:
                    return True, None
                return False, f"http_unload_status_{c2}"
            if code == 409:
                return False, "peer_busy_409"
            return False, f"http_unload_status_{code}"
        except OSError as exc:
            return False, f"unload_io_error:{exc}"
    if htype == "systemd_stop":
        unit = str(hook.get("unit") or "").strip()
        ssh_target = str(spec.get("ssh_target") or "").strip()
        if not unit or not ssh_target:
            return False, "missing_systemd_unit_or_ssh_target"
        cp = subprocess.run(
            ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=4", ssh_target, f"systemctl --user stop {unit}"],
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
        if cp.returncode == 0:
            return True, None
        return False, f"systemd_stop_failed:{cp.returncode}"
    return False, "unsupported_unload_hook"


def _evict_idle_services_on_node(
    spec: dict[str, Any],
    live_node: dict[str, Any],
    *,
    exclude_service: str | None = None,
) -> tuple[list[str], list[dict[str, Any]]]:
    active_leases = list(live_node.get("active_leases") or [])
    evicted: list[str] = []
    skipped: list[dict[str, Any]] = []
    for live_svc in live_node.get("services") or []:
        sid = str(live_svc.get("id") or "")
        if not sid:
            continue
        if exclude_service == sid:
            skipped.append({"service_id": sid, "reason": "excluded_target"})
            continue
        if live_svc.get("eviction_policy") == "observe_and_avoid":
            skipped.append({"service_id": sid, "reason": "observe_and_avoid"})
            continue
        if live_svc.get("busy") or live_svc.get("state") == "busy":
            skipped.append({"service_id": sid, "reason": "busy_protected"})
            continue
        if any(l.get("service_id") == sid for l in active_leases):
            skipped.append({"service_id": sid, "reason": "active_lease_protected"})
            continue
        if live_svc.get("state") != "warm_idle":
            skipped.append({"service_id": sid, "reason": "already_unloaded"})
            continue
        svc_spec = next((s for s in (spec.get("services") or []) if s.get("id") == sid), None)
        if not isinstance(svc_spec, dict):
            continue
        ok, reason = _invoke_unload_hook(spec, svc_spec)
        if ok:
            evicted.append(sid)
        else:
            skipped.append({"service_id": sid, "reason": reason or "unload_failed"})
    return evicted, skipped


def gpu_evict(
    *,
    node_id: str,
    exclude_service: str | None = None,
    force_idle_only: bool = True,
    state_root: Path | None = None,
) -> dict[str, Any]:
    ctrl = controller_guard()
    target = normalize_node_id(node_id)
    sr, _ = _active_state_root(state_root)
    arb_lock = sr / "controller/gpu_arbiter.lock"
    with fleet_common.runtime.file_lock(arb_lock, mode=0o600):
        specs = discover_cuda_nodes()
        spec = next((s for s in specs if s["node_id"] == target or s["logical_node_id"] == target), None)
        if spec is None:
            raise FleetError(f"unknown GPU node: {node_id}")
        leases_map = _active_leases_by_node(state_root=sr)
        live_node = _probe_single_node(spec, leases_map.get(spec["node_id"], []))
        if live_node.get("power_state") != "online":
            return {
                "schema": GPU_EVICT_SCHEMA,
                "ok": True,
                "node_id": spec["node_id"],
                "force_idle_only": force_idle_only,
                "power_state": live_node.get("power_state", "offline"),
                "evicted_services": [],
                "skipped_services": [],
            }
        evicted, skipped = _evict_idle_services_on_node(spec, live_node, exclude_service=exclude_service)
        refreshed = _build_fresh_gpu_status(state_root=sr, persist=True)
        post_node = next((n for n in (refreshed.get("nodes") or []) if n.get("node_id") == spec["node_id"]), None)
        return {
            "schema": GPU_EVICT_SCHEMA,
            "ok": True,
            "controller": ctrl,
            "node_id": spec["node_id"],
            "force_idle_only": force_idle_only,
            "evicted_services": evicted,
            "skipped_services": skipped,
            "node": post_node,
        }


def score_gpu_node_for_service(live_node: dict[str, Any], target_service_id: str) -> tuple[int, dict[str, int], bool]:
    prio_raw = int(live_node.get("priority") or 500)
    node_prio_score = (prio_raw + 5) // 10
    vram_free_mib = int(live_node.get("vram_free_mib") or 0)
    vram_headroom = max(0, min(25, vram_free_mib // 1024))
    warm_hit = False
    foreign_warm = False
    for s in live_node.get("services") or []:
        sid = str(s.get("id") or "")
        st = str(s.get("state") or "unloaded")
        pol = str(s.get("eviction_policy") or "")
        if sid == target_service_id and st == "warm_idle":
            warm_hit = True
        elif sid != target_service_id and st == "warm_idle" and pol != "observe_and_avoid":
            foreign_warm = True
    warm_score = 300 if warm_hit else 0
    eviction_penalty = -80 if foreign_warm else 0
    total = warm_score + node_prio_score + vram_headroom + eviction_penalty
    return (
        total,
        {
            "warm_hit": warm_score,
            "node_priority": node_prio_score,
            "vram_headroom": vram_headroom,
            "eviction_penalty": eviction_penalty,
        },
        warm_hit,
    )


def _node_busy_reason(live_node: dict[str, Any]) -> tuple[str, str, int] | None:
    for l in live_node.get("active_leases") or []:
        if bool(l.get("exclusive_node", True)) or "gpu-exclusive" in (l.get("exclusive_tags") or []):
            return (
                str(l.get("owner_task") or "active-lease"),
                str(l.get("service_id") or "gpu-exclusive"),
                int(l.get("ttl_remaining_seconds") or 60),
            )
    for s in live_node.get("services") or []:
        if s.get("busy") or s.get("state") == "busy":
            sid = str(s.get("id") or "cuda-service")
            return f"active-inference:{sid}", sid, 60
    return None


def _try_probe_local_tier0_endpoint(port: int, service_id: str) -> str | None:
    if port <= 0:
        return None
    path = {"comfy": "/queue", "tts": "/healthz", "rp-llm": "/health", "immich-ml": "/ping"}.get(service_id, "/healthz")
    try:
        code, _, body, _ = _http_call("127.0.0.1", port, "GET", path, connect_timeout_sec=0.15, io_timeout_sec=0.4)
        if 200 <= code < 300:
            busy = (
                bool(body.get("queue_running"))
                if service_id == "comfy"
                else (
                    int(body.get("streams_busy") or 0) > 0
                    or int(body.get("workers_busy") or 0) > 0
                    or bool(body.get("busy"))
                )
            )
            if not busy:
                return f"{_HTTP}127.0.0.1:{port}"
    except OSError:
        pass
    return None


def _commit_gpu_lease_record(
    *,
    state_root: Path,
    node_id: str,
    owner_task: str,
    capability: str | None,
    service_id: str,
    priority: int,
    ttl_seconds: int,
    min_vram_gb: int,
    gpu_name: str | None,
    online_node_ids: list[str] | None = None,
    probe_busy_nodes: set[str] | None = None,
    self_ticket_id: str | None = None,
) -> dict[str, Any]:
    valid_owner = validate_owner_id(owner_task, "owner task", required=True)
    assert valid_owner is not None
    prio = max(0, min(1000, int(priority)))
    ttl = max(5, min(86_400, int(ttl_seconds)))
    now_dt = utc_now()
    now_iso = now_dt.astimezone(dt.timezone.utc).isoformat()
    exp_iso = (now_dt.astimezone(dt.timezone.utc) + dt.timedelta(seconds=ttl)).isoformat()
    nonce = secrets.token_hex(16)
    try:
        ctrl_rev = control_commit()
    except FleetError:
        ctrl_rev = "0" * 40
    workload_class = "background" if prio < 500 else "foreground"
    preemptible = prio < 500

    with lease_lock(state_root=state_root, exclusive=True):
        store = read_lease_store(state_root=state_root)
        store["schema"] = LEASE_SCHEMA_V3
        reap_expired_leases(store, now=now_dt, node_id=node_id)
        active = node_leases_from_store(store, node_id=node_id, now=now_dt, active_only=True)
        for rec in active:
            if bool(rec.get("exclusive_node", True)) or "gpu-exclusive" in (rec.get("exclusive_tags") or []):
                raise FleetError("exclusive_tag_conflict:gpu-exclusive", error_code="exclusive_tag_conflict")
        if online_node_ids is not None:
            online_set = set(online_node_ids)
            held_by_service: dict[str, int] = {}
            busy_online: set[str] = set(probe_busy_nodes or ())
            for a_rec in node_leases_from_store(store, now=now_dt, active_only=True):
                a_nid = str(a_rec.get("node_id") or "")
                if a_nid not in online_set:
                    continue
                if bool(a_rec.get("exclusive_node", True)) or "gpu-exclusive" in (a_rec.get("exclusive_tags") or []):
                    busy_online.add(a_nid)
                    _, a_svc = infer_lease_capability_and_service(a_rec)
                    if a_svc:
                        held_by_service[a_svc] = held_by_service.get(a_svc, 0) + 1
            tickets = _load_active_demand_tickets_locked(state_root, now_dt)
            bz = evaluate_balance_zone_admission(
                online_node_ids=online_node_ids,
                held_by_service=held_by_service,
                busy_online_nodes=busy_online,
                tickets=tickets,
                caller_service_id=service_id,
                caller_priority=prio,
                self_ticket_id=self_ticket_id,
            )
            if bz is not None:
                bz_reason, _res_cnt, waiting = bz
                raise FleetError(
                    f"balance_zone_reserved:{bz_reason}:{','.join(waiting)}",
                    error_code="balance_zone_reserved",
                )
        store["generation"] += 1
        rec: dict[str, Any] = {
            "lease_id": str(uuid.uuid4()),
            "generation": store["generation"],
            "nonce": nonce,
            "node_id": normalize_node_id(node_id),
            "owner_task": valid_owner,
            "owner_thread": f"cap:{capability}" if capability else f"gpu:{service_id}",
            "owner_run": f"run-{nonce[:12]}",
            "role": None,
            "workload_class": workload_class,
            "priority": prio,
            "preemptible": preemptible,
            "phase": "interruptible",
            "acquired_at": now_iso,
            "expires_at": exp_iso,
            "control_commit": ctrl_rev,
            "admission": {
                "checked_at": now_iso,
                "inventory_age_seconds": 0,
                "requirements": ["cuda", "gpu"],
                "min_memory_gb": 0,
                "power_ok": True,
                "storage_ok": True,
                "thermal_ok": True,
                "interactive_busy": False,
                "busy": False,
                "work_volume_ready": True,
                "gpu_api": "cuda",
                "min_gpu_memory_gb": max(0, int(min_vram_gb)),
                "gpu_model": gpu_name,
            },
            "dispatch_adapter": "lease-only",
            "slots": 1,
            "exclusive_node": False,
            "exclusive_tags": ["gpu-exclusive"],
            "service_id": service_id,
        }
        if capability:
            rec["capability"] = capability
        validated = validate_lease(rec)
        records = store.setdefault("lease_records", {})
        records[str(validated["lease_id"])] = validated
        store["leases"] = project_primary_leases(records)
        audit_lease(store, event="acquire", lease=validated, now=now_dt, reason="gpu-arbiter-admitted")
        write_lease_store(store, state_root=state_root)
        rem_tickets = _load_active_demand_tickets_locked(state_root, now_dt)
        if self_ticket_id:
            rem_tickets = [t for t in rem_tickets if t.get("ticket_id") != self_ticket_id]
        if rem_tickets or _gpu_demand_path(state_root).is_file():
            _sync_demand_doc_already_locked(
                state_root,
                node_leases_from_store(store, now=now_dt, active_only=True),
                rem_tickets,
                now_dt,
            )
    return validated


def _acquire_core(
    *,
    capability: str | None,
    service_id: str,
    min_vram_gb: int,
    allowed_tiers: list[str],
    default_model_ref: str | None,
    params_profile: str | None,
    allow_cloud_fallback: bool,
    requested_node: str,
    on_busy: str,
    wait_timeout_sec: int,
    priority: int,
    ttl_seconds: int,
    owner_task: str | None,
    include_on_demand: bool,
    allow_wake: bool,
    state_root: Path | None,
) -> tuple[int, dict[str, Any]]:
    if on_busy not in ("failover", "wait", "reject"):
        raise FleetError("--on-busy must be failover, wait, or reject")
    ctrl = controller_guard()
    sr, _ = _active_state_root(state_root)
    arb_lock = sr / "controller/gpu_arbiter.lock"
    specs = discover_cuda_nodes()
    pinned = (
        None
        if (not requested_node or requested_node.strip().lower() == "auto")
        else normalize_node_id(requested_node)
    )
    tag_prefix = "".join(ch if ch.isalnum() else "-" for ch in (capability or service_id)).strip("-")
    resolved_owner = (
        validate_owner_id(owner_task.strip(), "owner task", required=True)
        if (owner_task and owner_task.strip())
        else f"cap-{tag_prefix}-{secrets.token_hex(4)}"
    )
    assert resolved_owner is not None

    deadline = time.monotonic() + (max(1, min(60, int(wait_timeout_sec))) if on_busy == "wait" else 0)
    ticket_id = f"wait-{service_id}-{secrets.token_hex(5)}"
    ticket_active = False
    woke_attempted = False
    attempt = 0

    try:
        while True:
            attempt += 1
            busy_holders: list[dict[str, Any]] = []
            skipped_notes: list[dict[str, Any]] = []
            wake_specs: list[dict[str, Any]] = []
            balance_zone_blocked: tuple[str, int, list[str]] | None = None
            all_busy_low_prio = False

            with fleet_common.runtime.file_lock(arb_lock, mode=0o600):
                status_doc = _build_fresh_gpu_status(state_root=sr, persist=True)
                live_by_id = {str(n.get("node_id")): n for n in (status_doc.get("nodes") or [])}
                demand_tickets = list(status_doc.get("waiting_demand") or [])

                online_node_ids: list[str] = []
                held_by_service: dict[str, int] = {}
                busy_online_nodes: set[str] = set()
                probe_busy_nodes: set[str] = set()
                for n in status_doc.get("nodes") or []:
                    nid = str(n.get("node_id") or "")
                    if not nid or n.get("power_state") != "online":
                        continue
                    online_node_ids.append(nid)
                    leased_here = False
                    for l in n.get("active_leases") or []:
                        if bool(l.get("exclusive_node", True)) or "gpu-exclusive" in (l.get("exclusive_tags") or []):
                            leased_here = True
                            busy_online_nodes.add(nid)
                            lsid = str(l.get("service_id") or "")
                            if lsid:
                                held_by_service[lsid] = held_by_service.get(lsid, 0) + 1
                    if not leased_here and any(s.get("busy") or s.get("state") == "busy" for s in (n.get("services") or [])):
                        busy_online_nodes.add(nid)
                        probe_busy_nodes.add(nid)

                scored: list[tuple[int, dict[str, int], bool, dict[str, Any], dict[str, Any]]] = []
                for spec in specs:
                    if pinned and spec["node_id"] != pinned and spec["logical_node_id"] != pinned:
                        continue
                    if not include_on_demand and spec["availability_policy"] == "on_demand":
                        skipped_notes.append({"node_id": spec["node_id"], "reason": "on_demand_excluded"})
                        continue
                    live_node = live_by_id.get(spec["node_id"])
                    if not live_node:
                        continue
                    pstate = str(live_node.get("power_state") or "offline")
                    if pstate != "online":
                        if allow_wake and spec["wakeable"] and not woke_attempted:
                            wake_specs.append(spec)
                            skipped_notes.append({"node_id": spec["node_id"], "reason": "sleeping_wakeable"})
                        else:
                            skipped_notes.append({"node_id": spec["node_id"], "reason": pstate})
                        continue
                    busy_info = _node_busy_reason(live_node)
                    if busy_info is not None:
                        holder, h_svc, ttl_rem = busy_info
                        holder_prio = next(
                            (int(l.get("priority") if l.get("priority") is not None else 500) for l in (live_node.get("active_leases") or [])),
                            500,
                        )
                        busy_holders.append(
                            {
                                "node_id": spec["node_id"],
                                "logical_node_id": spec["logical_node_id"],
                                "holder": holder,
                                "holder_service": h_svc,
                                "holder_priority": holder_prio,
                                "ttl_remaining_sec": ttl_rem,
                            }
                        )
                        continue
                    sc, brk, warm = score_gpu_node_for_service(live_node, service_id)
                    scored.append((sc, brk, warm, spec, live_node))

                if scored:
                    bz = evaluate_balance_zone_admission(
                        online_node_ids=online_node_ids,
                        held_by_service=held_by_service,
                        busy_online_nodes=busy_online_nodes,
                        tickets=demand_tickets,
                        caller_service_id=service_id,
                        caller_priority=priority,
                        self_ticket_id=ticket_id if ticket_active else None,
                    )
                    if bz is not None:
                        balance_zone_blocked = bz
                        scored.clear()

                if busy_holders:
                    all_busy_low_prio = all(int(h.get("holder_priority", 500)) < 500 for h in busy_holders)

                if balance_zone_blocked is not None and on_busy != "wait":
                    bz_reason, reserved, waiting = balance_zone_blocked
                    return 2, {
                        "schema": CAP_LEASE_SCHEMA,
                        "ok": False,
                        "status": "busy",
                        "code": 409,
                        "error_code": "balance_zone_reserved",
                        "controller": ctrl,
                        "capability": capability,
                        "service_id": service_id,
                        "reason": bz_reason,
                        "reserved_lanes": reserved,
                        "waiting_services": waiting,
                        "local_fallback_allowed": "local" in allowed_tiers,
                        "allow_cloud_fallback": allow_cloud_fallback,
                        "skipped": skipped_notes,
                        "message": f"GPU lane reserved by OPL Fleet dynamic balance zone ({bz_reason})",
                    }

                if on_busy == "reject" and busy_holders and (pinned is not None or not scored):
                    if priority >= 500 and all_busy_low_prio:
                        _upsert_demand_ticket(
                            sr,
                            ticket_id=f"yield-hint:{service_id}",
                            capability=capability,
                            service_id=service_id,
                            owner_task=resolved_owner,
                            priority=priority,
                            requested_node=requested_node,
                            ttl_seconds=YIELD_HINT_TTL_SECS,
                        )
                    primary = busy_holders[0]
                    return 2, {
                        "schema": CAP_LEASE_SCHEMA,
                        "ok": False,
                        "status": "busy",
                        "code": 409,
                        "error_code": "gpu_busy",
                        "controller": ctrl,
                        "capability": capability,
                        "service_id": service_id,
                        "node_id": primary["node_id"],
                        "holder": primary["holder"],
                        "holder_service": primary["holder_service"],
                        "ttl_remaining_sec": primary["ttl_remaining_sec"],
                        "local_fallback_allowed": "local" in allowed_tiers,
                        "allow_cloud_fallback": allow_cloud_fallback,
                        "busy_nodes": busy_holders,
                        "message": "target GPU capacity is currently busy",
                    }

                scored.sort(key=lambda item: (-item[0], str(item[3]["node_id"])))
                for sc, brk, warm, spec, live_node in scored:
                    min_vram_mib = max(0, int(min_vram_gb)) * 1024
                    has_foreign_warm = any(
                        s.get("id") != service_id
                        and s.get("state") == "warm_idle"
                        and s.get("eviction_policy") != "observe_and_avoid"
                        for s in (live_node.get("services") or [])
                    )
                    cur_free = int(live_node.get("vram_free_mib") or 0)
                    evicted_services: list[str] = []
                    if has_foreign_warm or cur_free < min_vram_mib:
                        ev, sk = _evict_idle_services_on_node(spec, live_node, exclude_service=service_id)
                        if any("busy" in str(x.get("reason") or "") for x in sk):
                            busy_holders.append(
                                {
                                    "node_id": spec["node_id"],
                                    "holder": "peer_became_busy_during_evict",
                                    "ttl_remaining_sec": 60,
                                }
                            )
                            continue
                        evicted_services = ev
                        if evicted_services:
                            for step in range(4):
                                time.sleep(0.12 if step == 0 else 0.35)
                                nl = _active_leases_by_node(state_root=sr).get(spec["node_id"], [])
                                live_node = _probe_single_node(spec, nl)
                                free_after = int(live_node.get("vram_free_mib") or 0)
                                all_unloaded = all(
                                    s.get("state") == "unloaded"
                                    for s in (live_node.get("services") or [])
                                    if s.get("id") in evicted_services
                                )
                                if free_after >= min_vram_mib and all_unloaded:
                                    break

                    verified_free = int(live_node.get("vram_free_mib") or 0)
                    total_mib = int(live_node.get("vram_total_mib") or 0)
                    target_svc_vram = next(
                        (int(s.get("vram_used_mib") or 0) for s in (live_node.get("services") or []) if s.get("id") == service_id),
                        0,
                    )
                    if min_vram_mib > 0 and total_mib > 0 and (verified_free + target_svc_vram) < min_vram_mib:
                        skipped_notes.append(
                            {
                                "node_id": spec["node_id"],
                                "reason": "insufficient_vram_after_evict",
                                "vram_free_mib": verified_free,
                                "required_vram_mib": min_vram_mib,
                            }
                        )
                        continue

                    svc_entry = next((s for s in (live_node.get("services") or []) if s.get("id") == service_id), None) or {}
                    port = int(svc_entry.get("port") or 0)
                    eff_host = str(live_node.get("host") or spec["host"])
                    endpoint = str(svc_entry.get("endpoint") or (f"{_HTTP}{eff_host}:{port}" if port > 0 else f"{_HTTP}{eff_host}"))
                    gpu_name_str = live_node.get("gpu_name") if isinstance(live_node.get("gpu_name"), str) else None
                    try:
                        lease_rec = _commit_gpu_lease_record(
                            state_root=sr,
                            node_id=spec["node_id"],
                            owner_task=resolved_owner,
                            capability=capability,
                            service_id=service_id,
                            priority=priority,
                            ttl_seconds=ttl_seconds,
                            min_vram_gb=min_vram_gb,
                            gpu_name=gpu_name_str,
                            online_node_ids=online_node_ids,
                            probe_busy_nodes=probe_busy_nodes,
                            self_ticket_id=ticket_id if ticket_active else None,
                        )
                    except FleetError as exc:
                        if getattr(exc, "error_code", None) == "balance_zone_reserved":
                            parts = str(exc).split(":", 2)
                            bz_reason = parts[1] if len(parts) > 1 else "reserved"
                            waiting = [w for w in (parts[2] if len(parts) > 2 else "").split(",") if w]
                            balance_zone_blocked = (bz_reason, max(1, len(waiting)), waiting)
                            if on_busy != "wait":
                                return 2, {
                                    "schema": CAP_LEASE_SCHEMA,
                                    "ok": False,
                                    "status": "busy",
                                    "code": 409,
                                    "error_code": "balance_zone_reserved",
                                    "controller": ctrl,
                                    "capability": capability,
                                    "service_id": service_id,
                                    "reason": bz_reason,
                                    "reserved_lanes": max(1, len(waiting)),
                                    "waiting_services": waiting,
                                    "local_fallback_allowed": "local" in allowed_tiers,
                                    "allow_cloud_fallback": allow_cloud_fallback,
                                    "skipped": skipped_notes,
                                    "message": f"GPU lane reserved by OPL Fleet dynamic balance zone ({bz_reason})",
                                }
                            break
                        busy_holders.append({"node_id": spec["node_id"], "holder": str(exc), "ttl_remaining_sec": 60})
                        continue

                    if ticket_active:
                        _remove_demand_ticket(sr, ticket_id)
                        ticket_active = False
                    _build_fresh_gpu_status(state_root=sr, persist=True)
                    return 0, {
                        "schema": CAP_LEASE_SCHEMA,
                        "ok": True,
                        "status": "acquired",
                        "action": "acquire",
                        "controller": ctrl,
                        "capability": capability,
                        "service_id": service_id,
                        "tier": "lan",
                        "node_id": spec["node_id"],
                        "logical_node_id": spec["logical_node_id"],
                        "display_name": spec["display_name"],
                        "gpu_api": "cuda",
                        "gpu_name": gpu_name_str,
                        "host": eff_host,
                        "port": port,
                        "endpoint": endpoint,
                        "default_model_ref": default_model_ref,
                        "params_profile": params_profile,
                        "allow_cloud_fallback": allow_cloud_fallback,
                        "warm_hit": warm,
                        "evicted_services": evicted_services,
                        "score": sc,
                        "score_breakdown": brk,
                        "skipped": skipped_notes,
                        "lease": lease_rec,
                    }

            if allow_wake and wake_specs and not woke_attempted:
                woke_attempted = True
                if on_busy == "wait":
                    for wspec in wake_specs:
                        _send_nonblocking_wol(wspec)
                elif not busy_holders and balance_zone_blocked is None:
                    try:
                        power_wake(wake_specs[0]["node_id"], wait_seconds=45)
                        continue
                    except FleetError:
                        pass
                else:
                    for wspec in wake_specs:
                        _send_nonblocking_wol(wspec)

            if on_busy == "wait" and (busy_holders or balance_zone_blocked is not None or wake_specs) and time.monotonic() < deadline:
                if not ticket_active:
                    _upsert_demand_ticket(
                        sr,
                        ticket_id=ticket_id,
                        capability=capability,
                        service_id=service_id,
                        owner_task=resolved_owner,
                        priority=priority,
                        requested_node=requested_node,
                        ttl_seconds=min(max(1, min(60, int(wait_timeout_sec))) + 10, 90),
                    )
                    ticket_active = True
                time.sleep(min(0.6, 0.25 + attempt * 0.075))
                continue

            if ticket_active:
                _remove_demand_ticket(sr, ticket_id)
                ticket_active = False

            if on_busy == "failover" and priority >= 500 and busy_holders and all_busy_low_prio:
                _upsert_demand_ticket(
                    sr,
                    ticket_id=f"yield-hint:{service_id}",
                    capability=capability,
                    service_id=service_id,
                    owner_task=resolved_owner,
                    priority=priority,
                    requested_node=requested_node,
                    ttl_seconds=YIELD_HINT_TTL_SECS,
                )

            if on_busy == "failover" and pinned is None and "local" in allowed_tiers:
                def_port = {"comfy": 28189, "tts": 18940, "rp-llm": 8080, "immich-ml": 3003}.get(service_id, 0)
                local_ep = _try_probe_local_tier0_endpoint(def_port, service_id)
                if local_ep:
                    return 0, {
                        "schema": CAP_LEASE_SCHEMA,
                        "ok": True,
                        "status": "acquired",
                        "action": "acquire",
                        "controller": ctrl,
                        "capability": capability,
                        "service_id": service_id,
                        "tier": "local",
                        "node_id": ctrl,
                        "logical_node_id": ctrl,
                        "display_name": "Local Apple Silicon MPS",
                        "gpu_api": "metal",
                        "gpu_name": "Apple Silicon MPS",
                        "host": "127.0.0.1",
                        "port": def_port,
                        "endpoint": local_ep,
                        "default_model_ref": default_model_ref,
                        "params_profile": params_profile,
                        "allow_cloud_fallback": allow_cloud_fallback,
                        "warm_hit": False,
                        "evicted_services": [],
                        "fallback_tier": "local",
                        "lease": None,
                    }

            if busy_holders:
                primary = busy_holders[0]
                return 2, {
                    "schema": CAP_LEASE_SCHEMA,
                    "ok": False,
                    "status": "busy",
                    "code": 409,
                    "error_code": "gpu_busy",
                    "controller": ctrl,
                    "capability": capability,
                    "service_id": service_id,
                    "node_id": primary.get("node_id"),
                    "holder": primary.get("holder", "unknown"),
                    "holder_service": primary.get("holder_service"),
                    "ttl_remaining_sec": primary.get("ttl_remaining_sec", 60),
                    "local_fallback_allowed": "local" in allowed_tiers,
                    "allow_cloud_fallback": allow_cloud_fallback,
                    "busy_nodes": busy_holders,
                    "skipped": skipped_notes,
                    "message": "all eligible GPU nodes are currently busy",
                }

            return 2, {
                "schema": CAP_LEASE_SCHEMA,
                "ok": False,
                "status": "unavailable",
                "code": 503,
                "error_code": "gpu_unavailable",
                "controller": ctrl,
                "capability": capability,
                "service_id": service_id,
                "local_fallback_allowed": "local" in allowed_tiers,
                "allow_cloud_fallback": allow_cloud_fallback,
                "skipped": skipped_notes,
                "message": "no eligible online GPU node matched requirements",
            }
    finally:
        if ticket_active:
            _remove_demand_ticket(sr, ticket_id)


def gpu_acquire(
    *,
    workload: str,
    node_id: str = "auto",
    min_vram_gb: int | None = None,
    priority: int = 800,
    ttl_seconds: int = 300,
    owner_task: str | None = None,
    on_busy: str = "failover",
    wait_timeout_sec: int = 60,
    include_on_demand: bool = True,
    allow_wake: bool = False,
    state_root: Path | None = None,
) -> tuple[int, dict[str, Any]]:
    service_id = "rp-llm" if workload == "llm" else workload
    default_vram = {"comfy": 10, "tts": 6, "rp-llm": 18}.get(service_id, 4)
    return _acquire_core(
        capability=None,
        service_id=service_id,
        min_vram_gb=default_vram if min_vram_gb is None else int(min_vram_gb),
        allowed_tiers=["lan"],
        default_model_ref=None,
        params_profile=None,
        allow_cloud_fallback=False,
        requested_node=node_id,
        on_busy=on_busy,
        wait_timeout_sec=wait_timeout_sec,
        priority=priority,
        ttl_seconds=ttl_seconds,
        owner_task=owner_task,
        include_on_demand=include_on_demand,
        allow_wake=allow_wake,
        state_root=state_root,
    )


def cap_acquire(
    *,
    capability: str,
    node_id: str = "auto",
    on_busy: str = "failover",
    wait_timeout_sec: int = 60,
    priority: int = 800,
    ttl_seconds: int = 300,
    owner_task: str | None = None,
    include_on_demand: bool = True,
    allow_wake: bool = False,
    state_root: Path | None = None,
) -> tuple[int, dict[str, Any]]:
    caps = load_capabilities()
    cap_spec = caps.get(capability)
    if not isinstance(cap_spec, dict):
        raise FleetError(f"unknown capability: {capability}")
    return _acquire_core(
        capability=capability,
        service_id=str(cap_spec.get("service_id") or "comfy"),
        min_vram_gb=int(cap_spec.get("min_vram_gb") or 8),
        allowed_tiers=[str(x) for x in (cap_spec.get("allowed_tiers") or ["lan"])],
        default_model_ref=str(cap_spec["default_model_ref"]) if cap_spec.get("default_model_ref") else None,
        params_profile=str(cap_spec["params_profile"]) if cap_spec.get("params_profile") else None,
        allow_cloud_fallback=bool(cap_spec.get("allow_cloud_fallback", False)),
        requested_node=node_id,
        on_busy=on_busy,
        wait_timeout_sec=wait_timeout_sec,
        priority=priority,
        ttl_seconds=ttl_seconds,
        owner_task=owner_task,
        include_on_demand=include_on_demand,
        allow_wake=allow_wake,
        state_root=state_root,
    )


def gpu_renew(
    *,
    node_id: str,
    lease_id: str,
    generation: int,
    nonce: str,
    owner_task: str,
    ttl_seconds: int = 300,
    state_root: Path | None = None,
) -> dict[str, Any]:
    ctrl = controller_guard()
    target_node = normalize_node_id(node_id)
    eff_ttl = max(5, min(86_400, int(ttl_seconds)))
    observed = utc_now()
    sr, _ = _active_state_root(state_root)
    try:
        specs = discover_cuda_nodes()
    except FleetError:
        specs = []
    with lease_lock(state_root=sr, exclusive=True):
        store = read_lease_store(state_root=sr)
        store["schema"] = LEASE_SCHEMA_V3
        records = store.setdefault("lease_records", {})
        cand = records.get(str(lease_id))
        if not isinstance(cand, dict) or cand.get("node_id") != target_node:
            on_node = node_leases_from_store(store, node_id=target_node, active_only=False)
            cand = next((x for x in on_node if x.get("owner_task") == owner_task), on_node[0] if on_node else None)
        current = assert_lease_cas(
            cand,
            node_id=target_node,
            lease_id=lease_id,
            generation=int(generation),
            nonce=nonce,
            owner_task=owner_task,
            now=observed,
        )
        lease_prio = int(current.get("priority") if current.get("priority") is not None else 500)
        lease_wc = str(current.get("workload_class") or "foreground")
        _, lease_svc = infer_lease_capability_and_service(current)
        is_bg = lease_prio < 500 or lease_wc == "background"
        tickets = _load_active_demand_tickets_locked(sr, observed)
        active_recs = node_leases_from_store(store, now=observed, active_only=True)
        demand_doc, directives = _compute_demand_and_directives(
            sr,
            specs=specs,
            active_records=active_recs,
            tickets=tickets,
            now=observed,
        )
        if tickets or _gpu_demand_path(sr).is_file():
            try:
                atomic_json(_gpu_demand_path(sr), demand_doc, mode=0o600, ensure_ascii=False)
            except OSError:
                pass
        svc_dir = directives.get(lease_svc) if lease_svc else None
        this_node_yield = bool(svc_dir and target_node in (svc_dir.get("yield_nodes") or []))
        legacy_bg_yield = is_bg and _has_higher_priority_demand_for_renew(tickets, lease_svc, lease_prio)
        yield_req = legacy_bg_yield or this_node_yield
        if yield_req:
            eff_ttl = min(eff_ttl, RENEW_YIELD_CAP_SECS)
        store["generation"] += 1
        renewed = validate_lease(
            {
                **current,
                "generation": store["generation"],
                "nonce": secrets.token_hex(16),
                "expires_at": (observed.astimezone(dt.timezone.utc) + dt.timedelta(seconds=eff_ttl)).isoformat(),
            }
        )
        records[str(renewed["lease_id"])] = renewed
        store["leases"] = project_primary_leases(records)
        audit_lease(
            store,
            event="renew",
            lease=renewed,
            now=observed,
            reason="gpu-owner-renewed-yield-capped" if yield_req else "gpu-owner-renewed",
        )
        write_lease_store(store, state_root=sr)
    out: dict[str, Any] = {
        "schema": CAP_LEASE_SCHEMA,
        "ok": True,
        "action": "renew",
        "controller": ctrl,
        "yield_requested": yield_req,
        "this_node_yield_recommended": this_node_yield,
        "target_max_cards": svc_dir["target_max_cards"] if svc_dir else None,
        "yield_nodes": list(svc_dir["yield_nodes"]) if svc_dir else [],
        "yield_mode": svc_dir["yield_mode"] if svc_dir else None,
        "lease": renewed,
    }
    if yield_req:
        out["yield_reason"] = (
            "balance_zone_higher_priority_demand"
            if legacy_bg_yield
            else str((svc_dir or {}).get("yield_reason") or "balance_zone_higher_priority_demand")
        )
        out["capped_ttl_seconds"] = eff_ttl
    return out


def gpu_release(
    *,
    node_id: str,
    lease_id: str,
    generation: int,
    nonce: str,
    owner_task: str,
    unload_self: bool = False,
    state_root: Path | None = None,
) -> dict[str, Any]:
    ctrl = controller_guard()
    target_node = normalize_node_id(node_id)
    observed = utc_now()
    sr, _ = _active_state_root(state_root)
    with lease_lock(state_root=sr, exclusive=True):
        store = read_lease_store(state_root=sr)
        store["schema"] = LEASE_SCHEMA_V3
        records = store.setdefault("lease_records", {})
        cand = records.get(str(lease_id))
        if not isinstance(cand, dict) or cand.get("node_id") != target_node:
            on_node = node_leases_from_store(store, node_id=target_node, active_only=False)
            cand = next((x for x in on_node if x.get("owner_task") == owner_task), on_node[0] if on_node else None)
        current = assert_lease_cas(
            cand,
            node_id=target_node,
            lease_id=lease_id,
            generation=int(generation),
            nonce=nonce,
            owner_task=owner_task,
            now=observed,
        )
        del records[str(current["lease_id"])]
        _, rel_svc = infer_lease_capability_and_service(current)
        other_same_active = any(
            r.get("node_id") == target_node
            and not lease_is_expired(r, now=observed)
            and infer_lease_capability_and_service(r)[1] == rel_svc
            for r in records.values()
        )
        store["leases"] = project_primary_leases(records)
        store["generation"] += 1
        audit_lease(store, event="release", lease=current, now=observed, reason="gpu-owner-released")
        write_lease_store(store, state_root=sr)
        tickets = _load_active_demand_tickets_locked(sr, observed)
        if tickets or _gpu_demand_path(sr).is_file():
            _sync_demand_doc_already_locked(
                sr,
                node_leases_from_store(store, now=observed, active_only=True),
                tickets,
                observed,
            )

    unloaded_self = False
    if unload_self and rel_svc and not other_same_active:
        spec = next((s for s in discover_cuda_nodes() if s["node_id"] == target_node), None)
        if spec:
            svc_spec = next((s for s in (spec.get("services") or []) if s.get("id") == rel_svc), None)
            if isinstance(svc_spec, dict):
                unloaded_self, _ = _invoke_unload_hook(spec, svc_spec)
        _build_fresh_gpu_status(state_root=sr, persist=True)

    return {
        "schema": CAP_LEASE_SCHEMA,
        "ok": True,
        "action": "release",
        "controller": ctrl,
        "sticky_warm": not unload_self,
        "unloaded_self": unloaded_self,
        "released": public_lease(current, now=observed),
    }


cap_renew = gpu_renew
cap_release = gpu_release


def cap_status(*, capability: str | None = None, fresh: bool = False, state_root: Path | None = None) -> dict[str, Any]:
    ctrl = controller_guard()
    caps = load_capabilities()
    gpu_doc = gpu_status(fresh=fresh, state_root=state_root)
    live_nodes = list(gpu_doc.get("nodes") or [])
    entries: list[dict[str, Any]] = []
    for cid, cspec in sorted(caps.items()):
        if capability and cid != capability:
            continue
        sid = str(cspec.get("service_id") or "comfy")
        cands: list[dict[str, Any]] = []
        for n in live_nodes:
            pstate = str(n.get("power_state") or "offline")
            binfo = _node_busy_reason(n)
            sc, brk, warm = score_gpu_node_for_service(n, sid)
            ep = next((s.get("endpoint") for s in (n.get("services") or []) if s.get("id") == sid), None)
            cands.append(
                {
                    "node_id": n.get("node_id"),
                    "logical_node_id": n.get("logical_node_id"),
                    "power_state": pstate,
                    "busy": binfo is not None,
                    "holder": binfo[0] if binfo else None,
                    "warm_hit": warm,
                    "score": sc,
                    "score_breakdown": brk,
                    "endpoint": ep,
                }
            )
        cands.sort(key=lambda c: (c["power_state"] != "online", bool(c["busy"]), -int(c["score"])))
        entries.append({"capability": cid, "spec": cspec, "candidates": cands})
    if capability and not entries:
        raise FleetError(f"unknown capability: {capability}")
    return {
        "schema": CAP_STATUS_SCHEMA,
        "controller": ctrl,
        "observed_at": gpu_doc.get("observed_at"),
        "snapshot_source": gpu_doc.get("snapshot_source", "cache"),
        "waiting_demand": gpu_doc.get("waiting_demand") or [],
        "balance_zone": gpu_doc.get("balance_zone") or {"active": False, "reserved_lanes": 0, "waiting_services": []},
        "capabilities": entries,
    }


def cap_resolve(
    *,
    capability: str,
    node_id: str = "auto",
    fresh: bool = False,
    state_root: Path | None = None,
) -> tuple[int, dict[str, Any]]:
    controller_guard()
    caps = load_capabilities()
    cspec = caps.get(capability)
    if not isinstance(cspec, dict):
        raise FleetError(f"unknown capability: {capability}")
    sid = str(cspec.get("service_id") or "comfy")
    pinned = None if (not node_id or node_id.strip().lower() == "auto") else normalize_node_id(node_id)
    gpu_doc = gpu_status(fresh=fresh, state_root=state_root)
    best: tuple[int, dict[str, Any]] | None = None
    for n in gpu_doc.get("nodes") or []:
        if pinned and n.get("node_id") != pinned and n.get("logical_node_id") != pinned:
            continue
        if n.get("power_state") != "online" or _node_busy_reason(n) is not None:
            continue
        sc, brk, warm = score_gpu_node_for_service(n, sid)
        ep = next((s.get("endpoint") for s in (n.get("services") or []) if s.get("id") == sid), None)
        cand = {
            "schema": CAP_STATUS_SCHEMA,
            "ok": True,
            "action": "resolve",
            "capability": capability,
            "service_id": sid,
            "node_id": n.get("node_id"),
            "logical_node_id": n.get("logical_node_id"),
            "endpoint": ep,
            "warm_hit": warm,
            "score": sc,
            "score_breakdown": brk,
            "default_model_ref": cspec.get("default_model_ref"),
        }
        if best is None or sc > best[0]:
            best = (sc, cand)
    if best is not None:
        return 0, best[1]
    return 2, {
        "schema": CAP_STATUS_SCHEMA,
        "ok": False,
        "action": "resolve",
        "status": "unavailable",
        "capability": capability,
        "service_id": sid,
    }


def fleet_gpu_command(args: argparse.Namespace) -> int:
    act = getattr(args, "gpu_action", "status")
    sr, _ = _active_state_root()
    if act in ("status", "probe"):
        doc = gpu_status(
            node_id=getattr(args, "node_id", None) or getattr(args, "node", None),
            fresh=bool(getattr(args, "fresh", False) or act == "probe"),
            probe_only=(act == "probe"),
            state_root=sr,
        )
        print(json.dumps(doc, ensure_ascii=False, indent=2, sort_keys=True))
        return 0
    if act == "demand":
        doc = gpu_demand(
            service_id=getattr(args, "service", None) or getattr(args, "service_id", None),
            state_root=sr,
        )
        print(json.dumps(doc, ensure_ascii=False, indent=2, sort_keys=True))
        return 0
    if act == "evict":
        doc = gpu_evict(
            node_id=args.node,
            exclude_service=getattr(args, "exclude", None),
            force_idle_only=bool(getattr(args, "force_idle_only", True)),
            state_root=sr,
        )
        print(json.dumps(doc, ensure_ascii=False, indent=2, sort_keys=True))
        return 0
    if act == "acquire":
        code, doc = gpu_acquire(
            workload=args.workload,
            node_id=getattr(args, "node", "auto") or "auto",
            min_vram_gb=getattr(args, "min_vram_gb", None),
            priority=int(getattr(args, "priority", 800)),
            ttl_seconds=int(getattr(args, "ttl", 300)),
            owner_task=getattr(args, "owner_task", None),
            on_busy=str(getattr(args, "on_busy", "failover") or "failover"),
            wait_timeout_sec=int(getattr(args, "wait_timeout", 60)),
            include_on_demand=bool(getattr(args, "include_on_demand", True)),
            allow_wake=bool(getattr(args, "allow_wake", False)),
            state_root=sr,
        )
        print(json.dumps(doc, ensure_ascii=False, indent=2, sort_keys=True))
        return code
    if act == "renew":
        doc = gpu_renew(
            node_id=args.node,
            lease_id=args.lease_id,
            generation=int(args.generation),
            nonce=args.nonce,
            owner_task=args.owner_task,
            ttl_seconds=int(getattr(args, "ttl_seconds", 300)),
            state_root=sr,
        )
        print(json.dumps(doc, ensure_ascii=False, indent=2, sort_keys=True))
        return 0
    if act == "release":
        doc = gpu_release(
            node_id=args.node,
            lease_id=args.lease_id,
            generation=int(args.generation),
            nonce=args.nonce,
            owner_task=args.owner_task,
            unload_self=bool(getattr(args, "unload_self", False)),
            state_root=sr,
        )
        print(json.dumps(doc, ensure_ascii=False, indent=2, sort_keys=True))
        return 0
    raise FleetError(f"unsupported gpu action: {act}")


def fleet_cap_command(args: argparse.Namespace) -> int:
    act = getattr(args, "cap_action", "status")
    sr, _ = _active_state_root()
    if act == "status":
        doc = cap_status(
            capability=getattr(args, "capability", None),
            fresh=bool(getattr(args, "fresh", False)),
            state_root=sr,
        )
        print(json.dumps(doc, ensure_ascii=False, indent=2, sort_keys=True))
        return 0
    if act == "resolve":
        code, doc = cap_resolve(
            capability=args.capability,
            node_id=getattr(args, "node", "auto") or "auto",
            fresh=bool(getattr(args, "fresh", False)),
            state_root=sr,
        )
        print(json.dumps(doc, ensure_ascii=False, indent=2, sort_keys=True))
        return code
    if act == "acquire":
        code, doc = cap_acquire(
            capability=args.capability,
            node_id=getattr(args, "node", "auto") or "auto",
            on_busy=str(getattr(args, "on_busy", "failover") or "failover"),
            wait_timeout_sec=int(getattr(args, "wait_timeout", 60)),
            priority=int(getattr(args, "priority", 800)),
            ttl_seconds=int(getattr(args, "ttl", 300)),
            owner_task=getattr(args, "owner_task", None),
            include_on_demand=bool(getattr(args, "include_on_demand", True)),
            allow_wake=bool(getattr(args, "allow_wake", False)),
            state_root=sr,
        )
        print(json.dumps(doc, ensure_ascii=False, indent=2, sort_keys=True))
        return code
    if act == "renew":
        doc = cap_renew(
            node_id=args.node,
            lease_id=args.lease_id,
            generation=int(args.generation),
            nonce=args.nonce,
            owner_task=args.owner_task,
            ttl_seconds=int(getattr(args, "ttl_seconds", 300)),
            state_root=sr,
        )
        print(json.dumps(doc, ensure_ascii=False, indent=2, sort_keys=True))
        return 0
    if act == "release":
        doc = cap_release(
            node_id=args.node,
            lease_id=args.lease_id,
            generation=int(args.generation),
            nonce=args.nonce,
            owner_task=args.owner_task,
            unload_self=bool(getattr(args, "unload_self", False)),
            state_root=sr,
        )
        print(json.dumps(doc, ensure_ascii=False, indent=2, sort_keys=True))
        return 0
    raise FleetError(f"unsupported cap action: {act}")
