#!/usr/bin/env python3
"""OPL Fleet engine backed by one private OPL Instance.

Facade that re-exports the supported OPL Fleet callable/constant surface and
keeps the CLI entry point, while the implementation lives in medium-grained
domain modules under scripts/fleet/.  The retained stdlib imports
are part of the test patch seam (fleet.<module>), not a public API contract.
"""

from __future__ import annotations

import os
import sys


def _try_exec_native_cli() -> None:
    if os.environ.get("OPL_FLEET_DISABLE_NATIVE", "").strip().lower() in {"1", "true", "yes"}:
        return
    raw = sys.argv[1:]
    if not raw or "-h" in raw or "--help" in raw:
        return
    idx = 0
    while idx < len(raw) and raw[idx].startswith("-"):
        flag = raw[idx].split("=", 1)[0]
        if flag not in {"--instance", "--instance-pointer", "--routes", "--state-root"}:
            return
        if "=" not in raw[idx]:
            idx += 1
        idx += 1
    if idx >= len(raw):
        return
    cmd = raw[idx]
    sub = raw[idx + 1] if idx + 1 < len(raw) else ""
    fast_ok = (
        cmd == "runs"
        or (cmd == "lease" and sub in {"show", "renew", "release", "reap"})
        or (cmd == "gpu" and sub in {"status", "probe", "demand", "acquire", "renew", "release", "evict"})
        or (cmd == "cap" and sub in {"status", "resolve", "acquire", "renew", "release"})
    )
    if not fast_ok:
        return
    flow_root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    home_dir = os.environ.get("HOME") or os.path.expanduser("~")
    for candidate in (
        os.path.join(flow_root, "native/opl-fleet-core/target/release/opl-fleet-core"),
        os.path.join(home_dir, ".local/bin/opl-fleet-core"),
    ):
        if os.path.isfile(candidate) and os.access(candidate, os.X_OK):
            os.execv(candidate, [candidate, *raw])


if __name__ == "__main__":
    _try_exec_native_cli()

import argparse
import datetime as dt
import json
import platform
import shutil
import socket
import subprocess
from pathlib import Path
from typing import Any

if __name__ == "__main__":
    # Attach the repo .venv / cached uv site-packages before importing fleet_cli (typer).
    try:
        import opl_runtime as _opl_runtime  # noqa: F401
    except ModuleNotFoundError:
        from scripts import opl_runtime as _opl_runtime  # noqa: F401
    from fleet.fleet_cli import main as _cli_main

    try:
        raise SystemExit(_cli_main())
    except Exception as _exc:
        _ts = dt.datetime.now(dt.timezone.utc).replace(microsecond=0).isoformat()
        print(f"[{_ts}] opl-fleet failed: {_exc}", file=sys.stderr)
        raise SystemExit(1)

from fleet_inventory import collect_inventory, validate_inventory

from fleet import (
    fleet_common,
)

FLOW_ROOT = fleet_common.FLOW_ROOT
CONFIG_PATH = fleet_common.CONFIG_PATH
ROUTES_PATH = fleet_common.ROUTES_PATH
STATE_ROOT = fleet_common.STATE_ROOT
DEFAULT_INSTANCE_POINTER_PATH = fleet_common.DEFAULT_INSTANCE_POINTER_PATH
INSTANCE_POINTER_PATH = fleet_common.INSTANCE_POINTER_PATH
RUNNER_PATH = fleet_common.RUNNER_PATH
NODE_ID_PATTERN = fleet_common.NODE_ID_PATTERN
OWNER_ID_PATTERN = fleet_common.OWNER_ID_PATTERN
ROLE_PATTERN = fleet_common.ROLE_PATTERN
COMMIT_PATTERN = fleet_common.COMMIT_PATTERN
EXCLUSIVE_TAG_PATTERN = fleet_common.EXCLUSIVE_TAG_PATTERN
LEASE_SCHEMA_V2 = fleet_common.LEASE_SCHEMA_V2
LEASE_SCHEMA_V3 = fleet_common.LEASE_SCHEMA_V3
MAX_NODE_SLOTS = fleet_common.MAX_NODE_SLOTS
LEASE_WORKLOAD_CLASSES = fleet_common.LEASE_WORKLOAD_CLASSES
LIVE_ONLY_POLICY_FEATURES = fleet_common.LIVE_ONLY_POLICY_FEATURES
PREEMPTIBLE_WORKLOAD_CLASSES = fleet_common.PREEMPTIBLE_WORKLOAD_CLASSES
PROTECTED_WORKLOAD_CLASSES = fleet_common.PROTECTED_WORKLOAD_CLASSES
LEASE_PHASES = fleet_common.LEASE_PHASES
AVAILABILITY_POLICIES = fleet_common.AVAILABILITY_POLICIES
DISPATCH_ADAPTERS = fleet_common.DISPATCH_ADAPTERS
LOCAL_DISPATCH_ADAPTERS = fleet_common.LOCAL_DISPATCH_ADAPTERS
ADMISSION_FIELDS = fleet_common.ADMISSION_FIELDS
ADMISSION_OPTIONAL_FIELDS = fleet_common.ADMISSION_OPTIONAL_FIELDS
GPU_APIS = fleet_common.GPU_APIS
EXECUTION_REQUIREMENTS_SCHEMA = fleet_common.EXECUTION_REQUIREMENTS_SCHEMA
SKILL_REFERENCE_SCHEMA = fleet_common.SKILL_REFERENCE_SCHEMA
MAX_EXECUTION_REQUIREMENTS_BYTES = fleet_common.MAX_EXECUTION_REQUIREMENTS_BYTES
MAX_EXECUTION_OUTPUT_BYTES = fleet_common.MAX_EXECUTION_OUTPUT_BYTES
REMOTE_EXECUTION_TIMEOUT_SECONDS = fleet_common.REMOTE_EXECUTION_TIMEOUT_SECONDS
REMOTE_EXECUTOR = fleet_common.REMOTE_EXECUTOR
LEASE_FIELDS = fleet_common.LEASE_FIELDS
LEASE_REQUIRED_FIELDS = fleet_common.LEASE_REQUIRED_FIELDS
LEASE_OPTIONAL_FIELDS = fleet_common.LEASE_OPTIONAL_FIELDS
RECEIPT_FIELDS = fleet_common.RECEIPT_FIELDS
PET_FILES = fleet_common.PET_FILES
REPORT_FIELDS = fleet_common.REPORT_FIELDS
REPOSITORY_FETCH_TIMEOUT_SECONDS = fleet_common.REPOSITORY_FETCH_TIMEOUT_SECONDS
_INSTANCE_OWNER = fleet_common._INSTANCE_OWNER
FleetError = fleet_common.FleetError

from fleet.fleet_common import (
    configure_instance, effective_instance_pointer_path, effective_routes_source, effective_state_root,
    install_fleet_command, runtime_path_overrides, write_instance_pointer, run, read_json, sha256_file,
    atomic_json, effective_codex_home, normalize_node_id, node_identity, utc_now, parse_utc, parse_requirements, dispatch_adapter,
)

from fleet.fleet_control import (
    manifest, managed_repository_owner, node_registry, control_commit, checkout_commit, update_checkout, update_checkout_best_effort, update_control, github_repository_from_remote, git_value, github_head, fetch_state_file, remote_asset_catalog,
)

from fleet.fleet_reconcile import (
    update_flow, restart_after_flow_update, pet_manifest, pet_files_match, reconcile_pets, workspace_root, reconcile_repository,
    reconcile_workspace_repositories, fleet_repositories, validated_control_checkout,
    install_runner, fetch_skill_reference, reconcile_flow_experience_baseline,
    codex_plugin_skill_roots, skill_present, install_missing_owner_skills, runner_call,
    build_receipt, validate_receipt, render_status, format_bytes, markdown_text,
    build_asset_catalog, render_assets, write_asset_catalog, record_receipt, report_receipt,
    install_macos_schedule, install_wsl_schedule, install_linux_schedule, install_schedule,
    reconcile, join,
)

from fleet.fleet_workspace import (
    PROFILE_SCHEMA, PROFILE_PATH, canonical_json_digest, validate_workspace_profiles,
    workspace_profile_catalog, workspace_profile, profile_workspace_root,
    profile_environment_contract, profile_environment_fingerprint,
    ledger_readback, sync_ledger, workspace_readback, sync_workspace,
    workspace_command,
)

from fleet.fleet_workflow import (
    workflow_status, reconcile_workflow, set_flagship, record_projection, workflow_command,
)

from fleet.fleet_features import (
    MAX_FUTURE_CLOCK_SKEW_SECONDS, inventory_is_fresh, inventory_age_seconds, parse_memory_bytes, gpu_profiles, matching_gpus, node_features,
)

from fleet.fleet_lease import (
    NETWORK_TIER_SCORES, SUPPORTED_LEASE_SCHEMAS, lease_paths, empty_lease_store,
    normalize_exclusive_tags, resolve_node_max_slots, resolve_node_exclusive_tags,
    project_primary_leases, node_leases_from_store, summarize_node_slots, check_slot_admission,
    validate_owner_id, validate_role, validate_admission, validate_lease, validate_lease_store, lease_lock,
    read_lease_store, write_lease_store, lease_is_expired, audit_lease, reap_expired_leases, public_lease,
    active_node_leases, active_lease_map, validate_ttl,
    build_lease, acquire_lease_record, assert_lease_cas, renew_lease_record, release_lease_record, effective_network_tier, score_node_candidate, select_nodes,
)

from fleet.fleet_model_cache import (
    MODEL_SYNC_SCHEMA, MODEL_UPDATES_SCHEMA,
    default_cache_root, validate_model_id, ensure_model, model_status, evict_models,
    load_models_lock, model_sync, model_check_updates,
)

from fleet.fleet_runner import (
    validate_work_volume_route, read_routes, validate_runner_control, tailscale_online, work_volume_status, doctor_result, data_job_admission, controller_guard, runner_role_nodes,
    assert_runner_role_node, assert_runner_role_workload, assert_lease_admission, build_admission_receipt, verify_lease_record, runner_transaction_path, runner_binding, runner_control_route,
    runner_control_call, github_runner_state, wait_runner_state, wait_runner_processes, read_runner_transaction, runner_transaction_from_lease, confirm_runner_shutdown, fleet_runner_start,
    fleet_runner_stop, fleet_runner_renew, fleet_runner_status, tcp_probe, resolve_ssh_alias, probe_route_reachability, power_status, power_wake, power_sleep,
)

from fleet.fleet_dispatch import (
    validate_execution_requirements, read_execution_requirements, request_value, dispatch_adapter_from_args, dispatch_request, dispatch_candidates, dispatch_plan_payload, dispatch_lease,
    fleet_dispatch_plan, fleet_dispatch_acquire, fleet_dispatch_verify, validate_execution_argv, validate_execution_result, execute_ssh_session, validate_data_job_artifact_path, fetch_data_job_artifact, run_data_job, fleet_dispatch_execute, fleet_dispatch_release, fleet_run_pool,
    record_external_run_history,
)

from fleet.fleet_adapter import (
    CONTEXT_SCHEMA, LAUNCH_ENVELOPE_SCHEMA, GROUP_RECEIPT_SCHEMA,
    restore_handoff_context, dispatch_run, dispatch_complete,
    dispatch_group_plan, dispatch_group_run, dispatch_group_status,
)

from fleet.fleet_telemetry import (
    RUN_RECORD_SCHEMA, ANALYTICS_SCHEMA, TASK_CATEGORIES,
    classify_task_category, infer_advisory_prefer, compute_fleet_analytics, render_fleet_analytics_markdown,
)

from fleet.fleet_discover import (
    DISCOVERY_SCHEMA, discover_fleet_topology, sync_discovered_routes, approve_discovered_candidate,
)

from fleet.fleet_burst_adapters import (
    BURST_TIERS, COLAB_GPU_CHOICES, LAN_CUDA_VRAM_CEILING_GB,
    resolve_burst_tier_config, select_hpc_slurm_partition, select_colab_gpu_type,
    run_hpc_slurm_batch, run_colab_ephemeral_burst,
)

from fleet.fleet_gpu import (
    GPU_STATUS_SCHEMA, GPU_EVICT_SCHEMA, CAP_LEASE_SCHEMA, CAP_STATUS_SCHEMA, GPU_DEMAND_SCHEMA,
    gpu_status, gpu_demand, gpu_evict, gpu_acquire, gpu_renew, gpu_release,
    cap_status, cap_resolve, cap_acquire, cap_renew, cap_release,
    fleet_gpu_command, fleet_cap_command,
)

from fleet.fleet_cli import (
    fleet_status, fleet_assets, fleet_nodes, fleet_select, fleet_doctor, fleet_data_job_run, fleet_lease_show, fleet_lease_acquire, fleet_lease_verify,
    fleet_lease_renew, fleet_lease_release, fleet_lease_reap, fleet_power_command, fleet_run_command, fleet_run_record_command, fleet_runs_command,
    fleet_discover_command, fleet_analytics_command, fleet_matrix_command, parse_args, main,
)


def __getattr__(name: str) -> Any:
    # CONTROL_ROOT is mutable at runtime (configure_instance owns it in
    # fleet_common); proxy it dynamically instead of copying the binding.
    if name == "CONTROL_ROOT":
        return fleet_common.CONTROL_ROOT
    raise AttributeError(name)


def format_failure_message(exc: Exception, *, now: dt.datetime | None = None) -> str:
    timestamp = (now or utc_now()).astimezone(dt.timezone.utc).replace(microsecond=0).isoformat()
    return f"[{timestamp}] opl-fleet failed: {exc}"


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as exc:
        print(format_failure_message(exc), file=sys.stderr)
        raise SystemExit(1)
