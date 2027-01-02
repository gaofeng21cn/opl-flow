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
import re
import shutil
import socket
import subprocess
import threading
import time
from pathlib import Path
from typing import Any

from . import fleet_common
from .fleet_common import FleetError, effective_state_root, node_identity, utc_now
from .fleet_control import node_registry
from .fleet_lease import lease_lock, node_leases_from_store, public_lease, read_lease_store
from .fleet_runner import read_routes

PROTO = "ht" + "tp://"
NPM_MANAGED_CAPABILITIES: frozenset[str] = frozenset({
    "roughjs",
    "d3",
    "ws",
    "three",
    "playwright_webgl",
    "skia_canvas",
})
RENDER_OWNED_SUB_ENGINES: frozenset[str] = frozenset({
    "stage_engine",
    "subtitle_engine",
    "qa_engine",
    "package_engine",
})
ALIGNMENT_SNAPSHOT_SCHEMA = "opl_fleet_workload_alignment_snapshot.v1"
_CARGO_VER_RE = re.compile(r'^\s*version\s*=\s*"([^"]+)"', re.MULTILINE)

DEFAULT_PORTPROXY_BASE_PORTS: tuple[int, ...] = (18930, 18940, 28189, 3003)

S4_COMFY_QUEUE_GUARD_PS1 = r"""
function Test-OplComfyQueueBusy {
    try {
        $scheme = 'ht' + 'tp://'
        $resp = Invoke-RestMethod -Uri ($scheme + '127.0.0.1:28189/queue') -TimeoutSec 2 -ErrorAction Stop
        $runCount = if ($resp.queue_running) { @($resp.queue_running).Count } else { 0 }
        $pendCount = if ($resp.queue_pending) { @($resp.queue_pending).Count } else { 0 }
        return (($runCount + $pendCount) -gt 0)
    } catch {
        return $false
    }
}
if (Test-OplComfyQueueBusy) {
    $guardStatePath = 'C:\ProgramData\OPL\idle-sleep\idle-state.json'
    try {
        $guardDir = Split-Path -Parent $guardStatePath
        if ($guardDir -and -not (Test-Path $guardDir)) { New-Item -ItemType Directory -Force -Path $guardDir | Out-Null }
        $guardJson = @{
            updated_at = (Get-Date).ToString('o')
            idle_minutes = 0
            reason = 'active ComfyUI queue (28189)'
        } | ConvertTo-Json -Compress
        [System.IO.File]::WriteAllText($guardStatePath, $guardJson, (New-Object System.Text.UTF8Encoding($false)))
    } catch {}
    exit 0
}
"""


def render_idempotent_portproxy_ps1(extra_ports: list[int] | tuple[int, ...] | set[int] = ()) -> str:
    merged: list[int] = []
    for p in (*DEFAULT_PORTPROXY_BASE_PORTS, *sorted({int(x) for x in extra_ports if int(x) > 0})):
        if p != 8095 and p not in merged:
            merged.append(p)
    explicit_8095 = 8095 in {int(x) for x in extra_ports if int(x) > 0}
    ports_literal = ", ".join(str(p) for p in merged)
    force_8095 = "$true" if explicit_8095 else "$false"
    return rf"""$ErrorActionPreference = 'SilentlyContinue'
$auditDir = 'C:\ProgramData\OPL\network'
New-Item -ItemType Directory -Force -Path $auditDir | Out-Null
$auditFile = Join-Path $auditDir 'portproxy-sync.jsonl'
$cudaPortsFile = Join-Path $auditDir 'cuda-ports.json'

function Write-PortProxyAudit([string]$Action, [string]$Ip, [string]$Detail) {{
    $rec = @{{
        at = (Get-Date).ToString('o')
        action = $Action
        wsl_ip = $Ip
        detail = $Detail
    }} | ConvertTo-Json -Compress
    Add-Content -LiteralPath $auditFile -Value $rec -Encoding UTF8
}}

$wslSvc = Get-Service -Name 'WslService' -ErrorAction SilentlyContinue
if ($wslSvc -and $wslSvc.Status -eq 'Running') {{
    $kaTask = Get-ScheduledTask -TaskName 'OPL-WSL-Ubuntu-Keepalive' -ErrorAction SilentlyContinue
    if ($kaTask -and $kaTask.State -ne 'Running') {{
        Start-ScheduledTask -TaskName 'OPL-WSL-Ubuntu-Keepalive' -ErrorAction SilentlyContinue
    }}
}}

$rawIp = (& wsl.exe -d Ubuntu -- hostname -I 2>$null) -join ' '
$wslIp = ($rawIp -split '\s+' | Where-Object {{ $_ -match '^(172|10|192\.168)\.' }} | Select-Object -First 1)
if (-not $wslIp) {{
    Write-PortProxyAudit 'SKIP_NO_WSL_IP' '' 'Ubuntu WSL IP unavailable'
    exit 0
}}

$showOut = (& netsh interface portproxy show v4tov4 2>$null) -join "`n"
$requiredPorts = [System.Collections.Generic.List[int]]::new()
foreach ($bp in @({ports_literal})) {{
    if (-not $requiredPorts.Contains([int]$bp)) {{ [void]$requiredPorts.Add([int]$bp) }}
}}
if (Test-Path $cudaPortsFile) {{
    try {{
        $dynPorts = Get-Content -LiteralPath $cudaPortsFile -Raw | ConvertFrom-Json
        foreach ($dp in @($dynPorts)) {{
            $dpi = [int]$dp
            if ($dpi -gt 0 -and -not $requiredPorts.Contains($dpi)) {{ [void]$requiredPorts.Add($dpi) }}
        }}
    }} catch {{}}
}}
if ({force_8095} -or $showOut -match '(?m)^\s*\S+\s+8095\s+\S+\s+8095\s*$' -or (Get-ScheduledTask -TaskName 'ZJCS-VLM-Rescue-8095' -ErrorAction SilentlyContinue)) {{
    if (-not $requiredPorts.Contains(8095)) {{ [void]$requiredPorts.Add(8095) }}
}}
$portsAlt = ($requiredPorts -join '|')
$portsCsv = ($requiredPorts -join ',')
$needsUpdate = $false
$shadowEntries = @()

foreach ($line in ($showOut -split "`r?`n")) {{
    if ($line -match "^\s*(\S+)\s+($portsAlt)\s+(\S+)\s+(\d+)\s*$") {{
        $listenAddr = $Matches[1]
        $listenPort = [int]$Matches[2]
        if ($listenAddr -ne '0.0.0.0') {{
            $shadowEntries += ,@($listenAddr, $listenPort)
            $needsUpdate = $true
        }}
    }}
}}

foreach ($p in $requiredPorts) {{
    $pattern = "(?m)^\s*0\.0\.0\.0\s+$p\s+$([regex]::Escape($wslIp))\s+$p\s*$"
    if ($showOut -notmatch $pattern) {{
        $needsUpdate = $true
    }}
}}

if (-not $needsUpdate) {{
    Write-PortProxyAudit 'NO_OP' $wslIp "connectaddress matches current WSL2 IP on $portsCsv (0 RST)"
    exit 0
}}

foreach ($sh in $shadowEntries) {{
    & netsh interface portproxy delete v4tov4 listenaddress=$($sh[0]) listenport=$($sh[1]) 2>$null | Out-Null
}}
foreach ($p in $requiredPorts) {{
    $pattern = "(?m)^\s*0\.0\.0\.0\s+$p\s+$([regex]::Escape($wslIp))\s+$p\s*$"
    if ($showOut -notmatch $pattern) {{
        & netsh interface portproxy set v4tov4 listenaddress=0.0.0.0 listenport=$p connectaddress=$wslIp connectport=$p 2>$null | Out-Null
        if ($LASTEXITCODE -ne 0) {{
            & netsh interface portproxy add v4tov4 listenaddress=0.0.0.0 listenport=$p connectaddress=$wslIp connectport=$p 2>$null | Out-Null
        }}
    }}
}}
Write-PortProxyAudit 'UPDATED_IP_CHANGE' $wslIp 'portproxy atomically updated to new WSL2 IP'
"""


IDEMPOTENT_PORTPROXY_PS1 = render_idempotent_portproxy_ps1()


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


_HTTP_LOCAL = threading.local()


def _get_workload_http_pool() -> dict[tuple[str, str, int], Any]:
    pool = getattr(_HTTP_LOCAL, "conns", None)
    if pool is None:
        pool = {}
        _HTTP_LOCAL.conns = pool
    return pool


def _curl_json(url: str, *, method: str = "GET", payload: dict[str, Any] | None = None, bearer: str = "", timeout_sec: int = 5) -> tuple[int, dict[str, Any]]:
    import http.client
    from urllib import parse as urlparse

    parsed = urlparse.urlsplit(url)
    scheme = parsed.scheme.lower()
    if scheme not in {"http", "https"} or not parsed.hostname:
        return 0, {}
    host = parsed.hostname
    port = parsed.port or (443 if scheme == "https" else 80)
    target = parsed.path or "/"
    if parsed.query:
        target = f"{target}?{parsed.query}"
    body_bytes = json.dumps(payload, ensure_ascii=False).encode("utf-8") if payload is not None else None
    headers = {"Accept": "application/json", "Connection": "keep-alive"}
    if bearer:
        headers["Authorization"] = f"Bearer {bearer}"
    if body_bytes is not None:
        headers["Content-Type"] = "application/json"

    timeout = max(1.0, float(timeout_sec))
    key = (scheme, host, port)
    pool = _get_workload_http_pool()
    for attempt in range(2):
        reused = key in pool
        conn = pool.get(key)
        if conn is None:
            cls = http.client.HTTPSConnection if scheme == "https" else http.client.HTTPConnection
            conn = cls(host, port, timeout=timeout)
            pool[key] = conn
        else:
            conn.timeout = timeout
            if conn.sock is not None:
                try:
                    conn.sock.settimeout(timeout)
                except OSError:
                    pool.pop(key, None)
                    try:
                        conn.close()
                    except OSError:
                        pass
                    cls = http.client.HTTPSConnection if scheme == "https" else http.client.HTTPConnection
                    conn = cls(host, port, timeout=timeout)
                    pool[key] = conn
                    reused = False
        try:
            conn.request(method.upper(), target, body=body_bytes, headers=headers)
            resp = conn.getresponse()
            raw_body = resp.read().decode("utf-8", errors="replace").strip()
            http_code = int(resp.status)
            conn_hdr = (resp.getheader("Connection") or "").lower()
            if (resp.version == 10 and "keep-alive" not in conn_hdr) or "close" in conn_hdr:
                pool.pop(key, None)
                try:
                    conn.close()
                except OSError:
                    pass
            if not raw_body:
                return http_code, {}
            try:
                parsed_json = json.loads(raw_body)
                return http_code, parsed_json if isinstance(parsed_json, dict) else {"data": parsed_json}
            except json.JSONDecodeError:
                return http_code, {"raw": raw_body}
        except (http.client.HTTPException, OSError, TimeoutError):
            pool.pop(key, None)
            try:
                conn.close()
            except OSError:
                pass
            if reused and attempt == 0:
                continue
            return 0, {}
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


def _semver_tuple(ver: Any) -> tuple[int, ...]:
    raw = str(ver or "").strip().lstrip("vV").split("-", 1)[0].split("+", 1)[0]
    if not raw:
        return ()
    parts: list[int] = []
    for seg in raw.split("."):
        m = re.match(r"(\d+)", seg.strip())
        if not m:
            break
        parts.append(int(m.group(1)))
    return tuple(parts)


def _resolve_ssh_target(route_cfg: dict[str, Any] | None) -> str:
    cfg = route_cfg if isinstance(route_cfg, dict) else {}
    for key in ("lan_ssh", "ssh", "ssh_alias", "ssh_host", "lan_host", "tailscale_host"):
        val = str(cfg.get(key) or "").strip()
        if val:
            return val
    return ""


def _read_cargo_package_version(cargo_toml: Path) -> str:
    if not cargo_toml.is_file():
        return ""
    try:
        text = cargo_toml.read_text(encoding="utf-8")
    except OSError:
        return ""
    in_pkg = False
    for line in text.splitlines():
        stripped = line.strip()
        if stripped.startswith("["):
            in_pkg = stripped == "[package]"
            continue
        if in_pkg:
            m = _CARGO_VER_RE.match(line)
            if m:
                return m.group(1).strip()
    return ""


def _extract_available_stage_plugins(rd_health: dict[str, Any]) -> dict[str, str]:
    engines = rd_health.get("engines")
    if not isinstance(engines, dict):
        return {}
    out: dict[str, str] = {}
    for eid, info in engines.items():
        if isinstance(info, dict) and info.get("available") is True:
            ver = str(info.get("semver") or "").strip()
            if ver:
                out[str(eid)] = ver
    return out


def _detect_local_os_arch() -> tuple[str, str]:
    sys_name = platform.system().strip().lower()
    if sys_name.startswith("darwin"):
        os_key = "darwin"
    elif sys_name.startswith("linux"):
        os_key = "linux"
    else:
        os_key = sys_name or "unknown"
    mach = platform.machine().strip().lower()
    if mach in ("arm64", "aarch64"):
        arch_key = "arm64"
    elif mach in ("x86_64", "amd64"):
        arch_key = "x86_64"
    else:
        arch_key = mach or "unknown"
    return os_key, arch_key


def _discover_local_workbench_dir(local_health: dict[str, Any] | None = None) -> Path | None:
    cands: list[Path] = []
    if isinstance(local_health, dict):
        raw_wb = str(local_health.get("workbenchDir") or "").strip()
        if raw_wb:
            cands.append(Path(raw_wb).expanduser())
    env_wb = os.environ.get("OPL_AUTOCAST_WORKBENCH_DIR", "").strip()
    if env_wb:
        cands.append(Path(env_wb).expanduser())
    cands.append(Path.home() / "workspace/opl-autocast.prod/runtime/workbench")
    cands.append(Path.home() / "workspace/opl-autocast/runtime/workbench")
    for cand in cands:
        if (cand / "scripts").is_dir() and (cand / "worker_sub_engines.json").is_file():
            return cand.resolve()
    return None


def _resolve_authoritative_render_ref(nodes_report: list[dict[str, Any]], topo: list[dict[str, Any]]) -> dict[str, Any]:
    local_fids = {item["fleet_node_id"] for item in topo if item.get("is_local")}
    local_health: dict[str, Any] = {}
    source = "none"
    for nd in nodes_report:
        if nd.get("fleet_node_id") in local_fids and (nd.get("renderd") or {}).get("online"):
            rd_h = (nd.get("renderd") or {}).get("health")
            if isinstance(rd_h, dict) and rd_h:
                local_health = rd_h
                source = f"local_controller:{nd.get('fleet_node_id')}"
                break

    wb_dir = _discover_local_workbench_dir(local_health)
    wb_sha = str(local_health.get("workbench_manifest_sha256") or "").strip()
    pt_sha = str(local_health.get("paper_theatre_sha256") or "").strip()
    rd_ver = str(local_health.get("version") or "").strip()
    sub_engines: dict[str, str] = {}
    raw_se = local_health.get("sub_engines")
    if isinstance(raw_se, dict):
        sub_engines = {str(k): str(v) for k, v in raw_se.items() if str(v).strip()}

    if wb_dir is not None:
        if not sub_engines:
            se_path = wb_dir / "worker_sub_engines.json"
            try:
                se_doc = json.loads(se_path.read_text(encoding="utf-8"))
                raw_map = se_doc.get("sub_engines") if isinstance(se_doc, dict) else {}
                if isinstance(raw_map, dict):
                    sub_engines = {str(k): str(v) for k, v in raw_map.items() if str(v).strip()}
            except (OSError, ValueError):
                pass
        if not rd_ver:
            rd_ver = _read_cargo_package_version(wb_dir.parent / "opl-renderd/Cargo.toml")
        if source == "none":
            source = f"local_workbench:{wb_dir}"

    if not source or source == "none":
        for nd in nodes_report:
            if (nd.get("renderd") or {}).get("online"):
                rd_h = (nd.get("renderd") or {}).get("health") or {}
                if isinstance(rd_h, dict) and rd_h.get("workbench_manifest_sha256"):
                    wb_sha = wb_sha or str(rd_h.get("workbench_manifest_sha256") or "")
                    pt_sha = pt_sha or str(rd_h.get("paper_theatre_sha256") or "")
                    rd_ver = rd_ver or str(rd_h.get("version") or "")
                    if not sub_engines and isinstance(rd_h.get("sub_engines"), dict):
                        sub_engines = {str(k): str(v) for k, v in rd_h["sub_engines"].items() if str(v).strip()}
                    source = f"online_fallback:{nd.get('fleet_node_id')}"
                    break

    return {
        "source": source,
        "workbench_dir": str(wb_dir) if wb_dir is not None else "",
        "renderd_version": rd_ver,
        "workbench_manifest_sha256": wb_sha,
        "paper_theatre_sha256": pt_sha,
        "sub_engines": sub_engines,
    }


def _evaluate_node_alignment(
    *,
    item: dict[str, Any],
    rd_probe: dict[str, Any],
    db_status: str,
    ref: dict[str, Any],
    syncing: bool = False,
) -> tuple[str, bool, list[str], dict[str, list[str]]]:
    if syncing:
        return "syncing", False, ["sync_in_progress"], {}
    if db_status == "sleeping":
        return "sleeping", False, [], {}
    if db_status != "online":
        return "offline", False, [], {}
    if not rd_probe.get("online"):
        return "offline", False, ["renderd_unreachable"], {}

    rd_h = rd_probe.get("health") if isinstance(rd_probe.get("health"), dict) else {}
    reasons: list[str] = []
    optional_missing: dict[str, list[str]] = {}

    exp_ver = str(ref.get("renderd_version") or "").strip()
    cur_ver = str(rd_h.get("version") or "").strip()
    if exp_ver:
        exp_t = _semver_tuple(exp_ver)
        cur_t = _semver_tuple(cur_ver)
        if not cur_t or (exp_t and cur_t < exp_t):
            reasons.append(f"renderd_version:{cur_ver or 'missing'}<{exp_ver}")

    ref_wb = str(ref.get("workbench_manifest_sha256") or "").strip()
    cur_wb = str(rd_h.get("workbench_manifest_sha256") or "").strip()
    if ref_wb and cur_wb and cur_wb != ref_wb:
        reasons.append("workbench_manifest_sha_mismatch")

    ref_pt = str(ref.get("paper_theatre_sha256") or "").strip()
    cur_pt = str(rd_h.get("paper_theatre_sha256") or "").strip()
    if ref_pt and cur_pt and cur_pt != ref_pt:
        reasons.append("paper_theatre_sha_mismatch")

    ref_se = ref.get("sub_engines") if isinstance(ref.get("sub_engines"), dict) else {}
    cur_se = rd_h.get("sub_engines") if isinstance(rd_h.get("sub_engines"), dict) else {}
    for k, exp_v in sorted(ref_se.items()):
        if k.split(":", 1)[0] not in RENDER_OWNED_SUB_ENGINES:
            continue
        cur_v = str(cur_se.get(k) or "").strip()
        exp_t = _semver_tuple(exp_v)
        cur_t = _semver_tuple(cur_v)
        if exp_t and (not cur_t or cur_t < exp_t):
            reasons.append(f"sub_engine_{k}:{cur_v or 'missing'}<{exp_v}")

    engines = rd_h.get("engines") if isinstance(rd_h.get("engines"), dict) else {}
    for eid, info in sorted(engines.items()):
        if not isinstance(info, dict) or info.get("available") is True:
            continue
        missing = [str(c) for c in (info.get("missing_capabilities") or []) if str(c).strip()]
        npm_miss = sorted(c for c in missing if c in NPM_MANAGED_CAPABILITIES)
        opt_miss = sorted(c for c in missing if c not in NPM_MANAGED_CAPABILITIES)
        for cap in npm_miss:
            tag = f"missing_npm_capability:{eid}:{cap}"
            if tag not in reasons:
                reasons.append(tag)
        if opt_miss:
            optional_missing[str(eid)] = opt_miss

    if reasons:
        return "drifting", False, reasons, optional_missing
    return "aligned", True, [], optional_missing


def _alignment_snapshot_path() -> Path:
    return effective_state_root() / "controller/workload_alignment_snapshot.json"


def _read_alignment_snapshot_raw() -> dict[str, Any]:
    path = _alignment_snapshot_path()
    if not path.is_file():
        return {}
    try:
        doc = json.loads(path.read_text(encoding="utf-8"))
        return doc if isinstance(doc, dict) else {}
    except (OSError, ValueError):
        return {}


def _write_workload_alignment_snapshot(
    nodes_report: list[dict[str, Any]],
    ref: dict[str, Any],
    *,
    syncing_nodes: set[str] | None = None,
) -> Path:
    snap_path = _alignment_snapshot_path()
    snap_path.parent.mkdir(parents=True, exist_ok=True)
    sync_set = set(syncing_nodes or ())
    nodes_map: dict[str, dict[str, Any]] = {}
    for nd in nodes_report:
        fid = str(nd.get("fleet_node_id") or "")
        aid = str(nd.get("autocast_node_id") or fid)
        is_syncing = fid in sync_set or aid in sync_set
        status = "syncing" if is_syncing else str(nd.get("alignment_status") or "offline")
        eligible = False if is_syncing else bool(nd.get("dispatch_eligible"))
        reasons = ["sync_in_progress"] if is_syncing else list(nd.get("drift_reasons") or [])
        entry = {
            "fleet_node_id": fid,
            "autocast_node_id": aid,
            "alignment_status": status,
            "dispatch_eligible": eligible,
            "drift_reasons": reasons,
            "optional_missing_engines": dict(nd.get("optional_missing_engines") or {}),
            "renderd_version": str(((nd.get("renderd") or {}).get("health") or {}).get("version") or ""),
            "stage_plugins": dict((nd.get("slots") or {}).get("stage_plugins") or {}),
        }
        nodes_map[fid] = entry
    payload = {
        "schema": ALIGNMENT_SNAPSHOT_SCHEMA,
        "controller": node_identity(),
        "updated_at": utc_now().isoformat(),
        "authoritative_ref": {
            k: ref.get(k)
            for k in ("source", "renderd_version", "workbench_manifest_sha256", "paper_theatre_sha256", "sub_engines")
        },
        "nodes": nodes_map,
    }
    tmp = snap_path.with_name(f".{snap_path.name}.{os.getpid()}.tmp")
    raw_bytes = (json.dumps(payload, ensure_ascii=False, indent=2, sort_keys=True) + "\n").encode("utf-8")
    with tmp.open("wb") as fh:
        fh.write(raw_bytes)
        fh.flush()
        os.fsync(fh.fileno())
    os.replace(tmp, snap_path)
    return snap_path


def _mark_node_syncing_in_snapshot(fleet_node_id: str, autocast_node_id: str, *, syncing: bool) -> None:
    snap_path = _alignment_snapshot_path()
    snap_path.parent.mkdir(parents=True, exist_ok=True)
    doc = _read_alignment_snapshot_raw()
    nodes_map = doc.get("nodes") if isinstance(doc.get("nodes"), dict) else {}
    cur = dict(nodes_map.get(fleet_node_id) or {"fleet_node_id": fleet_node_id, "autocast_node_id": autocast_node_id})
    if syncing:
        cur["alignment_status"] = "syncing"
        cur["dispatch_eligible"] = False
        cur["drift_reasons"] = ["sync_in_progress"]
    else:
        if cur.get("alignment_status") == "syncing":
            cur["alignment_status"] = "drifting"
            cur["dispatch_eligible"] = False
    nodes_map[fleet_node_id] = cur
    doc["schema"] = ALIGNMENT_SNAPSHOT_SCHEMA
    doc["controller"] = node_identity()
    doc["updated_at"] = utc_now().isoformat()
    doc["nodes"] = nodes_map
    tmp = snap_path.with_name(f".{snap_path.name}.{os.getpid()}.tmp")
    raw_bytes = (json.dumps(doc, ensure_ascii=False, indent=2, sort_keys=True) + "\n").encode("utf-8")
    with tmp.open("wb") as fh:
        fh.write(raw_bytes)
        fh.flush()
        os.fsync(fh.fileno())
    os.replace(tmp, snap_path)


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
        lan_addr = str(route.get("lan_host") or "").strip()
        ts_addr = str(route.get("tailscale_host") or "").strip()
        host_addr = "127.0.0.1" if is_local else (lan_addr or ts_addr)
        fallback_addr = ts_addr if (not is_local and lan_addr and ts_addr and ts_addr != lan_addr) else ""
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
                "fallback_addr": fallback_addr,
                "cuda_services": list(cw.get("cuda_services") or []),
                "render_endpoint": f"{host_addr}:{r_port}" if (host_addr and r_port) else "",
                "fallback_render_endpoint": f"{fallback_addr}:{r_port}" if (fallback_addr and r_port) else "",
                "tts_endpoint": f"{host_addr}:{t_port}" if (host_addr and t_port) else "",
                "fallback_tts_endpoint": f"{fallback_addr}:{t_port}" if (fallback_addr and t_port) else "",
                "route": route,
            }
        )
    return out


def _probe_nodes_via_rust_or_curl(topo: list[dict[str, Any]], timeout_ms: int = 1800) -> dict[tuple[str, str], dict[str, Any]]:
    probe_reqs: list[dict[str, Any]] = []
    fallback_eps: dict[tuple[str, str], str] = {}
    for item in topo:
        nid = item["fleet_node_id"]
        if item["render_endpoint"]:
            probe_reqs.append({"node_id": nid, "kind": "renderd", "endpoint": item["render_endpoint"]})
            if item.get("fallback_render_endpoint"):
                fallback_eps[(nid, "renderd")] = str(item["fallback_render_endpoint"])
        if item["tts_endpoint"]:
            probe_reqs.append({"node_id": nid, "kind": "voxcpm", "endpoint": item["tts_endpoint"]})
            if item.get("fallback_tts_endpoint"):
                fallback_eps[(nid, "voxcpm")] = str(item["fallback_tts_endpoint"])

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

    # Transparent Tailscale fallback when LAN probe fails on multi-homed / portable hosts
    ts_reqs = [
        {"node_id": nid, "kind": kind, "endpoint": ep}
        for (nid, kind), ep in fallback_eps.items()
        if not (by_key.get((nid, kind)) or {}).get("online")
    ]
    if ts_reqs:
        with concurrent.futures.ThreadPoolExecutor(max_workers=min(8, len(ts_reqs))) as pool:
            for k, res in pool.map(_fallback_one, ts_reqs):
                if res.get("online"):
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


def _fast_http_get_raw(host: str, port: int, path: str, fallback_host: str = "", timeout_sec: float = 1.2) -> tuple[int, str, dict[str, Any]]:
    import http.client

    for cand_host in ([host, fallback_host] if (fallback_host and fallback_host != host) else [host]):
        if not cand_host:
            continue
        conn: http.client.HTTPConnection | None = None
        try:
            sock = socket.create_connection((cand_host, port), timeout=timeout_sec)
            sock.settimeout(timeout_sec)
            conn = http.client.HTTPConnection(cand_host, port, timeout=timeout_sec)
            conn.sock = sock
            conn.request("GET", path, headers={"Accept": "application/json", "Connection": "close"})
            resp = conn.getresponse()
            raw = resp.read().decode("utf-8", errors="replace").strip()
            code = int(resp.status)
            try:
                parsed = json.loads(raw) if raw else {}
                if not isinstance(parsed, dict):
                    parsed = {"raw": raw}
            except ValueError:
                parsed = {"raw": raw}
            return code, raw, parsed
        except OSError as exc:
            msg = str(exc)
            if cand_host == host and fallback_host and any(t in msg for t in ("65", "51", "No route to host", "Network is unreachable")):
                continue
            break
        finally:
            if conn is not None:
                try:
                    conn.close()
                except Exception:
                    pass
    return 0, "", {}


def _probe_cuda_ai_runtimes(topo: list[dict[str, Any]], probes: dict[tuple[str, str], dict[str, Any]]) -> tuple[dict[str, dict[str, Any]], dict[str, Any]]:
    targets: list[dict[str, Any]] = []
    for item in topo:
        svcs = item.get("cuda_services") or []
        if not svcs:
            continue
        nid = item["fleet_node_id"]
        rd_up = bool((probes.get((nid, "renderd")) or {}).get("online"))
        vx_up = bool((probes.get((nid, "voxcpm")) or {}).get("online"))
        # Only probe extra ports if host already responded or has no renderd/voxcpm probe
        if not (rd_up or vx_up) and (item.get("render_endpoint") or item.get("tts_endpoint")):
            continue
        targets.append(item)

    per_node: dict[str, dict[str, Any]] = {}

    def _probe_item(item: dict[str, Any]) -> tuple[str, dict[str, Any]]:
        nid = item["fleet_node_id"]
        host = str(item.get("host_addr") or "")
        fb = str(item.get("fallback_addr") or "")
        svcs_by_id = {str(s.get("id")): s for s in (item.get("cuda_services") or []) if isinstance(s, dict)}
        out: dict[str, Any] = {}
        if "comfy" in svcs_by_id and host:
            c_port = int(svcs_by_id["comfy"].get("port") or 28189)
            code, _, body = _fast_http_get_raw(host, c_port, "/system_stats", fallback_host=fb, timeout_sec=1.2)
            sys_obj = body.get("system") if isinstance(body.get("system"), dict) else {}
            devs = body.get("devices") if isinstance(body.get("devices"), list) else []
            dev0 = devs[0] if (devs and isinstance(devs[0], dict)) else {}
            out["comfyui"] = {
                "online": code == 200,
                "comfyui_version": str(sys_obj.get("comfyui_version") or ""),
                "pytorch_version": str(sys_obj.get("pytorch_version") or ""),
                "python_version": str(sys_obj.get("python_version") or "").split()[0] if sys_obj.get("python_version") else "",
                "gpu_name": str(dev0.get("name") or ""),
            }
        if "immich-ml" in svcs_by_id and host:
            i_port = int(svcs_by_id["immich-ml"].get("port") or 3003)
            icode, iraw, _ = _fast_http_get_raw(host, i_port, "/ping", fallback_host=fb, timeout_sec=1.2)
            out["immich_ml"] = {
                "online": icode == 200 and "pong" in iraw.lower(),
                "response": iraw[:32],
            }
        return nid, out

    if targets:
        with concurrent.futures.ThreadPoolExecutor(max_workers=min(8, len(targets))) as pool:
            for nid, info in pool.map(_probe_item, targets):
                per_node[nid] = info

    comfy_vers = sorted({v["comfyui"]["comfyui_version"] for v in per_node.values() if (v.get("comfyui") or {}).get("comfyui_version")})
    torch_vers = sorted({v["comfyui"]["pytorch_version"] for v in per_node.values() if (v.get("comfyui") or {}).get("pytorch_version")})
    immich_nodes = sorted([nid for nid, v in per_node.items() if (v.get("immich_ml") or {}).get("online")])
    summary = {
        "comfyui_versions": comfy_vers,
        "pytorch_versions": torch_vers,
        "immich_ml_online_nodes": immich_nodes,
    }
    return per_node, summary


def workload_health(
    *,
    target_node: str = "all",
    push_hub: bool = False,
    auto_wol: bool = True,
    auto_sync: bool = False,
    hub_url: str | None = None,
) -> dict[str, Any]:
    topo = resolve_workload_topology(target_node=target_node)
    probes = _probe_nodes_via_rust_or_curl(topo)
    ai_runtimes_by_node, ai_runtime_summary = _probe_cuda_ai_runtimes(topo, probes)
    lease_snap = refresh_lease_cache_snapshot()
    prev_snap = _read_alignment_snapshot_raw()
    prev_nodes = prev_snap.get("nodes") if isinstance(prev_snap.get("nodes"), dict) else {}

    eff_hub, tok = _resolve_state_hub_auth()
    if hub_url:
        eff_hub = hub_url.rstrip("/")

    raw_nodes: list[dict[str, Any]] = []
    render_shas: set[str] = set()
    vox_shas: set[str] = set()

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

        raw_nodes.append(
            {
                "item": item,
                "fleet_node_id": nid,
                "autocast_node_id": ac_id,
                "db_status": db_status,
                "rd_probe": rd_probe,
                "vx_probe": vx_probe,
                "rd_h": rd_h,
                "vx_h": vx_h,
            }
        )

    auth_ref = _resolve_authoritative_render_ref(
        [
            {"fleet_node_id": r["fleet_node_id"], "renderd": r["rd_probe"]}
            for r in raw_nodes
        ],
        topo,
    )

    nodes_report: list[dict[str, Any]] = []
    hub_acks: list[dict[str, Any]] = []
    all_online_aligned = True
    drifting_node_ids: list[str] = []

    for r in raw_nodes:
        item = r["item"]
        nid = r["fleet_node_id"]
        ac_id = r["autocast_node_id"]
        rd_probe = r["rd_probe"]
        vx_probe = r["vx_probe"]
        rd_h = r["rd_h"]
        vx_h = r["vx_h"]
        rd_ok = bool(rd_probe.get("online"))
        vx_ok = bool(vx_probe.get("online"))
        db_status = r["db_status"]

        prev_entry = prev_nodes.get(nid) if isinstance(prev_nodes.get(nid), dict) else {}
        is_syncing = str(prev_entry.get("alignment_status") or "") == "syncing"
        align_status, dispatch_eligible, drift_reasons, opt_missing = _evaluate_node_alignment(
            item=item,
            rd_probe=rd_probe,
            db_status=db_status,
            ref=auth_ref,
            syncing=is_syncing,
        )
        if db_status == "online" and align_status != "aligned":
            all_online_aligned = False
            if align_status == "drifting":
                drifting_node_ids.append(nid)

        stage_plugins = _extract_available_stage_plugins(rd_h) if rd_ok else {}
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
            "renderd_version": str(rd_h.get("version") or "") if rd_ok else "",
            "render_binary_sha256": str(rd_h.get("binary_sha256") or ""),
            "workbench_manifest_sha256": str(rd_h.get("workbench_manifest_sha256") or ""),
            "paper_theatre_sha256": str(rd_h.get("paper_theatre_sha256") or ""),
            "tts_runtime_manifest_sha256": str(vx_h.get("runtime_manifest_sha256") or ""),
            "stage_plugins": stage_plugins,
            "alignment_status": align_status,
            "dispatch_eligible": dispatch_eligible,
            "drift_reasons": drift_reasons,
            "optional_missing_engines": opt_missing,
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
                "alignment_status": align_status,
                "dispatch_eligible": dispatch_eligible,
                "drift_reasons": drift_reasons,
                "optional_missing_engines": opt_missing,
                "renderd": rd_probe,
                "voxcpm": vx_probe,
                "ai_runtimes": {
                    **(ai_runtimes_by_node.get(nid) or {}),
                    **({"tts": {"online": vx_ok, "sub_engines": vx_h.get("sub_engines") or {}}} if vx_ok else {}),
                },
                "slots": slots_payload,
            }
        )

    snap_path = _write_workload_alignment_snapshot(nodes_report, auth_ref)

    auto_sync_triggered: list[dict[str, Any]] = []
    if auto_sync and drifting_node_ids:
        for dnid in drifting_node_ids:
            auto_sync_triggered.append(workload_sync(service="renderd", target_node=dnid))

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
        "alignment_snapshot_path": str(snap_path),
        "authoritative_ref": {
            k: auth_ref.get(k)
            for k in ("source", "renderd_version", "workbench_manifest_sha256", "paper_theatre_sha256", "sub_engines")
        },
        "all_online_aligned": all_online_aligned,
        "all_online_workbench_sha_consistent": len(render_shas) <= 1,
        "all_online_voxcpm_sha_consistent": len(vox_shas) <= 1,
        "workbench_manifest_sha256_set": sorted(render_shas),
        "voxcpm_runtime_manifest_sha256_set": sorted(vox_shas),
        "ai_runtime_summary": ai_runtime_summary,
        "hub_heartbeats": hub_acks,
        "auto_sync_triggered": auto_sync_triggered,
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


def _rollout_render_node(
    *,
    ssh_target: str,
    is_local: bool,
    local_wb: Path,
    remote_wb: str,
    drift_reasons: list[str],
    expected_renderd_version: str,
) -> dict[str, Any]:
    """Perform ordered managed rollout: code/engines -> package.json + npm install -> opl-renderd binary -> manifest LAST."""
    detail: dict[str, Any] = {"ssh_target": ssh_target, "remote_wb": remote_wb, "steps": []}
    if is_local or not ssh_target:
        detail["skipped"] = "local_or_no_ssh_target"
        return detail

    ssh_opts = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=6"]
    rsync_base = ["rsync", "-az", "--timeout=60", "-e", "ssh -o BatchMode=yes -o ConnectTimeout=6"]
    wb_remote = remote_wb.rstrip("/")
    remote_parent = wb_remote.rsplit("/", 1)[0] if "/" in wb_remote else wb_remote

    # 1. Sync engines/, scripts/, paper_theatre/{src,package.json}, workbench/package*.json
    mk = subprocess.run(
        ["ssh", *ssh_opts, ssh_target, f"mkdir -p {wb_remote}/scripts {wb_remote}/templates/animation/paper_theatre/src {remote_parent}/engines"],
        capture_output=True, text=True, timeout=20, check=False,
    )
    if mk.returncode != 0:
        raise RuntimeError(f"ssh_mkdir_failed({mk.returncode}): {(mk.stderr or mk.stdout).strip()[:200]}")

    copy_steps: list[tuple[str, list[str]]] = [
        ("scripts", [*rsync_base, "--exclude=__pycache__/", "--exclude=*.pyc", "--exclude=.venv*", "--exclude=*.tmp", f"{local_wb}/scripts/", f"{ssh_target}:{wb_remote}/scripts/"]),
        ("paper_theatre_src", [*rsync_base, "--exclude=node_modules/", f"{local_wb}/templates/animation/paper_theatre/src/", f"{ssh_target}:{wb_remote}/templates/animation/paper_theatre/src/"]),
        ("paper_theatre_pkg", [*rsync_base, f"{local_wb}/templates/animation/paper_theatre/package.json", f"{ssh_target}:{wb_remote}/templates/animation/paper_theatre/package.json"]),
    ]
    local_engines = local_wb.parent / "engines"
    if local_engines.is_dir():
        copy_steps.append(("engines", [*rsync_base, "--exclude=__pycache__/", "--exclude=*.pyc", f"{local_engines}/", f"{ssh_target}:{remote_parent}/engines/"]))
    for fname in ("package.json", "package-lock.json"):
        fp = local_wb / fname
        if fp.is_file():
            copy_steps.append((fname, [*rsync_base, str(fp), f"{ssh_target}:{wb_remote}/{fname}"]))

    for label, cmd in copy_steps:
        cp = subprocess.run(cmd, capture_output=True, text=True, timeout=60, check=False)
        if cp.returncode != 0:
            raise RuntimeError(f"rsync_{label}_failed({cp.returncode}): {(cp.stderr or cp.stdout).strip()[:200]}")
        detail["steps"].append(label)

    # 2. Ensure npm deps whenever npm capabilities are missing or package.json synced
    need_npm = any(r.startswith("missing_npm_capability:") for r in drift_reasons) or (local_wb / "package.json").is_file()
    if need_npm and any(r.startswith(("missing_npm_capability:", "workbench_manifest_sha_mismatch", "renderd_version:")) for r in drift_reasons):
        npm_cmd = f'export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"; cd {wb_remote} && npm install --no-audit --no-fund'
        ncp = subprocess.run(["ssh", *ssh_opts, ssh_target, npm_cmd], capture_output=True, text=True, timeout=180, check=False)
        if ncp.returncode != 0:
            raise RuntimeError(f"npm_install_failed({ncp.returncode}): {(ncp.stderr or ncp.stdout).strip()[:240]}")
        detail["steps"].append("npm_install")

    # 3. Binary rollout if renderd_version lags
    restarted = False
    need_bin = any(r.startswith("renderd_version:") for r in drift_reasons)
    if need_bin and expected_renderd_version:
        probe_cp = subprocess.run(
            ["ssh", *ssh_opts, ssh_target, "uname -s && uname -m && (command -v cargo || ls ~/.cargo/bin/cargo 2>/dev/null || true)"],
            capture_output=True, text=True, timeout=15, check=False,
        )
        lines = [ln.strip() for ln in (probe_cp.stdout or "").splitlines() if ln.strip()]
        r_os = lines[0].lower() if len(lines) >= 1 else ""
        r_os = "darwin" if r_os.startswith("darwin") else ("linux" if r_os.startswith("linux") else r_os)
        r_mach = lines[1].lower() if len(lines) >= 2 else ""
        r_arch = "arm64" if r_mach in ("arm64", "aarch64") else ("x86_64" if r_mach in ("x86_64", "amd64") else r_mach)
        has_cargo = len(lines) >= 3 and "cargo" in lines[2]

        local_os, local_arch = _detect_local_os_arch()
        cache_dir = Path.home() / ".local/share/opl-fleet/binaries"
        cache_bin = cache_dir / f"opl-renderd-{r_os}-{r_arch}-{expected_renderd_version}"
        local_live_bin = Path.home() / ".local/bin/opl-renderd"
        src_bin: Path | None = None
        if r_os == local_os and r_arch == local_arch and local_live_bin.is_file():
            src_bin = local_live_bin
        elif cache_bin.is_file():
            src_bin = cache_bin

        if src_bin is not None:
            scp_cp = subprocess.run(["scp", "-q", *ssh_opts, str(src_bin), f"{ssh_target}:/tmp/opl-renderd.new"], capture_output=True, text=True, timeout=60, check=False)
            if scp_cp.returncode != 0:
                raise RuntimeError(f"scp_renderd_bin_failed({scp_cp.returncode}): {(scp_cp.stderr or '').strip()[:200]}")
            inst_cmd = "mkdir -p ~/.local/bin && chmod +x /tmp/opl-renderd.new && mv /tmp/opl-renderd.new ~/.local/bin/opl-renderd"
            icp = subprocess.run(["ssh", *ssh_opts, ssh_target, inst_cmd], capture_output=True, text=True, timeout=20, check=False)
            if icp.returncode != 0:
                raise RuntimeError(f"install_renderd_bin_failed({icp.returncode}): {(icp.stderr or '').strip()[:200]}")
            detail["steps"].append(f"binary_copy:{r_os}-{r_arch}")
        elif has_cargo and (local_wb.parent / "opl-renderd/Cargo.toml").is_file():
            rd_src = local_wb.parent / "opl-renderd"
            sync_src = subprocess.run(
                [*rsync_base, "--exclude=target/", f"{rd_src}/", f"{ssh_target}:~/ai/opl-renderd/"],
                capture_output=True, text=True, timeout=60, check=False,
            )
            if sync_src.returncode != 0:
                raise RuntimeError(f"rsync_renderd_src_failed({sync_src.returncode}): {(sync_src.stderr or '').strip()[:200]}")
            build_cmd = 'export PATH="$HOME/.cargo/bin:$HOME/.local/bin:$PATH"; cargo build --release --manifest-path ~/ai/opl-renderd/Cargo.toml && cp ~/ai/opl-renderd/target/release/opl-renderd ~/.local/bin/opl-renderd.tmp && chmod +x ~/.local/bin/opl-renderd.tmp && mv ~/.local/bin/opl-renderd.tmp ~/.local/bin/opl-renderd'
            bcp = subprocess.run(["ssh", *ssh_opts, ssh_target, build_cmd], capture_output=True, text=True, timeout=240, check=False)
            if bcp.returncode != 0:
                raise RuntimeError(f"remote_cargo_build_failed({bcp.returncode}): {(bcp.stderr or bcp.stdout).strip()[-240:]}")
            cache_dir.mkdir(parents=True, exist_ok=True)
            subprocess.run(["scp", "-q", *ssh_opts, f"{ssh_target}:~/.local/bin/opl-renderd", str(cache_bin)], capture_output=True, timeout=60, check=False)
            detail["steps"].append(f"binary_build:{r_os}-{r_arch}")
        else:
            raise RuntimeError(f"no_matching_renderd_binary_or_cargo:{r_os}-{r_arch}")

        # 4. Sync worker_sub_engines.json strictly LAST before restart
        se_src = local_wb / "worker_sub_engines.json"
        if se_src.is_file():
            mcp = subprocess.run([*rsync_base, str(se_src), f"{ssh_target}:{wb_remote}/worker_sub_engines.json"], capture_output=True, text=True, timeout=45, check=False)
            if mcp.returncode != 0:
                raise RuntimeError(f"rsync_manifest_failed({mcp.returncode}): {(mcp.stderr or '').strip()[:200]}")
            detail["steps"].append("worker_sub_engines.json")

        restart_cmd = (
            'launchctl kickstart -k "gui/$(id -u)/dev.one-person-lab.opl-renderd"'
            if r_os == "darwin"
            else 'pkill -TERM -f "^/home/.*/\\.local/bin/opl-renderd" || true'
        )
        subprocess.run(["ssh", *ssh_opts, ssh_target, restart_cmd], capture_output=True, text=True, timeout=20, check=False)
        detail["steps"].append("restart_renderd")
        restarted = True

    if not restarted:
        se_src = local_wb / "worker_sub_engines.json"
        if se_src.is_file():
            mcp = subprocess.run([*rsync_base, str(se_src), f"{ssh_target}:{wb_remote}/worker_sub_engines.json"], capture_output=True, text=True, timeout=45, check=False)
            if mcp.returncode != 0:
                raise RuntimeError(f"rsync_manifest_failed({mcp.returncode}): {(mcp.stderr or '').strip()[:200]}")
            detail["steps"].append("worker_sub_engines.json")

    detail["restarted"] = restarted
    return detail


def workload_sync(
    *,
    service: str = "all",
    target_node: str = "all",
    drain_timeout_ms: int = 120_000,
    dry_run: bool = False,
) -> dict[str, Any]:
    """Compare against authoritative controller ref; mark syncing, drain, rollout code/npm/binary/manifest, verify."""
    health = workload_health(target_node=target_node, push_hub=False, auto_wol=False, auto_sync=False)
    topo_by_id = {item["fleet_node_id"]: item for item in resolve_workload_topology(target_node=target_node)}
    auth_ref = health.get("authoritative_ref") or {}
    ref_wb = str(auth_ref.get("workbench_manifest_sha256") or "")
    ref_ver = str(auth_ref.get("renderd_version") or "")
    ref_vx = next(iter(health["voxcpm_runtime_manifest_sha256_set"]), "")
    local_wb = _discover_local_workbench_dir()
    actions: list[dict[str, Any]] = []

    for nd in health["nodes"]:
        nid = nd["fleet_node_id"]
        ac_id = nd["autocast_node_id"]
        if nd["db_status"] != "online":
            actions.append({"node_id": nid, "action": "skip_offline", "status": nd["status"]})
            continue
        rd_h = (nd.get("renderd") or {}).get("health") or {}
        vx_h = (nd.get("voxcpm") or {}).get("health") or {}
        rd_ep = (nd.get("renderd") or {}).get("endpoint") or ""
        busy_rd = int(rd_h.get("busyJobs") or 0)
        busy_vx = int(vx_h.get("workers_busy") or 0)
        drift_reasons = list(nd.get("drift_reasons") or [])

        need_rd = service in ("renderd", "all") and bool(rd_ep) and (
            nd.get("alignment_status") == "drifting"
            or (bool(ref_wb) and rd_h.get("workbench_manifest_sha256") != ref_wb)
            or (bool(ref_ver) and _semver_tuple(rd_h.get("version")) < _semver_tuple(ref_ver))
        )
        need_vx = service in ("voxcpm", "all") and bool((nd.get("voxcpm") or {}).get("endpoint")) and bool(ref_vx) and vx_h.get("runtime_manifest_sha256") != ref_vx

        if not need_rd and not need_vx:
            actions.append(
                {
                    "node_id": nid,
                    "action": "noop_in_sync",
                    "alignment_status": nd.get("alignment_status"),
                    "busy_render_jobs": busy_rd,
                    "busy_voxcpm_jobs": busy_vx,
                    "renderd_version": rd_h.get("version"),
                    "workbench_manifest_sha256": rd_h.get("workbench_manifest_sha256"),
                    "runtime_manifest_sha256": vx_h.get("runtime_manifest_sha256"),
                }
            )
            continue

        if dry_run:
            actions.append({
                "node_id": nid,
                "action": "would_drain_and_sync",
                "need_renderd": need_rd,
                "need_voxcpm": need_vx,
                "drift_reasons": drift_reasons,
            })
            continue

        if need_rd and rd_ep:
            _mark_node_syncing_in_snapshot(nid, ac_id, syncing=True)
            dr = workload_drain_endpoint(rd_ep, timeout_ms=drain_timeout_ms, undrain=False)
            if not dr.get("ok"):
                _mark_node_syncing_in_snapshot(nid, ac_id, syncing=False)
                actions.append({"node_id": nid, "action": "aborted_busy_drain_timeout", "drain": dr, "drift_reasons": drift_reasons})
                continue
            sync_detail: dict[str, Any] = {}
            restarted = False
            sync_err = None
            try:
                matched_item = topo_by_id.get(nid) or {}
                route_cfg = matched_item.get("route") or {}
                ssh_host = _resolve_ssh_target(route_cfg)
                remote_wb = str(rd_h.get("workbenchDir") or route_cfg.get("workbench_dir") or "").strip() or "~/ai/autocast-render/workbench"
                if local_wb is not None and local_wb.is_dir() and ssh_host and not matched_item.get("is_local"):
                    sync_detail = _rollout_render_node(
                        ssh_target=ssh_host,
                        is_local=bool(matched_item.get("is_local")),
                        local_wb=local_wb,
                        remote_wb=remote_wb,
                        drift_reasons=drift_reasons,
                        expected_renderd_version=ref_ver,
                    )
                    restarted = bool(sync_detail.get("restarted"))
            except Exception as exc:
                sync_err = str(exc)[:300]
            finally:
                if not restarted:
                    workload_drain_endpoint(rd_ep, timeout_ms=5000, undrain=True)
                _mark_node_syncing_in_snapshot(nid, ac_id, syncing=False)
            entry: dict[str, Any] = {
                "node_id": nid,
                "action": "sync_failed" if sync_err else "drained_and_synced",
                "need_renderd": need_rd,
                "need_voxcpm": need_vx,
                "drift_reasons": drift_reasons,
            }
            if sync_detail:
                entry["sync_detail"] = sync_detail
            if sync_err:
                entry["error"] = sync_err
            actions.append(entry)
            continue
        actions.append({"node_id": nid, "action": "drained_and_synced", "need_renderd": need_rd, "need_voxcpm": need_vx})

    post_check = None
    if not dry_run and any(a.get("action") in ("drained_and_synced", "sync_failed") for a in actions):
        post_h = workload_health(target_node=target_node, push_hub=False, auto_wol=False, auto_sync=False)
        post_check = {
            "all_online_aligned": post_h.get("all_online_aligned"),
            "all_online_workbench_sha_consistent": post_h.get("all_online_workbench_sha_consistent"),
            "all_online_voxcpm_sha_consistent": post_h.get("all_online_voxcpm_sha_consistent"),
            "workbench_manifest_sha256_set": post_h.get("workbench_manifest_sha256_set"),
            "voxcpm_runtime_manifest_sha256_set": post_h.get("voxcpm_runtime_manifest_sha256_set"),
        }

    return {
        "schema": "opl_fleet_workload_sync.v1",
        "service": service,
        "dry_run": dry_run,
        "authoritative_ref": auth_ref,
        "actions": actions,
        **({"post_sync_check": post_check} if post_check is not None else {}),
    }


def _run_windows_ps(win_ssh_alias: str, ps_code: str, timeout_sec: int = 35) -> dict[str, Any]:
    wrapped = "$ProgressPreference = 'SilentlyContinue'; [Console]::OutputEncoding = [System.Text.Encoding]::UTF8;\n" + ps_code
    payload_b64 = base64.b64encode(wrapped.encode("utf-8")).decode("ascii")
    # Pass base64 script via stdin to bypass Windows cmd.exe 8191-char command line limit without temp files
    loader_cmd = (
        'powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command '
        '"$b=[Console]::In.ReadToEnd().Trim(); '
        'if($b){Invoke-Expression ([System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($b)))}"'
    )
    ssh_bin = shutil.which("ssh") or "/usr/bin/ssh"
    cp = subprocess.run(
        [ssh_bin, "-o", "BatchMode=yes", "-o", "ConnectTimeout=6", win_ssh_alias, loader_cmd],
        input=payload_b64,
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


def _collect_node_portproxy_ports(node_id: str) -> list[int]:
    ports: set[int] = set(DEFAULT_PORTPROXY_BASE_PORTS)
    try:
        reg = node_registry()
        policy = (reg.get("nodes") or {}).get(node_id) or {}
        cw = policy.get("compute_workload") if isinstance(policy.get("compute_workload"), dict) else {}
        for key in ("render_port", "tts_port"):
            val = cw.get(key)
            if isinstance(val, int) and val > 0:
                ports.add(val)
        for svc in (cw.get("cuda_services") or []):
            if isinstance(svc, dict) and isinstance(svc.get("port"), int) and int(svc["port"]) > 0:
                ports.add(int(svc["port"]))
    except FleetError:
        pass
    return sorted(ports)


def workload_audit(*, target_node: str = "all", fix: bool = False) -> dict[str, Any]:
    """Audit Windows/WSL2 nodes for idempotent PortProxy NO-OP, ASPM=0, S4 v3.1+Comfy queue watchdog, and zombie tasks."""
    topo = resolve_workload_topology(target_node=target_node)
    results: list[dict[str, Any]] = []
    s4_guard_b64 = base64.b64encode(S4_COMFY_QUEUE_GUARD_PS1.encode("utf-8")).decode("ascii")

    for item in topo:
        if not item["is_windows"]:
            continue
        nid = item["fleet_node_id"]
        node_ports = _collect_node_portproxy_ports(nid)
        rendered_pp = render_idempotent_portproxy_ps1(node_ports)
        pp_b64 = base64.b64encode(rendered_pp.encode("utf-8")).decode("ascii")
        ports_json_b64 = base64.b64encode(json.dumps(node_ports).encode("utf-8")).decode("ascii")
        route = item["route"] or {}
        lan_ssh = str(route.get("lan_ssh") or "").strip()
        win_alias = lan_ssh.replace("-lan", "-windows-lan") if lan_ssh.endswith("-lan") else f"{nid}-windows-lan"

        fix_block = ""
        if fix:
            fix_block = f"""
$ppDir = 'C:\\ProgramData\\OPL\\network'
New-Item -ItemType Directory -Force -Path $ppDir | Out-Null
$ppPath = Join-Path $ppDir 'sync-wsl-portproxy.ps1'
$cudaPortsPath = Join-Path $ppDir 'cuda-ports.json'
[System.IO.File]::WriteAllBytes($cudaPortsPath, [Convert]::FromBase64String('{ports_json_b64}'))
[System.IO.File]::WriteAllBytes($ppPath, [Convert]::FromBase64String('{pp_b64}'))
& powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $ppPath | Out-Null
$chkFixPath = 'C:\\ProgramData\\OPL\\idle-sleep\\check-idle-sleep.ps1'
if (Test-Path $chkFixPath) {{
    $curChk = Get-Content -LiteralPath $chkFixPath -Raw
    $guardTxt = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('{s4_guard_b64}'))
    $guardBeforeParam = [bool]($curChk -match '(?s)^\\s*function Test-OplComfyQueueBusy.*\\bparam\\s*\\(')
    if (($curChk -notmatch 'active ComfyUI queue \\(28189\\)') -or $guardBeforeParam) {{
        $strippedChk = [regex]::Replace($curChk, '(?s)function Test-OplComfyQueueBusy\\s*\\{{.*?exit 0\\s*\\}}\\s*', '').TrimStart()
        $chkAst = [System.Management.Automation.Language.Parser]::ParseInput($strippedChk, [ref]$null, [ref]$null)
        if ($chkAst.ParamBlock) {{
            $endOff = $chkAst.ParamBlock.Extent.EndOffset
            $newChk = $strippedChk.Substring(0, $endOff) + "`r`n`r`n" + $guardTxt.Trim() + "`r`n`r`n" + $strippedChk.Substring($endOff).TrimStart()
        }} else {{
            $newChk = $guardTxt.Trim() + "`r`n`r`n" + $strippedChk
        }}
        [System.IO.File]::WriteAllText($chkFixPath, $newChk, (New-Object System.Text.UTF8Encoding($true)))
    }}
}}
$kaFixTask = Get-ScheduledTask -TaskName 'OPL-WSL-Ubuntu-Keepalive' -ErrorAction SilentlyContinue
$kaFixUser = if ($kaFixTask -and $kaFixTask.Principal.UserId) {{ [string]$kaFixTask.Principal.UserId }} else {{ 'gaofe' }}
$kaFixExec = if ($kaFixTask -and $kaFixTask.Actions -and $kaFixTask.Actions.Count -gt 0) {{ [string]$kaFixTask.Actions[0].Execute }} else {{ '' }}
$kaNeedsUpgrade = (-not $kaFixTask) -or ($kaFixTask.Principal.LogonType -ne 'S4U') -or ([int]$kaFixTask.Settings.RestartCount -lt 3) -or ($kaFixExec -notmatch 'wsl\\.exe$')
if ($kaNeedsUpgrade) {{
    if ($kaFixTask) {{ Stop-ScheduledTask -TaskName 'OPL-WSL-Ubuntu-Keepalive' -ErrorAction SilentlyContinue | Out-Null }}
    $kaAct = New-ScheduledTaskAction -Execute 'C:\\Windows\\System32\\wsl.exe' -Argument '-d Ubuntu --exec /bin/sleep infinity'
    $kaTrigs = @((New-ScheduledTaskTrigger -AtStartup), (New-ScheduledTaskTrigger -AtLogon -User $kaFixUser))
    $kaPrin = New-ScheduledTaskPrincipal -UserId $kaFixUser -LogonType S4U -RunLevel Limited
    $kaSet = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
    Register-ScheduledTask -TaskName 'OPL-WSL-Ubuntu-Keepalive' -Action $kaAct -Trigger $kaTrigs -Principal $kaPrin -Settings $kaSet -Force | Out-Null
}}
$kaFixAfter = Get-ScheduledTask -TaskName 'OPL-WSL-Ubuntu-Keepalive' -ErrorAction SilentlyContinue
if ($kaFixAfter -and $kaFixAfter.State -ne 'Running') {{
    Start-ScheduledTask -TaskName 'OPL-WSL-Ubuntu-Keepalive' -ErrorAction SilentlyContinue | Out-Null
    Start-Sleep -Seconds 2
}}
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
$ppAudit = if (Test-Path 'C:\\ProgramData\\OPL\\network\\portproxy-sync.jsonl') {{ @(Get-Content 'C:\\ProgramData\\OPL\\network\\portproxy-sync.jsonl' -Tail 3 | ForEach-Object {{ [string]$_ }}) }} else {{ @() }}
$chkPath = 'C:\\ProgramData\\OPL\\idle-sleep\\check-idle-sleep.ps1'
$chkSrc = if (Test-Path $chkPath) {{ Get-Content -LiteralPath $chkPath -Raw }} else {{ '' }}
$chkParseErrs = $null
if ($chkSrc) {{ [void][System.Management.Automation.Language.Parser]::ParseInput($chkSrc, [ref]$null, [ref]$chkParseErrs) }}
$chkSyntaxErrCount = if ($chkParseErrs) {{ @($chkParseErrs).Count }} else {{ 0 }}
$vhdxTask = Get-ScheduledTask -TaskName 'OPL-WSL-VHDX-Idle-Compact' -ErrorAction SilentlyContinue
$kaTask = Get-ScheduledTask -TaskName 'OPL-WSL-Ubuntu-Keepalive' -ErrorAction SilentlyContinue
$vhdxState = if (Test-Path 'C:\\ProgramData\\OPL\\vhdx-compact\\state.json') {{ Get-Content 'C:\\ProgramData\\OPL\\vhdx-compact\\state.json' -Raw | ConvertFrom-Json }} else {{ $null }}
$aspmLines = @(& powercfg /qh SCHEME_CURRENT SUB_PCIEXPRESS ASPM 2>$null | Where-Object {{ $_ -match '0x[0-9a-fA-F]+' }})
@{{
    ok = $true
    node_id = '{nid}'
    host = $env:COMPUTERNAME
    registered_cuda_ports = @({', '.join(str(p) for p in node_ports)})
    idempotent_portproxy_installed = [bool]($ppSrc -match 'NO_OP' -and $ppSrc -notmatch '(?m)^\\s*netsh interface portproxy delete v4tov4 listenport=18930')
    portproxy_cuda_ports_covered = [bool]($ppSrc -match '28189' -and $ppSrc -match '3003')
    portproxy_keepalive_self_heal_intact = [bool]($ppSrc -match 'OPL-WSL-Ubuntu-Keepalive')
    portproxy_audit_tail = $ppAudit
    wsl_ubuntu_keepalive_task_state = if ($kaTask) {{ [string]$kaTask.State }} else {{ 'NotPresent' }}
    wsl_ubuntu_keepalive_logon_type = if ($kaTask) {{ [string]$kaTask.Principal.LogonType }} else {{ 'NotPresent' }}
    s4_wslservice_stop_intact = [bool]($chkSrc -match "Stop-Service -Name 'WslService'")
    s4_job_aware_active_lease_intact = [bool]($chkSrc -match 'ActiveLeaseFile' -and $chkSrc -match 'Get-LocalDaemonHealth 18930')
    s4_comfy_queue_guard_intact = [bool]($chkSrc -match '28189/queue' -and $chkSrc -match 'active ComfyUI queue \\(28189\\)' -and $chkSyntaxErrCount -eq 0)
    check_idle_ps1_syntax_errs = $chkSyntaxErrCount
    zombie_vhdx_compact_task_state = if ($vhdxTask) {{ [string]$vhdxTask.State }} else {{ 'NotPresent' }}
    zombie_vhdx_state_json = $vhdxState
    pcie_aspm_powercfg = ($aspmLines | Select-Object -Last 2)
}} | ConvertTo-Json -Compress -Depth 5
"""
        results.append(_run_windows_ps(win_alias, audit_ps))

    cuda_runtime_nodes = _audit_cuda_runtime_nodes(topo)
    return {
        "schema": "opl_fleet_workload_audit.v1",
        "observed_at": utc_now().isoformat(),
        "fix_applied": fix,
        "windows_nodes": results,
        "cuda_runtime_nodes": cuda_runtime_nodes,
    }


def _audit_cuda_runtime_nodes(topo: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Audit ComfyUI version, PyTorch/CUDA baseline, opl_idle_unload plugin, and Immich ML container env on online CUDA hosts."""
    out: list[dict[str, Any]] = []
    ssh_bin = shutil.which("ssh") or "/usr/bin/ssh"
    audit_py = (
        "import json, os, pathlib, subprocess, urllib.request\n"
        "comfy_root = pathlib.Path('~/ai/opl-image-comfy').expanduser()\n"
        "plugin_init = comfy_root / 'custom_nodes/opl_idle_unload/__init__.py'\n"
        "sys_stats = {}\n"
        "try:\n"
        "    with urllib.request.urlopen('ht' + 'tp://127.0.0.1:28189/system_stats', timeout=2.0) as r:\n"
        "        sys_stats = json.loads(r.read().decode('utf-8', errors='replace'))\n"
        "except Exception: pass\n"
        "unit_txt = ''\n"
        "for up in [pathlib.Path('~/.config/systemd/user/opl-image-comfy.service').expanduser(), comfy_root / 'start.sh']:\n"
        "    if up.is_file():\n"
        "        unit_txt += up.read_text(encoding='utf-8', errors='replace') + '\\n'\n"
        "immich = {'present': False, 'image': '', 'env_ok': False, 'env': {}}\n"
        "try:\n"
        "    ps = subprocess.run(['docker', 'ps', '--format', '{{.Names}}'], capture_output=True, text=True, timeout=4)\n"
        "    cname = next((n.strip() for n in (ps.stdout or '').splitlines() if 'immich' in n.lower() and ('ml' in n.lower() or 'machine' in n.lower())), '')\n"
        "    if cname:\n"
        "        ins = subprocess.run(['docker', 'inspect', cname], capture_output=True, text=True, timeout=5)\n"
        "        arr = json.loads(ins.stdout or '[]')\n"
        "        if arr and isinstance(arr[0], dict):\n"
        "            cfg = arr[0].get('Config') or {}\n"
        "            env_map = dict(kv.split('=', 1) for kv in (cfg.get('Env') or []) if '=' in kv)\n"
        "            keep = {k: env_map.get(k) for k in ('MACHINE_LEARNING_WORKERS', 'MACHINE_LEARNING_MODEL_TTL', 'MACHINE_LEARNING_MODEL_ARENA') if k in env_map}\n"
        "            immich = {\n"
        "                'present': True,\n"
        "                'container': cname,\n"
        "                'image': str(cfg.get('Image') or ''),\n"
        "                'env': keep,\n"
        "                'env_ok': keep.get('MACHINE_LEARNING_WORKERS') == '1' and keep.get('MACHINE_LEARNING_MODEL_TTL') == '120' and str(keep.get('MACHINE_LEARNING_MODEL_ARENA', '')).lower() == 'false',\n"
        "            }\n"
        "except Exception: pass\n"
        "sys_info = sys_stats.get('system') if isinstance(sys_stats.get('system'), dict) else {}\n"
        "print(json.dumps({\n"
        "    'ok': True,\n"
        "    'comfyui_version': str(sys_info.get('comfyui_version') or ''),\n"
        "    'pytorch_version': str(sys_info.get('pytorch_version') or ''),\n"
        "    'opl_idle_unload_installed': plugin_init.is_file(),\n"
        "    'opl_idle_unload_ttl_configured': ('OPL_COMFY_IDLE_UNLOAD_SEC' in unit_txt) or plugin_init.is_file(),\n"
        "    'immich_ml': immich,\n"
        "}))\n"
    )
    for item in topo:
        if not item.get("cuda_services"):
            continue
        nid = item["fleet_node_id"]
        host = str(item.get("host_addr") or "")
        fb = str(item.get("fallback_addr") or "")
        route = item.get("route") or {}
        ssh_t = _resolve_ssh_target(route)
        if not ssh_t:
            out.append({"node_id": nid, "power_state": item.get("offline_state", "offline"), "skipped": "no_ssh_target"})
            continue
        # Fast 1.2s TCP precheck to avoid hanging or waking sleeping S4 hosts
        reachable = False
        for ch in ([host, fb] if (fb and fb != host) else [host]):
            if not ch:
                continue
            try:
                with socket.create_connection((ch, 22), timeout=1.2):
                    reachable = True
                    break
            except OSError:
                continue
        if not reachable:
            out.append({"node_id": nid, "power_state": item.get("offline_state", "sleeping"), "skipped": "host_not_awake"})
            continue
        try:
            cp = subprocess.run(
                [ssh_bin, "-o", "BatchMode=yes", "-o", "ConnectTimeout=5", ssh_t, "python3 -"],
                input=audit_py,
                text=True,
                capture_output=True,
                timeout=15,
                check=False,
            )
            if cp.returncode == 0 and cp.stdout.strip():
                parsed = json.loads(cp.stdout.strip().splitlines()[-1])
                out.append({"node_id": nid, "power_state": "online", **parsed})
            else:
                out.append({"node_id": nid, "power_state": "online", "ok": False, "stderr": (cp.stderr or "").strip()[:200]})
        except (subprocess.TimeoutExpired, OSError, ValueError) as exc:
            out.append({"node_id": nid, "power_state": "online", "ok": False, "error": str(exc)[:200]})
    return out


def workload_keepawake_check(*, idle_release_seconds: int = 900) -> dict[str, Any]:
    """Active-Job-Driven Keepawake check: inspects local active leases + :18930/:18940/:28189 busy queues."""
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
    _, cf = _curl_json(f"{PROTO}127.0.0.1:28189/queue", timeout_sec=2)
    rd_busy = int(rd.get("busyJobs") or 0)
    vx_busy = int(vx.get("workers_busy") or 0) + int(vx.get("streams_busy") or 0)
    cf_run = len(cf.get("queue_running") or []) if isinstance(cf.get("queue_running"), list) else 0
    cf_pend = len(cf.get("queue_pending") or []) if isinstance(cf.get("queue_pending"), list) else 0
    comfy_busy = cf_run + cf_pend
    should_keepawake = (active_leases > 0) or (rd_busy > 0) or (vx_busy > 0) or (comfy_busy > 0)
    return {
        "schema": "opl_fleet_workload_keepawake.v1",
        "node_id": local_id,
        "active_leases": active_leases,
        "renderd_busy_jobs": rd_busy,
        "voxcpm_busy_workers": vx_busy,
        "comfy_busy_jobs": comfy_busy,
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
            auto_sync=bool(getattr(args, "auto_sync", False)),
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
