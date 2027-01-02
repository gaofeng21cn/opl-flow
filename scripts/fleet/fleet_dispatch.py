"""Dispatch planning, execution requirements, SSH execution, and dispatch CLI commands."""

from __future__ import annotations

from typing import Annotated, Any, Literal
from pathlib import Path
import argparse
try:
    from pydantic import BaseModel, ConfigDict, Field, StrictBool, StrictInt, StrictStr, field_validator, model_validator
except (ModuleNotFoundError, ImportError):
    try:
        from ..opl_runtime import BaseModel, ConfigDict, Field, StrictBool, StrictInt, StrictStr, field_validator, model_validator  # type: ignore[attr-defined]
    except (ImportError, ValueError):
        from opl_runtime import BaseModel, ConfigDict, Field, StrictBool, StrictInt, StrictStr, field_validator, model_validator  # type: ignore[attr-defined]
import datetime as dt
import json
import os
import re
import shlex
import shutil
import platform
import subprocess
import tempfile
import time
import uuid
try:
    import resource as _resource_mod
except ImportError:
    _resource_mod = None  # type: ignore[assignment]
from . import fleet_burst_adapters
from . import fleet_common
from . import fleet_sandbox
from . import fleet_telemetry
from .fleet_common import EXECUTION_REQUIREMENTS_SCHEMA, FleetError, GPU_APIS, LEASE_PHASES, LEASE_WORKLOAD_CLASSES, MAX_EXECUTION_OUTPUT_BYTES, MAX_EXECUTION_REQUIREMENTS_BYTES, MAX_NODE_SLOTS, PREEMPTIBLE_WORKLOAD_CLASSES, REMOTE_EXECUTION_TIMEOUT_SECONDS, REMOTE_EXECUTOR, dispatch_adapter, normalize_node_id, parse_requirements, parse_utc, run, utc_now
from .fleet_control import control_commit, manifest, node_registry, remote_asset_catalog
from .fleet_features import gpu_profiles
from .fleet_lease import acquire_lease_record, active_lease_map, active_node_leases, lease_lock, normalize_exclusive_tags, public_lease, read_lease_store, release_lease_record, select_nodes, validate_owner_id, validate_role, validate_ttl

_ACTIVE_LEASE_MAP_CODE = active_lease_map.__code__
from .fleet_runner import assert_lease_admission, assert_runner_role_node, assert_runner_role_workload, build_admission_receipt, controller_guard, data_job_admission, doctor_result, power_wake, probe_route_reachability, read_routes, resolve_ssh_alias, runner_role_nodes, verify_lease_record

try:
    from .. import opl_state_store as state_store
except (ImportError, ValueError):  # Direct script execution.
    import opl_state_store as state_store

class _ExecutionRequirementsModel(BaseModel):
    model_config = ConfigDict(extra="ignore", populate_by_name=True)
    schema_version: Literal["opl_execution_requirements.v1"] = Field(alias="schema")
    adapter: StrictStr = "lease-only"
    requires: list[StrictStr] = Field(default_factory=list)
    prefer: list[StrictStr] = Field(default_factory=list)
    min_memory_gb: Annotated[StrictInt, Field(ge=0)] = 0
    gpu_api: Literal["any", "cuda", "metal"] = "any"
    min_gpu_memory_gb: Annotated[StrictInt, Field(ge=0)] = 0
    gpu_model: Annotated[StrictStr, Field(min_length=1, max_length=120, pattern=r"^[^\x00\r\n]+$")] | None = None
    workload_class: StrictStr = "background"
    priority: Annotated[StrictInt, Field(ge=0, le=1000)] = 300
    preemptible: StrictBool = False
    phase: StrictStr = "interruptible"
    ttl_seconds: Annotated[StrictInt, Field(ge=60, le=86_400)] = 3600
    slots: Annotated[StrictInt, Field(ge=1, le=MAX_NODE_SLOTS)] = 1
    exclusive_node: StrictBool | None = None
    exclusive_tags: list[StrictStr] = Field(default_factory=list)

    @model_validator(mode="after")
    def _check_invariants(self) -> "_ExecutionRequirementsModel":
        if len(self.requires) != len(set(self.requires)):
            raise ValueError("execution requirements list is invalid")
        parse_requirements(",".join(self.requires))
        if len(self.prefer) != len(set(self.prefer)):
            raise ValueError("execution prefer list is invalid")
        parse_requirements(",".join(self.prefer))
        if len(self.exclusive_tags) != len(set(self.exclusive_tags)):
            raise ValueError("execution exclusive_tags list is invalid")
        normalize_exclusive_tags(self.exclusive_tags)
        dispatch_adapter(self.adapter)
        if self.workload_class not in LEASE_WORKLOAD_CLASSES:
            raise ValueError("execution requirements workload class is invalid")
        if self.phase not in LEASE_PHASES:
            raise ValueError("execution requirements phase is invalid")
        if self.preemptible and self.workload_class not in PREEMPTIBLE_WORKLOAD_CLASSES:
            raise ValueError("execution requirements workload cannot be preemptible")
        return self


class _ExecutionResultModel(BaseModel):
    model_config = ConfigDict(extra="ignore", populate_by_name=True)
    schema_version: Literal["codex_fleet_ssh_execution_result.v1"] = Field(alias="schema")
    started_at: Any
    finished_at: Any
    exit_code: StrictInt | None
    timed_out: StrictBool
    stdout: StrictStr
    stderr: StrictStr
    stdout_truncated: StrictBool
    stderr_truncated: StrictBool

    @field_validator("stdout", "stderr")
    @classmethod
    def _bounded_output(cls, value: str) -> str:
        if len(value.encode("utf-8")) > MAX_EXECUTION_OUTPUT_BYTES * 4:
            raise ValueError("SSH execution result is invalid")
        return value

    @field_validator("started_at", "finished_at")
    @classmethod
    def _valid_ts(cls, value: Any) -> Any:
        parse_utc(value)
        return value


def validate_execution_requirements(value: Any) -> dict[str, Any]:
    if not isinstance(value, dict):
        raise FleetError("execution requirements must be a JSON object")
    if len(json.dumps(value, ensure_ascii=False, sort_keys=True).encode("utf-8")) > MAX_EXECUTION_REQUIREMENTS_BYTES:
        raise FleetError("execution requirements exceed size limit")
    if "gpu_model" in value and value["gpu_model"] is None:
        raise FleetError("execution requirements GPU model is invalid")
    parsed = fleet_common.runtime.validate_model(_ExecutionRequirementsModel, value, error_cls=FleetError)
    assert isinstance(parsed, _ExecutionRequirementsModel)
    reqs = set(parsed.requires)
    if parsed.gpu_api != "any":
        reqs |= {parsed.gpu_api, "gpu"}
    elif parsed.min_gpu_memory_gb or parsed.gpu_model:
        reqs.add("gpu")
    return {
        "schema": EXECUTION_REQUIREMENTS_SCHEMA,
        "adapter": parsed.adapter,
        "requires": sorted(reqs),
        "prefer": sorted(parsed.prefer),
        "min_memory_gb": parsed.min_memory_gb,
        "gpu_api": parsed.gpu_api,
        "min_gpu_memory_gb": parsed.min_gpu_memory_gb,
        "gpu_model": parsed.gpu_model,
        "workload_class": parsed.workload_class,
        "priority": parsed.priority,
        "preemptible": parsed.preemptible,
        "phase": parsed.phase,
        "ttl_seconds": parsed.ttl_seconds,
        "slots": parsed.slots,
        "exclusive_node": parsed.exclusive_node,
        "exclusive_tags": normalize_exclusive_tags(parsed.exclusive_tags),
    }

def read_execution_requirements(value: str | None) -> dict[str, Any]:
    if not value:
        return validate_execution_requirements(
            {"schema": EXECUTION_REQUIREMENTS_SCHEMA}
        )
    source = value
    if value.startswith("@"):
        path = Path(value[1:]).expanduser()
        if not path.is_file() or path.stat().st_size > MAX_EXECUTION_REQUIREMENTS_BYTES:
            raise FleetError("execution requirements file is unavailable or too large")
        source = path.read_text(encoding="utf-8")
    try:
        payload = json.loads(source)
    except json.JSONDecodeError as exc:
        raise FleetError("execution requirements must be valid JSON") from exc
    return validate_execution_requirements(payload)

def request_value(
    args: argparse.Namespace,
    requirements: dict[str, Any],
    name: str,
    default: Any,
) -> Any:
    explicit = getattr(args, name, None)
    return requirements.get(name, default) if explicit is None else explicit

def dispatch_adapter_from_args(args: argparse.Namespace) -> str:
    requirements = read_execution_requirements(getattr(args, "requirements_json", None))
    explicit = getattr(args, "adapter", None)
    return str(explicit if explicit is not None else requirements["adapter"])

def _load_execution_contract() -> Any:
    """Lazy-load Flow execution handoff validator only when --handoff-json is used."""
    try:
        from .. import opl_execution as contract
    except (ImportError, ValueError):
        import opl_execution as contract
    return contract


def worker_handoff(args: argparse.Namespace) -> dict[str, Any] | None:
    source = getattr(args, "handoff_json", None)
    if not source:
        return None
    contract = _load_execution_contract()
    try:
        if source.startswith("@"):
            path = Path(source[1:]).expanduser()
            if path.stat().st_size > 32768:
                raise FleetError("worker handoff exceeds size limit")
            source = path.read_text(encoding="utf-8")
        handoff = contract.validate_handoff(json.loads(source))
        if getattr(args, "owner_task", None) not in (None, handoff["objective_id"]):
            raise FleetError("dispatch owner task does not match worker handoff")
        return handoff
    except (ValueError, OSError) as exc:
        raise FleetError(str(exc)) from exc


def _worker_binding_from_args(
    args: argparse.Namespace,
    handoff: dict[str, Any] | None,
) -> dict[str, str] | None:
    raw_digest = getattr(args, "binding_sha256", None)
    if handoff and raw_digest:
        raise FleetError("pass either --handoff-json or --binding-sha256, not both")
    if handoff:
        return _load_execution_contract().handoff_binding(handoff)
    if raw_digest:
        digest = str(raw_digest).strip().lower()
        if not re.fullmatch(r"[0-9a-f]{64}", digest):
            raise FleetError("binding_sha256 must be a 64-character hex SHA-256 digest")
        owner_task = validate_owner_id(getattr(args, "owner_task", None), "owner task", required=True)
        assert owner_task is not None
        attempt_id = str(getattr(args, "attempt_id", None) or getattr(args, "owner_run", None) or owner_task).strip()
        owner_id = str(getattr(args, "owner_thread", None) or owner_task).strip()
        return {
            "attempt_id": attempt_id,
            "objective_id": owner_task,
            "owner_id": owner_id,
            "handoff_sha256": digest,
        }
    return None


def dispatch_request(args: argparse.Namespace) -> dict[str, Any]:
    handoff = worker_handoff(args)
    worker_binding = _worker_binding_from_args(args, handoff)
    requirements = read_execution_requirements(getattr(args, "requirements_json", None))
    adapter = str(request_value(args, requirements, "adapter", "lease-only"))
    metadata = dispatch_adapter(adapter)
    explicit_requires = getattr(args, "requires", None)
    required = parse_requirements(
        str(explicit_requires)
    ) if explicit_requires is not None else set(requirements["requires"])
    explicit_prefer = getattr(args, "prefer", None)
    prefer = parse_requirements(
        str(explicit_prefer)
    ) if explicit_prefer is not None else set(requirements.get("prefer") or ())
    min_memory_gb = int(request_value(args, requirements, "min_memory_gb", 0))
    gpu_api = str(request_value(args, requirements, "gpu_api", "any"))
    min_gpu_memory_gb = int(
        request_value(args, requirements, "min_gpu_memory_gb", 0)
    )
    gpu_model = request_value(args, requirements, "gpu_model", None)
    if gpu_api not in GPU_APIS:
        raise FleetError("dispatch GPU API is invalid")
    if gpu_api != "any":
        required.update({gpu_api, "gpu"})
    elif min_gpu_memory_gb or gpu_model:
        required.add("gpu")
    if min_memory_gb < 0:
        raise FleetError("minimum memory must not be negative")
    if min_gpu_memory_gb < 0:
        raise FleetError("minimum GPU memory must not be negative")
    if gpu_model is not None and (
        not isinstance(gpu_model, str)
        or not 1 <= len(gpu_model) <= 120
        or any(character in gpu_model for character in ("\x00", "\r", "\n"))
    ):
        raise FleetError("dispatch GPU model is invalid")
    priority = int(request_value(args, requirements, "priority", 300))
    if not 0 <= priority <= 1000:
        raise FleetError("dispatch priority must be between 0 and 1000")
    workload_class = str(
        request_value(args, requirements, "workload_class", "background")
    )
    if workload_class not in LEASE_WORKLOAD_CLASSES:
        raise FleetError("dispatch workload class is invalid")
    phase = str(request_value(args, requirements, "phase", "interruptible"))
    if phase not in LEASE_PHASES:
        raise FleetError("dispatch phase is invalid")
    ttl_seconds = validate_ttl(
        int(request_value(args, requirements, "ttl_seconds", 3600))
    )
    preemptible = bool(request_value(args, requirements, "preemptible", False))
    if preemptible and workload_class not in PREEMPTIBLE_WORKLOAD_CLASSES:
        raise FleetError("dispatch workload cannot be preemptible")
    role = validate_role(getattr(args, "role", None))
    node_id = (
        normalize_node_id(args.node_id)
        if getattr(args, "node_id", None)
        else None
    )
    if adapter == "github-runner" and not role:
        raise FleetError("github-runner dispatch requires --role")
    if role and adapter == "github-runner":
        # The runner transaction already owns its role binding.  Dispatch
        # planning may inspect it, but start/stop remains that transaction's
        # explicit safety boundary.
        runner_role_nodes(role)
    explicit_slots = getattr(args, "slots", None)
    slots = int(explicit_slots if explicit_slots is not None else requirements.get("slots", 1))
    if not 1 <= slots <= MAX_NODE_SLOTS:
        raise FleetError(f"dispatch slots must be between 1 and {MAX_NODE_SLOTS}")
    explicit_excl_node = getattr(args, "exclusive_node", None)
    exclusive_node = requirements.get("exclusive_node") if explicit_excl_node is None else bool(explicit_excl_node)
    explicit_excl_tags = getattr(args, "exclusive_tags", None)
    exclusive_tags = (
        normalize_exclusive_tags(explicit_excl_tags)
        if explicit_excl_tags is not None
        else normalize_exclusive_tags(requirements.get("exclusive_tags"))
    )
    slotted_explicit = (
        explicit_slots is not None
        or explicit_excl_node is not None
        or explicit_excl_tags is not None
        or slots > 1
        or exclusive_node is not None
        or bool(exclusive_tags)
    )
    if adapter in fleet_common.LOCAL_DISPATCH_ADAPTERS and node_id:
        raise FleetError(f"{adapter} does not accept a Fleet node")
    return {
        "adapter": adapter,
        **({"worker_binding": worker_binding} if worker_binding else {}),
        "adapter_status": metadata["status"],
        "requires_fleet": metadata["requires_fleet"],
        "execution": metadata["execution"],
        "requires": sorted(required),
        "prefer": sorted(prefer),
        "min_memory_gb": min_memory_gb,
        "gpu_api": gpu_api,
        "min_gpu_memory_gb": min_gpu_memory_gb,
        "gpu_model": gpu_model,
        "workload_class": workload_class,
        "priority": priority,
        "preemptible": preemptible,
        "phase": phase,
        "ttl_seconds": ttl_seconds,
        "slots": slots,
        "exclusive_node": exclusive_node,
        "exclusive_tags": exclusive_tags,
        "slotted_explicit": slotted_explicit,
        "role": role,
        "node_id": node_id,
    }

def dispatch_candidates(
    request: dict[str, Any],
    *,
    catalog: dict[str, Any] | None = None,
    node_leases: dict[str, list[dict[str, Any]]] | None = None,
    now: dt.datetime | None = None,
) -> list[dict[str, Any]]:
    if not request["requires_fleet"]:
        return []
    explicit_catalog = catalog is not None
    catalog = catalog or remote_asset_catalog()
    try:
        max_age = int((manifest().get("inventory") or {}).get("max_age_hours", 36))
    except FleetError:
        if not explicit_catalog:
            raise
        max_age = 36
    lease_kwargs: dict[str, Any]
    if node_leases is not None:
        lease_kwargs = {"node_leases": node_leases}
    elif getattr(active_lease_map, "__code__", None) is _ACTIVE_LEASE_MAP_CODE:
        lease_kwargs = {"node_leases": active_node_leases()}
    else:
        lease_kwargs = {"leases": active_lease_map()}
    selected = select_nodes(
        catalog,
        required=set(request["requires"]),
        prefer=set(request.get("prefer") or ()),
        min_memory_gb=int(request["min_memory_gb"]),
        max_age_hours=max_age,
        gpu_api=str(request.get("gpu_api", "any")),
        min_gpu_memory_gb=int(request.get("min_gpu_memory_gb", 0)),
        gpu_model=request.get("gpu_model"),
        requested_slots=int(request.get("slots", 1)),
        exclusive_node=bool(request.get("exclusive_node", False)),
        exclusive_tags=request.get("exclusive_tags"),
        include_drifted_always_on=False,
        now=now,
        **lease_kwargs,
    )
    role = request.get("role")
    if role:
        allowed = set(runner_role_nodes(str(role)))
        selected = [item for item in selected if item["node_id"] in allowed]
    node_id = request.get("node_id")
    if node_id:
        selected = [item for item in selected if item["node_id"] == node_id]
    if request["adapter"] == "remote-codex":
        remote_status = {
            str(entry.get("node_id")): (entry.get("inventory") or {}).get(
                "remote_control"
            )
            for entry in catalog["nodes"]
        }
        selected = [
            {
                **item,
                "remote_control": {
                    "startup_configured": True,
                    "running": True,
                },
            }
            for item in selected
            if (remote_status.get(str(item["node_id"])) or {}).get("startup_configured")
            is True
            and (remote_status.get(str(item["node_id"])) or {}).get("running") is True
        ]
    return selected

def dispatch_plan_payload(request: dict[str, Any]) -> dict[str, Any]:
    metadata = dispatch_adapter(str(request["adapter"]))
    if not request["requires_fleet"]:
        return {
            "schema": "codex_fleet_dispatch_plan.v1",
            "status": "local",
            "request": request,
            "selection": {
                "candidate_count": 0,
                "candidates": [],
                "fresh_doctor_before_acquire": False,
            },
            "next_action": "execute in the current Codex session",
        }
    candidates = dispatch_candidates(request)
    supported = metadata["status"] in {
        "supported",
        "supported-via-runner-transaction",
        "supported-via-native-codex",
    }
    if not supported:
        status = "unsupported"
        next_action = (
            f"adapter {request['adapter']} is planned; execution adapter is not implemented"
        )
    elif not candidates:
        status = "unavailable"
        next_action = "wait for a candidate node or change explicit requirements"
    elif request["adapter"] == "github-runner":
        status = "available-via-runner-transaction"
        next_action = "use runner start/stop for the bound role; dispatch does not submit a GitHub job"
    elif request["adapter"] == "remote-codex":
        status = "ready-to-acquire"
        next_action = (
            "acquire the Fleet lease, verify it, then create or hand off the task "
            "through the native Codex App connection"
        )
    else:
        status = "ready-to-acquire"
        next_action = "run dispatch acquire; acquire performs fresh doctor before leasing"
    return {
        "schema": "codex_fleet_dispatch_plan.v1",
        "status": status,
        "request": request,
        "selection": {
            "candidate_count": len(candidates),
            "candidates": candidates,
            "fresh_doctor_before_acquire": True,
        },
        "next_action": next_action,
    }

def dispatch_lease(dispatch_id: str) -> dict[str, Any]:
    try:
        normalized_id = str(uuid.UUID(dispatch_id))
    except ValueError as exc:
        raise FleetError("dispatch id is invalid") from exc
    with lease_lock(exclusive=False):
        store = read_lease_store()
    records = store.get("lease_records")
    if isinstance(records, dict) and normalized_id in records:
        return records[normalized_id]
    for lease in store["leases"].values():
        if lease["lease_id"] == normalized_id:
            return lease
    raise FleetError(f"dispatch lease is unavailable: {normalized_id}")

def fleet_dispatch_plan(args: argparse.Namespace) -> int:
    request = dispatch_request(args)
    result = dispatch_plan_payload(request)
    print(json.dumps(result, indent=2, sort_keys=True))
    return 0 if result["status"] not in {"unavailable", "unsupported"} else 1

def fleet_dispatch_acquire(args: argparse.Namespace) -> int:
    request = dispatch_request(args)
    if request["adapter"] in fleet_common.LOCAL_DISPATCH_ADAPTERS:
        next_hint = {
            "local-codex": "execute in the current Codex session",
            "local-antigravity": "execute in the current AntiGravity session",
            "local-dsh": "execute via local OPL DSH bridge",
        }.get(request["adapter"], "execute locally")
        print(
            json.dumps(
                {
                    "schema": "codex_fleet_dispatch_readback.v1",
                    "action": "acquire",
                    "status": "local",
                    "request": request,
                    "lease": None,
                    "next_action": next_hint,
                },
                indent=2,
                sort_keys=True,
            )
        )
        return 0
    controller_guard()
    if request["adapter"] not in {"lease-only", "ssh-session", "remote-codex"}:
        if request["adapter"] == "github-runner":
            raise FleetError(
                "github-runner uses the existing runner start/stop transaction; "
                "dispatch does not submit a GitHub job"
            )
        raise FleetError(
            f"adapter {request['adapter']} has no dispatch acquire route"
        )
    catalog = remote_asset_catalog() if request["adapter"] == "remote-codex" else None
    candidates = dispatch_candidates(request, catalog=catalog)
    if not candidates:
        raise FleetError("no dispatch candidate is available")
    registry = node_registry()
    required = set(request["requires"])
    node_id: str | None = None
    role: str | None = None
    admission: dict[str, Any] | None = None
    rejected: list[str] = []
    for candidate in candidates:
        candidate_id = str(candidate["node_id"])
        try:
            candidate_role = request.get("role")
            if candidate_role:
                candidate_role = assert_runner_role_node(
                    str(candidate_role), candidate_id, registry=registry
                )
                assert_runner_role_workload(
                    candidate_role,
                    str(request["workload_class"]),
                    registry=registry,
                )
            doctor = (
                doctor_result(candidate_id, catalog=catalog)
                if catalog is not None
                else doctor_result(candidate_id)
            )
            admission_view = doctor
            if request["adapter"] == "remote-codex":
                remote_control = candidate.get("remote_control") or {}
                if (
                    remote_control.get("startup_configured") is not True
                    or remote_control.get("running") is not True
                ):
                    raise FleetError("remote Codex is not ready")
                # Native Codex owns transport, so SSH and Tailscale are not
                # admission dependencies for this adapter.
                admission_view = {
                    **doctor,
                    "admission_ready": True,
                    "ssh": {"reachable": True},
                    "tailscale": {"online": True},
                }
            assert_lease_admission(
                admission_view,
                required=required,
                min_memory_gb=int(request["min_memory_gb"]),
                gpu_api=str(request["gpu_api"]),
                min_gpu_memory_gb=int(request["min_gpu_memory_gb"]),
                gpu_model=request["gpu_model"],
            )
            admission = build_admission_receipt(
                admission_view,
                required=required,
                min_memory_gb=int(request["min_memory_gb"]),
                gpu_api=str(request["gpu_api"]),
                min_gpu_memory_gb=int(request["min_gpu_memory_gb"]),
                gpu_model=request["gpu_model"],
            )
            node_id = candidate_id
            role = candidate_role
            break
        except FleetError as exc:
            rejected.append(f"{candidate_id}:{str(exc)[:120]}")
    if node_id is None or admission is None:
        detail = ";".join(rejected) or "no-fresh-admission"
        raise FleetError(f"no dispatch candidate passed fresh doctor: {detail}")
    revision = control_commit()
    slot_kwargs: dict[str, Any] = {}
    if request.get("slotted_explicit"):
        slot_kwargs = {
            "slots": int(request.get("slots", 1)),
            "exclusive_node": bool(request.get("exclusive_node", False)),
            "exclusive_tags": request.get("exclusive_tags"),
        }
    lease = acquire_lease_record(
        node_id=node_id,
        owner_task=args.owner_task,
        owner_thread=args.owner_thread,
        owner_run=args.owner_run,
        role=role,
        workload_class=str(request["workload_class"]),
        priority=int(request["priority"]),
        preemptible=bool(request["preemptible"]),
        phase=str(request["phase"]),
        ttl_seconds=int(request["ttl_seconds"]),
        control_revision=revision,
        admission=admission,
        preempt_lease_id=args.preempt_lease_id,
        preempt_generation=args.preempt_generation,
        preempt_nonce=args.preempt_nonce,
        dispatch_adapter_name=str(request["adapter"]),
        **slot_kwargs,
        **({"worker_binding": request["worker_binding"]} if "worker_binding" in request else {}),
    )
    dispatch_id = lease["lease_id"]
    print(
        json.dumps(
            {
                "schema": "codex_fleet_dispatch_readback.v1",
                "action": "acquire",
                "status": "leased",
                "dispatch_id": dispatch_id,
                "request": request,
                "lease": public_lease(lease, now=utc_now()),
                "execution": request["execution"],
                "executor": (
                    {
                        "kind": "native-codex-app",
                        "stores_prompt_or_session": False,
                        "next_action": (
                            "verify this lease, start the task on the matching "
                            "connected Codex host, wait for its terminal result, "
                            "then release the lease"
                        ),
                    }
                    if request["adapter"] == "remote-codex"
                    else None
                ),
            },
            indent=2,
            sort_keys=True,
        )
    )
    return 0

def fleet_dispatch_verify(args: argparse.Namespace) -> int:
    controller_guard()
    lease = dispatch_lease(args.dispatch_id)
    result = verify_lease_record(
        lease,
        node_id=lease["node_id"],
        role=lease["role"],
        lease_id=lease["lease_id"],
        generation=int(lease["generation"]),
        owner_task=lease["owner_task"],
        owner_thread=lease["owner_thread"],
        owner_run=lease["owner_run"],
        workload_class=lease["workload_class"],
        phase=lease["phase"],
        preemptible=bool(lease["preemptible"]),
        min_ttl_seconds=int(args.min_ttl_seconds),
        required=set(lease["admission"]["requirements"]),
        min_memory_gb=int(lease["admission"]["min_memory_gb"]),
        gpu_api=str(lease["admission"]["gpu_api"]),
        min_gpu_memory_gb=int(lease["admission"]["min_gpu_memory_gb"]),
        gpu_model=lease["admission"]["gpu_model"],
        expected_dispatch_adapter=str(lease["dispatch_adapter"]),
        max_admission_age_seconds=int(args.max_admission_age_seconds),
        expected_control_commit=lease["control_commit"],
        current_control_commit=control_commit(),
        registry=node_registry(),
        now=utc_now(),
    )
    print(
        json.dumps(
            {
                "schema": "codex_fleet_dispatch_readback.v1",
                "action": "verify",
                **({"worker_binding": lease["worker_binding"]} if "worker_binding" in lease else {}),
                "dispatch_id": lease["lease_id"],
                "verification": result,
            },
            indent=2,
            sort_keys=True,
        )
    )
    return 0

def validate_execution_argv(value: str) -> list[str]:
    try:
        payload = json.loads(value)
    except json.JSONDecodeError as exc:
        raise FleetError("dispatch argv must be valid JSON") from exc
    if (
        not isinstance(payload, list)
        or not 1 <= len(payload) <= 128
        or any(
            not isinstance(item, str)
            or not item
            or len(item.encode("utf-8")) > 4096
            or "\x00" in item
            for item in payload
        )
        or len(json.dumps(payload, ensure_ascii=False).encode("utf-8")) > 32_768
    ):
        raise FleetError("dispatch argv is invalid")
    return payload

def validate_execution_result(value: Any) -> dict[str, Any]:
    fleet_common.runtime.validate_model(
        _ExecutionResultModel,
        value,
        error_cls=FleetError,
        message="SSH execution result is invalid",
    )
    return value

def execute_ssh_session(
    node_id: str,
    *,
    argv: list[str],
    cwd: str | None,
    timeout_seconds: int,
    stdin_text: str | None = None,
    allow_local: bool = False,
    isolation_spec: dict[str, Any] | None = None,
) -> dict[str, Any]:
    if not 1 <= timeout_seconds <= REMOTE_EXECUTION_TIMEOUT_SECONDS:
        raise FleetError("SSH execution timeout is invalid")
    if cwd is not None and (
        not cwd
        or len(cwd.encode("utf-8")) > 1024
        or any(character in cwd for character in ("\x00", "\r", "\n"))
    ):
        raise FleetError("SSH execution cwd is invalid")
    route = read_routes()["routes"].get(normalize_node_id(node_id)) or {}
    ssh_alias, _ = resolve_ssh_alias(route)
    local = route.get("local") is True
    if local and not allow_local:
        raise FleetError(f"controlled SSH route is unavailable: {node_id}")
    if not local and not re.fullmatch(r"[A-Za-z0-9._-]{1,120}", str(ssh_alias or "")):
        raise FleetError(f"controlled SSH route is unavailable: {node_id}")
    payload = {
        "argv": argv,
        "cwd": cwd,
        "timeout_seconds": timeout_seconds,
        "output_limit": MAX_EXECUTION_OUTPUT_BYTES,
        "stdin_text": stdin_text,
        **({"isolation": isolation_spec} if isolation_spec is not None else {}),
    }
    command = f"python3 -c {shlex.quote(REMOTE_EXECUTOR)}"
    invocation = (
        ["python3", "-c", REMOTE_EXECUTOR]
        if local
        else [
            "ssh",
            "-o",
            "BatchMode=yes",
            "-o",
            "ConnectTimeout=8",
            str(ssh_alias),
            command,
        ]
    )
    try:
        completed = run(
            invocation,
            check=False,
            input_text=json.dumps(payload, ensure_ascii=False),
            timeout=timeout_seconds + 15,
        )
    except subprocess.TimeoutExpired:
        return {
            "known": False,
            "reason": "ssh-controller-timeout",
            "transport_returncode": None,
        }
    if completed.returncode:
        return {
            "known": False,
            "reason": "ssh-transport-failed",
            "transport_returncode": completed.returncode,
        }
    try:
        result = validate_execution_result(json.loads(completed.stdout))
    except (json.JSONDecodeError, FleetError):
        return {
            "known": False,
            "reason": "ssh-result-invalid",
            "transport_returncode": completed.returncode,
        }
    return {"known": True, "result": result}

def validate_data_job_artifact_path(value: str) -> str:
    if (
        not isinstance(value, str)
        or not 1 <= len(value.encode("utf-8")) <= 1024
        or value.startswith(("/", "~"))
        or "\\" in value
        or "\x00" in value
        or re.fullmatch(r"[A-Za-z0-9._/-]+", value) is None
        or any(part in {"", ".", ".."} for part in value.split("/"))
    ):
        raise FleetError("data-job artifact path must be a safe HOME-relative path")
    return value

def fetch_data_job_artifact(
    node_id: str,
    *,
    artifact_path: str,
    destination: Path,
    timeout_seconds: int,
) -> dict[str, Any]:
    relative = validate_data_job_artifact_path(artifact_path)
    route = read_routes()["routes"].get(normalize_node_id(node_id)) or {}
    destination = destination.expanduser().resolve()
    if destination.exists():
        raise FleetError(f"data-job artifact destination already exists: {destination}")
    destination.parent.mkdir(parents=True, exist_ok=True)
    staging = Path(tempfile.mkdtemp(prefix="opl-fleet-data-job-"))
    try:
        if route.get("local") is True:
            source = Path.home() / relative
            if not source.is_dir():
                raise FleetError(f"data-job artifact is unavailable: {node_id}/{relative}")
            shutil.copytree(source, staging / "artifact", dirs_exist_ok=True)
        else:
            ssh_alias = route.get("ssh")
            if not re.fullmatch(r"[A-Za-z0-9._-]{1,120}", str(ssh_alias or "")):
                raise FleetError(f"controlled SSH route is unavailable: {node_id}")
            command = [
                "rsync",
                "-az",
                "--delete",
                "-e",
                "ssh -o BatchMode=yes -o ConnectTimeout=8",
                f"{ssh_alias}:{relative}/",
                f"{staging / 'artifact'}/",
            ]
            try:
                completed = run(command, check=False, timeout=timeout_seconds)
            except subprocess.TimeoutExpired as exc:
                raise FleetError(f"data-job artifact fetch timed out: {node_id}") from exc
            if completed.returncode:
                detail = (completed.stderr or completed.stdout).strip()
                raise FleetError(f"data-job artifact fetch failed: {node_id}: {detail}")
        if destination.exists():
            raise FleetError(f"data-job artifact destination already exists: {destination}")
        shutil.move(str(staging / "artifact"), str(destination))
        return {
            "status": "fetched",
            "source": relative,
            "destination": str(destination),
        }
    finally:
        shutil.rmtree(staging, ignore_errors=True)

def run_data_job(
    node_id: str,
    *,
    argv: list[str],
    stdin_text: str | None,
    cwd: str | None,
    timeout_seconds: int,
    artifact_path: str | None,
    artifact_destination: Path | None,
) -> dict[str, Any]:
    controller_guard()
    if stdin_text is not None and len(stdin_text.encode("utf-8")) > 1024 * 1024:
        raise FleetError("data-job stdin exceeds size limit")
    admission = data_job_admission(node_id)
    payload: dict[str, Any] = {
        "schema": "opl_fleet_data_job_result.v1",
        "node_id": normalize_node_id(node_id),
        "admission": admission,
    }
    if not admission["ready"]:
        payload.update({"status": "skipped", "execution": None, "artifact": None})
        return payload
    execution = execute_ssh_session(
        node_id,
        argv=argv,
        cwd=cwd,
        timeout_seconds=timeout_seconds,
        stdin_text=stdin_text,
        allow_local=True,
    )
    payload["execution"] = execution
    if not execution["known"]:
        payload.update({"status": "unknown", "artifact": None})
        return payload
    result = execution["result"]
    if result["timed_out"] or result["exit_code"] != 0:
        payload.update({"status": "failed", "artifact": None})
        return payload
    if artifact_path is not None:
        if artifact_destination is None:
            raise FleetError("data-job artifact destination is required")
        payload["artifact"] = fetch_data_job_artifact(
            node_id,
            artifact_path=artifact_path,
            destination=artifact_destination,
            timeout_seconds=timeout_seconds,
        )
    else:
        payload["artifact"] = None
    payload["status"] = "completed"
    return payload

def fleet_dispatch_execute(args: argparse.Namespace) -> int:
    handoff = worker_handoff(args)
    controller_guard()
    lease = dispatch_lease(args.dispatch_id)
    if lease["dispatch_adapter"] != "ssh-session":
        raise FleetError("dispatch execute requires an ssh-session lease")
    expected_owners = {
        "owner_task": validate_owner_id(args.owner_task, "owner task", required=True),
        "owner_thread": validate_owner_id(args.owner_thread, "owner thread"),
        "owner_run": validate_owner_id(args.owner_run, "owner run"),
    }
    for field, expected in expected_owners.items():
        if lease[field] != expected:
            raise FleetError(f"dispatch {field.replace('_', ' ')} mismatch")
    binding = lease.get("worker_binding")
    supplied = _worker_binding_from_args(args, handoff)
    if binding != supplied:
        raise FleetError("execution handoff does not match the acquired lease")
    minimum_ttl = max(int(args.min_ttl_seconds), int(args.timeout_seconds) + 30)
    admission = lease["admission"]
    verification = verify_lease_record(
        lease,
        node_id=lease["node_id"],
        role=lease["role"],
        lease_id=lease["lease_id"],
        generation=int(lease["generation"]),
        owner_task=lease["owner_task"],
        owner_thread=lease["owner_thread"],
        owner_run=lease["owner_run"],
        workload_class=lease["workload_class"],
        phase=lease["phase"],
        preemptible=bool(lease["preemptible"]),
        min_ttl_seconds=minimum_ttl,
        required=set(admission["requirements"]),
        min_memory_gb=int(admission["min_memory_gb"]),
        max_admission_age_seconds=int(args.max_admission_age_seconds),
        expected_control_commit=lease["control_commit"],
        current_control_commit=control_commit(),
        registry=node_registry(),
        now=utc_now(),
        gpu_api=str(admission["gpu_api"]),
        min_gpu_memory_gb=int(admission["min_gpu_memory_gb"]),
        gpu_model=admission["gpu_model"],
        expected_dispatch_adapter="ssh-session",
    )
    execution = execute_ssh_session(
        lease["node_id"],
        argv=validate_execution_argv(args.argv_json),
        cwd=args.cwd,
        timeout_seconds=int(args.timeout_seconds),
    )
    if not execution["known"]:
        payload = {
            "schema": "codex_fleet_dispatch_readback.v1",
            "action": "execute",
            "status": "unknown",
            **({"worker_binding": lease["worker_binding"]} if "worker_binding" in lease else {}),
            "dispatch_id": lease["lease_id"],
            "node_id": lease["node_id"],
            "verification": verification,
            "transport": execution,
            "release_required": True,
            "lease_retained": True,
            "next_action": "reconcile the remote workload read-only; retain the lease before retry",
        }
        print(json.dumps(payload, indent=2, sort_keys=True))
        return 1
    result = execution["result"]
    payload = {
        "schema": "codex_fleet_dispatch_readback.v1",
        "action": "execute",
        "status": "timed-out" if result["timed_out"] else "completed",
        **({"worker_binding": lease["worker_binding"]} if "worker_binding" in lease else {}),
        "dispatch_id": lease["lease_id"],
        "node_id": lease["node_id"],
        "verification": verification,
        "result": result,
        "release_required": True,
        "next_action": "record task evidence, then explicitly release the dispatch lease",
    }
    print(json.dumps(payload, indent=2, sort_keys=True))
    return 0

def fleet_dispatch_release(args: argparse.Namespace) -> int:
    controller_guard()
    lease = dispatch_lease(args.dispatch_id)
    if args.owner_task != lease["owner_task"]:
        raise FleetError("dispatch owner mismatch")
    released = release_lease_record(
        node_id=lease["node_id"],
        lease_id=lease["lease_id"],
        generation=int(lease["generation"]),
        nonce=lease["nonce"],
        owner_task=lease["owner_task"],
    )
    print(
        json.dumps(
            {
                "schema": "codex_fleet_dispatch_readback.v1",
                "action": "release",
                "status": "released",
                **({"worker_binding": lease["worker_binding"]} if "worker_binding" in lease else {}),
                "dispatch_id": lease["lease_id"],
                "released": public_lease(released, now=utc_now()),
            },
            indent=2,
            sort_keys=True,
        )
    )
    return 0


def _child_rusage() -> tuple[float, float, int] | None:
    if _resource_mod is None:
        return None
    try:
        ru = _resource_mod.getrusage(_resource_mod.RUSAGE_CHILDREN)
        return (float(ru.ru_utime), float(ru.ru_stime), int(ru.ru_maxrss))
    except Exception:
        return None


def _run_local_argv(
    argv: list[str],
    *,
    cwd: str | None,
    timeout_seconds: int,
) -> dict[str, Any]:
    return fleet_sandbox.run_with_process_group(
        argv,
        cwd=cwd,
        timeout_seconds=timeout_seconds,
        output_limit=MAX_EXECUTION_OUTPUT_BYTES,
    )


def _doctor_matches_run_requirements(
    doctor: dict[str, Any],
    *,
    required: set[str],
    min_memory_gb: int,
    gpu_api: str,
    min_gpu_memory_gb: int,
    gpu_model: str | None,
    allow_interactive: bool = False,
    requested_slots: int = 1,
    exclusive_node: bool = False,
    exclusive_tags: list[str] | tuple[str, ...] | set[str] = (),
) -> tuple[bool, str | None]:
    scheduling = doctor.get("scheduling") or {}
    slot_info = doctor.get("slots")
    req_slots = max(1, int(requested_slots or 1))
    req_tags = {str(t) for t in (exclusive_tags or ()) if str(t)}
    if isinstance(slot_info, dict):
        free_slots = int(slot_info.get("free_slots", 0))
        used_slots = int(slot_info.get("used_slots", 0))
        max_slots = int(slot_info.get("max_slots", 1))
        held_tags = {str(t) for t in (slot_info.get("held_exclusive_tags") or ())}
        if req_slots > max_slots:
            return False, "slot-capacity-exceeded"
        if bool(slot_info.get("exclusive_locked")) or (exclusive_node and used_slots > 0):
            return False, "active-lease"
        if req_tags and (req_tags & held_tags):
            return False, "exclusive-tag-conflict"
        has_slot_capacity = free_slots >= req_slots
    else:
        has_slot_capacity = (doctor.get("lease") or {}).get("state", "available") == "available"
    if not has_slot_capacity:
        return False, "slot-capacity-exceeded"
    interactive_fallback = bool(
        allow_interactive
        and doctor.get("approved")
        and (doctor.get("local") or (doctor.get("ssh") or {}).get("reachable") is True)
        and (doctor.get("local") or doctor.get("live_inventory") is not False)
        and scheduling.get("power_ok") is True
        and scheduling.get("storage_ok") is True
        and scheduling.get("thermal_ok") is True
        and scheduling.get("busy") is False
        and (doctor.get("work_volume") or {}).get("ready") is True
        and has_slot_capacity
    )
    eligible = bool(
        (doctor.get("admission_ready") and doctor.get("ready_for_dispatch"))
        or bool(doctor.get("live_run_ready"))
        or (allow_interactive and (doctor.get("live_run_ready_interactive") or interactive_fallback))
    )
    if not eligible:
        return False, "doctor-not-ready"
    features = {str(item) for item in (doctor.get("features") or [])}
    if not required.issubset(features):
        return False, "missing-features"
    if int(doctor.get("memory_bytes") or 0) < min_memory_gb * 1024**3:
        return False, "insufficient-memory"
    if gpu_api != "any" or min_gpu_memory_gb or gpu_model:
        model = gpu_model.casefold() if gpu_model else None
        minimum_gpu = min_gpu_memory_gb * 1024**3
        matched = [
            gpu
            for gpu in doctor.get("gpus") or []
            if (gpu_api == "any" or gpu_api in (gpu.get("apis") or []))
            and int(gpu.get("memory_bytes") or 0) >= minimum_gpu
            and (not model or model in str(gpu.get("name") or "").casefold())
        ]
        if not matched:
            return False, "missing-gpu"
    return True, None


EXTERNAL_RUN_STATUSES = fleet_telemetry.EXTERNAL_RUN_STATUSES
def record_external_run_history(*args: Any, **kwargs: Any) -> dict[str, Any]:
    kwargs.setdefault("_controller_guard", controller_guard)
    return fleet_telemetry.record_external_run_history(*args, **kwargs)
_summarize_run_argv = fleet_telemetry.summarize_run_argv
_sanitize_command_summary = fleet_telemetry.sanitize_command_summary


def _record_fleet_run_history(
    *,
    state_root: Path | None,
    run_id: str,
    dispatch_id: str | None,
    status: str,
    executed_on: str | None,
    fallback: bool,
    argv: list[str],
    cwd: str | None,
    requires: set[str],
    prefer: set[str],
    auto_prefer_applied: bool,
    score: int | None,
    started_at: str,
    finished_at: str,
    exit_code: int | None,
    timed_out: bool,
    skipped: list[str],
    route_channel: str | None = None,
    woken: bool = False,
    wake_ms: int | None = None,
    exec_result: dict[str, Any] | None = None,
) -> dict[str, Any]:
    origin_node, origin_carrier, origin_context = fleet_telemetry.detect_origin_provenance(cwd=cwd)
    summary = fleet_telemetry.summarize_run_argv(argv)
    cwd_label = Path(os.path.expanduser(cwd)).name if cwd else None
    record = fleet_telemetry.build_run_record_v2(
        run_id=run_id,
        dispatch_id=dispatch_id,
        source="opl-fleet",
        origin_node=origin_node,
        origin_carrier=origin_carrier,
        origin_context=origin_context,
        status=status,
        executed_on=executed_on,
        route_channel=route_channel,
        woken=woken,
        fallback=fallback,
        command_summary=summary,
        cwd_label=cwd_label,
        requires=requires,
        prefer=prefer,
        auto_prefer_applied=auto_prefer_applied,
        score=score,
        started_at=started_at,
        finished_at=finished_at,
        exit_code=exit_code,
        timed_out=timed_out,
        skipped=skipped,
        wake_ms=wake_ms,
        exec_ms=(exec_result or {}).get("exec_ms"),
        peak_rss_mb=(exec_result or {}).get("peak_rss_mb"),
        cpu_user_ms=(exec_result or {}).get("cpu_user_ms"),
        cpu_sys_ms=(exec_result or {}).get("cpu_sys_ms"),
        load_1m=(exec_result or {}).get("load_1m"),
    )
    try:
        state_store.append_run_history_sqlite(
            state_root or fleet_common.effective_state_root(),
            record,
            error_cls=FleetError,
        )
    except (OSError, FleetError):
        # History recording must not mask a completed dispatch outcome.
        pass
    if executed_on and exec_result is not None:
        fleet_telemetry.push_matrix_ingest_best_effort(
            {
                "event": "complete",
                "record": record,
                "stdout": str(exec_result.get("stdout") or "")[:16384],
                "stderr": str(exec_result.get("stderr") or "")[:16384],
            }
        )
    return record


def _finalize_burst_tier_run(
    result: dict[str, Any],
    *,
    state_root: Path | None,
    run_id: str,
    argv: list[str],
    cwd: str | None,
    required_set: set[str],
    prefer_set: set[str],
    auto_prefer_applied: bool,
    run_started_at: str,
    dry_run: bool,
) -> dict[str, Any]:
    if not dry_run and result.get("status") != "unavailable":
        exec_res = result.get("execution") if isinstance(result.get("execution"), dict) else None
        _record_fleet_run_history(
            state_root=state_root,
            run_id=run_id,
            dispatch_id=None,
            status=str(result.get("status") or "unknown"),
            executed_on=result.get("executed_on"),
            fallback=bool(result.get("fallback", False)),
            argv=argv,
            cwd=cwd,
            requires=required_set,
            prefer=prefer_set,
            auto_prefer_applied=auto_prefer_applied,
            score=None,
            started_at=str((exec_res or {}).get("started_at") or run_started_at),
            finished_at=str((exec_res or {}).get("finished_at") or utc_now().astimezone(dt.timezone.utc).isoformat()),
            exit_code=(exec_res or {}).get("exit_code"),
            timed_out=bool((exec_res or {}).get("timed_out", False)),
            skipped=list(result.get("skipped") or []),
            route_channel=str(result.get("route_channel") or result.get("tier") or "burst"),
            exec_result=exec_res,
        )
    return result


def fleet_run_pool(
    *,
    argv: list[str],
    requires: str = "",
    prefer: str = "",
    min_memory_gb: int = 0,
    gpu_api: str = "any",
    min_gpu_memory_gb: int = 0,
    min_vram_gb: int | None = None,
    tier: str = "auto",
    gpu_model: str | None = None,
    node_id: str | None = None,
    cwd: str | None = None,
    timeout_seconds: int = 900,
    slots: int | None = None,
    exclusive_node: bool | None = None,
    exclusive_tags: Any = None,
    artifact_path: str | None = None,
    artifact_destination: Path | None = None,
    allow_wake: bool = False,
    allow_interactive: bool = False,
    fallback_local: bool = False,
    dry_run: bool = False,
    state_root: Path | None = None,
    isolation: str = "native",
    network: str | None = None,
    mount_ro: list[str] | tuple[str, ...] | None = None,
    mount_rw: list[str] | tuple[str, ...] | None = None,
    profile: str | None = None,
    cap_allow: str | list[str] | tuple[str, ...] | None = None,
    cap_max_requests: int | None = None,
    burst_env: dict[str, str] | None = None,
    hpc_precheck_fn: Any | None = None,
    burst_exec_fn: Any | None = None,
) -> dict[str, Any]:
    if not argv or any(not isinstance(item, str) or not item for item in argv):
        raise FleetError("run argv must be a non-empty list of strings")
    if tier not in fleet_burst_adapters.BURST_TIERS:
        raise FleetError(f"run tier must be one of {fleet_burst_adapters.BURST_TIERS}")
    explicit_min_vram = 0 if min_vram_gb is None else int(min_vram_gb)
    if gpu_api not in GPU_APIS or min_memory_gb < 0 or min_gpu_memory_gb < 0 or explicit_min_vram < 0:
        raise FleetError("run requirements are invalid")
    effective_min_gpu_gb = max(int(min_gpu_memory_gb), explicit_min_vram)
    if not 1 <= timeout_seconds <= REMOTE_EXECUTION_TIMEOUT_SECONDS:
        raise FleetError("run timeout is invalid")
    slotted_explicit = (
        slots is not None
        or exclusive_node is not None
        or (exclusive_tags is not None and str(exclusive_tags).strip() != "")
    )
    requested_slots = int(slots) if slots is not None else 1
    if not 1 <= requested_slots <= 64:
        raise FleetError("run slots must be between 1 and 64")
    parsed_exclusive_tags = normalize_exclusive_tags(exclusive_tags)

    run_id = f"run-{uuid.uuid4().hex[:8]}"
    run_started_at = utc_now().astimezone(dt.timezone.utc).isoformat()
    iso_spec = fleet_sandbox.normalize_isolation_options(
        isolation=isolation,
        network=network,
        mount_ro=mount_ro,
        mount_rw=mount_rw,
        profile=profile,
        cap_allow=cap_allow,
        cap_max_requests=cap_max_requests,
        run_id=run_id,
        timeout_seconds=timeout_seconds,
    )
    required_set = parse_requirements(requires)
    if gpu_api != "any":
        required_set.update({gpu_api, "gpu"})
    elif effective_min_gpu_gb or gpu_model:
        required_set.add("gpu")
    explicit_prefer = parse_requirements(prefer)
    auto_prefer = (
        set(fleet_telemetry.infer_advisory_prefer("", argv=argv, requires=required_set))
        if not explicit_prefer and not node_id
        else set()
    )
    prefer_set = explicit_prefer or auto_prefer
    auto_prefer_applied = bool(not explicit_prefer and auto_prefer)

    if iso_spec.mode in ("sandbox", "microvm"):
        if node_id and node_id not in ("local",):
            execution = execute_ssh_session(
                node_id,
                argv=argv,
                cwd=cwd,
                timeout_seconds=timeout_seconds,
                isolation_spec={
                    "mode": iso_spec.mode,
                    "network": iso_spec.network,
                    "profile": iso_spec.profile,
                },
            )
            res = execution.get("result") or {}
            return {
                "schema": "opl_fleet_run.v1",
                "run_id": run_id,
                "status": "failed",
                "executed_on": node_id,
                "fallback": False,
                "error_code": "isolation_not_supported_on_node",
                "execution": res if execution.get("known") else None,
                "transport": None if execution.get("known") else execution,
                "isolation": {
                    "requested_mode": iso_spec.mode,
                    "backend": None,
                    "network": iso_spec.network,
                    "profile": iso_spec.profile,
                    "mounts_ro_count": sum(1 for m in iso_spec.mounts if m.readonly),
                    "mounts_rw_count": sum(1 for m in iso_spec.mounts if not m.readonly),
                    "cap_token_id": None,
                    "cap_allow": list(iso_spec.cap_allow),
                    "container_cleaned": False,
                    "degraded": False,
                },
            }
        backend = fleet_sandbox.detect_isolation_backend(iso_spec.mode)
        if dry_run:
            return {
                "schema": "opl_fleet_run.v1",
                "run_id": None,
                "status": "planned_sandbox",
                "executed_on": "local",
                "fallback": False,
                "isolation": {
                    "requested_mode": iso_spec.mode,
                    "backend": backend.backend,
                    "network": iso_spec.network,
                    "profile": iso_spec.profile,
                    "mounts_ro_count": sum(1 for m in iso_spec.mounts if m.readonly),
                    "mounts_rw_count": sum(1 for m in iso_spec.mounts if not m.readonly),
                    "cap_token_id": None,
                    "cap_allow": list(iso_spec.cap_allow),
                    "container_cleaned": False,
                    "degraded": False,
                },
            }
        exec_res, iso_meta = fleet_sandbox.execute_sandboxed(
            iso_spec,
            argv,
            backend_override=backend,
        )
        status = "completed" if exec_res["exit_code"] == 0 and not exec_res["timed_out"] else "failed"
        _record_fleet_run_history(
            state_root=state_root,
            run_id=run_id,
            dispatch_id=None,
            status=status,
            executed_on="local",
            fallback=False,
            argv=argv,
            cwd=cwd,
            requires=required_set,
            prefer=prefer_set,
            auto_prefer_applied=auto_prefer_applied,
            score=None,
            started_at=str(exec_res.get("started_at") or run_started_at),
            finished_at=str(exec_res.get("finished_at") or utc_now().astimezone(dt.timezone.utc).isoformat()),
            exit_code=exec_res.get("exit_code"),
            timed_out=bool(exec_res.get("timed_out")),
            skipped=[],
            route_channel=f"local:{iso_spec.mode}",
            exec_result=exec_res,
        )
        return {
            "schema": "opl_fleet_run.v1",
            "run_id": run_id,
            "status": status,
            "executed_on": "local",
            "fallback": False,
            "lease_released": None,
            "execution": exec_res,
            "isolation": iso_meta,
            "skipped": [],
        }

    controller_guard()

    manifest_doc = manifest()
    routes_doc = read_routes()
    burst_cfg = fleet_burst_adapters.resolve_burst_tier_config(
        manifest_data=manifest_doc,
        routes_data=routes_doc,
        env=burst_env,
    )

    def _try_hpc(current_skipped: list[str]) -> dict[str, Any]:
        res = fleet_burst_adapters.run_hpc_slurm_batch(
            run_id=run_id,
            argv=argv,
            min_vram_gb=effective_min_gpu_gb,
            timeout_seconds=timeout_seconds,
            artifact_path=artifact_path,
            artifact_destination=artifact_destination,
            dry_run=dry_run,
            hpc_config=burst_cfg["hpc"],
            skipped=current_skipped,
            precheck_fn=hpc_precheck_fn,
            exec_fn=burst_exec_fn,
        )
        return _finalize_burst_tier_run(
            res,
            state_root=state_root,
            run_id=run_id,
            argv=argv,
            cwd=cwd,
            required_set=required_set,
            prefer_set=prefer_set,
            auto_prefer_applied=auto_prefer_applied,
            run_started_at=run_started_at,
            dry_run=dry_run,
        )

    def _try_colab(current_skipped: list[str]) -> dict[str, Any]:
        res = fleet_burst_adapters.run_colab_ephemeral_burst(
            run_id=run_id,
            argv=argv,
            min_vram_gb=effective_min_gpu_gb,
            gpu_model=gpu_model,
            cwd=cwd,
            timeout_seconds=timeout_seconds,
            artifact_path=artifact_path,
            artifact_destination=artifact_destination,
            dry_run=dry_run,
            colab_config=burst_cfg["colab"],
            skipped=current_skipped,
            exec_fn=burst_exec_fn,
        )
        return _finalize_burst_tier_run(
            res,
            state_root=state_root,
            run_id=run_id,
            argv=argv,
            cwd=cwd,
            required_set=required_set,
            prefer_set=prefer_set,
            auto_prefer_applied=auto_prefer_applied,
            run_started_at=run_started_at,
            dry_run=dry_run,
        )

    if tier == "hpc":
        hpc_res = _try_hpc([])
        if not dry_run and hpc_res.get("status") == "unavailable":
            _record_fleet_run_history(
                state_root=state_root,
                run_id=run_id,
                dispatch_id=None,
                status="unavailable",
                executed_on=None,
                fallback=False,
                argv=argv,
                cwd=cwd,
                requires=required_set,
                prefer=prefer_set,
                auto_prefer_applied=auto_prefer_applied,
                score=None,
                started_at=run_started_at,
                finished_at=utc_now().astimezone(dt.timezone.utc).isoformat(),
                exit_code=None,
                timed_out=False,
                skipped=list(hpc_res.get("skipped") or []),
                route_channel="hpc_slurm",
            )
        return hpc_res

    if tier == "colab":
        colab_res = _try_colab([])
        if not dry_run and colab_res.get("status") == "unavailable":
            _record_fleet_run_history(
                state_root=state_root,
                run_id=run_id,
                dispatch_id=None,
                status="unavailable",
                executed_on=None,
                fallback=False,
                argv=argv,
                cwd=cwd,
                requires=required_set,
                prefer=prefer_set,
                auto_prefer_applied=auto_prefer_applied,
                score=None,
                started_at=run_started_at,
                finished_at=utc_now().astimezone(dt.timezone.utc).isoformat(),
                exit_code=None,
                timed_out=False,
                skipped=list(colab_res.get("skipped") or []),
                route_channel="colab_burst",
            )
        return colab_res

    if (
        tier == "auto"
        and explicit_min_vram > fleet_burst_adapters.LAN_CUDA_VRAM_CEILING_GB
        and gpu_api != "metal"
        and not node_id
    ):
        overflow_skipped = [
            f"tier1-lan:vram-ceiling-{fleet_burst_adapters.LAN_CUDA_VRAM_CEILING_GB}gb<{explicit_min_vram}gb"
        ]
        hpc_res = _try_hpc(overflow_skipped)
        if hpc_res.get("status") != "unavailable":
            return hpc_res
        colab_res = _try_colab(list(hpc_res.get("skipped") or overflow_skipped))
        if colab_res.get("status") != "unavailable":
            return colab_res
        if not dry_run:
            _record_fleet_run_history(
                state_root=state_root,
                run_id=run_id,
                dispatch_id=None,
                status="unavailable",
                executed_on=None,
                fallback=False,
                argv=argv,
                cwd=cwd,
                requires=required_set,
                prefer=prefer_set,
                auto_prefer_applied=auto_prefer_applied,
                score=None,
                started_at=run_started_at,
                finished_at=utc_now().astimezone(dt.timezone.utc).isoformat(),
                exit_code=None,
                timed_out=False,
                skipped=list(colab_res.get("skipped") or []),
            )
        return colab_res

    min_gpu_memory_gb = effective_min_gpu_gb
    tier1_gpu_api = (
        "cuda"
        if (min_vram_gb is not None and explicit_min_vram > 0 and gpu_api == "any" and not fallback_local)
        else gpu_api
    )
    tier1_required = set(required_set)
    if tier1_gpu_api == "cuda":
        tier1_required.update({"cuda", "gpu"})

    catalog = remote_asset_catalog()
    route_map = routes_doc["routes"]
    if getattr(active_lease_map, "__code__", None) is _ACTIVE_LEASE_MAP_CODE:
        grouped_leases = active_node_leases(state_root=state_root)
        leased_node_ids = set(grouped_leases.keys())
        select_lease_kwargs: dict[str, Any] = {"node_leases": grouped_leases}
    else:
        leases = active_lease_map(state_root=state_root)
        leased_node_ids = set(leases.keys())
        select_lease_kwargs = {"leases": leases}
    max_age = int((manifest_doc.get("inventory") or {}).get("max_age_hours", 36))
    candidates = select_nodes(
        catalog,
        required=tier1_required,
        min_memory_gb=min_memory_gb,
        max_age_hours=max_age,
        gpu_api=tier1_gpu_api,
        min_gpu_memory_gb=min_gpu_memory_gb,
        gpu_model=gpu_model,
        requested_slots=requested_slots,
        exclusive_node=bool(exclusive_node),
        exclusive_tags=parsed_exclusive_tags,
        prefer=prefer_set,
        include_wakeable=allow_wake,
        include_on_demand_stale=True,
        routes=route_map,
        **select_lease_kwargs,
    )
    if node_id:
        pinned = normalize_node_id(node_id)
        candidates = [item for item in candidates if item["node_id"] == pinned]

    admitted_candidate_ids = {str(item["node_id"]) for item in candidates}
    skipped: list[str] = []
    for nid_leased in sorted(leased_node_ids):
        if nid_leased not in admitted_candidate_ids and (not node_id or nid_leased == normalize_node_id(node_id)):
            skipped.append(f"{nid_leased}:active-lease")

    for cand in candidates:
        cid = str(cand["node_id"])
        route = route_map.get(cid) or {}
        if route.get("local") is True:
            doctor = doctor_result(cid, catalog=catalog, routes=route_map, state_root=state_root)
            ok, reason = _doctor_matches_run_requirements(
                doctor,
                required=tier1_required,
                min_memory_gb=min_memory_gb,
                gpu_api=tier1_gpu_api,
                min_gpu_memory_gb=min_gpu_memory_gb,
                gpu_model=gpu_model,
                allow_interactive=allow_interactive,
                requested_slots=requested_slots,
                exclusive_node=bool(exclusive_node),
                exclusive_tags=parsed_exclusive_tags,
            )
            if not ok:
                skipped.append(f"{cid}:{reason}")
                continue
            if dry_run:
                return {
                    "schema": "opl_fleet_run.v1",
                    "status": "planned",
                    "selected_node": cid,
                    "executed_on": cid,
                    "fallback": False,
                    "score": cand["score"],
                    "score_breakdown": cand["score_breakdown"],
                    "skipped": skipped,
                }
            fleet_telemetry.push_matrix_ingest_best_effort(
                {
                    "event": "start",
                    "run_id": run_id,
                    "executed_on": cid,
                    "route_channel": "local",
                    "command_summary": fleet_telemetry.summarize_run_argv(argv),
                    "task_category": fleet_telemetry.classify_task_category("", argv=argv, requires=required_set),
                    "started_at": run_started_at,
                }
            )
            execution = _run_local_argv(argv, cwd=cwd, timeout_seconds=timeout_seconds)
            status = "completed" if execution["exit_code"] == 0 and not execution["timed_out"] else "failed"
            _record_fleet_run_history(
                state_root=state_root,
                run_id=run_id,
                dispatch_id=None,
                status=status,
                executed_on=cid,
                fallback=False,
                argv=argv,
                cwd=cwd,
                requires=required_set,
                prefer=prefer_set,
                auto_prefer_applied=auto_prefer_applied,
                score=cand["score"],
                started_at=str(execution.get("started_at") or run_started_at),
                finished_at=str(execution.get("finished_at") or utc_now().astimezone(dt.timezone.utc).isoformat()),
                exit_code=execution.get("exit_code"),
                timed_out=bool(execution.get("timed_out")),
                skipped=skipped,
                route_channel="local",
                exec_result=execution,
            )
            return {
                "schema": "opl_fleet_run.v1",
                "run_id": run_id,
                "status": status,
                "executed_on": cid,
                "fallback": False,
                "score": cand["score"],
                "score_breakdown": cand["score_breakdown"],
                "lease_released": None,
                "execution": execution,
                "skipped": skipped,
            }

        reach = probe_route_reachability(route, timeout_seconds=5)
        woken = False
        wake_ms: int | None = 0
        if not reach["reachable"]:
            if allow_wake and route.get("power_control"):
                w_t0 = time.monotonic()
                try:
                    power_wake(cid, routes=route_map)
                    woken = True
                    wake_ms = max(0, int(round((time.monotonic() - w_t0) * 1000)))
                except FleetError as exc:
                    skipped.append(f"{cid}:wake-failed:{str(exc)[:80]}")
                    continue
            else:
                skipped.append(f"{cid}:offline")
                continue

        resolved_channel = "lan" if reach.get("channel") == "lan" else "tailscale_or_ssh"
        doctor = doctor_result(cid, catalog=catalog, routes=route_map, state_root=state_root)
        ok, reason = _doctor_matches_run_requirements(
            doctor,
            required=tier1_required,
            min_memory_gb=min_memory_gb,
            gpu_api=tier1_gpu_api,
            min_gpu_memory_gb=min_gpu_memory_gb,
            gpu_model=gpu_model,
            allow_interactive=allow_interactive,
            requested_slots=requested_slots,
            exclusive_node=bool(exclusive_node),
            exclusive_tags=parsed_exclusive_tags,
        )
        if not ok:
            skipped.append(f"{cid}:{reason}")
            continue
        if dry_run:
            return {
                "schema": "opl_fleet_run.v1",
                "status": "planned",
                "selected_node": cid,
                "executed_on": cid,
                "fallback": False,
                "score": cand["score"],
                "score_breakdown": cand["score_breakdown"],
                "skipped": skipped,
            }

        owner_task = f"fleet-run-{uuid.uuid4().hex[:8]}"
        owner_run = run_id
        admission = build_admission_receipt(
            doctor,
            required=tier1_required,
            min_memory_gb=min_memory_gb,
            gpu_api=tier1_gpu_api,
            min_gpu_memory_gb=min_gpu_memory_gb,
            gpu_model=gpu_model,
        )
        slot_kwargs: dict[str, Any] = {}
        if slotted_explicit:
            slot_kwargs["slots"] = requested_slots
            if exclusive_node is not None:
                slot_kwargs["exclusive_node"] = bool(exclusive_node)
            if parsed_exclusive_tags:
                slot_kwargs["exclusive_tags"] = parsed_exclusive_tags
        try:
            lease = acquire_lease_record(
                node_id=cid,
                owner_task=owner_task,
                owner_thread=owner_task,
                owner_run=owner_run,
                role=None,
                workload_class="job",
                priority=300,
                preemptible=False,
                phase="interruptible",
                ttl_seconds=max(300, min(86_400, timeout_seconds + 120)),
                control_revision=control_commit(),
                admission=admission,
                dispatch_adapter_name="ssh-session",
                state_root=state_root,
                **slot_kwargs,
            )
        except FleetError as exc:
            skipped.append(f"{cid}:lease-conflict:{exc.error_code or 'busy'}")
            continue
        fleet_telemetry.push_matrix_ingest_best_effort(
            {
                "event": "start",
                "run_id": run_id,
                "executed_on": cid,
                "route_channel": resolved_channel,
                "command_summary": fleet_telemetry.summarize_run_argv(argv),
                "task_category": fleet_telemetry.classify_task_category("", argv=argv, requires=required_set),
                "started_at": run_started_at,
                "woken": woken,
                "wake_ms": wake_ms,
            }
        )
        execution = execute_ssh_session(
            cid,
            argv=argv,
            cwd=cwd,
            timeout_seconds=timeout_seconds,
        )
        if not execution["known"]:
            finished_at = utc_now().astimezone(dt.timezone.utc).isoformat()
            _record_fleet_run_history(
                state_root=state_root,
                run_id=run_id,
                dispatch_id=lease["lease_id"],
                status="unknown",
                executed_on=cid,
                fallback=False,
                argv=argv,
                cwd=cwd,
                requires=required_set,
                prefer=prefer_set,
                auto_prefer_applied=auto_prefer_applied,
                score=cand["score"],
                started_at=run_started_at,
                finished_at=finished_at,
                exit_code=None,
                timed_out=False,
                skipped=skipped,
                route_channel=resolved_channel,
                woken=woken,
                wake_ms=wake_ms,
            )
            return {
                "schema": "opl_fleet_run.v1",
                "run_id": run_id,
                "status": "unknown",
                "executed_on": cid,
                "fallback": False,
                "score": cand["score"],
                "score_breakdown": cand["score_breakdown"],
                "dispatch_id": lease["lease_id"],
                "lease_released": False,
                "transport": execution,
                "skipped": skipped,
            }
        release_lease_record(
            node_id=cid,
            lease_id=lease["lease_id"],
            generation=int(lease["generation"]),
            nonce=lease["nonce"],
            owner_task=owner_task,
            state_root=state_root,
        )
        res = execution["result"]
        status = "completed" if res["exit_code"] == 0 and not res["timed_out"] else "failed"
        _record_fleet_run_history(
            state_root=state_root,
            run_id=run_id,
            dispatch_id=lease["lease_id"],
            status=status,
            executed_on=cid,
            fallback=False,
            argv=argv,
            cwd=cwd,
            requires=required_set,
            prefer=prefer_set,
            auto_prefer_applied=auto_prefer_applied,
            score=cand["score"],
            started_at=str(res.get("started_at") or run_started_at),
            finished_at=str(res.get("finished_at") or utc_now().astimezone(dt.timezone.utc).isoformat()),
            exit_code=res.get("exit_code"),
            timed_out=bool(res.get("timed_out")),
            skipped=skipped,
            route_channel=resolved_channel,
            woken=woken,
            wake_ms=wake_ms,
            exec_result=res,
        )
        return {
            "schema": "opl_fleet_run.v1",
            "run_id": run_id,
            "status": status,
            "executed_on": cid,
            "fallback": False,
            "score": cand["score"],
            "score_breakdown": cand["score_breakdown"],
            "dispatch_id": lease["lease_id"],
            "lease_released": True,
            "execution": res,
            "skipped": skipped,
        }

    gpu_requested = bool("gpu" in required_set or "gpu" in prefer_set or effective_min_gpu_gb > 0)
    if tier == "auto" and gpu_requested and not fallback_local and not node_id:
        hpc_res = _try_hpc(skipped)
        if hpc_res.get("status") != "unavailable":
            return hpc_res
        colab_res = _try_colab(list(hpc_res.get("skipped") or skipped))
        if colab_res.get("status") != "unavailable":
            return colab_res
        skipped = list(colab_res.get("skipped") or skipped)

    if dry_run and fallback_local:
        return {
            "schema": "opl_fleet_run.v1",
            "status": "planned_fallback_local",
            "executed_on": "local",
            "fallback": True,
            "skipped": skipped,
        }
    if fallback_local:
        execution = _run_local_argv(argv, cwd=cwd, timeout_seconds=timeout_seconds)
        status = "completed" if execution["exit_code"] == 0 and not execution["timed_out"] else "failed"
        _record_fleet_run_history(
            state_root=state_root,
            run_id=run_id,
            dispatch_id=None,
            status=status,
            executed_on="local",
            fallback=True,
            argv=argv,
            cwd=cwd,
            requires=required_set,
            prefer=prefer_set,
            auto_prefer_applied=auto_prefer_applied,
            score=None,
            started_at=str(execution.get("started_at") or run_started_at),
            finished_at=str(execution.get("finished_at") or utc_now().astimezone(dt.timezone.utc).isoformat()),
            exit_code=execution.get("exit_code"),
            timed_out=bool(execution.get("timed_out")),
            skipped=skipped,
            route_channel="local",
            exec_result=execution,
        )
        return {
            "schema": "opl_fleet_run.v1",
            "run_id": run_id,
            "status": status,
            "executed_on": "local",
            "fallback": True,
            "lease_released": None,
            "execution": execution,
            "skipped": skipped,
        }
    if not dry_run:
        _record_fleet_run_history(
            state_root=state_root,
            run_id=run_id,
            dispatch_id=None,
            status="unavailable",
            executed_on=None,
            fallback=False,
            argv=argv,
            cwd=cwd,
            requires=required_set,
            prefer=prefer_set,
            auto_prefer_applied=auto_prefer_applied,
            score=None,
            started_at=run_started_at,
            finished_at=utc_now().astimezone(dt.timezone.utc).isoformat(),
            exit_code=None,
            timed_out=False,
            skipped=skipped,
        )
    return {
        "schema": "opl_fleet_run.v1",
        "run_id": run_id if not dry_run else None,
        "status": "unavailable",
        "executed_on": None,
        "fallback": False,
        "skipped": skipped,
        "hint": "pass --allow-wake or --fallback-local",
    }
