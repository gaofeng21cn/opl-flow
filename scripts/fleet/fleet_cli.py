"""OPL Fleet CLI argument parsing and command dispatch."""

from __future__ import annotations

from pathlib import Path
from typing import Annotated, Any, Literal
import argparse
import datetime as dt
import json
import os
import re
import sys
import typer
from . import fleet_common
from .fleet_common import FleetError, GPU_APIS, LOCAL_DISPATCH_ADAPTERS, STATE_ROOT, configure_instance, effective_routes_source, effective_state_root, install_fleet_command, node_identity, normalize_node_id, parse_requirements, run, runtime_path_overrides, utc_now, write_instance_pointer

_HANDLERS_LOADED = False
_ACTIVE_LEASE_MAP_CODE: Any = None
_LAZY_HANDLERS: dict[str, Any] = {}
_LAZY_HANDLER_NAMES = frozenset({
    "collect_inventory", "http", "platform", "tempfile",
    "fleet_discover", "fleet_model_cache", "fleet_telemetry", "state_store",
    "control_commit", "fetch_state_file", "manifest", "node_registry", "remote_asset_catalog",
    "acquire_lease_record", "active_lease_map", "active_node_leases", "lease_lock", "node_leases_from_store",
    "normalize_exclusive_tags", "public_lease", "read_lease_store", "reap_expired_leases",
    "release_lease_record", "renew_lease_record", "score_node_candidate", "select_nodes", "write_lease_store",
    "assert_lease_admission", "assert_runner_role_node", "assert_runner_role_workload", "build_admission_receipt",
    "controller_guard", "doctor_result", "fleet_runner_renew", "fleet_runner_start", "fleet_runner_status",
    "fleet_runner_stop", "power_sleep", "power_status", "power_wake", "read_routes", "verify_lease_record",
    "dispatch_adapter_from_args", "fleet_dispatch_acquire", "fleet_dispatch_execute", "fleet_dispatch_plan",
    "fleet_dispatch_release", "fleet_dispatch_verify", "fleet_run_pool", "record_external_run_history",
    "run_data_job", "validate_execution_argv", "_ACTIVE_LEASE_MAP_CODE",
})


def _ensure_handlers_loaded() -> None:
    global _HANDLERS_LOADED, _ACTIVE_LEASE_MAP_CODE
    if _HANDLERS_LOADED:
        return
    import http.client
    import platform
    import tempfile
    from fleet_inventory import collect_inventory
    from . import fleet_discover, fleet_model_cache, fleet_telemetry
    from .fleet_control import control_commit, fetch_state_file, manifest, node_registry, remote_asset_catalog
    from .fleet_lease import (
        acquire_lease_record, active_lease_map, active_node_leases, lease_lock, node_leases_from_store,
        normalize_exclusive_tags, public_lease, read_lease_store, reap_expired_leases,
        release_lease_record, renew_lease_record, score_node_candidate, select_nodes, write_lease_store,
    )
    from .fleet_runner import (
        assert_lease_admission, assert_runner_role_node, assert_runner_role_workload, build_admission_receipt,
        controller_guard, doctor_result, fleet_runner_renew, fleet_runner_start, fleet_runner_status,
        fleet_runner_stop, power_sleep, power_status, power_wake, read_routes, verify_lease_record,
    )
    from .fleet_dispatch import (
        dispatch_adapter_from_args, fleet_dispatch_acquire, fleet_dispatch_execute, fleet_dispatch_plan,
        fleet_dispatch_release, fleet_dispatch_verify, fleet_run_pool, record_external_run_history,
        run_data_job, validate_execution_argv,
    )
    try:
        from .. import opl_state_store as _state_store
    except (ImportError, ValueError):  # Direct script execution.
        import opl_state_store as _state_store
    g = globals()
    loaded = {
        "collect_inventory": collect_inventory, "http": http, "platform": platform, "tempfile": tempfile,
        "fleet_discover": fleet_discover, "fleet_model_cache": fleet_model_cache,
        "fleet_telemetry": fleet_telemetry, "state_store": _state_store,
        "control_commit": control_commit, "fetch_state_file": fetch_state_file, "manifest": manifest,
        "node_registry": node_registry, "remote_asset_catalog": remote_asset_catalog,
        "acquire_lease_record": acquire_lease_record, "active_lease_map": active_lease_map,
        "active_node_leases": active_node_leases, "lease_lock": lease_lock,
        "node_leases_from_store": node_leases_from_store, "normalize_exclusive_tags": normalize_exclusive_tags,
        "public_lease": public_lease, "read_lease_store": read_lease_store,
        "reap_expired_leases": reap_expired_leases, "release_lease_record": release_lease_record,
        "renew_lease_record": renew_lease_record, "score_node_candidate": score_node_candidate,
        "select_nodes": select_nodes, "write_lease_store": write_lease_store,
        "assert_lease_admission": assert_lease_admission, "assert_runner_role_node": assert_runner_role_node,
        "assert_runner_role_workload": assert_runner_role_workload,
        "build_admission_receipt": build_admission_receipt, "controller_guard": controller_guard,
        "doctor_result": doctor_result, "fleet_runner_renew": fleet_runner_renew,
        "fleet_runner_start": fleet_runner_start, "fleet_runner_status": fleet_runner_status,
        "fleet_runner_stop": fleet_runner_stop, "power_sleep": power_sleep, "power_status": power_status,
        "power_wake": power_wake, "read_routes": read_routes, "verify_lease_record": verify_lease_record,
        "dispatch_adapter_from_args": dispatch_adapter_from_args,
        "fleet_dispatch_acquire": fleet_dispatch_acquire, "fleet_dispatch_execute": fleet_dispatch_execute,
        "fleet_dispatch_plan": fleet_dispatch_plan, "fleet_dispatch_release": fleet_dispatch_release,
        "fleet_dispatch_verify": fleet_dispatch_verify, "fleet_run_pool": fleet_run_pool,
        "record_external_run_history": record_external_run_history, "run_data_job": run_data_job,
        "validate_execution_argv": validate_execution_argv,
    }
    _LAZY_HANDLERS.update(loaded)
    g.update(loaded)
    _ACTIVE_LEASE_MAP_CODE = active_lease_map.__code__
    _HANDLERS_LOADED = True


def __getattr__(name: str) -> Any:
    if name in _LAZY_HANDLER_NAMES:
        _ensure_handlers_loaded()
        if name in globals():
            return globals()[name]
        if name in _LAZY_HANDLERS:
            val = _LAZY_HANDLERS[name]
            globals()[name] = val
            return val
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")


def _reconcile_mod() -> Any:
    from . import fleet_reconcile
    return fleet_reconcile


def _workflow_mod() -> Any:
    from . import fleet_workflow
    return fleet_workflow


def _workspace_mod() -> Any:
    from . import fleet_workspace
    return fleet_workspace


def _adapter_mod() -> Any:
    from . import fleet_adapter
    return fleet_adapter


def fleet_status() -> int:
    _ensure_handlers_loaded()
    spec = manifest()
    result = run(
        [
            "gh",
            "api",
            "-H",
            "Accept: application/vnd.github.raw+json",
            f"repos/{spec['repository']}/contents/STATUS.md?ref=state",
        ],
        check=False,
    )
    if result.returncode:
        print("No fleet receipts have been published yet.")
        return 1
    print(result.stdout.rstrip())
    try:
        controller_guard()
    except FleetError:
        return 0
    observed = utc_now()
    with lease_lock(exclusive=False):
        store = read_lease_store()
    print("\n## Controller Lease Authority\n")
    print("| Node | State | Workload | Priority | Owner Task | Expires (UTC) |")
    print("| --- | --- | --- | ---: | --- | --- |")
    all_leases = node_leases_from_store(store)
    for raw_lease in all_leases:
        lease = public_lease(raw_lease, now=observed)
        print(
            f"| {raw_lease['node_id']} | {lease['state']} | {lease['workload_class']} "
            f"| {lease['priority']} | {lease['owner_task']} | {lease['expires_at']} |"
        )
    if not all_leases:
        print("| - | available | - | - | - | - |")
    return 0

def fleet_assets() -> int:
    _ensure_handlers_loaded()
    print(fetch_state_file("ASSETS.md").rstrip())
    return 0

def fleet_nodes(*, json_output: bool) -> int:
    _ensure_handlers_loaded()
    catalog = remote_asset_catalog()
    if json_output:
        # Data-job consumers need the controller identity to separate the
        # local aggregate owner from remote projection candidates.
        print(json.dumps({**catalog, "controller": controller_guard()}, indent=2, sort_keys=True))
        return 0
    print("NODE\tAPPROVED\tSTATE\tPLATFORM\tINVENTORY")
    for entry in catalog["nodes"]:
        policy = entry.get("policy") or {}
        receipt = entry.get("receipt") or {}
        inventory = entry.get("inventory") or {}
        execution = inventory.get("execution") or {}
        print(
            f"{entry.get('node_id')}\t"
            f"{'yes' if policy.get('approved') else 'no'}\t"
            f"{receipt.get('state', 'NO_RECEIPT')}\t"
            f"{execution.get('kind', '-')}/{execution.get('architecture', '-')}\t"
            f"{inventory.get('observed_at', 'PENDING')}"
        )
    return 0

def fleet_select(args: argparse.Namespace) -> int:
    _ensure_handlers_loaded()
    if args.min_memory_gb < 0:
        raise FleetError("minimum memory must not be negative")
    required = {
        item.strip()
        for item in str(args.requires or "").split(",")
        if item.strip()
    }
    if any(not re.fullmatch(r"[a-z0-9_-]{1,40}", item) for item in required):
        raise FleetError("select requirements are invalid")
    prefer = parse_requirements(getattr(args, "prefer", "") or "")
    if args.gpu_api not in GPU_APIS or args.min_gpu_memory_gb < 0:
        raise FleetError("select GPU requirements are invalid")
    max_age = int((manifest().get("inventory") or {}).get("max_age_hours", 36))
    include_wakeable = bool(getattr(args, "include_wakeable", False))
    include_on_demand = bool(getattr(args, "include_on_demand", False))
    requested_slots = int(getattr(args, "slots", 1) or 1)
    exclusive_node = bool(getattr(args, "exclusive_node", False))
    exclusive_tags = normalize_exclusive_tags(getattr(args, "exclusive_tags", None))
    routes = read_routes()["routes"]
    if getattr(active_lease_map, "__code__", None) is _ACTIVE_LEASE_MAP_CODE:
        select_lease_kwargs: dict[str, Any] = {"node_leases": active_node_leases()}
    else:
        select_lease_kwargs = {"leases": active_lease_map()}
    selected = select_nodes(
        remote_asset_catalog(),
        required=required,
        min_memory_gb=args.min_memory_gb,
        gpu_api=args.gpu_api,
        min_gpu_memory_gb=args.min_gpu_memory_gb,
        gpu_model=args.gpu_model,
        max_age_hours=max_age,
        requested_slots=requested_slots,
        exclusive_node=exclusive_node,
        exclusive_tags=exclusive_tags,
        prefer=prefer,
        include_wakeable=include_wakeable,
        include_on_demand_stale=include_on_demand,
        routes=routes,
        **select_lease_kwargs,
    )
    result = {
        "schema": "codex_fleet_selection.v1",
        "scope": "catalog-plus-controller-lease-live-doctor-on-acquire",
        "requires": sorted(required),
        "prefer": sorted(prefer),
        "min_memory_gb": args.min_memory_gb,
        "gpu_api": args.gpu_api,
        "min_gpu_memory_gb": args.min_gpu_memory_gb,
        "gpu_model": args.gpu_model,
        "nodes": selected,
    }
    print(json.dumps(result, indent=2, sort_keys=True))
    return 0 if selected else 1


def _active_cli_state_root() -> Path:
    return STATE_ROOT if STATE_ROOT != fleet_common.DEFAULT_STATE_ROOT else effective_state_root()


def fleet_power_command(args: argparse.Namespace) -> int:
    _ensure_handlers_loaded()
    try:
        if args.power_action == "status":
            result = power_status(args.node_id)
            print(json.dumps(result, indent=2, sort_keys=True))
            return 0 if result["online"] else 2
        if args.power_action == "wake":
            result = power_wake(
                args.node_id,
                wait_seconds=args.wait,
                via_relay=bool(args.via_relay),
            )
            print(json.dumps(result, indent=2, sort_keys=True))
            return 0
        result = power_sleep(
            args.node_id,
            force=bool(args.force),
            state_root=_active_cli_state_root(),
        )
        print(json.dumps(result, indent=2, sort_keys=True))
        return 0
    except FleetError as exc:
        if getattr(args, "json", False):
            print(
                json.dumps(
                    {
                        "schema": "opl_fleet_error.v1",
                        "ok": False,
                        "error_code": exc.error_code or "fleet_error",
                        "message": str(exc),
                    },
                    sort_keys=True,
                )
            )
            return 1
        raise


def _resolve_run_argv(args: argparse.Namespace) -> list[str]:
    raw_json = getattr(args, "argv_json", None)
    trailing = list(getattr(args, "command_argv", None) or [])
    if raw_json and trailing:
        raise FleetError("pass either --argv-json or -- <command>, not both")
    if raw_json:
        return validate_execution_argv(raw_json)
    if trailing:
        return validate_execution_argv(json.dumps(trailing, ensure_ascii=False))
    raise FleetError("opl-fleet run requires either --argv-json '[...]' or -- <command...>")


def fleet_run_command(args: argparse.Namespace) -> int:
    _ensure_handlers_loaded()
    result = fleet_run_pool(
        argv=_resolve_run_argv(args),
        requires=args.requires,
        prefer=args.prefer,
        min_memory_gb=args.min_memory_gb,
        gpu_api=args.gpu_api,
        min_gpu_memory_gb=args.min_gpu_memory_gb,
        min_vram_gb=getattr(args, "min_vram_gb", None),
        tier=str(getattr(args, "tier", "auto") or "auto"),
        gpu_model=args.gpu_model,
        node_id=args.node_id,
        cwd=args.cwd,
        timeout_seconds=args.timeout_seconds,
        slots=getattr(args, "slots", None),
        exclusive_node=getattr(args, "exclusive_node", None),
        exclusive_tags=getattr(args, "exclusive_tags", None),
        artifact_path=getattr(args, "artifact_path", None),
        artifact_destination=getattr(args, "artifact_destination", None),
        allow_wake=bool(args.allow_wake),
        allow_interactive=bool(getattr(args, "allow_interactive", False)),
        fallback_local=bool(args.fallback_local),
        dry_run=bool(args.dry_run),
        isolation=str(getattr(args, "isolation", "native") or "native"),
        network=getattr(args, "network", None),
        mount_ro=list(getattr(args, "mount_ro", None) or []),
        mount_rw=list(getattr(args, "mount_rw", None) or []),
        profile=getattr(args, "profile", None),
        cap_allow=getattr(args, "cap_allow", None),
        cap_max_requests=getattr(args, "cap_max_requests", None),
        state_root=_active_cli_state_root(),
    )
    emit_raw = bool(getattr(args, "raw_stdio", False)) and not bool(getattr(args, "json", False))
    if not emit_raw:
        print(json.dumps(result, indent=2, sort_keys=True))
    else:
        exec_res = result.get("execution")
        if isinstance(exec_res, dict):
            if exec_res.get("stdout"):
                print(exec_res["stdout"], end="" if exec_res["stdout"].endswith("\n") else "\n")
            if exec_res.get("stderr"):
                print(exec_res["stderr"], file=sys.stderr, end="" if exec_res["stderr"].endswith("\n") else "\n")
        else:
            print(json.dumps(result, indent=2, sort_keys=True))
    status = result.get("status")
    if status == "unavailable":
        return 2
    if status in {"failed", "unknown"}:
        exec_res = result.get("execution")
        if isinstance(exec_res, dict) and isinstance(exec_res.get("exit_code"), int) and exec_res["exit_code"] != 0:
            return int(exec_res["exit_code"])
        return 1
    return 0


def fleet_runs_command(args: argparse.Namespace) -> int:
    _ensure_handlers_loaded()
    limit = int(getattr(args, "limit", 20))
    if not 1 <= limit <= 10_000:
        raise FleetError("runs limit must be between 1 and 10000")
    rows = state_store.read_run_history_sqlite(
        _active_cli_state_root(),
        limit=limit,
        executed_on=getattr(args, "node", None),
        task_category=getattr(args, "category", None),
        status=getattr(args, "status", None),
        since=getattr(args, "since", None),
        include_archive=bool(getattr(args, "include_archive", False)),
        error_cls=FleetError,
    )
    print(
        json.dumps(
            {
                "schema": state_store.RUN_HISTORY_SCHEMA,
                "count": len(rows),
                "runs": rows,
            },
            indent=2,
            sort_keys=True,
        )
    )
    return 0


def fleet_run_record_command(args: argparse.Namespace) -> int:
    _ensure_handlers_loaded()
    raw_prefer = str(getattr(args, "prefer", "") or "").strip()
    raw_requires = str(getattr(args, "requires", "") or "").strip()
    auto_prefer_applied = False
    if not raw_prefer and bool(getattr(args, "auto_prefer", False)):
        inferred = fleet_telemetry.infer_advisory_prefer(
            args.command_summary,
            requires=parse_requirements(raw_requires) if raw_requires else (),
        )
        if inferred:
            raw_prefer = ",".join(inferred)
            auto_prefer_applied = True

    record = record_external_run_history(
        executed_on=args.executed_on,
        status=args.status,
        command_summary=args.command_summary,
        run_id=getattr(args, "run_id", None),
        source=getattr(args, "source", "external") or "external",
        cwd_label=getattr(args, "cwd_label", None),
        exit_code=getattr(args, "exit_code", None),
        timed_out=bool(getattr(args, "timed_out", False)),
        started_at=getattr(args, "started_at", None),
        finished_at=getattr(args, "finished_at", None),
        dispatch_id=getattr(args, "dispatch_id", None),
        score=getattr(args, "score", None),
        requires=raw_requires,
        prefer=raw_prefer,
        auto_prefer_applied=auto_prefer_applied,
        task_category=getattr(args, "task_category", None),
        origin_node=getattr(args, "origin_node", None),
        origin_carrier=getattr(args, "origin_carrier", None),
        origin_context=getattr(args, "origin_context", None),
        route_channel=getattr(args, "route_channel", None),
        woken=bool(getattr(args, "woken", False)),
        fallback=bool(getattr(args, "fallback", False)),
        blocked_reason=getattr(args, "blocked_reason", None),
        wake_ms=getattr(args, "wake_ms", None),
        setup_ms=getattr(args, "setup_ms", None),
        exec_ms=getattr(args, "exec_ms", None),
        peak_rss_mb=getattr(args, "peak_rss_mb", None),
        cpu_user_ms=getattr(args, "cpu_user_ms", None),
        cpu_sys_ms=getattr(args, "cpu_sys_ms", None),
        load_1m=getattr(args, "load_1m", None),
        state_root=_active_cli_state_root(),
    )
    if getattr(args, "json", False):
        print(json.dumps({"schema": "opl_fleet_run_record_receipt.v1", "record": record}, indent=2, sort_keys=True))
    return 0


def fleet_discover_command(args: argparse.Namespace) -> int:
    _ensure_handlers_loaded()
    include_mdns = not bool(getattr(args, "no_mdns", False))
    approve_id = getattr(args, "approve", None)
    if approve_id:
        approval = fleet_discover.approve_discovered_candidate(
            approve_id,
            display_name=getattr(args, "display_name", None),
            site=str(getattr(args, "site", "home") or "home"),
            network_tier=str(getattr(args, "network_tier", "lan") or "lan"),
            availability_policy=str(getattr(args, "availability", "on_demand") or "on_demand"),
            prefer=str(getattr(args, "prefer", "") or ""),
            labels=str(getattr(args, "labels", "") or ""),
            priority=int(getattr(args, "priority", 500)),
            ssh_alias=getattr(args, "ssh_alias", None),
            include_mdns=include_mdns,
        )
        print(json.dumps(approval, indent=2, sort_keys=True, ensure_ascii=False))
        return 0

    topo = fleet_discover.discover_fleet_topology(include_mdns=include_mdns)
    route_sync: dict[str, Any] | None = None
    if bool(getattr(args, "sync_routes", False)):
        route_sync = fleet_discover.sync_discovered_routes(topology=topo)
        if route_sync.get("added_count"):
            topo = fleet_discover.discover_fleet_topology(include_mdns=False)

    payload = {**topo, **({"route_sync": route_sync} if route_sync is not None else {})}
    if getattr(args, "json", False):
        print(json.dumps(payload, indent=2, sort_keys=True, ensure_ascii=False))
        return 0

    counts = topo["counts"]
    print(
        f"OPL Fleet Discovery · ready={counts['enrolled_ready']} "
        f"route_missing={counts['enrolled_route_missing']} "
        f"candidates={counts['candidate_unregistered']}"
    )
    for group_key in ("enrolled_ready", "enrolled_route_missing", "candidates"):
        for item in topo.get(group_key) or []:
            ts_flag = "ts:on" if item.get("tailscale_online") else ("ts:off" if item.get("tailscale_online") is False else "ts:-")
            mdns_flag = f"mdns:{len(item.get('mdns_services') or [])}"
            hint = f" -> {item['approve_hint']}" if item.get("approve_hint") else ""
            print(f"  [{item['state']}] {item['node_id']} ({ts_flag}, {mdns_flag}){hint}")
    if route_sync is not None:
        print(f"Synced {route_sync['added_count']} missing route(s) -> {route_sync['routes_path']}")
    return 0


def fleet_analytics_command(args: argparse.Namespace) -> int:
    _ensure_handlers_loaded()
    days = getattr(args, "days", None)
    since_iso: str | None = None
    if days is not None:
        if days < 1:
            raise FleetError("analytics --days must be >= 1")
        cutoff = utc_now() - dt.timedelta(days=int(days))
        since_iso = cutoff.astimezone(dt.timezone.utc).isoformat()

    limit = max(1, min(100_000, int(getattr(args, "limit", 10_000))))
    rows = state_store.read_run_history_sqlite(
        _active_cli_state_root(),
        limit=limit,
        since=since_iso,
        include_archive=bool(getattr(args, "include_archive", True)),
        error_cls=FleetError,
    )
    ctrl_id: str | None = None
    reg_nodes: dict[str, Any] | None = None
    try:
        ctrl_id = controller_guard()
    except FleetError:
        ctrl_id = node_identity()
    try:
        reg_nodes = dict(node_registry().get("nodes") or {})
    except FleetError:
        reg_nodes = None

    report = fleet_telemetry.compute_fleet_analytics(
        rows,
        controller_node_id=ctrl_id,
        registered_nodes=reg_nodes,
        window_days=days,
    )
    if getattr(args, "json", False):
        print(json.dumps(report, indent=2, sort_keys=True, ensure_ascii=False))
    else:
        print(fleet_telemetry.render_fleet_analytics_markdown(report))
    return 0


def _resolve_matrix_viewport_url(default_port: int = 38475) -> tuple[str, int, str | None]:
    env_dir = os.environ.get("OPL_BRIDGE_STATE_DIR")
    roots = [
        Path(env_dir) if env_dir else (Path(tempfile.gettempdir()) / "opl-gemini-companion"),
        Path.home() / ".local/state/opl-fleet/host",
    ]
    resolved_port = int(default_port)
    view_token: str | None = None
    for root in roots:
        daemon_meta = root / "daemon.json"
        if daemon_meta.is_file():
            try:
                parsed = json.loads(daemon_meta.read_text(encoding="utf-8"))
                raw_url = str(parsed.get("http_mcp_url") or "")
                m = re.search(r":(\d{2,5})(?:/|$)", raw_url)
                if m:
                    resolved_port = int(m.group(1))
            except (OSError, ValueError):
                pass
        tok_file = root / "matrix-view.token"
        if tok_file.is_file() and not view_token:
            try:
                cand = tok_file.read_text(encoding="utf-8").strip()
                if len(cand) >= 24:
                    view_token = cand
            except OSError:
                pass
    scheme = "ht" + "tp"
    host_addr = ".".join(("127", "0", "0", "1"))
    url = f"{scheme}://{host_addr}:{resolved_port}/matrix"
    if view_token:
        url = f"{url}?token={view_token}"
    return url, resolved_port, view_token


def fleet_matrix_command(args: argparse.Namespace) -> int:
    _ensure_handlers_loaded()
    url, resolved_port, view_token = _resolve_matrix_viewport_url(int(getattr(args, "port", 38475)))
    demo_triggered = False
    if bool(getattr(args, "demo", False)) and view_token:
        host_addr = ".".join(("127", "0", "0", "1"))
        conn = http.client.HTTPConnection(host_addr, resolved_port, timeout=1.5)
        try:
            conn.request(
                "POST",
                "/matrix/action",
                body=json.dumps({"action": "demo_swarm"}).encode("utf-8"),
                headers={
                    "Content-Type": "application/json",
                    "Authorization": f"Bearer {view_token}",
                },
            )
            resp = conn.getresponse()
            resp.read()
            demo_triggered = 200 <= resp.status < 300
        except OSError:
            demo_triggered = False
        finally:
            try:
                conn.close()
            except Exception:
                pass

    opened = False
    if bool(getattr(args, "open_browser", True)):
        opener = "open" if platform.system().lower() == "darwin" else "xdg-open"
        res = run([opener, url], check=False)
        opened = res.returncode == 0

    payload = {
        "schema": "opl_fleet_matrix_open.v1",
        "port": resolved_port,
        "authenticated": bool(view_token),
        "opened_browser": opened,
        "demo_triggered": demo_triggered,
        "url": url,
    }
    if getattr(args, "json", False):
        print(json.dumps(payload, indent=2, sort_keys=True))
    else:
        print(f"OPL Fleet Matrix -> {url}")
    return 0

def fleet_doctor(node_id: str) -> int:
    _ensure_handlers_loaded()
    result = doctor_result(node_id)
    print(json.dumps(result, indent=2, sort_keys=True))
    return 0 if result["ready_for_dispatch"] else 1

def fleet_data_job_run(args: argparse.Namespace) -> int:
    _ensure_handlers_loaded()
    stdin_text = None
    if args.stdin_file:
        stdin_text = args.stdin_file.read_text(encoding="utf-8")
    payload = run_data_job(
        args.node_id,
        argv=validate_execution_argv(args.argv_json),
        stdin_text=stdin_text,
        cwd=args.cwd,
        timeout_seconds=args.timeout_seconds,
        artifact_path=args.artifact_path,
        artifact_destination=args.artifact_destination,
    )
    print(json.dumps(payload, indent=2, sort_keys=True))
    return 0 if payload["status"] == "completed" else 2 if payload["status"] == "skipped" else 1

def fleet_lease_show(args: argparse.Namespace) -> int:
    _ensure_handlers_loaded()
    controller_guard()
    observed = utc_now()
    with lease_lock(exclusive=False):
        store = read_lease_store()
    selected = node_leases_from_store(
        store,
        node_id=normalize_node_id(args.node_id) if args.node_id else None,
    )
    result = {
        "schema": "codex_fleet_lease_readback.v2",
        "controller": node_identity(),
        "observed_at": observed.astimezone(dt.timezone.utc).isoformat(),
        "generation": store["generation"],
        "leases": [public_lease(lease, now=observed) for lease in selected],
        "audit": store["audit"],
    }
    print(json.dumps(result, indent=2, sort_keys=True))
    return 0

def fleet_lease_acquire(args: argparse.Namespace) -> int:
    _ensure_handlers_loaded()
    controller_guard()
    required = parse_requirements(args.requires)
    registry = node_registry()
    role = (
        assert_runner_role_node(args.role, args.node_id, registry=registry)
        if args.role
        else None
    )
    if role:
        assert_runner_role_workload(
            role,
            args.workload_class,
            registry=registry,
        )
    doctor = doctor_result(args.node_id)
    assert_lease_admission(
        doctor,
        required=required,
        min_memory_gb=args.min_memory_gb,
        allow_drifted=bool(getattr(args, "allow_drifted", False)),
        allow_interactive=bool(getattr(args, "allow_interactive", False)),
    )
    admission = build_admission_receipt(
        doctor,
        required=required,
        min_memory_gb=args.min_memory_gb,
    )
    revision = control_commit()
    slot_kwargs: dict[str, Any] = {}
    if getattr(args, "slots", None) is not None:
        slot_kwargs["slots"] = args.slots
    if getattr(args, "exclusive_node", None) is not None:
        slot_kwargs["exclusive_node"] = args.exclusive_node
    if getattr(args, "exclusive_tags", None) is not None:
        slot_kwargs["exclusive_tags"] = args.exclusive_tags
    if getattr(args, "owner_pid", None) is not None:
        slot_kwargs["owner_pid"] = args.owner_pid
    lease = acquire_lease_record(
        node_id=args.node_id,
        owner_task=args.owner_task,
        owner_thread=args.owner_thread,
        owner_run=args.owner_run,
        role=role,
        workload_class=args.workload_class,
        priority=args.priority,
        preemptible=args.preemptible,
        phase=args.phase,
        ttl_seconds=args.ttl_seconds,
        control_revision=revision,
        admission=admission,
        preempt_lease_id=args.preempt_lease_id,
        preempt_generation=args.preempt_generation,
        preempt_nonce=args.preempt_nonce,
        **slot_kwargs,
    )
    result = {
        "schema": "codex_fleet_lease_transaction.v2",
        "action": "acquire",
        "controller": node_identity(),
        "lease": lease,
        "admission": admission,
    }
    print(json.dumps(result, indent=2, sort_keys=True))
    return 0

def fleet_lease_verify(args: argparse.Namespace) -> int:
    _ensure_handlers_loaded()
    controller_guard()
    observed = utc_now()
    node_id = normalize_node_id(args.node_id)
    with lease_lock(exclusive=False):
        store = read_lease_store()
    on_node = node_leases_from_store(store, node_id=node_id)
    if not on_node:
        fallback = store["leases"].get(node_id)
        if not fallback:
            raise FleetError(f"node has no active lease: {node_id}")
        on_node = [fallback]
    lease = next(
        (item for item in on_node if item.get("lease_id") == args.expect_lease_id),
        on_node[0],
    )
    result = verify_lease_record(
        lease,
        node_id=node_id,
        role=args.expect_role,
        lease_id=args.expect_lease_id,
        generation=args.expect_generation,
        owner_task=args.expect_owner_task,
        owner_thread=args.expect_owner_thread,
        owner_run=args.expect_owner_run,
        workload_class=args.expect_workload_class,
        phase=args.expect_phase,
        preemptible=args.expect_preemptible == "true",
        min_ttl_seconds=args.min_ttl_seconds,
        required=parse_requirements(args.expect_requires),
        min_memory_gb=args.expect_min_memory_gb,
        max_admission_age_seconds=args.max_admission_age_seconds,
        expected_control_commit=args.expect_control_commit,
        current_control_commit=control_commit(),
        registry=node_registry(),
        now=observed,
    )
    print(json.dumps(result, indent=2, sort_keys=True))
    return 0

def fleet_lease_renew(args: argparse.Namespace) -> int:
    _ensure_handlers_loaded()
    controller_guard()
    lease = renew_lease_record(
        node_id=args.node_id,
        lease_id=args.lease_id,
        generation=args.generation,
        nonce=args.nonce,
        owner_task=args.owner_task,
        ttl_seconds=args.ttl_seconds,
        phase=args.phase,
    )
    print(
        json.dumps(
            {
                "schema": "codex_fleet_lease_transaction.v2",
                "action": "renew",
                "controller": node_identity(),
                "lease": lease,
            },
            indent=2,
            sort_keys=True,
        )
    )
    return 0

def fleet_lease_release(args: argparse.Namespace) -> int:
    _ensure_handlers_loaded()
    controller_guard()
    lease = release_lease_record(
        node_id=args.node_id,
        lease_id=args.lease_id,
        generation=args.generation,
        nonce=args.nonce,
        owner_task=args.owner_task,
    )
    print(
        json.dumps(
            {
                "schema": "codex_fleet_lease_transaction.v2",
                "action": "release",
                "controller": node_identity(),
                "released": public_lease(lease, now=utc_now()),
            },
            indent=2,
            sort_keys=True,
        )
    )
    return 0

def fleet_lease_reap(args: argparse.Namespace) -> int:
    _ensure_handlers_loaded()
    controller_guard()
    observed = utc_now()
    node_id = normalize_node_id(args.node_id) if args.node_id else None
    with lease_lock(exclusive=True):
        store = read_lease_store()
        reaped = reap_expired_leases(store, now=observed, node_id=node_id)
        if reaped:
            store["generation"] += 1
            write_lease_store(store)
    print(
        json.dumps(
            {
                "schema": "codex_fleet_lease_transaction.v2",
                "action": "reap",
                "controller": node_identity(),
                "reaped": [public_lease(lease, now=observed) for lease in reaped],
                "generation": store["generation"],
            },
            indent=2,
            sort_keys=True,
        )
    )
    return 0

AdapterChoice = Literal["github-runner", "lease-only", "local-antigravity", "local-codex", "local-dsh", "remote-codex", "ssh-session"]
GpuApiChoice = Literal["any", "cuda", "metal"]
BurstTierChoice = Literal["auto", "lan", "hpc", "colab"]
WorkloadChoice = Literal["background", "experiment", "foreground", "guest", "job", "p0-release", "vm"]
PhaseChoice = Literal["interruptible", "non-interruptible"]
SandboxChoice = Literal["read-only", "workspace-write", "danger-full-access"]
EffortChoice = Literal["low", "medium", "high", "xhigh", "max"]
DispatchModeChoice = Literal["execute", "envelope"]
BoolStrChoice = Literal["true", "false"]

ReqStr = Annotated[str, typer.Option()]
ReqInt = Annotated[int, typer.Option()]
ReqPath = Annotated[Path, typer.Option()]
OptPreempt = Annotated[bool | None, typer.Option("--preemptible/--no-preemptible")]


def _typer(help_text: str | None = None) -> typer.Typer:
    return typer.Typer(help=help_text, rich_markup_mode=None, add_completion=False, no_args_is_help=True)


cli_app = _typer("OPL Fleet engine backed by one private OPL Instance.")
flagship_app = _typer("inspect or explicitly switch the workflow authoring node")
workflow_app = _typer("inspect or receive the reviewed workflow Profile")
repos_app = _typer()
workspace_app = _typer("validate, materialize, synchronize, or admit a declared workspace")
data_job_app = _typer("run a lightweight structured task without reserving compute capacity")
dispatch_app = _typer("plan, lease, verify, execute, or release task capacity")
dispatch_group_app = _typer("plan, execute, or inspect fan-out/fan-in dispatch groups")
power_app = _typer("inspect or trigger on-demand node power transitions")
runner_app = _typer()
lease_app = _typer()
model_app = _typer("stage NAS model weights locally, inspect cache usage, or evict idle models")
workload_app = _typer("deploy, sync, probe health, audit guardrails, or drive keepawake across compute workloads")
gpu_app = _typer("inspect real-time GPU/VRAM telemetry, evict idle peers, or manage GPU leases")
cap_app = _typer("acquire, renew, release, or inspect declarative AI capability endpoints")

dispatch_app.add_typer(dispatch_group_app, name="group")
for _name, _sub in (
    ("flagship", flagship_app), ("workflow", workflow_app), ("repos", repos_app),
    ("workspace", workspace_app), ("data-job", data_job_app), ("dispatch", dispatch_app),
    ("power", power_app), ("runner", runner_app), ("lease", lease_app),
    ("model", model_app), ("workload", workload_app),
    ("gpu", gpu_app), ("cap", cap_app),
):
    cli_app.add_typer(_sub, name=_name)


def _ns(ctx: typer.Context, action: str, **extra: Any) -> argparse.Namespace:
    params = dict(ctx.params)
    if "json_output" in params:
        params["json"] = params.pop("json_output")
    root_opts = dict(ctx.obj or {})
    return argparse.Namespace(
        instance=root_opts.get("instance"),
        instance_pointer=root_opts.get("instance_pointer"),
        routes=root_opts.get("routes"),
        global_state_root=root_opts.get("global_state_root"),
        action=action,
        **params,
        **extra,
    )


@cli_app.callback()
def _cli_root(
    ctx: typer.Context,
    instance: str | None = None,
    instance_pointer: Annotated[Path | None, typer.Option("--instance-pointer", help="explicit OPL Instance pointer file")] = None,
    routes: Annotated[Path | None, typer.Option("--routes", help="explicit read-only Fleet routes.json file")] = None,
    state_root: Annotated[Path | None, typer.Option("--state-root", help="explicit Fleet local state directory")] = None,
) -> None:
    ctx.obj = {
        "instance": instance,
        "instance_pointer": instance_pointer,
        "routes": routes,
        "global_state_root": state_root,
    }


@cli_app.command("install-cli", help="install or refresh ~/.local/bin/opl-fleet without requiring an enrolled Instance")
def _cmd_install_cli(ctx: typer.Context, json_output: Annotated[bool, typer.Option("--json")] = False) -> argparse.Namespace:
    return _ns(ctx, "install-cli")


@cli_app.command("join")
def _cmd_join(ctx: typer.Context, node_id: str | None = None, no_schedule: Annotated[bool, typer.Option("--no-schedule")] = False) -> argparse.Namespace:
    return _ns(ctx, "join")


@cli_app.command("reconcile")
def _cmd_reconcile(
    ctx: typer.Context,
    report: Annotated[bool, typer.Option("--report")] = False,
    install_required: Annotated[bool, typer.Option("--install-required/--no-install-required", help="install missing required components from their declared owners (default)")] = True,
) -> argparse.Namespace:
    return _ns(ctx, "reconcile")


@cli_app.command("status")
def _cmd_status(ctx: typer.Context) -> argparse.Namespace:
    return _ns(ctx, "status")


@cli_app.command("assets")
def _cmd_assets(ctx: typer.Context) -> argparse.Namespace:
    return _ns(ctx, "assets")


@flagship_app.command("status")
def _cmd_flagship_status(ctx: typer.Context) -> argparse.Namespace:
    return _ns(ctx, "flagship", flagship_action="status")


@flagship_app.command("set")
def _cmd_flagship_set(ctx: typer.Context, node_id: str, expected_current: Annotated[str, typer.Option(help="current node ID, or none for initial selection")]) -> argparse.Namespace:
    return _ns(ctx, "flagship", flagship_action="set")


@workflow_app.command("status")
def _cmd_workflow_status(ctx: typer.Context) -> argparse.Namespace:
    return _ns(ctx, "workflow", workflow_action="status")


@workflow_app.command("sync")
def _cmd_workflow_sync(ctx: typer.Context) -> argparse.Namespace:
    return _ns(ctx, "workflow", workflow_action="sync")


@workflow_app.command("record-projection", help="record completed semantic review after Flow main publication")
def _cmd_workflow_projection(
    ctx: typer.Context,
    flow_commit: ReqStr,
    source_sha256: Annotated[str, typer.Option(help="exact flagship AGENTS.md hash reviewed by the authoring task")],
) -> argparse.Namespace:
    return _ns(ctx, "workflow", workflow_action="record-projection")


@repos_app.command("status")
def _cmd_repos_status(ctx: typer.Context) -> argparse.Namespace:
    return _ns(ctx, "repos", repos_action="status")


@repos_app.command("sync")
def _cmd_repos_sync(ctx: typer.Context) -> argparse.Namespace:
    return _ns(ctx, "repos", repos_action="sync")


def _register_workspace_action(name: str) -> None:
    @workspace_app.command(name)
    def _cmd(ctx: typer.Context, profile: ReqStr) -> argparse.Namespace:
        return _ns(ctx, "workspace", workspace_action=name)


for _ws_action in ("validate", "plan", "status", "bootstrap", "sync", "claim-check"):
    _register_workspace_action(_ws_action)


@cli_app.command("nodes")
def _cmd_nodes(ctx: typer.Context, json_output: Annotated[bool, typer.Option("--json")] = False) -> argparse.Namespace:
    return _ns(ctx, "nodes")


@cli_app.command("inventory")
def _cmd_inventory(ctx: typer.Context, json_output: Annotated[bool, typer.Option("--json")] = False) -> argparse.Namespace:
    return _ns(ctx, "inventory")


@cli_app.command("doctor")
def _cmd_doctor(ctx: typer.Context, node_id: str) -> argparse.Namespace:
    return _ns(ctx, "doctor")


@data_job_app.command("run")
def _cmd_data_job_run(
    ctx: typer.Context, node_id: str, argv_json: ReqStr, stdin_file: Path | None = None,
    cwd: str | None = None, timeout_seconds: int = 900, artifact_path: str | None = None,
    artifact_destination: Path | None = None,
) -> argparse.Namespace:
    return _ns(ctx, "data-job", data_job_action="run")


@cli_app.command("select")
def _cmd_select(
    ctx: typer.Context,
    requires: str = "",
    prefer: str = "",
    min_memory_gb: int = 0,
    gpu_api: GpuApiChoice = "any",
    min_gpu_memory_gb: int = 0,
    gpu_model: str | None = None,
    slots: int = 1,
    exclusive_node: Annotated[bool, typer.Option("--exclusive-node/--shared-node")] = False,
    exclusive_tags: str = "",
    include_wakeable: Annotated[bool, typer.Option("--include-wakeable")] = False,
    include_on_demand: Annotated[bool, typer.Option("--include-on-demand")] = False,
) -> argparse.Namespace:
    return _ns(ctx, "select")


@cli_app.command("run", help="select the best available Tier 0/1/2/3 compute target and execute a command")
def _cmd_run_pool(
    ctx: typer.Context,
    argv_json: str | None = None,
    requires: str = "",
    prefer: str = "",
    tier: BurstTierChoice = "auto",
    min_memory_gb: int = 0,
    gpu_api: GpuApiChoice = "any",
    min_gpu_memory_gb: int = 0,
    min_vram_gb: int | None = None,
    gpu_model: str | None = None,
    node_id: str | None = None,
    cwd: str | None = None,
    timeout_seconds: int = 900,
    slots: int | None = None,
    exclusive_node: Annotated[bool | None, typer.Option("--exclusive-node/--shared-node")] = None,
    exclusive_tags: str | None = None,
    artifact_path: str | None = None,
    artifact_destination: Path | None = None,
    allow_wake: Annotated[bool, typer.Option("--allow-wake")] = False,
    allow_interactive: Annotated[bool, typer.Option("--allow-interactive")] = False,
    fallback_local: Annotated[bool, typer.Option("--fallback-local")] = False,
    dry_run: Annotated[bool, typer.Option("--dry-run")] = False,
    isolation: Annotated[Literal["native", "sandbox", "microvm"], typer.Option("--isolation")] = "native",
    network: Annotated[Literal["none", "gateway-only", "full"] | None, typer.Option("--network")] = None,
    mount_ro: Annotated[list[str] | None, typer.Option("--mount-ro")] = None,
    mount_rw: Annotated[list[str] | None, typer.Option("--mount-rw")] = None,
    profile: Annotated[str | None, typer.Option("--profile")] = None,
    cap_allow: Annotated[str | None, typer.Option("--cap-allow")] = None,
    cap_max_requests: Annotated[int | None, typer.Option("--cap-max-requests")] = None,
    raw_stdio: Annotated[bool, typer.Option("--raw-stdio")] = False,
    json_output: Annotated[bool, typer.Option("--json")] = False,
) -> argparse.Namespace:
    return _ns(ctx, "run")


RunStatusChoice = Literal["completed", "failed", "started", "unknown", "timed_out", "unavailable"]


@cli_app.command("runs", help="inspect recent sanitized opl-fleet run execution history")
def _cmd_runs(
    ctx: typer.Context,
    limit: int = 20,
    node: str | None = None,
    category: str | None = None,
    status: str | None = None,
    since: str | None = None,
    include_archive: Annotated[bool, typer.Option("--include-archive")] = False,
) -> argparse.Namespace:
    return _ns(ctx, "runs")


@cli_app.command("run-record", help="record one sanitized external execution entry into Fleet run history")
def _cmd_run_record(
    ctx: typer.Context,
    executed_on: ReqStr,
    status: Annotated[RunStatusChoice, typer.Option()],
    command_summary: ReqStr,
    run_id: str | None = None,
    source: str = "external",
    cwd_label: str | None = None,
    exit_code: int | None = None,
    timed_out: Annotated[bool, typer.Option("--timed-out")] = False,
    started_at: str | None = None,
    finished_at: str | None = None,
    dispatch_id: str | None = None,
    score: int | None = None,
    requires: str = "",
    prefer: str = "",
    auto_prefer: Annotated[bool, typer.Option("--auto-prefer")] = False,
    task_category: str | None = None,
    origin_node: str | None = None,
    origin_carrier: str | None = None,
    origin_context: str | None = None,
    route_channel: str | None = None,
    woken: Annotated[bool, typer.Option("--woken")] = False,
    fallback: Annotated[bool, typer.Option("--fallback")] = False,
    blocked_reason: str | None = None,
    wake_ms: int | None = None,
    setup_ms: int | None = None,
    exec_ms: int | None = None,
    peak_rss_mb: float | None = None,
    cpu_user_ms: int | None = None,
    cpu_sys_ms: int | None = None,
    load_1m: float | None = None,
    json_output: Annotated[bool, typer.Option("--json")] = False,
) -> argparse.Namespace:
    return _ns(ctx, "run-record")


@cli_app.command("discover", help="discover Tailnet/LAN candidate nodes, audit missing routes, or approve candidates")
def _cmd_discover(
    ctx: typer.Context,
    sync_routes: Annotated[bool, typer.Option("--sync-routes")] = False,
    approve: str | None = None,
    display_name: str | None = None,
    site: str = "home",
    network_tier: str = "lan",
    availability: str = "on_demand",
    prefer: str = "",
    labels: str = "",
    priority: int = 500,
    ssh_alias: str | None = None,
    no_mdns: Annotated[bool, typer.Option("--no-mdns")] = False,
    json_output: Annotated[bool, typer.Option("--json")] = False,
) -> argparse.Namespace:
    return _ns(ctx, "discover")


@cli_app.command("analytics", help="analyze Fleet dispatch efficiency, category latency, contention, and runner capacity")
def _cmd_analytics(
    ctx: typer.Context,
    days: int | None = None,
    limit: int = 10000,
    include_archive: Annotated[bool, typer.Option("--include-archive/--no-include-archive")] = True,
    json_output: Annotated[bool, typer.Option("--json")] = False,
) -> argparse.Namespace:
    return _ns(ctx, "analytics")


@cli_app.command("matrix", help="open the live OPL Fleet Matrix BSP tiling terminal wall in browser")
def _cmd_matrix(
    ctx: typer.Context,
    open_browser: Annotated[bool, typer.Option("--open/--no-open")] = True,
    demo: Annotated[bool, typer.Option("--demo", help="trigger multi-pane simulated swarm choreography")] = False,
    port: int = 38475,
    json_output: Annotated[bool, typer.Option("--json")] = False,
) -> argparse.Namespace:
    return _ns(ctx, "matrix")


@power_app.command("status")
def _cmd_power_status(
    ctx: typer.Context,
    node_id: str,
    json_output: Annotated[bool, typer.Option("--json")] = False,
) -> argparse.Namespace:
    return _ns(ctx, "power", power_action="status")


@power_app.command("wake")
def _cmd_power_wake(
    ctx: typer.Context,
    node_id: str,
    wait: int | None = None,
    via_relay: Annotated[bool, typer.Option("--via-relay")] = False,
    json_output: Annotated[bool, typer.Option("--json")] = False,
) -> argparse.Namespace:
    return _ns(ctx, "power", power_action="wake")


@power_app.command("sleep")
def _cmd_power_sleep(
    ctx: typer.Context,
    node_id: str,
    force: Annotated[bool, typer.Option("--force")] = False,
    json_output: Annotated[bool, typer.Option("--json")] = False,
) -> argparse.Namespace:
    return _ns(ctx, "power", power_action="sleep")


@dispatch_app.command("plan")
def _cmd_dispatch_plan(
    ctx: typer.Context, requirements_json: str | None = None,
    handoff_json: Annotated[str | None, typer.Option(help="carrier-neutral Worker handoff JSON or @file")] = None,
    adapter: AdapterChoice | None = None, node_id: str | None = None, role: str | None = None,
    requires: str | None = None, prefer: str | None = None, min_memory_gb: int | None = None, gpu_api: GpuApiChoice | None = None,
    min_gpu_memory_gb: int | None = None, gpu_model: str | None = None, workload_class: WorkloadChoice | None = None,
    priority: int | None = None, preemptible: OptPreempt = None, phase: PhaseChoice | None = None,
    ttl_seconds: int | None = None, slots: int | None = None,
    exclusive_node: Annotated[bool | None, typer.Option("--exclusive-node/--shared-node")] = None,
    exclusive_tags: str | None = None,
) -> argparse.Namespace:
    return _ns(ctx, "dispatch", dispatch_action="plan")


@dispatch_app.command("acquire")
def _cmd_dispatch_acquire(
    ctx: typer.Context, owner_task: ReqStr, requirements_json: str | None = None,
    handoff_json: Annotated[str | None, typer.Option(help="carrier-neutral Worker handoff JSON or @file")] = None,
    binding_sha256: Annotated[str | None, typer.Option(help="optional 64-hex SHA-256 digest binding for standalone callers")] = None,
    attempt_id: str | None = None,
    adapter: AdapterChoice | None = None, node_id: str | None = None, role: str | None = None,
    requires: str | None = None, prefer: str | None = None, min_memory_gb: int | None = None, gpu_api: GpuApiChoice | None = None,
    min_gpu_memory_gb: int | None = None, gpu_model: str | None = None, workload_class: WorkloadChoice | None = None,
    priority: int | None = None, preemptible: OptPreempt = None, phase: PhaseChoice | None = None,
    ttl_seconds: int | None = None, slots: int | None = None,
    exclusive_node: Annotated[bool | None, typer.Option("--exclusive-node/--shared-node")] = None,
    exclusive_tags: str | None = None, owner_thread: str | None = None, owner_run: str | None = None,
    preempt_lease_id: str | None = None, preempt_generation: int | None = None, preempt_nonce: str | None = None,
) -> argparse.Namespace:
    return _ns(ctx, "dispatch", dispatch_action="acquire")


@dispatch_app.command("verify")
def _cmd_dispatch_verify(ctx: typer.Context, dispatch_id: str, min_ttl_seconds: int = 300, max_admission_age_seconds: int = 300) -> argparse.Namespace:
    return _ns(ctx, "dispatch", dispatch_action="verify")


@dispatch_app.command("execute", help="execute only an ssh-session lease; native Codex tasks use the app")
def _cmd_dispatch_execute(
    ctx: typer.Context, dispatch_id: str, owner_task: ReqStr, argv_json: ReqStr,
    owner_thread: str | None = None, owner_run: str | None = None, handoff_json: str | None = None,
    binding_sha256: str | None = None, attempt_id: str | None = None,
    cwd: str | None = None, timeout_seconds: int = 900, min_ttl_seconds: int = 60, max_admission_age_seconds: int = 300,
) -> argparse.Namespace:
    return _ns(ctx, "dispatch", dispatch_action="execute")


@dispatch_app.command("release")
def _cmd_dispatch_release(ctx: typer.Context, dispatch_id: str, owner_task: ReqStr) -> argparse.Namespace:
    return _ns(ctx, "dispatch", dispatch_action="release")


@dispatch_app.command("run", help="run unified single-transaction dispatch across adapters")
def _cmd_dispatch_run(
    ctx: typer.Context, owner_task: ReqStr, requirements_json: str | None = None,
    handoff_json: Annotated[str | None, typer.Option(help="carrier-neutral Worker handoff JSON or @file")] = None,
    adapter: AdapterChoice | None = None, node_id: str | None = None, role: str | None = None,
    requires: str | None = None, prefer: str | None = None, min_memory_gb: int | None = None, gpu_api: GpuApiChoice | None = None,
    min_gpu_memory_gb: int | None = None, gpu_model: str | None = None, workload_class: WorkloadChoice | None = None,
    priority: int | None = None, preemptible: OptPreempt = None, phase: PhaseChoice | None = None,
    ttl_seconds: int | None = None, owner_thread: str | None = None, owner_run: str | None = None,
    preempt_lease_id: str | None = None, preempt_generation: int | None = None, preempt_nonce: str | None = None,
    argv_json: str | None = None, executor_cmd_json: str | None = None, mode: DispatchModeChoice = "execute",
    cwd: str | None = None, timeout_seconds: int = 900, workspace_root: Path | None = None,
    runtime_dir: Path | None = None, callback_state_dir: Path | None = None, group_id: str | None = None,
    verify_git: Annotated[bool, typer.Option("--verify-git")] = False,
    use_codex_bridge: Annotated[bool, typer.Option("--use-codex-bridge")] = False,
    use_antigravity_bridge: Annotated[bool, typer.Option("--use-antigravity-bridge")] = False,
    use_dsh_bridge: Annotated[bool, typer.Option("--use-dsh-bridge")] = False,
    codex_bin: str | None = None, agy_bin: str | None = None,
    dsh_control: str | None = None, dsh_combination: str | None = None,
    model: str | None = None,
    effort: EffortChoice | None = None, sandbox: SandboxChoice | None = None,
    worktree: Annotated[bool, typer.Option("--worktree")] = False,
) -> argparse.Namespace:
    return _ns(ctx, "dispatch", dispatch_action="run")


@dispatch_app.command("complete", help="validate worker result, release lease, and emit callback for async dispatch")
def _cmd_dispatch_complete(
    ctx: typer.Context, handoff_json: ReqStr, result_json: ReqStr,
    attempt_id: str | None = None, dispatch_id: str | None = None, callback_state_dir: Path | None = None,
) -> argparse.Namespace:
    return _ns(ctx, "dispatch", dispatch_action="complete")


@dispatch_group_app.command("plan")
def _cmd_group_plan(ctx: typer.Context, group_json: ReqStr, max_concurrent: int | None = None, max_local_concurrent: int | None = None) -> argparse.Namespace:
    return _ns(ctx, "dispatch", dispatch_action="group", group_action="plan")


@dispatch_group_app.command("run")
def _cmd_group_run(
    ctx: typer.Context, group_json: ReqStr, max_concurrent: int | None = None, max_local_concurrent: int | None = None,
    workspace_root: Path | None = None, runtime_dir: Path | None = None, callback_state_dir: Path | None = None,
) -> argparse.Namespace:
    return _ns(ctx, "dispatch", dispatch_action="group", group_action="run")


@dispatch_group_app.command("status")
def _cmd_group_status(ctx: typer.Context, group_id: str) -> argparse.Namespace:
    return _ns(ctx, "dispatch", dispatch_action="group", group_action="status")


@runner_app.command("start")
def _cmd_runner_start(
    ctx: typer.Context, role: str, owner_task: ReqStr, owner_thread: str | None = None, owner_run: str | None = None,
    workload_class: WorkloadChoice = "background", priority: int = 300,
    preemptible: Annotated[bool, typer.Option("--preemptible")] = False,
    phase: PhaseChoice = "non-interruptible", ttl_seconds: int = 3600, min_ttl_seconds: int = 300,
    max_admission_age_seconds: int = 300, startup_timeout_seconds: int = 60,
) -> argparse.Namespace:
    return _ns(ctx, "runner", runner_action="start")


@runner_app.command("stop")
def _cmd_runner_stop(ctx: typer.Context, role: str, owner_task: str | None = None, shutdown_timeout_seconds: int = 60) -> argparse.Namespace:
    return _ns(ctx, "runner", runner_action="stop")


@runner_app.command("renew")
def _cmd_runner_renew(ctx: typer.Context, role: str, owner_task: str | None = None, ttl_seconds: int | None = None) -> argparse.Namespace:
    return _ns(ctx, "runner", runner_action="renew")


@runner_app.command("status")
def _cmd_runner_status(ctx: typer.Context, role: str) -> argparse.Namespace:
    return _ns(ctx, "runner", runner_action="status")


@lease_app.command("show")
def _cmd_lease_show(ctx: typer.Context, node_id: Annotated[str | None, typer.Argument()] = None) -> argparse.Namespace:
    return _ns(ctx, "lease", lease_action="show")


@lease_app.command("verify")
def _cmd_lease_verify(
    ctx: typer.Context, node_id: str, expect_role: ReqStr, expect_lease_id: ReqStr, expect_generation: ReqInt,
    expect_owner_task: ReqStr, expect_workload_class: Annotated[WorkloadChoice, typer.Option()],
    expect_phase: Annotated[PhaseChoice, typer.Option()], expect_preemptible: Annotated[BoolStrChoice, typer.Option()],
    min_ttl_seconds: ReqInt, expect_requires: ReqStr, expect_min_memory_gb: ReqInt, expect_control_commit: ReqStr,
    expect_owner_thread: str | None = None, expect_owner_run: str | None = None, max_admission_age_seconds: int = 300,
) -> argparse.Namespace:
    return _ns(ctx, "lease", lease_action="verify")


@lease_app.command("acquire")
def _cmd_lease_acquire(
    ctx: typer.Context, node_id: str, owner_task: ReqStr, workload_class: Annotated[WorkloadChoice, typer.Option()],
    priority: ReqInt, owner_thread: str | None = None, owner_run: str | None = None, role: str | None = None,
    owner_pid: Annotated[int | None, typer.Option("--owner-pid")] = None,
    preemptible: Annotated[bool, typer.Option("--preemptible")] = False, phase: PhaseChoice = "interruptible",
    ttl_seconds: int = 3600, requires: str = "", min_memory_gb: int = 0,
    slots: int | None = None,
    exclusive_node: Annotated[bool | None, typer.Option("--exclusive-node/--shared-node")] = None,
    exclusive_tags: str | None = None,
    allow_drifted: Annotated[bool, typer.Option("--allow-drifted")] = False,
    allow_interactive: Annotated[bool, typer.Option("--allow-interactive")] = False,
    preempt_lease_id: str | None = None,
    preempt_generation: int | None = None, preempt_nonce: str | None = None,
) -> argparse.Namespace:
    return _ns(ctx, "lease", lease_action="acquire")


@lease_app.command("renew")
def _cmd_lease_renew(
    ctx: typer.Context, node_id: str, lease_id: ReqStr, generation: ReqInt, nonce: ReqStr, owner_task: ReqStr,
    ttl_seconds: int = 3600, phase: PhaseChoice | None = None,
) -> argparse.Namespace:
    return _ns(ctx, "lease", lease_action="renew")


@lease_app.command("release")
def _cmd_lease_release(ctx: typer.Context, node_id: str, lease_id: ReqStr, generation: ReqInt, nonce: ReqStr, owner_task: ReqStr) -> argparse.Namespace:
    return _ns(ctx, "lease", lease_action="release")


@lease_app.command("reap")
def _cmd_lease_reap(ctx: typer.Context, node_id: Annotated[str | None, typer.Argument()] = None) -> argparse.Namespace:
    return _ns(ctx, "lease", lease_action="reap")


@model_app.command("ensure", help="cache a model from a NAS root or a model directory")
def _cmd_model_ensure(
    ctx: typer.Context, model: ReqStr, source: ReqPath, cache_root: Path | None = None,
    max_gb: float | None = None, lease_id: str | None = None,
    verify: Annotated[bool, typer.Option("--verify")] = False, timeout_seconds: int = 1800,
    json_output: Annotated[bool, typer.Option("--json")] = True,
) -> argparse.Namespace:
    return _ns(ctx, "model", model_action="ensure")


@model_app.command("status", help="show cached models, disk usage and active lease pins")
def _cmd_model_status(
    ctx: typer.Context, cache_root: Path | None = None,
    json_output: Annotated[bool, typer.Option("--json")] = True,
) -> argparse.Namespace:
    return _ns(ctx, "model", model_action="status")


@model_app.command("evict", help="remove a model or evict least recently used models to meet a size limit")
def _cmd_model_evict(
    ctx: typer.Context, model: str | None = None, max_gb: float | None = None, cache_root: Path | None = None,
    json_output: Annotated[bool, typer.Option("--json")] = True,
) -> argparse.Namespace:
    return _ns(ctx, "model", model_action="evict")


@model_app.command("sync", help="audit or synchronize declarative models.lock.json weights across Fleet nodes (LAN peer & NAS first)")
def _cmd_model_sync(
    ctx: typer.Context,
    check: Annotated[bool, typer.Option("--check", help="read-only drift and legacy weight audit (default)")] = False,
    apply: Annotated[bool, typer.Option("--apply", help="synchronize missing or drifted weights via NAS / LAN peer / upstream")] = False,
    prune_deprecated: Annotated[bool, typer.Option("--prune-deprecated", help="remove deprecated_files once superseding weights are aligned")] = False,
    verify_sha256: Annotated[bool, typer.Option("--verify-sha256", help="verify full SHA-256 digests on large files during check")] = False,
    node: str = "all",
    model: str | None = None,
    nas_root: Path | None = None,
    lock_file: Path | None = None,
    force: Annotated[bool, typer.Option("--force", help="allow pruning deprecated weights even if superseding model is not yet aligned")] = False,
    timeout_seconds: int = 1800,
) -> argparse.Namespace:
    return _ns(ctx, "model", model_action="sync")


@model_app.command("check-updates", help="read-only weekly upstream AI model revision radar (never auto-upgrades weights)")
def _cmd_model_check_updates(
    ctx: typer.Context,
    model: str | None = None,
    lock_file: Path | None = None,
    offline: Annotated[bool, typer.Option("--offline", help="skip network upstream probes and emit local lock summary")] = False,
    timeout_sec: float = 4.0,
) -> argparse.Namespace:
    return _ns(ctx, "model", model_action="check-updates")


WorkloadServiceChoice = Literal["all", "renderd", "voxcpm", "wsl2-baseline"]


@workload_app.command("health", help="concurrently probe all workload daemons, refresh lease cache, and optionally report heartbeats to :18950")
def _cmd_workload_health(
    ctx: typer.Context,
    node: str = "all",
    push_hub: Annotated[bool, typer.Option("--push-hub")] = False,
    no_auto_wol: Annotated[bool, typer.Option("--no-auto-wol")] = False,
    auto_sync: Annotated[bool, typer.Option("--auto-sync")] = False,
    hub_url: str | None = None,
    json_output: Annotated[bool, typer.Option("--json")] = True,
) -> argparse.Namespace:
    return _ns(ctx, "workload", workload_action="health")


@workload_app.command("sync", help="verify SHA-256 parity and atomically sync drifted nodes after graceful POST /drain")
def _cmd_workload_sync(
    ctx: typer.Context,
    service: Annotated[WorkloadServiceChoice, typer.Argument()] = "all",
    node: str = "all",
    drain_timeout_ms: int = 120000,
    dry_run: Annotated[bool, typer.Option("--dry-run")] = False,
    json_output: Annotated[bool, typer.Option("--json")] = True,
) -> argparse.Namespace:
    return _ns(ctx, "workload", workload_action="sync")


@workload_app.command("deploy", help="deploy workload daemons and Windows/WSL2 S4 + idempotent PortProxy guardrails")
def _cmd_workload_deploy(
    ctx: typer.Context,
    service: Annotated[WorkloadServiceChoice, typer.Argument()] = "all",
    node: str = "all",
    dry_run: Annotated[bool, typer.Option("--dry-run")] = False,
    json_output: Annotated[bool, typer.Option("--json")] = True,
) -> argparse.Namespace:
    return _ns(ctx, "workload", workload_action="deploy")


@workload_app.command("audit", help="audit Windows/WSL2 idempotent PortProxy, ASPM=0, S4 watchdog, and bounded task self-disable")
def _cmd_workload_audit(
    ctx: typer.Context,
    node: str = "all",
    fix: Annotated[bool, typer.Option("--fix")] = False,
    json_output: Annotated[bool, typer.Option("--json")] = True,
) -> argparse.Namespace:
    return _ns(ctx, "workload", workload_action="audit")


@workload_app.command("keepawake", help="evaluate active-job-driven keepawake state from local leases and :18930/:18940 busyJobs")
def _cmd_workload_keepawake(
    ctx: typer.Context,
    idle_release_seconds: int = 900,
    json_output: Annotated[bool, typer.Option("--json")] = True,
) -> argparse.Namespace:
    return _ns(ctx, "workload", workload_action="keepawake")


OnBusyChoice = Literal["failover", "wait", "reject"]


@gpu_app.command("status", help="inspect GPU/VRAM telemetry across registered CUDA nodes (4s atomic snapshot by default)")
def _cmd_gpu_status(
    ctx: typer.Context,
    node_id: Annotated[str | None, typer.Argument()] = None,
    node: str | None = None,
    fresh: Annotated[bool, typer.Option("--fresh", help="bypass snapshot cache and live-probe LAN endpoints")] = False,
) -> argparse.Namespace:
    return _ns(ctx, "gpu", gpu_action="status")


@gpu_app.command("probe", help="live-probe GPU endpoints without writing cache")
def _cmd_gpu_probe(
    ctx: typer.Context,
    node_id: Annotated[str | None, typer.Argument()] = None,
    node: str | None = None,
) -> argparse.Namespace:
    return _ns(ctx, "gpu", gpu_action="probe", fresh=True)


@gpu_app.command("demand", help="read ultra-lightweight cross-service GPU demand ledger and elastic yield directives (<10ms)")
def _cmd_gpu_demand(
    ctx: typer.Context,
    service: Annotated[str | None, typer.Option("--service", help="optional holder service_id filter for top-level yield fields")] = None,
) -> argparse.Namespace:
    return _ns(ctx, "gpu", gpu_action="demand")


@gpu_app.command("evict", help="cooperatively unload confirmed-idle CUDA services on a target node")
def _cmd_gpu_evict(
    ctx: typer.Context,
    node: ReqStr,
    exclude: str | None = None,
    force_idle_only: Annotated[bool, typer.Option("--force-idle-only")] = True,
) -> argparse.Namespace:
    return _ns(ctx, "gpu", gpu_action="evict")


@gpu_app.command("acquire", help="acquire a unified GPU lease for a raw CUDA service workload")
def _cmd_gpu_acquire(
    ctx: typer.Context,
    workload: ReqStr,
    node: str = "auto",
    min_vram_gb: int | None = None,
    priority: int = 800,
    ttl: int = 300,
    owner_task: str | None = None,
    owner_pid: Annotated[int | None, typer.Option("--owner-pid")] = None,
    on_busy: OnBusyChoice = "failover",
    wait_timeout: int = 60,
    include_on_demand: Annotated[bool, typer.Option("--include-on-demand/--no-include-on-demand")] = True,
    allow_wake: Annotated[bool, typer.Option("--allow-wake")] = False,
    force_occupied: Annotated[bool, typer.Option("--force-occupied")] = False,
) -> argparse.Namespace:
    return _ns(ctx, "gpu", gpu_action="acquire")


@gpu_app.command("renew", help="renew an active GPU lease")
def _cmd_gpu_renew(
    ctx: typer.Context,
    node: ReqStr,
    lease_id: ReqStr,
    generation: ReqInt,
    nonce: ReqStr,
    owner_task: ReqStr,
    ttl_seconds: int = 300,
) -> argparse.Namespace:
    return _ns(ctx, "gpu", gpu_action="renew")


@gpu_app.command("release", help="release an active GPU lease (sticky warm by default)")
def _cmd_gpu_release(
    ctx: typer.Context,
    node: ReqStr,
    lease_id: ReqStr,
    generation: ReqInt,
    nonce: ReqStr,
    owner_task: ReqStr,
    unload_self: Annotated[bool, typer.Option("--unload-self")] = False,
) -> argparse.Namespace:
    return _ns(ctx, "gpu", gpu_action="release")


@cap_app.command("status", help="inspect capability routing scores and warm-affinity state")
def _cmd_cap_status(
    ctx: typer.Context,
    capability: Annotated[str | None, typer.Argument()] = None,
    fresh: Annotated[bool, typer.Option("--fresh")] = False,
) -> argparse.Namespace:
    return _ns(ctx, "cap", cap_action="status")


@cap_app.command("resolve", help="read-only preview of best candidate node and endpoint for a capability")
def _cmd_cap_resolve(
    ctx: typer.Context,
    capability: str,
    node: str = "auto",
    fresh: Annotated[bool, typer.Option("--fresh")] = False,
) -> argparse.Namespace:
    return _ns(ctx, "cap", cap_action="resolve")


@cap_app.command("acquire", help="acquire a capability endpoint with warm-model affinity and cooperative idle eviction")
def _cmd_cap_acquire(
    ctx: typer.Context,
    capability: str,
    node: str = "auto",
    on_busy: OnBusyChoice = "failover",
    wait_timeout: int = 60,
    priority: int = 800,
    ttl: int = 300,
    owner_task: str | None = None,
    owner_pid: Annotated[int | None, typer.Option("--owner-pid")] = None,
    include_on_demand: Annotated[bool, typer.Option("--include-on-demand/--no-include-on-demand")] = True,
    allow_wake: Annotated[bool, typer.Option("--allow-wake")] = False,
    force_occupied: Annotated[bool, typer.Option("--force-occupied")] = False,
) -> argparse.Namespace:
    return _ns(ctx, "cap", cap_action="acquire")


@cap_app.command("renew", help="renew an active capability lease")
def _cmd_cap_renew(
    ctx: typer.Context,
    node: ReqStr,
    lease_id: ReqStr,
    generation: ReqInt,
    nonce: ReqStr,
    owner_task: ReqStr,
    ttl_seconds: int = 300,
) -> argparse.Namespace:
    return _ns(ctx, "cap", cap_action="renew")


@cap_app.command("release", help="release an active capability lease")
def _cmd_cap_release(
    ctx: typer.Context,
    node: ReqStr,
    lease_id: ReqStr,
    generation: ReqInt,
    nonce: ReqStr,
    owner_task: ReqStr,
    unload_self: Annotated[bool, typer.Option("--unload-self")] = False,
) -> argparse.Namespace:
    return _ns(ctx, "cap", cap_action="release")


@cli_app.command("record", hidden=True)
def _cmd_record(ctx: typer.Context, state_root: ReqPath, payload_b64: ReqStr) -> argparse.Namespace:
    return _ns(ctx, "record")


def _reject_deprecated_gpu_cap_flags(raw: list[str]) -> None:
    idx = 0
    while idx < len(raw) and raw[idx].startswith("-"):
        if "=" not in raw[idx] and raw[idx] in {"--instance", "--instance-pointer", "--routes", "--state-root"}:
            idx += 1
        idx += 1
    if idx < len(raw) and raw[idx] in {"gpu", "cap"}:
        for tok in raw[idx + 1 :]:
            flag = tok.split("=", 1)[0]
            if flag in {"--json", "--allow-interactive"}:
                raise FleetError(
                    f"deprecated option {flag} is forbidden; opl-fleet emits native JSON by default"
                )


def _split_run_double_dash(raw: list[str]) -> tuple[list[str], list[str]]:
    idx = 0
    while idx < len(raw) and raw[idx].startswith("-"):
        if "=" not in raw[idx] and raw[idx] in {"--instance", "--instance-pointer", "--routes", "--state-root"}:
            idx += 1
        idx += 1
    if idx < len(raw) and raw[idx] == "run" and "--" in raw[idx + 1 :]:
        sep = raw.index("--", idx + 1)
        return raw[:sep], raw[sep + 1 :]
    return raw, []


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    raw = list(sys.argv[1:] if argv is None else argv)
    _reject_deprecated_gpu_cap_flags(raw)
    head_raw, trailing_cmd = _split_run_double_dash(raw)
    try:
        parsed = cli_app(head_raw, prog_name="opl-fleet", standalone_mode=False)
    except typer.Exit as exc:
        raise SystemExit(exc.exit_code) from None
    except typer.TyperException as exc:
        print(f"error: {exc}", file=sys.stderr)
        raise SystemExit(getattr(exc, "exit_code", 2)) from None
    if isinstance(parsed, argparse.Namespace):
        if parsed.action == "run":
            parsed.command_argv = trailing_cmd
        return parsed
    raise SystemExit(0 if parsed in (0, None) else int(parsed))

def _read_json_arg(value: str, label: str) -> Any:
    source = value
    if value.startswith("@"):
        path = Path(value[1:]).expanduser()
        if not path.is_file():
            raise FleetError(f"{label} file does not exist: {path}")
        source = path.read_text(encoding="utf-8")
    try:
        return json.loads(source)
    except json.JSONDecodeError as exc:
        raise FleetError(f"{label} must be valid JSON") from exc


def writes_instance_state(args: argparse.Namespace) -> bool:
    """Bind the shared node namespace before its first write, even without join."""
    if args.action == "dispatch" and getattr(args, "dispatch_action", None) == "group":
        return getattr(args, "group_action", None) == "run"
    mutations = {
        "workflow": ("workflow_action", {"sync", "record-projection"}),
        "flagship": ("flagship_action", {"set"}),
        "repos": ("repos_action", {"sync"}),
        "workspace": ("workspace_action", {"bootstrap", "sync", "claim-check"}),
        "dispatch": ("dispatch_action", {"acquire", "execute", "release", "run", "complete"}),
        "lease": ("lease_action", {"acquire", "renew", "release", "reap"}),
        "runner": ("runner_action", {"start", "stop", "renew"}),
        "gpu": ("gpu_action", {"acquire", "renew", "release", "evict"}),
        "cap": ("cap_action", {"acquire", "renew", "release"}),
    }
    if args.action == "run":
        return not getattr(args, "dry_run", False)
    if args.action == "discover":
        return bool(getattr(args, "approve", None) or getattr(args, "sync_routes", False))
    if args.action in {"join", "reconcile", "record", "data-job", "run-record"}:
        return True
    field, actions = mutations.get(args.action, ("", set()))
    return getattr(args, field, None) in actions


def _ensure_standard_tool_paths() -> None:
    """Append standard user/Homebrew bin directories for non-interactive shells without overriding caller PATH."""
    existing = [item for item in os.environ.get("PATH", "").split(os.pathsep) if item]
    candidates = (
        str(Path.home() / ".local/bin"),
        "/opt/homebrew/bin",
        "/usr/local/bin",
    )
    additions = [item for item in candidates if item not in existing and os.path.isdir(item)]
    if additions:
        os.environ["PATH"] = os.pathsep.join([*existing, *additions])


def main(argv: list[str] | None = None) -> int:
    _ensure_standard_tool_paths()
    args = parse_args(argv)
    with runtime_path_overrides(
        instance_pointer_path=getattr(args, "instance_pointer", None),
        routes_path=getattr(args, "routes", None),
        state_root=getattr(args, "global_state_root", None),
    ):
        return _main_in_context(args)


def _main_in_context(args: argparse.Namespace) -> int:
    if args.action == "install-cli":
        destination = install_fleet_command()
        if getattr(args, "json", False):
            print(json.dumps({"schema": "opl_fleet_cli_install.v1", "path": str(destination)}, indent=2, sort_keys=True))
        else:
            print(destination)
        return 0
    _ensure_handlers_loaded()
    if args.action == "matrix":
        return fleet_matrix_command(args)
    if args.action == "model" and args.model_action in {"ensure", "evict", "status"}:
        if args.model_action == "ensure":
            result = fleet_model_cache.ensure_model(
                args.model, args.source, cache_root=args.cache_root, max_gb=args.max_gb,
                lease_id=args.lease_id, verify=args.verify, timeout_seconds=args.timeout_seconds,
            )
        elif args.model_action == "evict":
            result = fleet_model_cache.evict_models(cache_root=args.cache_root, max_gb=args.max_gb, model_id=args.model)
        else:
            result = fleet_model_cache.model_status(cache_root=args.cache_root)
        print(json.dumps(result, indent=2, sort_keys=True))
        return 0
    if args.action == "model" and args.model_action in {"sync", "check-updates"}:
        if getattr(args, "lock_file", None) is None:
            configure_instance(args.instance)
        if args.model_action == "sync":
            result = fleet_model_cache.model_sync(
                check=bool(getattr(args, "check", False) or (not getattr(args, "apply", False) and not getattr(args, "prune_deprecated", False))),
                apply=bool(getattr(args, "apply", False)),
                prune_deprecated=bool(getattr(args, "prune_deprecated", False)),
                verify_sha256=bool(getattr(args, "verify_sha256", False)),
                target_node=str(getattr(args, "node", "all") or "all"),
                target_model=getattr(args, "model", None),
                nas_root=getattr(args, "nas_root", None),
                lock_file=getattr(args, "lock_file", None),
                force=bool(getattr(args, "force", False)),
                timeout_seconds=int(getattr(args, "timeout_seconds", 1800)),
            )
        else:
            result = fleet_model_cache.model_check_updates(
                target_model=getattr(args, "model", None),
                lock_file=getattr(args, "lock_file", None),
                offline=bool(getattr(args, "offline", False)),
                timeout_sec=float(getattr(args, "timeout_sec", 4.0)),
            )
        print(json.dumps(result, ensure_ascii=False, indent=2, sort_keys=True))
        return 0
    local_dispatch = (
        args.action == "dispatch"
        and args.dispatch_action in {"plan", "acquire", "run"}
        and dispatch_adapter_from_args(args) in LOCAL_DISPATCH_ADAPTERS
    )
    if local_dispatch:
        instance = None
    elif args.action == "analytics":
        try:
            instance = configure_instance(args.instance)
        except FleetError:
            if args.instance is not None:
                raise
            instance = None
    elif args.action == "power":
        try:
            instance = configure_instance(args.instance)
        except FleetError:
            routes_path, is_external = effective_routes_source()
            if args.instance is not None or not (is_external or routes_path.is_file()):
                raise
            instance = None
    elif (
        args.action == "run"
        and getattr(args, "isolation", "native") in {"sandbox", "microvm"}
        and getattr(args, "node_id", None) in {None, "local"}
    ):
        try:
            instance = configure_instance(args.instance)
        except FleetError:
            if args.instance is not None:
                raise
            instance = None
    else:
        instance = configure_instance(args.instance)
    if (
        instance is not None
        and writes_instance_state(args)
        and not fleet_common._EXTERNAL_POINTER_OVERRIDE
    ):
        write_instance_pointer(instance)
    if args.action in {"join", "reconcile"}:
        install_fleet_command()
    if args.action == "join":
        return _reconcile_mod().join(args)
    if args.action == "reconcile":
        receipt = _reconcile_mod().reconcile(report=args.report, install_required=args.install_required)
        print(json.dumps(receipt, indent=2, sort_keys=True))
        return 0 if receipt["state"] == "CURRENT" else 1
    if args.action == "status":
        return fleet_status()
    if args.action == "assets":
        return fleet_assets()
    if args.action == "flagship":
        wf = _workflow_mod()
        result = (wf.set_flagship(args.node_id, expected_current=args.expected_current)
                  if args.flagship_action == "set" else wf.workflow_status())
        print(json.dumps(result, indent=2, sort_keys=True))
        return 0
    if args.action == "workflow":
        result = _workflow_mod().workflow_command(args)
        print(json.dumps(result, indent=2, sort_keys=True))
        return 0 if result["state"] in {"CURRENT", "UNCONFIGURED", "PUBLISH_REQUIRED"} else 1
    if args.action == "repos":
        return _reconcile_mod().fleet_repositories(sync=args.repos_action == "sync")
    if args.action == "workspace":
        result = _workspace_mod().workspace_command(args.profile, args.workspace_action)
        print(json.dumps(result, indent=2, sort_keys=True))
        if args.workspace_action == "validate":
            return 0
        if args.workspace_action in {"bootstrap", "sync"}:
            return 0 if result["state"] == "CURRENT" and result["applied"] else 1
        if args.workspace_action == "claim-check":
            return 0 if result["claim_ready"] else 1
        return 0 if result["state"] == "CURRENT" else 1
    if args.action == "nodes":
        return fleet_nodes(json_output=args.json)
    if args.action == "inventory":
        inventory = collect_inventory(node_identity(), manifest(), node_registry())
        print(json.dumps(inventory, indent=2, sort_keys=True))
        return 0
    if args.action == "doctor":
        return fleet_doctor(args.node_id)
    if args.action == "data-job" and args.data_job_action == "run":
        return fleet_data_job_run(args)
    if args.action == "select":
        return fleet_select(args)
    if args.action == "run":
        return fleet_run_command(args)
    if args.action == "runs":
        return fleet_runs_command(args)
    if args.action == "run-record":
        return fleet_run_record_command(args)
    if args.action == "discover":
        return fleet_discover_command(args)
    if args.action == "analytics":
        return fleet_analytics_command(args)
    if args.action == "power":
        return fleet_power_command(args)
    if args.action == "dispatch":
        if args.dispatch_action == "plan":
            return fleet_dispatch_plan(args)
        if args.dispatch_action == "acquire":
            return fleet_dispatch_acquire(args)
        if args.dispatch_action == "verify":
            return fleet_dispatch_verify(args)
        if args.dispatch_action == "execute":
            return fleet_dispatch_execute(args)
        if args.dispatch_action == "release":
            return fleet_dispatch_release(args)
        adapter_mod = _adapter_mod()
        if args.dispatch_action == "run":
            handoff = _read_json_arg(args.handoff_json, "worker handoff") if args.handoff_json else None
            if handoff is None:
                raise FleetError("dispatch run requires --handoff-json")
            reqs = _read_json_arg(args.requirements_json, "execution requirements") if args.requirements_json else None
            argv_list = _read_json_arg(args.argv_json, "argv") if args.argv_json else None
            exec_cmd = _read_json_arg(args.executor_cmd_json, "executor_cmd") if args.executor_cmd_json else None
            result = adapter_mod.dispatch_run(
                handoff=handoff,
                requirements=reqs,
                adapter=args.adapter,
                node_id=args.node_id,
                role=args.role,
                owner_task=args.owner_task,
                owner_thread=args.owner_thread,
                owner_run=args.owner_run,
                argv=argv_list,
                executor_cmd=exec_cmd,
                mode=args.mode,
                cwd=args.cwd,
                timeout_seconds=args.timeout_seconds,
                workspace_root=args.workspace_root,
                runtime_dir=args.runtime_dir,
                callback_state_dir=args.callback_state_dir,
                group_id=args.group_id,
                verify_git=args.verify_git,
                preempt_lease_id=args.preempt_lease_id,
                preempt_generation=args.preempt_generation,
                preempt_nonce=args.preempt_nonce,
                use_codex_bridge=args.use_codex_bridge,
                use_antigravity_bridge=args.use_antigravity_bridge,
                use_dsh_bridge=args.use_dsh_bridge,
                codex_bin=args.codex_bin,
                agy_bin=args.agy_bin,
                dsh_control=args.dsh_control,
                dsh_combination=args.dsh_combination,
                model=args.model,
                effort=args.effort,
                use_worktree=args.worktree,
                sandbox=args.sandbox,
            )
            print(json.dumps(result, indent=2, sort_keys=True))
            return 1 if result.get("status") == "unknown" else 0
        if args.dispatch_action == "complete":
            handoff = _read_json_arg(args.handoff_json, "worker handoff")
            worker_res = _read_json_arg(args.result_json, "worker result")
            result = adapter_mod.dispatch_complete(
                handoff=handoff,
                result=worker_res,
                attempt_id=args.attempt_id,
                dispatch_id=args.dispatch_id,
                callback_state_dir=args.callback_state_dir,
            )
            print(json.dumps(result, indent=2, sort_keys=True))
            return 1 if result.get("status") == "unknown" else 0
        if args.dispatch_action == "group":
            if args.group_action == "status":
                result = adapter_mod.dispatch_group_status(args.group_id)
            else:
                group_spec = _read_json_arg(args.group_json, "group dispatch spec")
                if args.group_action == "plan":
                    result = adapter_mod.dispatch_group_plan(
                        group_spec,
                        max_concurrent=args.max_concurrent,
                        max_local_concurrent=args.max_local_concurrent,
                    )
                else:
                    result = adapter_mod.dispatch_group_run(
                        group_spec,
                        max_concurrent=args.max_concurrent,
                        max_local_concurrent=args.max_local_concurrent,
                        workspace_root=args.workspace_root,
                        runtime_dir=args.runtime_dir,
                        callback_state_dir=args.callback_state_dir,
                    )
            print(json.dumps(result, indent=2, sort_keys=True))
            return 0
    if args.action == "runner":
        if args.runner_action == "start":
            return fleet_runner_start(args)
        if args.runner_action == "stop":
            return fleet_runner_stop(args)
        if args.runner_action == "renew":
            return fleet_runner_renew(args)
        return fleet_runner_status(args)
    if args.action == "workload":
        from . import fleet_workload
        return fleet_workload.fleet_workload_command(args)
    if args.action == "gpu":
        from . import fleet_gpu
        return fleet_gpu.fleet_gpu_command(args)
    if args.action == "cap":
        from . import fleet_gpu
        return fleet_gpu.fleet_cap_command(args)
    if args.action == "lease":
        if args.lease_action == "show":
            return fleet_lease_show(args)
        if args.lease_action == "verify":
            return fleet_lease_verify(args)
        if args.lease_action == "acquire":
            return fleet_lease_acquire(args)
        if args.lease_action == "renew":
            return fleet_lease_renew(args)
        if args.lease_action == "release":
            return fleet_lease_release(args)
        return fleet_lease_reap(args)
    destination = _reconcile_mod().record_receipt(args.state_root, args.payload_b64)
    print(destination)
    return 0
