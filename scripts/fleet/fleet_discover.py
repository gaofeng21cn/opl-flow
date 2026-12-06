"""Semi-automatic Zero-Trust node discovery (`opl-fleet discover`) combining Tailscale & LAN mDNS.

Bridges Ferry-style LAN mDNS (`_opl-fleet-agent._tcp`, `_ambient-ops._tcp`, `_ssh._tcp`)
and Tailscale peer status with OPL Fleet's explicit Zero-Trust `nodes.json` + `routes.json` boundary.
"""

from __future__ import annotations

import datetime as dt
import json
import os
from pathlib import Path
import platform
import re
import shutil
import subprocess
from typing import Any

from . import fleet_common
from .fleet_common import AVAILABILITY_POLICIES, FleetError, atomic_json, normalize_node_id, utc_now
from .fleet_control import node_registry
from .fleet_runner import read_routes

DISCOVERY_SCHEMA = "opl_fleet_discovery.v1"

MDNS_SERVICE_TYPES: tuple[str, ...] = (
    "_opl-fleet-agent._tcp",
    "_ambient-ops._tcp",
    "_ssh._tcp",
)


def _probe_tailscale_peers(timeout_seconds: float = 3.0) -> dict[str, dict[str, Any]]:
    """Return normalized peer map from `tailscale status --json` (fail-open if unavailable)."""
    ts_bin = shutil.which("tailscale") or (
        "/Applications/Tailscale.app/Contents/MacOS/Tailscale"
        if Path("/Applications/Tailscale.app/Contents/MacOS/Tailscale").is_file()
        else None
    )
    if not ts_bin:
        return {}
    try:
        completed = subprocess.run(
            [ts_bin, "status", "--json"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout_seconds,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        return {}
    if completed.returncode != 0 or not completed.stdout.strip():
        return {}
    try:
        payload = json.loads(completed.stdout)
    except json.JSONDecodeError:
        return {}
    if not isinstance(payload, dict):
        return {}

    peers: dict[str, dict[str, Any]] = {}
    entries: list[tuple[bool, Any]] = [(True, payload.get("Self"))]
    peer_map = payload.get("Peer")
    if isinstance(peer_map, dict):
        entries.extend((False, v) for v in peer_map.values())

    for is_self, raw in entries:
        if not isinstance(raw, dict):
            continue
        dns_name = str(raw.get("DNSName") or "").strip().rstrip(".")
        short_dns = dns_name.split(".")[0] if dns_name else ""
        host_name = str(raw.get("HostName") or "").strip()
        candidate_raw = short_dns or host_name
        if not candidate_raw or candidate_raw.lower() in {"localhost", "iphone", "ipad"}:
            # Skip non-compute mobile handsets unless explicitly named like a host
            if candidate_raw.lower() in {"iphone", "ipad"}:
                continue
        try:
            nid = normalize_node_id(candidate_raw)
        except FleetError:
            continue
        os_name = str(raw.get("OS") or "").strip().lower()
        if os_name in {"ios", "tvos"}:
            continue
        ts_ips = [
            str(ip)
            for ip in (raw.get("TailscaleIPs") or [])
            if isinstance(ip, str) and ip
        ]
        peers[nid] = {
            "node_id": nid,
            "is_self": is_self,
            "hostname": host_name or nid,
            "tailscale_dns": dns_name or None,
            "tailscale_host": short_dns or host_name or nid,
            "tailscale_ips": ts_ips,
            "os": os_name or None,
            "online": bool(raw.get("Online")),
            "last_seen": str(raw.get("LastSeen") or "") or None,
        }
    return peers


def _probe_mdns_services(timeout_seconds: float = 1.2) -> dict[str, set[str]]:
    """Best-effort bounded LAN mDNS browse (macOS `dns-sd -B` or Linux `avahi-browse`)."""
    discovered: dict[str, set[str]] = {}
    sys_name = platform.system().lower()
    if sys_name == "darwin" and shutil.which("dns-sd"):
        for svc in MDNS_SERVICE_TYPES:
            proc: subprocess.Popen[str] | None = None
            try:
                proc = subprocess.Popen(
                    ["dns-sd", "-B", svc, "local."],
                    stdout=subprocess.PIPE,
                    stderr=subprocess.DEVNULL,
                    text=True,
                    encoding="utf-8",
                    errors="replace",
                )
                try:
                    out, _ = proc.communicate(timeout=max(0.25, timeout_seconds / len(MDNS_SERVICE_TYPES)))
                except subprocess.TimeoutExpired:
                    proc.kill()
                    out, _ = proc.communicate(timeout=0.5)
            except OSError:
                out = ""
            finally:
                if proc is not None and proc.poll() is None:
                    proc.kill()
            for line in out.splitlines():
                if "Add" not in line or svc.split(".")[0] not in line:
                    continue
                parts = line.split()
                if len(parts) < 7:
                    continue
                instance_name = " ".join(parts[6:]).strip()
                try:
                    nid = normalize_node_id(instance_name.split(".")[0])
                except FleetError:
                    continue
                discovered.setdefault(nid, set()).add(svc)
    elif sys_name == "linux" and shutil.which("avahi-browse"):
        try:
            completed = subprocess.run(
                ["avahi-browse", "-apt", "--no-db-lookup"],
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=timeout_seconds,
                check=False,
            )
            for line in completed.stdout.splitlines():
                cols = line.split(";")
                if len(cols) >= 5 and cols[0] in {"+", "="}:
                    svc = cols[4].strip()
                    if svc in MDNS_SERVICE_TYPES:
                        try:
                            nid = normalize_node_id(cols[3].split(".")[0])
                            discovered.setdefault(nid, set()).add(svc)
                        except FleetError:
                            continue
        except (OSError, subprocess.TimeoutExpired):
            pass
    return discovered


def _ssh_config_aliases() -> set[str]:
    """Read Host aliases from ~/.ssh/config (without exposing HostName/IP values)."""
    cfg = Path.home() / ".ssh/config"
    if not cfg.is_file():
        return set()
    aliases: set[str] = set()
    try:
        for raw_line in cfg.read_text(encoding="utf-8", errors="replace").splitlines():
            stripped = raw_line.strip()
            if not stripped or stripped.startswith("#"):
                continue
            match = re.match(r"^Host\s+(.+)$", stripped, re.IGNORECASE)
            if not match:
                continue
            for token in match.group(1).split():
                if "*" in token or "?" in token or token.startswith("!"):
                    continue
                aliases.add(token.strip())
    except OSError:
        return set()
    return aliases


def _infer_labels_from_os(os_name: str | None) -> list[str]:
    lowered = (os_name or "").lower()
    if lowered in {"macos", "darwin"}:
        return ["development", "macos"]
    if lowered == "windows":
        return ["development", "windows", "wsl"]
    if lowered == "linux":
        return ["development", "linux"]
    return ["development"]


def discover_fleet_topology(
    *,
    include_mdns: bool = True,
    mdns_timeout_seconds: float = 1.0,
) -> dict[str, Any]:
    """Discover enrolled nodes, route-missing nodes, and unregistered Tailnet/LAN candidates."""
    reg = node_registry()
    nodes_map = dict(reg.get("nodes") or {})
    try:
        routes_doc = read_routes()
        routes_map = dict(routes_doc.get("routes") or {})
    except FleetError:
        routes_map = {}

    local_id = fleet_common.node_identity()
    ts_peers = _probe_tailscale_peers()
    mdns_map = _probe_mdns_services(timeout_seconds=mdns_timeout_seconds) if include_mdns else {}
    ssh_aliases = _ssh_config_aliases()

    all_ids = sorted(set(nodes_map.keys()) | set(ts_peers.keys()) | set(mdns_map.keys()))
    enrolled_ready: list[dict[str, Any]] = []
    route_missing: list[dict[str, Any]] = []
    candidates: list[dict[str, Any]] = []

    for nid in all_ids:
        policy = nodes_map.get(nid)
        route = routes_map.get(nid)
        ts_info = ts_peers.get(nid)
        mdns_svcs = sorted(mdns_map.get(nid) or ())
        has_ssh_alias = nid in ssh_aliases
        is_local = (nid == local_id) or bool(ts_info and ts_info.get("is_self")) or bool(route and route.get("local"))

        suggested_route: dict[str, Any] = {}
        if is_local:
            suggested_route["local"] = True
        else:
            suggested_route["ssh"] = nid
        if ts_info and ts_info.get("tailscale_host"):
            suggested_route["tailscale_host"] = ts_info["tailscale_host"]
        if mdns_svcs and not is_local:
            suggested_route["network_tier"] = "lan"

        entry_base = {
            "node_id": nid,
            "is_local": is_local,
            "tailscale_online": ts_info["online"] if ts_info else None,
            "os": ts_info.get("os") if ts_info else None,
            "mdns_services": mdns_svcs,
            "ssh_config_alias_present": has_ssh_alias,
            "fleet_agent_beacon": "_opl-fleet-agent._tcp" in mdns_svcs,
        }

        if isinstance(policy, dict) and policy.get("approved") is True:
            enriched = {
                **entry_base,
                "display_name": policy.get("display_name") or nid,
                "availability_policy": policy.get("availability_policy") or "on_demand",
                "route_configured": bool(route),
                "suggested_route": suggested_route if not route else None,
            }
            if route:
                enrolled_ready.append({**enriched, "state": "enrolled_ready"})
            else:
                route_missing.append({**enriched, "state": "enrolled_route_missing"})
        else:
            os_hint = ts_info.get("os") if ts_info else None
            candidates.append(
                {
                    **entry_base,
                    "state": "candidate_unregistered",
                    "already_in_nodes_unapproved": nid in nodes_map,
                    "suggested_labels": _infer_labels_from_os(os_hint),
                    "suggested_route": suggested_route,
                    "approve_hint": f"opl-fleet discover --approve {nid} --site home --prefer general",
                }
            )

    return {
        "schema": DISCOVERY_SCHEMA,
        "observed_at": utc_now().astimezone(dt.timezone.utc).isoformat(),
        "local_node_id": local_id,
        "counts": {
            "enrolled_ready": len(enrolled_ready),
            "enrolled_route_missing": len(route_missing),
            "candidate_unregistered": len(candidates),
            "tailscale_peers_seen": len(ts_peers),
            "mdns_hosts_seen": len(mdns_map),
        },
        "enrolled_ready": enrolled_ready,
        "enrolled_route_missing": route_missing,
        "candidates": candidates,
    }


def _writable_routes_target() -> Path:
    routes_path, is_external = fleet_common.effective_routes_source()
    if is_external:
        raise FleetError("cannot mutate external read-only --routes override")
    if routes_path == fleet_common.LEGACY_ROUTES_PATH and not fleet_common.DEFAULT_ROUTES_PATH.exists():
        return fleet_common.DEFAULT_ROUTES_PATH
    return routes_path


def sync_discovered_routes(*, topology: dict[str, Any] | None = None) -> dict[str, Any]:
    """Auto-populate missing `routes.json` (0600) entries for already-approved Fleet nodes."""
    topo = topology or discover_fleet_topology()
    target_path = _writable_routes_target()
    existing_doc: dict[str, Any] = {"schema": "codex_fleet_routes.v1", "routes": {}}
    if target_path.is_file():
        existing_doc = fleet_common.read_json(target_path)
    routes_map = dict(existing_doc.get("routes") or {})

    added: list[str] = []
    for item in topo.get("enrolled_route_missing") or []:
        nid = str(item["node_id"])
        suggested = item.get("suggested_route")
        if nid not in routes_map and isinstance(suggested, dict) and suggested:
            routes_map[nid] = suggested
            added.append(nid)

    if added:
        next_doc = {
            **existing_doc,
            "schema": str(existing_doc.get("schema") or "codex_fleet_routes.v1"),
            "routes": routes_map,
        }
        atomic_json(target_path, next_doc, mode=0o600, sort_keys=True, ensure_ascii=False)

    return {
        "schema": "opl_fleet_route_sync.v1",
        "routes_path": str(target_path),
        "added_routes": added,
        "added_count": len(added),
    }


def approve_discovered_candidate(
    candidate_id: str,
    *,
    display_name: str | None = None,
    site: str = "home",
    network_tier: str = "lan",
    availability_policy: str = "on_demand",
    prefer: str = "",
    labels: str = "",
    priority: int = 500,
    ssh_alias: str | None = None,
    include_mdns: bool = False,
) -> dict[str, Any]:
    """Tailscale-style 1-step node approval: enrolls into Instance `nodes.json` + writes `routes.json` (0600)."""
    nid = normalize_node_id(candidate_id)
    if availability_policy not in AVAILABILITY_POLICIES:
        raise FleetError(f"unsupported availability policy: {availability_policy}")
    if network_tier not in {"lan", "wan", "remote_unreliable"}:
        raise FleetError(f"unsupported network_tier: {network_tier}")
    if not 0 <= priority <= 1000:
        raise FleetError("priority must be between 0 and 1000")
    if not re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,31}", site):
        raise FleetError("site must match [a-z0-9][a-z0-9_-]{0,31}")

    topo = discover_fleet_topology(include_mdns=include_mdns)
    matched_candidate = next(
        (
            item
            for group in ("candidates", "enrolled_route_missing", "enrolled_ready")
            for item in (topo.get(group) or [])
            if item.get("node_id") == nid
        ),
        None,
    )

    nodes_path = fleet_common.CONTROL_ROOT / "nodes.json"
    if not nodes_path.is_file():
        raise FleetError(f"Instance nodes.json not found: {nodes_path}")
    raw_nodes_doc = fleet_common.read_json(nodes_path)
    nodes_map = dict(raw_nodes_doc.get("nodes") or {})

    prefer_list = sorted(fleet_common.parse_requirements(prefer)) if prefer else []
    explicit_labels = sorted(fleet_common.parse_requirements(labels)) if labels else []
    inferred_labels = list((matched_candidate or {}).get("suggested_labels") or ["development"])
    merged_labels = sorted(set(explicit_labels or inferred_labels))

    prev_entry = nodes_map.get(nid) if isinstance(nodes_map.get(nid), dict) else {}
    prev_sched = prev_entry.get("scheduling") if isinstance(prev_entry.get("scheduling"), dict) else {}

    resolved_display = (display_name or prev_entry.get("display_name") or nid).strip()[:120]
    nodes_map[nid] = {
        **prev_entry,
        "approved": True,
        "display_name": resolved_display,
        "availability_policy": availability_policy,
        "labels": sorted(set(prev_entry.get("labels") or []) | set(merged_labels)),
        "notes": list(prev_entry.get("notes") or []),
        "scheduling": {
            "requires_ac": bool(prev_sched.get("requires_ac", False)),
            "min_free_gb": int(prev_sched.get("min_free_gb", 80)),
            "occupancy_required": bool(prev_sched.get("occupancy_required", False)),
            "idle_threshold_seconds": int(prev_sched.get("idle_threshold_seconds", 300)),
            "work_volume_required": bool(prev_sched.get("work_volume_required", False)),
            **prev_sched,
            "priority": int(priority),
            "site": site,
            "network_tier": network_tier,
            "preferred_for": prefer_list if prefer else list(prev_sched.get("preferred_for") or []),
        },
    }
    desired_unreg = [
        x for x in (raw_nodes_doc.get("desired_unregistered") or []) if x != nid
    ]
    next_nodes_doc = {
        **raw_nodes_doc,
        "nodes": nodes_map,
        "desired_unregistered": desired_unreg,
    }
    # Validate via canonical node_registry schema before persisting
    temp_check_dir = nodes_path.parent
    existing_mode = (nodes_path.stat().st_mode & 0o777) if os.name != "nt" else 0o644
    atomic_json(nodes_path, next_nodes_doc, mode=existing_mode or 0o644, sort_keys=False, ensure_ascii=False)
    # Verify readability via canonical validator
    node_registry(control_root=temp_check_dir)

    # Ensure route entry in routes.json (0600)
    routes_target = _writable_routes_target()
    routes_doc: dict[str, Any] = {"schema": "codex_fleet_routes.v1", "routes": {}}
    if routes_target.is_file():
        routes_doc = fleet_common.read_json(routes_target)
    routes_map = dict(routes_doc.get("routes") or {})
    if nid not in routes_map or ssh_alias:
        base_route = dict((matched_candidate or {}).get("suggested_route") or {})
        if nid == fleet_common.node_identity():
            base_route = {"local": True}
        else:
            base_route["ssh"] = ssh_alias or base_route.get("ssh") or nid
            base_route["network_tier"] = network_tier
        routes_map[nid] = {**(routes_map.get(nid) or {}), **base_route}
        atomic_json(
            routes_target,
            {**routes_doc, "schema": "codex_fleet_routes.v1", "routes": routes_map},
            mode=0o600,
            sort_keys=True,
            ensure_ascii=False,
        )

    return {
        "schema": "opl_fleet_candidate_approval.v1",
        "node_id": nid,
        "display_name": resolved_display,
        "approved": True,
        "site": site,
        "network_tier": network_tier,
        "availability_policy": availability_policy,
        "preferred_for": nodes_map[nid]["scheduling"]["preferred_for"],
        "nodes_path": str(nodes_path),
        "routes_path": str(routes_target),
    }
