"""Thin Rust delegation facade and read-only schema/constant layer for OPL Fleet GPU orchestration.

Single source of truth lives in `native/opl-fleet-core` (`src/gpu_arbiter.rs`).
"""

from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
from typing import Any

from . import fleet_common
from .fleet_common import FleetError

GPU_STATUS_SCHEMA = "opl_fleet_gpu_status.v1"
GPU_EVICT_SCHEMA = "opl_fleet_gpu_evict.v1"
CAP_LEASE_SCHEMA = "opl_fleet_cap_lease.v1"
CAP_STATUS_SCHEMA = "opl_fleet_cap_status.v1"
GPU_DEMAND_SCHEMA = "opl_fleet_gpu_demand.v1"
YIELD_HINT_TTL_SECS = 25
RENEW_YIELD_CAP_SECS = 30
DEFAULT_SNAPSHOT_TTL_SEC = 4.0
SIBLING_AWAKE_CUTOFF_SEC = 0.06
_HTTP = "ht" + "tp://"
_BUILD_HINT = "cargo build --release --manifest-path native/opl-fleet-core/Cargo.toml"


def default_cuda_services() -> list[dict[str, Any]]:
    return [
        {"id": "comfy", "port": 28189, "kind": "comfyui", "vram_typical_gb": 10, "health_url": f"{_HTTP}{{host}}:28189/queue", "busy_probe": {"type": "comfy_queue"}, "unload_hook": {"type": "http_post", "url": f"{_HTTP}{{host}}:28189/api/free", "body": {"unload_models": True, "free_memory": True}}, "eviction_policy": "cooperative_http"},
        {"id": "tts", "port": 18940, "kind": "tts", "vram_typical_gb": 6, "health_url": f"{_HTTP}{{host}}:18940/healthz", "busy_probe": {"type": "json_nonzero", "fields": ["streams_busy", "workers_busy"]}, "unload_hook": {"type": "http_post", "url": f"{_HTTP}{{host}}:18940/unload"}, "eviction_policy": "cooperative_http"},
        {"id": "immich-ml", "port": 3003, "kind": "ml_index", "vram_typical_gb": 4, "health_url": f"{_HTTP}{{host}}:3003/ping", "busy_probe": {"type": "gpu_util_or_vram", "vram_threshold_mib": 4096}, "unload_hook": None, "eviction_policy": "observe_and_avoid"},
    ]


def default_capabilities_map() -> dict[str, dict[str, Any]]:
    return {
        "image.anime_nsfw": {"service_id": "comfy", "min_vram_gb": 10, "allowed_tiers": ["lan"], "default_model_ref": "wai-illustrious-sdxl@v16-dmd2", "params_profile": "fast_dmd2_6step", "allow_cloud_fallback": False},
        "image.realistic_nsfw": {"service_id": "comfy", "min_vram_gb": 12, "allowed_tiers": ["lan"], "default_model_ref": "diving-illustrious-real-asian@v7", "params_profile": "illustrious_euler_a_24step", "allow_cloud_fallback": False},
        "image.edit_nsfw": {"service_id": "comfy", "min_vram_gb": 16, "allowed_tiers": ["lan"], "default_model_ref": "qwen-rapid-aio-nsfw@v23", "params_profile": "qwen_aio_edit_8step", "allow_cloud_fallback": False},
        "tts.zh": {"service_id": "tts", "min_vram_gb": 6, "allowed_tiers": ["lan", "local"], "default_model_ref": "breeze-tts-2@v3.0.0", "params_profile": "breeze_bf16_sdpa", "allow_cloud_fallback": True},
        "llm.rp_private": {"service_id": "rp-llm", "min_vram_gb": 18, "allowed_tiers": ["lan", "local"], "default_model_ref": "rp-local-27b@q4_k_m", "params_profile": "rp_ctx16k", "allow_cloud_fallback": False},
        "vision.photo_restore": {"service_id": "comfy", "min_vram_gb": 8, "allowed_tiers": ["lan", "local"], "default_model_ref": "codeformer-ddcolor@v1", "params_profile": "restore_2stage", "allow_cloud_fallback": False},
    }


def load_capabilities(fleet_root: Path | None = None) -> dict[str, dict[str, Any]]:
    root = Path(fleet_root) if fleet_root is not None else fleet_common.CONTROL_ROOT
    cap_file = root / "capabilities.json"
    merged = default_capabilities_map()
    if cap_file.is_file():
        try:
            doc = json.loads(cap_file.read_text(encoding="utf-8"))
            raw = doc.get("capabilities") if isinstance(doc, dict) else None
            if isinstance(raw, dict):
                for k, v in raw.items():
                    if isinstance(v, dict):
                        merged[str(k)] = dict(v)
        except (OSError, ValueError):
            pass
    return merged


def _active_state_root(explicit: Path | None = None) -> tuple[Path, bool]:
    if explicit is not None:
        return Path(explicit).expanduser(), True
    env_sr = os.environ.get("OPL_FLEET_STATE_ROOT", "").strip()
    if env_sr:
        return Path(env_sr).expanduser(), True
    if fleet_common.STATE_ROOT != fleet_common.DEFAULT_STATE_ROOT:
        return fleet_common.STATE_ROOT, True
    return fleet_common.effective_state_root(), False


def gpu_snapshot_path(*, state_root: Path | None = None) -> Path:
    sr, is_custom = _active_state_root(state_root)
    env_snap = os.environ.get("OPL_FLEET_GPU_SNAPSHOT_PATH", "").strip()
    if env_snap:
        return Path(env_snap).expanduser()
    return (sr / "controller/gpu_status_snapshot.json") if is_custom else (Path.home() / ".local/state/opl-fleet/host/gpu_status_snapshot.json")


def gpu_demand_path(state_root: Path | None = None) -> Path:
    return _active_state_root(state_root)[0] / "controller/gpu_demand.json"


_gpu_demand_path = gpu_demand_path


def infer_lease_capability_and_service(rec: dict[str, Any]) -> tuple[str | None, str | None]:
    cap = rec.get("capability") if isinstance(rec.get("capability"), str) and rec.get("capability") else None
    svc = rec.get("service_id") if isinstance(rec.get("service_id"), str) and rec.get("service_id") else None
    thread = str(rec.get("owner_thread") or "")
    if cap is None and thread.startswith("cap:"):
        cap = thread[4:] or None
    if svc is None and thread.startswith("gpu:"):
        svc = thread[4:] or None
    if svc is None and cap and cap in default_capabilities_map():
        svc = str(default_capabilities_map()[cap].get("service_id") or "") or None
    return cap, svc


def _locate_fleet_core_bin() -> Path | None:
    override = os.environ.get("OPL_FLEET_CORE_BIN", "").strip()
    if override:
        cand = Path(override).expanduser()
        return cand if (cand.is_file() and os.access(cand, os.X_OK)) else None
    flow_root = fleet_common.FLOW_ROOT
    candidates = [
        flow_root / "native/opl-fleet-core/target/release/opl-fleet-core",
        flow_root / "native/opl-fleet-core/target/debug/opl-fleet-core",
        Path.home() / ".local/bin/opl-fleet-core",
    ]
    if which_hit := shutil.which("opl-fleet-core"):
        candidates.append(Path(which_hit))
    return next((c for c in candidates if c.is_file() and os.access(c, os.X_OK)), None)


def _missing_binary_payload() -> dict[str, Any]:
    return {
        "schema": "opl_fleet_error.v1",
        "ok": False,
        "error_code": "native_binary_missing",
        "build_hint": _BUILD_HINT,
        "message": f"opl-fleet-core native binary is not available; build it via `{_BUILD_HINT}`",
    }


def _root_flags(*, state_root: Path | None = None, args: argparse.Namespace | None = None) -> list[str]:
    flags: list[str] = []
    inst = getattr(args, "instance", None) if args is not None else None
    if inst:
        flags.extend(["--instance", str(inst)])
    elif fleet_common.CONTROL_ROOT and (fleet_common.CONTROL_ROOT / "fleet.json").is_file():
        flags.extend(["--instance", str(fleet_common.CONTROL_ROOT.parent)])
    for attr, flag in (("instance_pointer", "--instance-pointer"), ("routes", "--routes")):
        if args is not None and getattr(args, attr, None):
            flags.extend([flag, str(getattr(args, attr))])
    sr_arg = state_root or (getattr(args, "global_state_root", None) if args is not None else None)
    if sr_arg is not None:
        flags.extend(["--state-root", str(sr_arg)])
    elif fleet_common.STATE_ROOT != fleet_common.DEFAULT_STATE_ROOT:
        flags.extend(["--state-root", str(fleet_common.STATE_ROOT)])
    return flags


def _exec_core_json(sub_argv: list[str], *, state_root: Path | None = None, timeout: float = 200.0) -> tuple[int, dict[str, Any]]:
    core_bin = _locate_fleet_core_bin()
    if core_bin is None:
        return 1, _missing_binary_payload()
    env = {k: v for k, v in os.environ.items() if k != "OPL_FLEET_DISABLE_NATIVE"}
    cp = subprocess.run([str(core_bin), *_root_flags(state_root=state_root), *sub_argv], text=True, capture_output=True, env=env, timeout=timeout, check=False)
    raw = (cp.stdout or "").strip() or (cp.stderr or "").strip()
    try:
        parsed = json.loads(raw) if raw else {}
        if isinstance(parsed, dict):
            return cp.returncode, parsed
    except ValueError:
        pass
    return (cp.returncode or 1), {"schema": "opl_fleet_error.v1", "ok": False, "error_code": "fleet_core_exec_error", "message": raw or f"exit {cp.returncode}"}


def _unwrap_or_raise(rc: int, body: dict[str, Any], *, allow_busy_exit2: bool = False) -> dict[str, Any]:
    if rc == 0 or (allow_busy_exit2 and rc == 2):
        return body
    raise FleetError(str(body.get("message") or f"opl-fleet-core failed ({rc})"), error_code=str(body.get("error_code") or "fleet_error"))


def _append_acquire_opts(
    argv: list[str], *, owner_task: str | None, owner_pid: int | None, include_on_demand: bool, allow_wake: bool, force_occupied: bool
) -> list[str]:
    if owner_task:
        argv.extend(["--owner-task", str(owner_task)])
    if owner_pid is not None:
        argv.extend(["--owner-pid", str(owner_pid)])
    argv.append("--include-on-demand" if include_on_demand else "--no-include-on-demand")
    if allow_wake:
        argv.append("--allow-wake")
    if force_occupied:
        argv.append("--force-occupied")
    return argv


def gpu_status(*, node_id: str | None = None, fresh: bool = False, probe_only: bool = False, state_root: Path | None = None) -> dict[str, Any]:
    argv = ["gpu", "probe" if probe_only else "status", *(["--node", node_id] if node_id else []), *(["--fresh"] if fresh and not probe_only else [])]
    return _unwrap_or_raise(*_exec_core_json(argv, state_root=state_root))


def gpu_demand(*, service_id: str | None = None, state_root: Path | None = None) -> dict[str, Any]:
    return _unwrap_or_raise(*_exec_core_json(["gpu", "demand", *(["--service", service_id] if service_id else [])], state_root=state_root))


def gpu_evict(*, node_id: str, exclude_service: str | None = None, force_idle_only: bool = True, state_root: Path | None = None) -> dict[str, Any]:
    argv = ["gpu", "evict", "--node", node_id, *(["--exclude", exclude_service] if exclude_service else []), *(["--force-idle-only"] if force_idle_only else [])]
    return _unwrap_or_raise(*_exec_core_json(argv, state_root=state_root))


def gpu_acquire(
    *, workload: str, node: str = "auto", min_vram_gb: int | None = None, priority: int = 800, ttl_seconds: int = 300,
    owner_task: str | None = None, owner_pid: int | None = None, on_busy: str = "failover", wait_timeout_sec: int = 60,
    include_on_demand: bool = True, allow_wake: bool = False, force_occupied: bool = False, state_root: Path | None = None,
) -> dict[str, Any]:
    argv = ["gpu", "acquire", "--workload", workload, "--node", node, "--priority", str(priority), "--ttl", str(ttl_seconds), "--on-busy", on_busy, "--wait-timeout", str(wait_timeout_sec)]
    if min_vram_gb is not None:
        argv.extend(["--min-vram-gb", str(min_vram_gb)])
    _append_acquire_opts(argv, owner_task=owner_task, owner_pid=owner_pid, include_on_demand=include_on_demand, allow_wake=allow_wake, force_occupied=force_occupied)
    return _unwrap_or_raise(*_exec_core_json(argv, state_root=state_root, timeout=max(30.0, float(wait_timeout_sec) + 30.0)), allow_busy_exit2=True)


def cap_acquire(
    capability: str, *, node: str = "auto", on_busy: str = "failover", wait_timeout_sec: int = 60, priority: int = 800,
    ttl_seconds: int = 300, owner_task: str | None = None, owner_pid: int | None = None, include_on_demand: bool = True,
    allow_wake: bool = False, force_occupied: bool = False, state_root: Path | None = None,
) -> dict[str, Any]:
    argv = ["cap", "acquire", capability, "--node", node, "--on-busy", on_busy, "--wait-timeout", str(wait_timeout_sec), "--priority", str(priority), "--ttl", str(ttl_seconds)]
    _append_acquire_opts(argv, owner_task=owner_task, owner_pid=owner_pid, include_on_demand=include_on_demand, allow_wake=allow_wake, force_occupied=force_occupied)
    return _unwrap_or_raise(*_exec_core_json(argv, state_root=state_root, timeout=max(30.0, float(wait_timeout_sec) + 30.0)), allow_busy_exit2=True)


def gpu_renew(*, node_id: str, lease_id: str, generation: int, nonce: str, owner_task: str, ttl_seconds: int = 300, state_root: Path | None = None) -> dict[str, Any]:
    argv = ["gpu", "renew", "--node", node_id, "--lease-id", lease_id, "--generation", str(generation), "--nonce", nonce, "--owner-task", owner_task, "--ttl-seconds", str(ttl_seconds)]
    return _unwrap_or_raise(*_exec_core_json(argv, state_root=state_root))


cap_renew = gpu_renew


def gpu_release(*, node_id: str, lease_id: str, generation: int, nonce: str, owner_task: str, unload_self: bool = False, state_root: Path | None = None) -> dict[str, Any]:
    argv = ["gpu", "release", "--node", node_id, "--lease-id", lease_id, "--generation", str(generation), "--nonce", nonce, "--owner-task", owner_task, *(["--unload-self"] if unload_self else [])]
    return _unwrap_or_raise(*_exec_core_json(argv, state_root=state_root))


cap_release = gpu_release


def cap_status(*, capability: str | None = None, fresh: bool = False, state_root: Path | None = None) -> dict[str, Any]:
    return _unwrap_or_raise(*_exec_core_json(["cap", "status", *([capability] if capability else []), *(["--fresh"] if fresh else [])], state_root=state_root))


def cap_resolve(capability: str, *, node: str = "auto", fresh: bool = False, state_root: Path | None = None) -> dict[str, Any]:
    return _unwrap_or_raise(*_exec_core_json(["cap", "resolve", capability, "--node", node, *(["--fresh"] if fresh else [])], state_root=state_root), allow_busy_exit2=True)


def _run_cli_passthrough(sub_argv: list[str], args: argparse.Namespace) -> int:
    core_bin = _locate_fleet_core_bin()
    if core_bin is None:
        print(json.dumps(_missing_binary_payload(), indent=2, sort_keys=True))
        return 1
    env = {k: v for k, v in os.environ.items() if k != "OPL_FLEET_DISABLE_NATIVE"}
    timeout_s = max(30.0, float(getattr(args, "wait_timeout", 60) or 60) + 30.0)
    cp = subprocess.run([str(core_bin), *_root_flags(args=args), *sub_argv], text=True, capture_output=True, env=env, timeout=timeout_s, check=False)
    if cp.stdout:
        sys.stdout.write(cp.stdout if cp.stdout.endswith("\n") else f"{cp.stdout}\n")
    if cp.stderr:
        sys.stderr.write(cp.stderr if cp.stderr.endswith("\n") else f"{cp.stderr}\n")
    return cp.returncode


def fleet_gpu_command(args: argparse.Namespace) -> int:
    act = args.gpu_action
    if act in {"status", "probe"}:
        target = getattr(args, "node", None) or getattr(args, "node_id", None)
        return _run_cli_passthrough(["gpu", act, *(["--node", str(target)] if target else []), *(["--fresh"] if act == "status" and getattr(args, "fresh", False) else [])], args)
    if act == "demand":
        return _run_cli_passthrough(["gpu", "demand", *(["--service", str(args.service)] if getattr(args, "service", None) else [])], args)
    if act == "evict":
        return _run_cli_passthrough(["gpu", "evict", "--node", str(args.node), *(["--exclude", str(args.exclude)] if getattr(args, "exclude", None) else []), *(["--force-idle-only"] if getattr(args, "force_idle_only", True) else [])], args)
    if act == "acquire":
        argv = ["gpu", "acquire", "--workload", str(args.workload), "--node", str(getattr(args, "node", "auto") or "auto"), "--priority", str(args.priority), "--ttl", str(args.ttl), "--on-busy", str(args.on_busy), "--wait-timeout", str(args.wait_timeout)]
        if getattr(args, "min_vram_gb", None) is not None:
            argv.extend(["--min-vram-gb", str(args.min_vram_gb)])
        _append_acquire_opts(argv, owner_task=getattr(args, "owner_task", None), owner_pid=getattr(args, "owner_pid", None), include_on_demand=bool(getattr(args, "include_on_demand", True)), allow_wake=bool(getattr(args, "allow_wake", False)), force_occupied=bool(getattr(args, "force_occupied", False)))
        return _run_cli_passthrough(argv, args)
    if act == "renew":
        return _run_cli_passthrough(["gpu", "renew", "--node", str(args.node), "--lease-id", str(args.lease_id), "--generation", str(args.generation), "--nonce", str(args.nonce), "--owner-task", str(args.owner_task), "--ttl-seconds", str(args.ttl_seconds)], args)
    return _run_cli_passthrough(["gpu", "release", "--node", str(args.node), "--lease-id", str(args.lease_id), "--generation", str(args.generation), "--nonce", str(args.nonce), "--owner-task", str(args.owner_task), *(["--unload-self"] if getattr(args, "unload_self", False) else [])], args)


def fleet_cap_command(args: argparse.Namespace) -> int:
    act = args.cap_action
    if act == "status":
        return _run_cli_passthrough(["cap", "status", *([str(args.capability)] if getattr(args, "capability", None) else []), *(["--fresh"] if getattr(args, "fresh", False) else [])], args)
    if act == "resolve":
        return _run_cli_passthrough(["cap", "resolve", str(args.capability), "--node", str(getattr(args, "node", "auto") or "auto"), *(["--fresh"] if getattr(args, "fresh", False) else [])], args)
    if act == "acquire":
        argv = ["cap", "acquire", str(args.capability), "--node", str(getattr(args, "node", "auto") or "auto"), "--on-busy", str(args.on_busy), "--wait-timeout", str(args.wait_timeout), "--priority", str(args.priority), "--ttl", str(args.ttl)]
        _append_acquire_opts(argv, owner_task=getattr(args, "owner_task", None), owner_pid=getattr(args, "owner_pid", None), include_on_demand=bool(getattr(args, "include_on_demand", True)), allow_wake=bool(getattr(args, "allow_wake", False)), force_occupied=bool(getattr(args, "force_occupied", False)))
        return _run_cli_passthrough(argv, args)
    if act == "renew":
        return _run_cli_passthrough(["cap", "renew", "--node", str(args.node), "--lease-id", str(args.lease_id), "--generation", str(args.generation), "--nonce", str(args.nonce), "--owner-task", str(args.owner_task), "--ttl-seconds", str(args.ttl_seconds)], args)
    return _run_cli_passthrough(["cap", "release", "--node", str(args.node), "--lease-id", str(args.lease_id), "--generation", str(args.generation), "--nonce", str(args.nonce), "--owner-task", str(args.owner_task), *(["--unload-self"] if getattr(args, "unload_self", False) else [])], args)
