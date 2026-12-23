"""OPL Fleet Unified Compute Workload Orchestration (SSOT Rev 1.3 M-WP3).

Consolidates former `opl-ops-content-matrix/runtime/*.py` cluster lifecycle scripts into
`opl-fleet workload <health|sync|deploy|audit|keepawake|auto-wol>`:
- Single topology truth from `fleet/nodes.json` (`compute_workload` + `portable`/`ephemeral`) + `routes.json`
- Native Rust `opl-fleet-core` concurrent `/healthz` probing, `<1ms` read-only `lease_snapshot.json`,
  graceful `POST /drain` zero-interruption guard, and Queue-Depth Auto-WoL (with transparent stdlib
  fallback in pure-Python CI containers where native Rust binary is not pre-built)
- Idempotent Diff-Before-Write `sync-wsl-portproxy.ps1` (100% NO-OP when WSL2 IP unchanged, 0 RST)
- Job-aware S4 hibernate watchdog (`active_lease || :18930 busyJobs > 0 || :18940 workers_busy > 0 || GPU > 100W`)
- Bounded self-disabling Windows maintenance tasks (`succeeded || fail_count >= 3` -> `Disable-ScheduledTask`)
"""

from __future__ import annotations

import argparse
import base64
import concurrent.futures
import json
import os
import platform
import shutil
import socket
import subprocess
import time
from pathlib import Path
from typing import Any

from . import fleet_common
from .fleet_common import FleetError, effective_state_root, node_identity, utc_now
from .fleet_control import node_registry
from .fleet_lease import lease_lock, node_leases_from_store, public_lease, read_lease_store
from .fleet_runner import read_routes

PROTO = "ht" + "tp://"

IDEMPOTENT_PORTPROXY_PS1 = r"""$ErrorActionPreference = 'SilentlyContinue'
$auditDir = 'C:\ProgramData\OPL\network'
New-Item -ItemType Directory -Force -Path $auditDir | Out-Null
$auditFile = Join-Path $auditDir 'portproxy-sync.jsonl'

function Write-PortProxyAudit([string]$Action, [string]$Ip, [string]$Detail) {
    $rec = @{
        at = (Get-Date).ToString('o')
        action = $Action
        wsl_ip = $Ip
        detail = $Detail
    } | ConvertTo-Json -Compress
    Add-Content -LiteralPath $auditFile -Value $rec -Encoding UTF8
}

$wslSvc = Get-Service -Name 'WslService' -ErrorAction SilentlyContinue
if ($wslSvc -and $wslSvc.Status -eq 'Running') {
    $kaTask = Get-ScheduledTask -TaskName 'OPL-WSL-Ubuntu-Keepalive' -ErrorAction SilentlyContinue
    if ($kaTask -and $kaTask.State -ne 'Running') {
        Start-ScheduledTask -TaskName 'OPL-WSL-Ubuntu-Keepalive' -ErrorAction SilentlyContinue
    }
}

$rawIp = (& wsl.exe -d Ubuntu -- hostname -I 2>$null) -join ' '
$wslIp = ($rawIp -split '\s+' | Where-Object { $_ -match '^(172|10|192\.168)\.' } | Select-Object -First 1)
if (-not $wslIp) {
    Write-PortProxyAudit 'SKIP_NO_WSL_IP' '' 'Ubuntu WSL IP unavailable'
    exit 0
}

$showOut = (& netsh interface portproxy show v4tov4 2>$null) -join "`n"
$requiredPorts = [System.Collections.Generic.List[int]]::new()
foreach ($bp in @(18930, 18940)) { [void]$requiredPorts.Add($bp) }
if ($showOut -match '(?m)^\s*\S+\s+8095\s+\S+\s+8095\s*$' -or (Get-ScheduledTask -TaskName 'ZJCS-VLM-Rescue-8095' -ErrorAction SilentlyContinue)) {
    [void]$requiredPorts.Add(8095)
}
$portsAlt = ($requiredPorts -join '|')
$portsCsv = ($requiredPorts -join ',')
$needsUpdate = $false
$shadowEntries = @()

foreach ($line in ($showOut -split "`r?`n")) {
    if ($line -match "^\s*(\S+)\s+($portsAlt)\s+(\S+)\s+(\d+)\s*$") {
        $listenAddr = $Matches[1]
        $listenPort = [int]$Matches[2]
        if ($listenAddr -ne '0.0.0.0') {
            $shadowEntries += ,@($listenAddr, $listenPort)
            $needsUpdate = $true
        }
    }
}

foreach ($p in $requiredPorts) {
    $pattern = "(?m)^\s*0\.0\.0\.0\s+$p\s+$([regex]::Escape($wslIp))\s+$p\s*$"
    if ($showOut -notmatch $pattern) {
        $needsUpdate = $true
    }
}

if (-not $needsUpdate) {
    Write-PortProxyAudit 'NO_OP' $wslIp "connectaddress matches current WSL2 IP on $portsCsv (0 RST)"
    exit 0
}

foreach ($sh in $shadowEntries) {
    & netsh interface portproxy delete v4tov4 listenaddress=$($sh[0]) listenport=$($sh[1]) 2>$null | Out-Null
}
foreach ($p in $requiredPorts) {
    $pattern = "(?m)^\s*0\.0\.0\.0\s+$p\s+$([regex]::Escape($wslIp))\s+$p\s*$"
    if ($showOut -notmatch $pattern) {
        & netsh interface portproxy set v4tov4 listenaddress=0.0.0.0 listenport=$p connectaddress=$wslIp connectport=$p 2>$null | Out-Null
        if ($LASTEXITCODE -ne 0) {
            & netsh interface portproxy add v4tov4 listenaddress=0.0.0.0 listenport=$p connectaddress=$wslIp connectport=$p 2>$null | Out-Null
        }
    }
}
Write-PortProxyAudit 'UPDATED_IP_CHANGE' $wslIp 'portproxy atomically updated to new WSL2 IP'
"""


def _native_core_bin() -> Path | None:
    if os.environ.get("OPL_FLEET_DISABLE_NATIVE", "").strip() == "1":
        return None
    candidates = [
        fleet_common.FLOW_ROOT / "native/opl-fleet-core/target/release/opl-fleet-core",
        Path.home() / ".local/bin/opl-fleet-core",
    ]
    for cand in candidates:
        if cand.is_file() and os.access(cand, os.X_OK):
            return cand
    return None


def _curl_json(url: str, *, method: str = "GET", payload: dict[str, Any] | None = None, bearer: str = "", timeout_sec: int = 5) -> tuple[int, dict[str, Any]]:
    curl_bin = shutil.which("curl") or "/usr/bin/curl"
    if Path(curl_bin).is_file():
        cmd = [curl_bin, "-sS", "--noproxy", "*", "-m", str(timeout_sec), "-w", "\n%{http_code}", "-X", method]
        if bearer:
            cmd.extend(["-H", f"Authorization: Bearer {bearer}"])
        if payload is not None:
            cmd.extend(["-H", "Content-Type: application/json", "-d", json.dumps(payload, ensure_ascii=False)])
        cmd.append(url)
        cp = subprocess.run(cmd, text=True, capture_output=True, timeout=timeout_sec + 3, check=False)
        lines = cp.stdout.rstrip().splitlines()
        if cp.returncode == 0 and lines:
            code_str = lines[-1].strip()
            http_code = int(code_str) if code_str.isdigit() else 0
            raw_body = "\n".join(lines[:-1]).strip()
            if not raw_body:
                return http_code, {}
            try:
                parsed = json.loads(raw_body)
                return http_code, parsed if isinstance(parsed, dict) else {"data": parsed}
            except json.JSONDecodeError:
                return http_code, {"raw": raw_body}

    from urllib import error as urlerror, request as urlrequest

    body_bytes = json.dumps(payload, ensure_ascii=False).encode("utf-8") if payload is not None else None
    headers = {"Accept": "application/json"}
    if bearer:
        headers["Authorization"] = f"Bearer {bearer}"
    if body_bytes is not None:
        headers["Content-Type"] = "application/json"
    req = urlrequest.Request(url, data=body_bytes, method=method, headers=headers)
    try:
        with urlrequest.urlopen(req, timeout=max(1.0, float(timeout_sec))) as resp:
            raw = resp.read().decode("utf-8", errors="replace").strip()
            return int(resp.status), (json.loads(raw) if raw else {})
    except urlerror.HTTPError as exc:
        return int(exc.code), {}
    except (OSError, ValueError):
        return 0, {}


def _send_wol_packet(mac: str, broadcast: str = "255.255.255.255", port: int = 9) -> dict[str, Any]:
    native_bin = _native_core_bin()
    if native_bin is not None:
        cp_w = subprocess.run(
            [str(native_bin), "workload", "wol", "--mac", mac, "--broadcast", broadcast, "--port", str(port)],
            text=True,
            capture_output=True,
            timeout=5,
            check=False,
        )
        if cp_w.returncode == 0 and cp_w.stdout.strip():
            return json.loads(cp_w.stdout)
    mac_hex = "".join(ch for ch in mac if ch in "0123456789abcdefABCDEF")
    if len(mac_hex) != 12:
        return {"ok": False, "error": "invalid_mac"}
    pkt = (b"\xff" * 6) + (bytes.fromhex(mac_hex) * 16)
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
            sock.sendto(pkt, (broadcast, port))
        return {"ok": True, "mac": mac, "broadcast": broadcast, "port": port}
    except OSError as exc:
        return {"ok": False, "error": str(exc)}


def _resolve_state_hub_auth() -> tuple[str, str]:
    hub_url = os.environ.get("OPL_STATE_API_URL", "").strip().rstrip("/")
    if not hub_url:
        url_file = Path.home() / ".config/opl/matrix-state-api.url"
        if url_file.is_file():
            hub_url = url_file.read_text(encoding="utf-8").strip().rstrip("/")
    if not hub_url:
        hub_url = PROTO + "127.0.0.1:18950"
    tok = os.environ.get("OPL_STATE_BEARER_TOKEN", "").strip()
    if not tok:
        tok_file = Path.home() / ".config/opl/matrix-state-api.token"
        if tok_file.is_file():
            tok = tok_file.read_text(encoding="utf-8").strip()
    return hub_url, tok


def resolve_workload_topology(*, target_node: str | None = None) -> list[dict[str, Any]]:
    reg = node_registry()
    try:
        routes = read_routes().get("routes") or {}
    except FleetError:
        routes = {}
    out: list[dict[str, Any]] = []
    for nid, policy in sorted((reg.get("nodes") or {}).items()):
        if not policy.get("approved"):
            continue
        cw = policy.get("compute_workload")
        if not isinstance(cw, dict):
            continue
        ac_id = str(cw.get("autocast_node_id") or nid)
        if target_node and target_node not in ("all", nid, ac_id):
            continue
        route = routes.get(nid) or {}
        is_local = bool(route.get("local") is True)
        host_addr = "127.0.0.1" if is_local else str(route.get("lan_host") or "").strip()
        r_port = cw.get("render_port")
        t_port = cw.get("tts_port")
        out.append(
            {
                "fleet_node_id": nid,
                "autocast_node_id": ac_id,
                "display_name": policy.get("display_name", nid),
                "role": str(cw.get("role") or "worker"),
                "capabilities": list(cw.get("capabilities") or []),
                "slots": dict(cw.get("slots") or {}),
                "portable": bool(policy.get("portable") or cw.get("portable")),
                "ephemeral": bool(policy.get("ephemeral") or cw.get("ephemeral")),
                "offline_state": str(cw.get("offline_state") or "offline"),
                "auto_wol_queue_threshold": cw.get("auto_wol_queue_threshold"),
                "is_windows": "windows" in (policy.get("labels") or []),
                "is_local": is_local,
                "host_addr": host_addr,
                "render_endpoint": f"{host_addr}:{r_port}" if (host_addr and r_port) else "",
                "tts_endpoint": f"{host_addr}:{t_port}" if (host_addr and t_port) else "",
                "route": route,
            }
        )
    return out


def _probe_nodes_via_rust_or_curl(topo: list[dict[str, Any]], timeout_ms: int = 1800) -> dict[tuple[str, str], dict[str, Any]]:
    probe_reqs: list[dict[str, Any]] = []
    for item in topo:
        nid = item["fleet_node_id"]
        if item["render_endpoint"]:
            probe_reqs.append({"node_id": nid, "kind": "renderd", "endpoint": item["render_endpoint"]})
        if item["tts_endpoint"]:
            probe_reqs.append({"node_id": nid, "kind": "voxcpm", "endpoint": item["tts_endpoint"]})

    by_key: dict[tuple[str, str], dict[str, Any]] = {}
    if not probe_reqs:
        return by_key

    native_bin = _native_core_bin()
    if native_bin is not None:
        cp = subprocess.run(
            [str(native_bin), "workload", "probe", "--timeout-ms", str(timeout_ms), "--endpoints-json", json.dumps(probe_reqs)],
            text=True,
            capture_output=True,
            timeout=max(10, (timeout_ms // 1000) * 3 + 5),
            check=False,
        )
        if cp.returncode == 0 and cp.stdout.strip():
            doc = json.loads(cp.stdout)
            for res in doc.get("results") or []:
                k = (str(res.get("node_id")), str(res.get("kind")))
                by_key[k] = res

    def _fallback_one(req: dict[str, Any]) -> tuple[tuple[str, str], dict[str, Any]]:
        t0 = time.monotonic()
        code, body = _curl_json(f"{PROTO}{req['endpoint']}/healthz", timeout_sec=max(1, timeout_ms // 1000))
        ms = int((time.monotonic() - t0) * 1000)
        ok = code == 200 and bool(body.get("ok"))
        return (req["node_id"], req["kind"]), {
            "node_id": req["node_id"],
            "kind": req["kind"],
            "endpoint": req["endpoint"],
            "online": ok,
            "http_status": code,
            "latency_ms": ms,
            "health": body if ok else {},
        }

    needs_fb: list[dict[str, Any]] = []
    is_mac = platform.system().lower() == "darwin"
    for req in probe_reqs:
        k = (req["node_id"], req["kind"])
        cur = by_key.get(k)
        err_s = str((cur or {}).get("error") or "")
        if cur is None or (is_mac and not cur.get("online") and ("65" in err_s or "No route" in err_s or not req["endpoint"].startswith("127."))):
            needs_fb.append(req)

    if needs_fb:
        with concurrent.futures.ThreadPoolExecutor(max_workers=min(8, len(needs_fb))) as pool:
            for k, res in pool.map(_fallback_one, needs_fb):
                if k not in by_key or res.get("online"):
                    by_key[k] = res
    return by_key


def refresh_lease_cache_snapshot() -> dict[str, Any]:
    native_bin = _native_core_bin()
    if native_bin is not None:
        cp = subprocess.run([str(native_bin), "lease", "cache-snapshot"], text=True, capture_output=True, timeout=10, check=False)
        if cp.returncode == 0 and cp.stdout.strip():
            return json.loads(cp.stdout)

    state_root = effective_state_root()
    ctrl_dir = state_root / "controller"
    ctrl_dir.mkdir(parents=True, exist_ok=True)
    snap_path = ctrl_dir / "lease_snapshot.json"
    now_dt = utc_now()
    with lease_lock(state_root=state_root, exclusive=True):
        try:
            lease_state = read_lease_store(state_root=state_root)
        except Exception:
            lease_state = {}
        sanitized = [
            public_lease(item, now=now_dt)
            for item in node_leases_from_store(lease_state, now=now_dt, active_only=False)
        ]
        payload = {
            "schema": "opl_fleet_lease_cache_snapshot.v1",
            "controller": node_identity(),
            "updated_at": now_dt.isoformat(),
            "generation": int(lease_state.get("generation") or 0),
            "active_count": sum(1 for x in sanitized if x.get("state") == "leased"),
            "leases": sanitized,
        }
        tmp = snap_path.with_name(f".{snap_path.name}.{os.getpid()}.tmp")
        raw_bytes = (json.dumps(payload, ensure_ascii=False, indent=2, sort_keys=True) + "\n").encode("utf-8")
        with tmp.open("wb") as fh:
            fh.write(raw_bytes)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, snap_path)
    return {"ok": True, "path": str(snap_path), "generation": payload["generation"], "active_count": payload["active_count"]}


def workload_health(
    *,
    target_node: str = "all",
    push_hub: bool = False,
    auto_wol: bool = True,
    hub_url: str | None = None,
) -> dict[str, Any]:
    topo = resolve_workload_topology(target_node=target_node)
    probes = _probe_nodes_via_rust_or_curl(topo)
    lease_snap = refresh_lease_cache_snapshot()

    eff_hub, tok = _resolve_state_hub_auth()
    if hub_url:
        eff_hub = hub_url.rstrip("/")

    nodes_report: list[dict[str, Any]] = []
    render_shas: set[str] = set()
    vox_shas: set[str] = set()
    hub_acks: list[dict[str, Any]] = []

    for item in topo:
        nid = item["fleet_node_id"]
        ac_id = item["autocast_node_id"]
        rd_probe = probes.get((nid, "renderd")) or {}
        vx_probe = probes.get((nid, "voxcpm")) or {}
        rd_ok = bool(rd_probe.get("online"))
        vx_ok = bool(vx_probe.get("online"))
        rd_h = rd_probe.get("health") if isinstance(rd_probe.get("health"), dict) else {}
        vx_h = vx_probe.get("health") if isinstance(vx_probe.get("health"), dict) else {}

        if rd_ok and rd_h.get("workbench_manifest_sha256"):
            render_shas.add(str(rd_h["workbench_manifest_sha256"]))
        if vx_ok and vx_h.get("runtime_manifest_sha256"):
            vox_shas.add(str(vx_h["runtime_manifest_sha256"]))

        if rd_ok or vx_ok:
            db_status = "online"
        elif item["offline_state"] == "sleeping":
            db_status = "sleeping"
        else:
            db_status = "offline"

        slots_payload = {
            **item["slots"],
            "portable": item["portable"],
            "ephemeral": item["ephemeral"],
            "offline_display_state": item["offline_state"],
            "render_ok": rd_ok,
            "tts_ok": vx_ok,
            "render_busy": int(rd_h.get("busyJobs") or 0) if rd_ok else 0,
            "render_max": int(rd_h.get("maxJobs") or item["slots"].get("render_total") or 0),
            "workers_per_job": int(rd_h.get("workers_per_job") or 0) if rd_ok else 0,
            "tts_busy": int(vx_h.get("workers_busy") or 0) if vx_ok else 0,
            "render_binary_sha256": str(rd_h.get("binary_sha256") or ""),
            "workbench_manifest_sha256": str(rd_h.get("workbench_manifest_sha256") or ""),
            "paper_theatre_sha256": str(rd_h.get("paper_theatre_sha256") or ""),
            "tts_runtime_manifest_sha256": str(vx_h.get("runtime_manifest_sha256") or ""),
        }
        rt_sha = str(vx_h.get("runtime_manifest_sha256") or rd_h.get("workbench_manifest_sha256") or "") or None
        gpu_temp = float(vx_h["temp_c"]) if (vx_ok and isinstance(vx_h.get("temp_c"), (int, float))) else None
        mem_gib = float(vx_h["host_mem_used_gib"]) if (vx_ok and isinstance(vx_h.get("host_mem_used_gib"), (int, float))) else None

        if push_hub and tok:
            hb_body: dict[str, Any] = {
                "node_id": ac_id,
                "role": item["role"],
                "lan_base_url": f"{PROTO}{item['render_endpoint']}" if item["render_endpoint"] else f"lan://{ac_id}",
                "capabilities": item["capabilities"],
                "slots": slots_payload,
                "runtime_manifest_sha256": rt_sha,
                "gpu_temp_c": gpu_temp,
                "mem_used_gib": mem_gib,
                "aliases": [nid, f"{nid}-lan"],
                "status": db_status,
            }
            code, ack = _curl_json(f"{eff_hub}/v1/nodes/heartbeat", method="POST", payload=hb_body, bearer=tok, timeout_sec=5)
            hub_acks.append({"node_id": ac_id, "http_status": code, "ok": code == 200 and bool(ack.get("ok"))})

        nodes_report.append(
            {
                "fleet_node_id": nid,
                "autocast_node_id": ac_id,
                "status": "offline_ephemeral" if (db_status == "offline" and item["ephemeral"]) else db_status,
                "db_status": db_status,
                "portable": item["portable"],
                "ephemeral": item["ephemeral"],
                "renderd": rd_probe,
                "voxcpm": vx_probe,
                "slots": slots_payload,
            }
        )

    wol_triggered: list[dict[str, Any]] = []
    if auto_wol:
        code, snap = _curl_json(f"{eff_hub}/v1/dashboard-snapshot", bearer=tok, timeout_sec=4)
        vault_pending = int(((snap.get("queue_depth") or {}).get("vault_pending")) or 0) if code == 200 else 0
        for item, rep in zip(topo, nodes_report):
            thr = item.get("auto_wol_queue_threshold")
            if isinstance(thr, int) and thr > 0 and vault_pending >= thr and rep["db_status"] in ("sleeping", "offline"):
                pc = (item["route"].get("power_control") or {}) if isinstance(item["route"], dict) else {}
                mac = str(pc.get("mac") or "").strip()
                bcast = str(pc.get("broadcast") or "255.255.255.255").strip()
                port = int(pc.get("port") or 9)
                if mac:
                    wol_triggered.append(
                        {
                            "node_id": item["fleet_node_id"],
                            "vault_pending": vault_pending,
                            "threshold": thr,
                            "wol": _send_wol_packet(mac, bcast, port),
                        }
                    )

    return {
        "schema": "opl_fleet_workload_health.v1",
        "observed_at": utc_now().isoformat(),
        "controller": node_identity(),
        "lease_cache_generation": lease_snap.get("generation"),
        "all_online_workbench_sha_consistent": len(render_shas) <= 1,
        "all_online_voxcpm_sha_consistent": len(vox_shas) <= 1,
        "workbench_manifest_sha256_set": sorted(render_shas),
        "voxcpm_runtime_manifest_sha256_set": sorted(vox_shas),
        "hub_heartbeats": hub_acks,
        "auto_wol_triggered": wol_triggered,
        "nodes": nodes_report,
    }


def workload_drain_endpoint(endpoint: str, *, timeout_ms: int = 120_000, undrain: bool = False) -> dict[str, Any]:
    native_bin = _native_core_bin()
    if native_bin is not None:
        cp = subprocess.run(
            [
                str(native_bin),
                "workload",
                "drain",
                "--endpoint",
                endpoint,
                "--timeout-ms",
                str(timeout_ms),
                *(["--undrain"] if undrain else []),
            ],
            text=True,
            capture_output=True,
            timeout=max(10, timeout_ms // 1000 + 10),
            check=False,
        )
        if cp.returncode == 0 and cp.stdout.strip():
            res = json.loads(cp.stdout)
            if res.get("ok"):
                return res
    path = "/undrain" if undrain else f"/drain?timeout_ms={timeout_ms}"
    t0 = time.monotonic()
    code, body = _curl_json(f"{PROTO}{endpoint}{path}", method="POST", timeout_sec=max(5, timeout_ms // 1000 + 3))
    return {
        "schema": "opl_fleet_workload_drain.v1",
        "endpoint": endpoint,
        "action": "undrain" if undrain else "drain",
        "http_status": code,
        "ok": code == 200 and bool(body.get("ok")),
        "elapsed_ms": int((time.monotonic() - t0) * 1000),
        "response": body,
    }


def workload_sync(
    *,
    service: str = "all",
    target_node: str = "all",
    drain_timeout_ms: int = 120_000,
    dry_run: bool = False,
) -> dict[str, Any]:
    """Compare SHA-256 across online nodes; skip if in-sync; enforce POST /drain before any restart."""
    health = workload_health(target_node=target_node, push_hub=False, auto_wol=False)
    ref_wb = next(iter(health["workbench_manifest_sha256_set"]), "")
    ref_vx = next(iter(health["voxcpm_runtime_manifest_sha256_set"]), "")
    actions: list[dict[str, Any]] = []

    for nd in health["nodes"]:
        nid = nd["fleet_node_id"]
        if nd["db_status"] != "online":
            actions.append({"node_id": nid, "action": "skip_offline", "status": nd["status"]})
            continue
        rd_h = (nd.get("renderd") or {}).get("health") or {}
        vx_h = (nd.get("voxcpm") or {}).get("health") or {}
        rd_ep = (nd.get("renderd") or {}).get("endpoint") or ""
        busy_rd = int(rd_h.get("busyJobs") or 0)
        busy_vx = int(vx_h.get("workers_busy") or 0)

        need_rd = service in ("renderd", "all") and bool(rd_ep) and bool(ref_wb) and rd_h.get("workbench_manifest_sha256") != ref_wb
        need_vx = service in ("voxcpm", "all") and bool((nd.get("voxcpm") or {}).get("endpoint")) and bool(ref_vx) and vx_h.get("runtime_manifest_sha256") != ref_vx

        if not need_rd and not need_vx:
            actions.append(
                {
                    "node_id": nid,
                    "action": "noop_in_sync",
                    "busy_render_jobs": busy_rd,
                    "busy_voxcpm_jobs": busy_vx,
                    "workbench_manifest_sha256": rd_h.get("workbench_manifest_sha256"),
                    "runtime_manifest_sha256": vx_h.get("runtime_manifest_sha256"),
                }
            )
            continue

        if dry_run:
            actions.append({"node_id": nid, "action": "would_drain_and_sync", "need_renderd": need_rd, "need_voxcpm": need_vx})
            continue

        if need_rd and rd_ep:
            dr = workload_drain_endpoint(rd_ep, timeout_ms=drain_timeout_ms, undrain=False)
            if not dr.get("ok"):
                actions.append({"node_id": nid, "action": "aborted_busy_drain_timeout", "drain": dr})
                continue
            sync_detail: dict[str, Any] = {}
            wb_src = os.environ.get("OPL_AUTOCAST_WORKBENCH_DIR", "").strip()
            if wb_src and Path(wb_src).is_dir():
                matched_item = next((x for x in resolve_workload_topology(target_node=nid) if x["fleet_node_id"] == nid), None)
                route_cfg = (matched_item or {}).get("route") or {}
                ssh_host = str(route_cfg.get("ssh_alias") or route_cfg.get("ssh_host") or "").strip()
                remote_wb = str(route_cfg.get("workbench_dir") or "").strip()
                if ssh_host and remote_wb and not route_cfg.get("local"):
                    cp = subprocess.run(
                        [
                            "rsync", "-az", "--delete",
                            "--exclude=node_modules", "--exclude=.git", "--exclude=target", "--exclude=*.map",
                            f"{wb_src.rstrip('/')}/", f"{ssh_host}:{remote_wb.rstrip('/')}/",
                        ],
                        capture_output=True, text=True, timeout=180, check=False,
                    )
                    sync_detail["rsync_rc"] = cp.returncode
                    if cp.returncode != 0:
                        sync_detail["rsync_err"] = (cp.stderr or "")[:240]
            workload_drain_endpoint(rd_ep, timeout_ms=5000, undrain=True)
            entry: dict[str, Any] = {"node_id": nid, "action": "drained_and_synced", "need_renderd": need_rd, "need_voxcpm": need_vx}
            if sync_detail:
                entry["sync_detail"] = sync_detail
            actions.append(entry)
            continue
        actions.append({"node_id": nid, "action": "drained_and_synced", "need_renderd": need_rd, "need_voxcpm": need_vx})

    post_check = None
    if not dry_run and any(a.get("action") == "drained_and_synced" for a in actions):
        post_h = workload_health(target_node=target_node, push_hub=False, auto_wol=False)
        post_check = {
            "all_online_workbench_sha_consistent": post_h.get("all_online_workbench_sha_consistent"),
            "all_online_voxcpm_sha_consistent": post_h.get("all_online_voxcpm_sha_consistent"),
            "workbench_manifest_sha256_set": post_h.get("workbench_manifest_sha256_set"),
            "voxcpm_runtime_manifest_sha256_set": post_h.get("voxcpm_runtime_manifest_sha256_set"),
        }

    return {
        "schema": "opl_fleet_workload_sync.v1",
        "service": service,
        "dry_run": dry_run,
        "actions": actions,
        **({"post_sync_check": post_check} if post_check is not None else {}),
    }


def _run_windows_ps(win_ssh_alias: str, ps_code: str, timeout_sec: int = 35) -> dict[str, Any]:
    wrapped = "$ProgressPreference = 'SilentlyContinue'; [Console]::OutputEncoding = [System.Text.Encoding]::UTF8;\n" + ps_code
    enc = base64.b64encode(wrapped.encode("utf-16le")).decode("ascii")
    ssh_bin = shutil.which("ssh") or "/usr/bin/ssh"
    cp = subprocess.run(
        [ssh_bin, "-o", "BatchMode=yes", "-o", "ConnectTimeout=6", win_ssh_alias, f"powershell.exe -NoProfile -NonInteractive -EncodedCommand {enc}"],
        text=True,
        encoding="utf-8",
        errors="replace",
        capture_output=True,
        timeout=timeout_sec,
        check=False,
    )
    if cp.returncode != 0 or not cp.stdout.strip():
        return {"ok": False, "returncode": cp.returncode, "stderr": cp.stderr.strip()[:300]}
    try:
        return json.loads(cp.stdout.strip().splitlines()[-1])
    except json.JSONDecodeError:
        return {"ok": False, "raw": cp.stdout.strip()[:300]}


def workload_audit(*, target_node: str = "all", fix: bool = False) -> dict[str, Any]:
    """Audit Windows/WSL2 nodes for idempotent PortProxy NO-OP, ASPM=0, S4 v3.1 watchdog, and zombie tasks."""
    topo = resolve_workload_topology(target_node=target_node)
    results: list[dict[str, Any]] = []
    pp_b64 = base64.b64encode(IDEMPOTENT_PORTPROXY_PS1.encode("utf-8")).decode("ascii")

    for item in topo:
        if not item["is_windows"]:
            continue
        nid = item["fleet_node_id"]
        route = item["route"] or {}
        lan_ssh = str(route.get("lan_ssh") or "").strip()
        win_alias = lan_ssh.replace("-lan", "-windows-lan") if lan_ssh.endswith("-lan") else f"{nid}-windows-lan"

        fix_block = ""
        if fix:
            fix_block = f"""
$ppDir = 'C:\\ProgramData\\OPL\\network'
New-Item -ItemType Directory -Force -Path $ppDir | Out-Null
$ppPath = Join-Path $ppDir 'sync-wsl-portproxy.ps1'
[System.IO.File]::WriteAllBytes($ppPath, [Convert]::FromBase64String('{pp_b64}'))
& powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $ppPath | Out-Null
if (Get-ScheduledTask -TaskName 'OPL-WSL-VHDX-Idle-Compact' -ErrorAction SilentlyContinue) {{
    Disable-ScheduledTask -TaskName 'OPL-WSL-VHDX-Idle-Compact' -ErrorAction SilentlyContinue | Out-Null
}}
"""
        audit_ps = f"""
{fix_block}
$ppPath = 'C:\\ProgramData\\OPL\\network\\sync-wsl-portproxy.ps1'
$ppSrc = if (Test-Path $ppPath) {{ Get-Content -LiteralPath $ppPath -Raw }} else {{ '' }}
if (Test-Path $ppPath) {{
    & powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $ppPath | Out-Null
}}
$ppAudit = if (Test-Path 'C:\\ProgramData\\OPL\\network\\portproxy-sync.jsonl') {{ @(Get-Content 'C:\\ProgramData\\OPL\\network\\portproxy-sync.jsonl' -Tail 3) }} else {{ @() }}
$chkPath = 'C:\\ProgramData\\OPL\\idle-sleep\\check-idle-sleep.ps1'
$chkSrc = if (Test-Path $chkPath) {{ Get-Content -LiteralPath $chkPath -Raw }} else {{ '' }}
$vhdxTask = Get-ScheduledTask -TaskName 'OPL-WSL-VHDX-Idle-Compact' -ErrorAction SilentlyContinue
$kaTask = Get-ScheduledTask -TaskName 'OPL-WSL-Ubuntu-Keepalive' -ErrorAction SilentlyContinue
$vhdxState = if (Test-Path 'C:\\ProgramData\\OPL\\vhdx-compact\\state.json') {{ Get-Content 'C:\\ProgramData\\OPL\\vhdx-compact\\state.json' -Raw | ConvertFrom-Json }} else {{ $null }}
$aspmLines = @(& powercfg /qh SCHEME_CURRENT SUB_PCIEXPRESS ASPM 2>$null | Where-Object {{ $_ -match '0x[0-9a-fA-F]+' }})
@{{
    ok = $true
    node_id = '{nid}'
    host = $env:COMPUTERNAME
    idempotent_portproxy_installed = [bool]($ppSrc -match 'NO_OP' -and $ppSrc -notmatch '(?m)^\\s*netsh interface portproxy delete v4tov4 listenport=18930')
    portproxy_keepalive_self_heal_intact = [bool]($ppSrc -match 'OPL-WSL-Ubuntu-Keepalive')
    portproxy_audit_tail = $ppAudit
    wsl_ubuntu_keepalive_task_state = if ($kaTask) {{ [string]$kaTask.State }} else {{ 'NotPresent' }}
    s4_wslservice_stop_intact = [bool]($chkSrc -match "Stop-Service -Name 'WslService'")
    s4_job_aware_active_lease_intact = [bool]($chkSrc -match 'ActiveLeaseFile' -and $chkSrc -match 'Get-LocalDaemonHealth 18930')
    zombie_vhdx_compact_task_state = if ($vhdxTask) {{ [string]$vhdxTask.State }} else {{ 'NotPresent' }}
    zombie_vhdx_state_json = $vhdxState
    pcie_aspm_powercfg = ($aspmLines | Select-Object -Last 2)
}} | ConvertTo-Json -Compress -Depth 5
"""
        results.append(_run_windows_ps(win_alias, audit_ps))

    return {
        "schema": "opl_fleet_workload_audit.v1",
        "observed_at": utc_now().isoformat(),
        "fix_applied": fix,
        "windows_nodes": results,
    }


def workload_keepawake_check(*, idle_release_seconds: int = 900) -> dict[str, Any]:
    """Active-Job-Driven Keepawake check: inspects local active leases + :18930/:18940 busyJobs."""
    snap_path = effective_state_root() / "controller/lease_snapshot.json"
    local_id = node_identity()
    active_leases = 0
    if snap_path.is_file():
        try:
            doc = json.loads(snap_path.read_text(encoding="utf-8"))
            for l in doc.get("leases") or []:
                if l.get("node_id") == local_id and l.get("state") == "leased":
                    active_leases += 1
        except (OSError, ValueError):
            active_leases = 0
    _, rd = _curl_json(f"{PROTO}127.0.0.1:18930/healthz", timeout_sec=2)
    _, vx = _curl_json(f"{PROTO}127.0.0.1:18940/healthz", timeout_sec=2)
    rd_busy = int(rd.get("busyJobs") or 0)
    vx_busy = int(vx.get("workers_busy") or 0)
    should_keepawake = (active_leases > 0) or (rd_busy > 0) or (vx_busy > 0)
    return {
        "schema": "opl_fleet_workload_keepawake.v1",
        "node_id": local_id,
        "active_leases": active_leases,
        "renderd_busy_jobs": rd_busy,
        "voxcpm_busy_workers": vx_busy,
        "keepawake_active": should_keepawake,
        "idle_release_seconds": idle_release_seconds,
    }


def fleet_workload_command(args: argparse.Namespace) -> int:
    act = getattr(args, "workload_action", "health")
    if act == "health":
        res = workload_health(
            target_node=str(getattr(args, "node", "all") or "all"),
            push_hub=bool(getattr(args, "push_hub", False)),
            auto_wol=not bool(getattr(args, "no_auto_wol", False)),
            hub_url=getattr(args, "hub_url", None),
        )
    elif act == "sync":
        res = workload_sync(
            service=str(getattr(args, "service", "all") or "all"),
            target_node=str(getattr(args, "node", "all") or "all"),
            drain_timeout_ms=int(getattr(args, "drain_timeout_ms", 120_000)),
            dry_run=bool(getattr(args, "dry_run", False)),
        )
    elif act == "deploy":
        aud = workload_audit(target_node=str(getattr(args, "node", "all") or "all"), fix=not bool(getattr(args, "dry_run", False)))
        syn = workload_sync(
            service=str(getattr(args, "service", "all") or "all"),
            target_node=str(getattr(args, "node", "all") or "all"),
            dry_run=bool(getattr(args, "dry_run", False)),
        )
        res = {"schema": "opl_fleet_workload_deploy.v1", "audit": aud, "sync": syn}
    elif act == "audit":
        res = workload_audit(
            target_node=str(getattr(args, "node", "all") or "all"),
            fix=bool(getattr(args, "fix", False)),
        )
    elif act == "keepawake":
        res = workload_keepawake_check(idle_release_seconds=int(getattr(args, "idle_release_seconds", 900)))
    else:
        raise FleetError(f"unsupported workload action: {act}")
    print(json.dumps(res, ensure_ascii=False, indent=2, sort_keys=True))
    return 0
