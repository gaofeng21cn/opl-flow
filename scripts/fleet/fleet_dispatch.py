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
import subprocess
import tempfile
import uuid
from . import fleet_common
from .fleet_common import EXECUTION_REQUIREMENTS_SCHEMA, FleetError, GPU_APIS, LEASE_PHASES, LEASE_WORKLOAD_CLASSES, MAX_EXECUTION_OUTPUT_BYTES, MAX_EXECUTION_REQUIREMENTS_BYTES, PREEMPTIBLE_WORKLOAD_CLASSES, REMOTE_EXECUTION_TIMEOUT_SECONDS, REMOTE_EXECUTOR, dispatch_adapter, normalize_node_id, parse_requirements, parse_utc, run, utc_now
from .fleet_control import control_commit, manifest, node_registry, remote_asset_catalog
from .fleet_features import gpu_profiles
from .fleet_lease import acquire_lease_record, active_lease_map, lease_lock, public_lease, read_lease_store, release_lease_record, select_nodes, validate_owner_id, validate_role, validate_ttl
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

    @model_validator(mode="after")
    def _check_invariants(self) -> "_ExecutionRequirementsModel":
        if len(self.requires) != len(set(self.requires)):
            raise ValueError("execution requirements list is invalid")
        parse_requirements(",".join(self.requires))
        if len(self.prefer) != len(set(self.prefer)):
            raise ValueError("execution prefer list is invalid")
        parse_requirements(",".join(self.prefer))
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
        "role": role,
        "node_id": node_id,
    }

def dispatch_candidates(
    request: dict[str, Any],
    *,
    catalog: dict[str, Any] | None = None,
) -> list[dict[str, Any]]:
    if not request["requires_fleet"]:
        return []
    catalog = catalog or remote_asset_catalog()
    max_age = int((manifest().get("inventory") or {}).get("max_age_hours", 36))
    selected = select_nodes(
        catalog,
        required=set(request["requires"]),
        prefer=set(request.get("prefer") or ()),
        min_memory_gb=int(request["min_memory_gb"]),
        max_age_hours=max_age,
        gpu_api=str(request.get("gpu_api", "any")),
        min_gpu_memory_gb=int(request.get("min_gpu_memory_gb", 0)),
        gpu_model=request.get("gpu_model"),
        leases=active_lease_map(),
        include_drifted_always_on=False,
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


def _run_local_argv(
    argv: list[str],
    *,
    cwd: str | None,
    timeout_seconds: int,
) -> dict[str, Any]:
    started_at = utc_now().astimezone(dt.timezone.utc).isoformat()
    resolved_cwd = os.path.expanduser(cwd) if cwd else None
    try:
        completed = subprocess.run(
            argv,
            cwd=resolved_cwd,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout_seconds,
            check=False,
        )
        timed_out = False
        exit_code: int | None = completed.returncode
        raw_out = completed.stdout or ""
        raw_err = completed.stderr or ""
    except subprocess.TimeoutExpired as exc:
        timed_out = True
        exit_code = None
        raw_out = (exc.stdout or "") if isinstance(exc.stdout, str) else ((exc.stdout or b"").decode("utf-8", errors="replace"))
        raw_err = (exc.stderr or "") if isinstance(exc.stderr, str) else ((exc.stderr or b"").decode("utf-8", errors="replace"))
    limit = MAX_EXECUTION_OUTPUT_BYTES
    return {
        "schema": "codex_fleet_ssh_execution_result.v1",
        "started_at": started_at,
        "finished_at": utc_now().astimezone(dt.timezone.utc).isoformat(),
        "exit_code": exit_code,
        "timed_out": timed_out,
        "stdout": raw_out[:limit],
        "stderr": raw_err[:limit],
        "stdout_truncated": len(raw_out.encode("utf-8")) > limit,
        "stderr_truncated": len(raw_err.encode("utf-8")) > limit,
    }


def _doctor_matches_run_requirements(
    doctor: dict[str, Any],
    *,
    required: set[str],
    min_memory_gb: int,
    gpu_api: str,
    min_gpu_memory_gb: int,
    gpu_model: str | None,
    allow_interactive: bool = False,
) -> tuple[bool, str | None]:
    policy_avail = doctor.get("availability_policy")
    scheduling = doctor.get("scheduling") or {}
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
        and (doctor.get("lease") or {}).get("state", "available") == "available"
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


_SECRET_FLAG_NAMES = frozenset(
    {"--token", "--api-key", "--apikey", "--password", "--pass", "--secret", "--auth", "--bearer", "-t", "-p"}
)
_SECRET_VALUE_RE = re.compile(
    r"(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{12,}|AKIA[0-9A-Z]{16})"
)
_SECRET_ASSIGN_RE = re.compile(
    r"^([A-Za-z0-9_.-]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|APIKEY|AUTH|BEARER)[A-Za-z0-9_.-]*)=(.+)$",
    re.IGNORECASE,
)


def _summarize_run_argv(argv: list[str]) -> str:
    if not argv:
        return ""
    tokens: list[str] = [Path(str(argv[0])).name or str(argv[0])]
    redact_next = False
    for raw in argv[1:7]:
        token = str(raw)
        lowered = token.casefold()
        if redact_next:
            tokens.append("***")
            redact_next = False
            continue
        if lowered in _SECRET_FLAG_NAMES:
            tokens.append(token)
            redact_next = True
            continue
        if "=" in token:
            flag_part, _, val_part = token.partition("=")
            if flag_part.casefold() in _SECRET_FLAG_NAMES:
                tokens.append(f"{flag_part}=***")
                continue
            assign_match = _SECRET_ASSIGN_RE.match(token)
            if assign_match:
                tokens.append(f"{assign_match.group(1)}=***")
                continue
            if _SECRET_VALUE_RE.search(val_part):
                tokens.append(f"{flag_part}=***")
                continue
        if _SECRET_VALUE_RE.search(token):
            tokens.append("***")
            continue
        tokens.append(token)
    if len(argv) > 7:
        tokens.append("…")
    joined = " ".join(tokens)
    return joined if len(joined) <= 160 else joined[:159] + "…"


def _sanitize_command_summary(summary: str) -> str:
    """Redact credentials/secrets from an external command summary and bound length."""
    cleaned = str(summary or "").strip()
    if not cleaned:
        return ""
    try:
        tokens = shlex.split(cleaned)
    except ValueError:
        tokens = cleaned.split()
    if not tokens:
        return ""
    return _summarize_run_argv(tokens)


def _duration_ms(started_at: str, finished_at: str) -> int:
    try:
        delta = parse_utc(finished_at) - parse_utc(started_at)
        return max(0, int(round(delta.total_seconds() * 1000)))
    except Exception:
        return 0


def _clean_provenance_token(value: Any, *, max_len: int = 64) -> str | None:
    if not isinstance(value, str):
        return None
    cleaned = re.sub(r"[^A-Za-z0-9._:@/-]", "-", value.strip())[:max_len].strip("-")
    return cleaned or None


def _detect_origin_provenance(
    *,
    origin_node: str | None = None,
    origin_carrier: str | None = None,
    origin_context: str | None = None,
    cwd: str | None = None,
) -> tuple[str | None, str, str | None]:
    resolved_node = _clean_provenance_token(origin_node)
    if not resolved_node:
        try:
            resolved_node = _clean_provenance_token(fleet_common.node_identity())
        except Exception:
            resolved_node = None

    resolved_carrier = _clean_provenance_token(
        origin_carrier or os.environ.get("OPL_ORIGIN_CARRIER"),
        max_len=32,
    )
    if not resolved_carrier:
        if os.environ.get("CODEX_THREAD_ID") or os.environ.get("CODEX_SANDBOX"):
            resolved_carrier = "codex"
        elif os.environ.get("ANTIGRAVITY_CLI") or os.environ.get("AGY_SESSION_ID"):
            resolved_carrier = "antigravity"
        elif os.environ.get("GEMINI_WORKSPACE_DIR"):
            resolved_carrier = "gemini"
        else:
            resolved_carrier = "cli"

    raw_ctx = origin_context or os.environ.get("OPL_ORIGIN_CONTEXT")
    if not raw_ctx and cwd:
        raw_ctx = Path(os.path.expanduser(str(cwd))).name
    resolved_ctx = _clean_provenance_token(raw_ctx, max_len=80)
    return resolved_node, resolved_carrier, resolved_ctx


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
    score: int | None,
    started_at: str,
    finished_at: str,
    exit_code: int | None,
    timed_out: bool,
    skipped: list[str],
    route_channel: str | None = None,
    woken: bool = False,
) -> None:
    origin_node, origin_carrier, origin_context = _detect_origin_provenance(cwd=cwd)
    record = {
        "schema": "opl_fleet_run_record.v1",
        "run_id": run_id,
        "dispatch_id": dispatch_id,
        "source": "opl-fleet",
        "origin_node": origin_node,
        "origin_carrier": origin_carrier,
        "origin_context": origin_context,
        "status": status,
        "executed_on": executed_on,
        "route_channel": _clean_provenance_token(route_channel, max_len=32),
        "woken": bool(woken),
        "fallback": bool(fallback),
        "command_summary": _summarize_run_argv(argv),
        "cwd_label": Path(os.path.expanduser(cwd)).name if cwd else None,
        "requires": sorted(requires),
        "prefer": sorted(prefer),
        "score": score,
        "started_at": started_at,
        "finished_at": finished_at,
        "duration_ms": _duration_ms(started_at, finished_at),
        "exit_code": exit_code,
        "timed_out": bool(timed_out),
        "skipped": [str(item)[:80] for item in skipped[:8]],
    }
    try:
        state_store.append_run_history_sqlite(
            state_root or fleet_common.effective_state_root(),
            record,
            error_cls=FleetError,
        )
    except (OSError, FleetError):
        # History recording must not mask a completed dispatch outcome.
        pass


EXTERNAL_RUN_STATUSES = frozenset({"completed", "failed", "started", "unknown", "timed_out"})


def record_external_run_history(
    *,
    executed_on: str,
    status: str,
    command_summary: str,
    run_id: str | None = None,
    source: str = "external",
    cwd_label: str | None = None,
    exit_code: int | None = None,
    timed_out: bool = False,
    started_at: str | None = None,
    finished_at: str | None = None,
    dispatch_id: str | None = None,
    score: int | None = None,
    requires: str = "",
    prefer: str = "",
    origin_node: str | None = None,
    origin_carrier: str | None = None,
    origin_context: str | None = None,
    route_channel: str | None = None,
    woken: bool = False,
    state_root: Path | None = None,
) -> dict[str, Any]:
    """Append a sanitized external execution record (e.g. Remote Compute MCP) to run history."""
    controller_guard()
    normalized_node = normalize_node_id(executed_on)
    normalized_status = str(status or "").strip()
    if normalized_status not in EXTERNAL_RUN_STATUSES:
        raise FleetError(f"unsupported run-record status: {normalized_status}")
    if score is not None and (not isinstance(score, int) or isinstance(score, bool)):
        raise FleetError("run-record score must be an integer")
    now_iso = utc_now().astimezone(dt.timezone.utc).isoformat()
    resolved_started = str(started_at or now_iso)
    resolved_finished = str(finished_at or resolved_started)
    cleaned_source = re.sub(r"[^A-Za-z0-9._-]", "-", str(source or "external").strip())[:40] or "external"
    cleaned_cwd = Path(os.path.expanduser(str(cwd_label))).name[:80] if cwd_label else None
    cleaned_dispatch = (str(dispatch_id).strip()[:128] or None) if dispatch_id is not None else None
    parsed_requires = sorted(parse_requirements(requires)) if requires else []
    parsed_prefer = sorted(parse_requirements(prefer)) if prefer else []
    resolved_origin_node, resolved_carrier, resolved_ctx = _detect_origin_provenance(
        origin_node=origin_node,
        origin_carrier=origin_carrier,
        origin_context=origin_context or cleaned_cwd,
    )
    record = {
        "schema": "opl_fleet_run_record.v1",
        "run_id": str(run_id or f"ext-{uuid.uuid4().hex[:8]}")[:64],
        "dispatch_id": cleaned_dispatch,
        "source": cleaned_source,
        "origin_node": resolved_origin_node,
        "origin_carrier": resolved_carrier,
        "origin_context": resolved_ctx,
        "status": normalized_status,
        "executed_on": normalized_node,
        "route_channel": _clean_provenance_token(route_channel, max_len=32),
        "woken": bool(woken),
        "fallback": False,
        "command_summary": _sanitize_command_summary(command_summary),
        "cwd_label": cleaned_cwd or None,
        "requires": parsed_requires,
        "prefer": parsed_prefer,
        "score": score,
        "started_at": resolved_started,
        "finished_at": resolved_finished,
        "duration_ms": _duration_ms(resolved_started, resolved_finished),
        "exit_code": exit_code,
        "timed_out": bool(timed_out or normalized_status == "timed_out"),
        "skipped": [],
    }
    state_store.append_run_history_sqlite(
        state_root or fleet_common.effective_state_root(),
        record,
        error_cls=FleetError,
    )
    return record


def fleet_run_pool(
    *,
    argv: list[str],
    requires: str = "",
    prefer: str = "",
    min_memory_gb: int = 0,
    gpu_api: str = "any",
    min_gpu_memory_gb: int = 0,
    gpu_model: str | None = None,
    node_id: str | None = None,
    cwd: str | None = None,
    timeout_seconds: int = 900,
    allow_wake: bool = False,
    allow_interactive: bool = False,
    fallback_local: bool = False,
    dry_run: bool = False,
    state_root: Path | None = None,
) -> dict[str, Any]:
    if not argv or any(not isinstance(item, str) or not item for item in argv):
        raise FleetError("run argv must be a non-empty list of strings")
    if gpu_api not in GPU_APIS or min_memory_gb < 0 or min_gpu_memory_gb < 0:
        raise FleetError("run requirements are invalid")
    if not 1 <= timeout_seconds <= REMOTE_EXECUTION_TIMEOUT_SECONDS:
        raise FleetError("run timeout is invalid")

    controller_guard()
    run_id = f"run-{uuid.uuid4().hex[:8]}"
    run_started_at = utc_now().astimezone(dt.timezone.utc).isoformat()
    required_set = parse_requirements(requires)
    if gpu_api != "any":
        required_set.update({gpu_api, "gpu"})
    elif min_gpu_memory_gb or gpu_model:
        required_set.add("gpu")
    prefer_set = parse_requirements(prefer)

    catalog = remote_asset_catalog()
    route_map = read_routes()["routes"]
    leases = active_lease_map(state_root=state_root)
    max_age = int((manifest().get("inventory") or {}).get("max_age_hours", 36))
    candidates = select_nodes(
        catalog,
        required=required_set,
        min_memory_gb=min_memory_gb,
        max_age_hours=max_age,
        gpu_api=gpu_api,
        min_gpu_memory_gb=min_gpu_memory_gb,
        gpu_model=gpu_model,
        leases=leases,
        prefer=prefer_set,
        include_wakeable=allow_wake,
        include_on_demand_stale=True,
        routes=route_map,
    )
    if node_id:
        pinned = normalize_node_id(node_id)
        candidates = [item for item in candidates if item["node_id"] == pinned]

    skipped: list[str] = []
    for cand in candidates:
        cid = str(cand["node_id"])
        route = route_map.get(cid) or {}
        if route.get("local") is True:
            doctor = doctor_result(cid, catalog=catalog, routes=route_map, state_root=state_root)
            ok, reason = _doctor_matches_run_requirements(
                doctor,
                required=required_set,
                min_memory_gb=min_memory_gb,
                gpu_api=gpu_api,
                min_gpu_memory_gb=min_gpu_memory_gb,
                gpu_model=gpu_model,
                allow_interactive=allow_interactive,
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
                score=cand["score"],
                started_at=str(execution.get("started_at") or run_started_at),
                finished_at=str(execution.get("finished_at") or utc_now().astimezone(dt.timezone.utc).isoformat()),
                exit_code=execution.get("exit_code"),
                timed_out=bool(execution.get("timed_out")),
                skipped=skipped,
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
        if not reach["reachable"]:
            if allow_wake and route.get("power_control"):
                try:
                    power_wake(cid, routes=route_map)
                except FleetError as exc:
                    skipped.append(f"{cid}:wake-failed:{str(exc)[:80]}")
                    continue
            else:
                skipped.append(f"{cid}:offline")
                continue

        doctor = doctor_result(cid, catalog=catalog, routes=route_map, state_root=state_root)
        ok, reason = _doctor_matches_run_requirements(
            doctor,
            required=required_set,
            min_memory_gb=min_memory_gb,
            gpu_api=gpu_api,
            min_gpu_memory_gb=min_gpu_memory_gb,
            gpu_model=gpu_model,
            allow_interactive=allow_interactive,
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
            required=required_set,
            min_memory_gb=min_memory_gb,
            gpu_api=gpu_api,
            min_gpu_memory_gb=min_gpu_memory_gb,
            gpu_model=gpu_model,
        )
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
                score=cand["score"],
                started_at=run_started_at,
                finished_at=finished_at,
                exit_code=None,
                timed_out=False,
                skipped=skipped,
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
            score=cand["score"],
            started_at=str(res.get("started_at") or run_started_at),
            finished_at=str(res.get("finished_at") or utc_now().astimezone(dt.timezone.utc).isoformat()),
            exit_code=res.get("exit_code"),
            timed_out=bool(res.get("timed_out")),
            skipped=skipped,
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
            score=None,
            started_at=str(execution.get("started_at") or run_started_at),
            finished_at=str(execution.get("finished_at") or utc_now().astimezone(dt.timezone.utc).isoformat()),
            exit_code=execution.get("exit_code"),
            timed_out=bool(execution.get("timed_out")),
            skipped=skipped,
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
