"""Lease store validation, locking, multi-slot v3 acquire/renew/release records, and node selection."""

from __future__ import annotations

from typing import Annotated, Any, Iterable, Iterator, Literal
from pathlib import Path
import contextlib
import datetime as dt
import secrets
import uuid
try:
    from pydantic import BaseModel, ConfigDict, Field, StrictBool, StrictInt, StrictStr, field_validator, model_validator
except (ModuleNotFoundError, ImportError):
    try:
        from ..opl_runtime import BaseModel, ConfigDict, Field, StrictBool, StrictInt, StrictStr, field_validator, model_validator  # type: ignore[attr-defined]
    except (ImportError, ValueError):
        from opl_runtime import BaseModel, ConfigDict, Field, StrictBool, StrictInt, StrictStr, field_validator, model_validator  # type: ignore[attr-defined]
from . import fleet_common
from .fleet_common import (
    ADMISSION_FIELDS,
    ADMISSION_OPTIONAL_FIELDS,
    COMMIT_PATTERN,
    EXCLUSIVE_TAG_PATTERN,
    FleetError,
    LEASE_OPTIONAL_FIELDS,
    LEASE_PHASES,
    LEASE_REQUIRED_FIELDS,
    LEASE_SCHEMA_V2,
    LEASE_SCHEMA_V3,
    LEASE_WORKLOAD_CLASSES,
    MAX_NODE_SLOTS,
    OWNER_ID_PATTERN,
    PREEMPTIBLE_WORKLOAD_CLASSES,
    PROTECTED_WORKLOAD_CLASSES,
    ROLE_PATTERN,
    STATE_ROOT,
    dispatch_adapter,
    normalize_node_id,
    parse_utc,
    utc_now,
)
from .fleet_features import gpu_profiles, inventory_is_fresh, matching_gpus, node_features

try:
    from .. import opl_state_store as state_store
except (ImportError, ValueError):  # Direct script execution.
    import opl_state_store as state_store


SUPPORTED_LEASE_SCHEMAS = frozenset({LEASE_SCHEMA_V2, LEASE_SCHEMA_V3})


def _active_state_root(state_root: Path | None = None) -> Path:
    if state_root is not None:
        return state_root
    if STATE_ROOT != fleet_common.DEFAULT_STATE_ROOT:
        return STATE_ROOT
    return fleet_common.effective_state_root()


def lease_paths(state_root: Path | None = None) -> tuple[Path, Path]:
    root = _active_state_root(state_root)
    db_path, lock_path, _ = state_store.lease_db_paths(root)
    return db_path, lock_path


def empty_lease_store() -> dict[str, Any]:
    return {
        "schema": LEASE_SCHEMA_V3,
        "generation": 0,
        "leases": {},
        "lease_records": {},
        "audit": [],
    }


def normalize_exclusive_tags(value: Any) -> list[str]:
    if value is None or value == "":
        return []
    if isinstance(value, str):
        items = [part.strip() for part in value.split(",") if part.strip()]
    elif isinstance(value, (list, set, tuple, frozenset)):
        items = []
        for item in value:
            if not isinstance(item, str) or not item.strip():
                raise FleetError("lease exclusive tags are invalid")
            items.append(item.strip())
    else:
        raise FleetError("lease exclusive tags are invalid")
    for tag in items:
        if not EXCLUSIVE_TAG_PATTERN.fullmatch(tag):
            raise FleetError(f"lease exclusive tag is invalid: {tag!r}")
    return sorted(set(items))


def resolve_node_max_slots(
    policy: dict[str, Any] | None = None,
    inventory: dict[str, Any] | None = None,
    *,
    default: int = 1,
) -> int:
    for source in (policy, inventory):
        sched = (source or {}).get("scheduling")
        if isinstance(sched, dict) and "max_slots" in sched and sched["max_slots"] is not None:
            raw = sched["max_slots"]
            if isinstance(raw, int) and not isinstance(raw, bool) and 1 <= raw <= MAX_NODE_SLOTS:
                return int(raw)
            raise FleetError("node max_slots scheduling policy is invalid")
    return max(1, min(MAX_NODE_SLOTS, int(default)))


def resolve_node_exclusive_tags(policy: dict[str, Any] | None = None) -> list[str]:
    sched = (policy or {}).get("scheduling")
    if not isinstance(sched, dict) or sched.get("exclusive_tags") is None:
        return []
    return normalize_exclusive_tags(sched["exclusive_tags"])


def project_primary_leases(
    lease_records: dict[str, dict[str, Any]] | Iterable[dict[str, Any]],
) -> dict[str, dict[str, Any]]:
    records = (
        list(lease_records.values())
        if isinstance(lease_records, dict)
        else list(lease_records)
    )
    return state_store._project_primary_leases_from_records(records)


def _lookup_node_policy_budget(node_id: str) -> tuple[int | None, list[str]]:
    nodes_file = fleet_common.CONTROL_ROOT / "nodes.json"
    if not nodes_file.is_file():
        return None, []
    try:
        from .fleet_control import node_registry

        registry = node_registry()
        policy = (registry.get("nodes") or {}).get(node_id)
        if not isinstance(policy, dict):
            return None, []
        sched = policy.get("scheduling") or {}
        raw_max = sched.get("max_slots")
        max_slots = (
            int(raw_max)
            if isinstance(raw_max, int) and not isinstance(raw_max, bool) and 1 <= raw_max <= MAX_NODE_SLOTS
            else None
        )
        return max_slots, resolve_node_exclusive_tags(policy)
    except (FleetError, OSError, ValueError, KeyError):
        return None, []


def validate_owner_id(value: Any, field: str, *, required: bool = False) -> str | None:
    if value is None or value == "":
        if required:
            raise FleetError(f"{field} is required")
        return None
    normalized = str(value)
    if not OWNER_ID_PATTERN.fullmatch(normalized):
        raise FleetError(f"{field} is invalid")
    return normalized


def validate_role(value: Any, *, required: bool = False) -> str | None:
    if value is None or value == "":
        if required:
            raise FleetError("runner role is required")
        return None
    normalized = str(value)
    if not ROLE_PATTERN.fullmatch(normalized):
        raise FleetError("runner role is invalid")
    return normalized


class _AdmissionModel(BaseModel):
    model_config = ConfigDict(extra="ignore")
    checked_at: Any
    inventory_age_seconds: Annotated[StrictInt, Field(ge=0)]
    requirements: list[Annotated[StrictStr, Field(pattern=r"^[a-z0-9_-]{1,40}$")]]
    min_memory_gb: Annotated[StrictInt, Field(ge=0)]
    power_ok: StrictBool
    storage_ok: StrictBool
    thermal_ok: StrictBool
    interactive_busy: StrictBool
    busy: StrictBool
    work_volume_ready: StrictBool
    gpu_api: Literal["any", "cuda", "metal"] = "any"
    min_gpu_memory_gb: Annotated[StrictInt, Field(ge=0)] = 0
    gpu_model: Annotated[StrictStr, Field(min_length=1, max_length=120, pattern=r"^[^\x00\r\n]+$")] | None = None

    @field_validator("checked_at")
    @classmethod
    def _check_ts(cls, value: Any) -> Any:
        parse_utc(value)
        return value

    @field_validator("requirements")
    @classmethod
    def _sorted_unique(cls, value: list[str]) -> list[str]:
        if value != sorted(set(value)):
            raise ValueError("lease admission is invalid")
        return value


class _WorkerBindingModel(BaseModel):
    model_config = ConfigDict(extra="ignore")
    attempt_id: StrictStr
    objective_id: StrictStr
    owner_id: StrictStr
    handoff_sha256: Annotated[StrictStr, Field(pattern=r"^[0-9a-f]{64}$")]

    @field_validator("attempt_id", "objective_id", "owner_id")
    @classmethod
    def _non_empty(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("lease worker binding is invalid")
        return value


class _LeaseAuditEventModel(BaseModel):
    model_config = ConfigDict(extra="ignore")
    event: Literal["acquire", "renew", "release", "reap", "preempt"]
    at: Any
    node_id: StrictStr
    lease_id: Any
    generation: Annotated[StrictInt, Field(ge=1)]
    reason: Annotated[StrictStr, Field(max_length=120)]

    @field_validator("node_id")
    @classmethod
    def _valid_node(cls, value: str) -> str:
        if normalize_node_id(value) != value:
            raise ValueError("lease audit event is invalid")
        return value

    @field_validator("at")
    @classmethod
    def _valid_at(cls, value: Any) -> Any:
        parse_utc(value)
        return value


class _LeaseModel(BaseModel):
    model_config = ConfigDict(extra="ignore")
    lease_id: Any
    generation: Annotated[StrictInt, Field(ge=1)]
    nonce: Annotated[StrictStr, Field(pattern=r"^[0-9a-f]{32}$")]
    node_id: StrictStr
    owner_task: Any
    owner_thread: Any
    owner_run: Any
    role: Any
    workload_class: str
    priority: Any
    preemptible: Any
    phase: str
    acquired_at: Any
    expires_at: Any
    control_commit: Annotated[StrictStr, Field(pattern=COMMIT_PATTERN.pattern)]
    admission: _AdmissionModel
    dispatch_adapter: StrictStr = "lease-only"
    worker_binding: _WorkerBindingModel | None = None
    slots: Annotated[StrictInt, Field(ge=1, le=MAX_NODE_SLOTS)] = 1
    exclusive_node: StrictBool = True
    exclusive_tags: list[Annotated[StrictStr, Field(pattern=r"^[a-z0-9_-]{1,40}$")]] = Field(default_factory=list)
    capability: StrictStr | None = None
    service_id: StrictStr | None = None
    owner_pid: Annotated[StrictInt, Field(ge=2)] | None = None
    owner_host: StrictStr | None = None

    @field_validator("exclusive_tags")
    @classmethod
    def _sorted_unique_tags(cls, value: list[str]) -> list[str]:
        if value != sorted(set(value)):
            raise ValueError("lease exclusive_tags must be sorted and unique")
        return value

    @model_validator(mode="after")
    def _check_policy(self) -> "_LeaseModel":
        if self.worker_binding is not None and self.worker_binding.objective_id != self.owner_task:
            raise ValueError("lease worker binding is invalid")
        dispatch_adapter(self.dispatch_adapter)
        try:
            uuid.UUID(str(self.lease_id))
        except ValueError as exc:
            raise ValueError("lease id is invalid") from exc
        if normalize_node_id(self.node_id) != self.node_id:
            raise ValueError("lease identity is invalid")
        validate_owner_id(self.owner_task, "owner task", required=True)
        validate_owner_id(self.owner_thread, "owner thread")
        validate_owner_id(self.owner_run, "owner run")
        validate_role(self.role)
        if (
            self.workload_class not in LEASE_WORKLOAD_CLASSES
            or self.phase not in LEASE_PHASES
            or not isinstance(self.priority, int)
            or isinstance(self.priority, bool)
            or not 0 <= self.priority <= 1000
            or not isinstance(self.preemptible, bool)
            or (self.preemptible and self.workload_class not in PREEMPTIBLE_WORKLOAD_CLASSES)
        ):
            raise ValueError("lease workload policy is invalid")
        if self.workload_class in PROTECTED_WORKLOAD_CLASSES and (not self.owner_thread or not self.owner_run):
            raise ValueError("protected lease requires owner thread and owner run")
        if parse_utc(self.expires_at) <= parse_utc(self.acquired_at):
            raise ValueError("lease expiry is invalid")
        return self


def validate_admission(payload: Any) -> dict[str, Any]:
    if not isinstance(payload, dict) or not ADMISSION_FIELDS.issubset(payload):
        raise FleetError("lease admission fields are invalid")
    payload.setdefault("gpu_api", "any")
    payload.setdefault("min_gpu_memory_gb", 0)
    payload.setdefault("gpu_model", None)
    fleet_common.runtime.validate_model(_AdmissionModel, payload, error_cls=FleetError, message="lease admission is invalid")
    return payload


def validate_lease(payload: dict[str, Any]) -> dict[str, Any]:
    if not isinstance(payload, dict) or not LEASE_REQUIRED_FIELDS.issubset(payload):
        raise FleetError("lease fields are invalid")
    payload.setdefault("dispatch_adapter", "lease-only")
    payload.setdefault("slots", 1)
    payload.setdefault("exclusive_node", True)
    payload.setdefault("exclusive_tags", [])
    if "worker_binding" in payload and payload["worker_binding"] is None:
        raise FleetError("lease worker binding is invalid")
    fleet_common.runtime.validate_model(_LeaseModel, payload, error_cls=FleetError)
    validate_admission(payload["admission"])
    return payload


def validate_lease_store(payload: dict[str, Any]) -> dict[str, Any]:
    if (
        not isinstance(payload, dict)
        or not {"schema", "generation", "leases", "audit"}.issubset(payload)
        or payload.get("schema") not in SUPPORTED_LEASE_SCHEMAS
        or not isinstance(payload.get("generation"), int)
        or isinstance(payload.get("generation"), bool)
        or payload["generation"] < 0
        or not isinstance(payload.get("leases"), dict)
        or not isinstance(payload.get("audit"), list)
        or len(payload["audit"]) > 200
    ):
        raise FleetError("lease store is invalid")

    maximum = 0
    for node_id, lease in list(payload["leases"].items()):
        if normalize_node_id(str(node_id)) != node_id:
            raise FleetError("lease store node id is invalid")
        validated = validate_lease(lease)
        payload["leases"][node_id] = validated
        if validated["node_id"] != node_id:
            raise FleetError("lease store node identity mismatch")
        maximum = max(maximum, int(validated["generation"]))

    if "lease_records" in payload:
        raw_records = payload["lease_records"]
        if not isinstance(raw_records, dict):
            raise FleetError("lease store lease_records is invalid")
        normalized_records: dict[str, dict[str, Any]] = {}
        by_node: dict[str, list[dict[str, Any]]] = {}
        for lease_id, lease in raw_records.items():
            validated = validate_lease(lease)
            canonical_id = str(validated["lease_id"])
            if str(lease_id) != canonical_id or canonical_id in normalized_records:
                raise FleetError("lease store lease_id mismatch")
            normalized_records[canonical_id] = validated
            by_node.setdefault(str(validated["node_id"]), []).append(validated)
            maximum = max(maximum, int(validated["generation"]))
        for nid, recs in by_node.items():
            if len(recs) > 1:
                if any(bool(r.get("exclusive_node", True)) for r in recs):
                    raise FleetError(f"lease store exclusive_node conflict on {nid}")
                held_tags: set[str] = set()
                shared_gpu_services: set[str] = set()
                has_non_shared_gpu_tag = False
                for r in recs:
                    r_tags = set(r.get("exclusive_tags") or [])
                    is_shared = bool(r.get("shared_pipeline", False))
                    gpu_tags = r_tags & {"gpu-shared", "gpu-exclusive"}
                    non_gpu_tags = r_tags - {"gpu-shared", "gpu-exclusive"}
                    if held_tags & non_gpu_tags:
                        raise FleetError(f"lease store exclusive_tags conflict on {nid}")
                    held_tags |= non_gpu_tags
                    if gpu_tags:
                        if is_shared:
                            # shared_pipeline leases share a single GPU card (new "gpu-shared"
                            # or legacy "gpu-exclusive"); only compatible with same-service shared leases.
                            if has_non_shared_gpu_tag:
                                raise FleetError(f"lease store exclusive_tags conflict on {nid}")
                            svc_key = str(r.get("service_id") or "")
                            if shared_gpu_services and svc_key not in shared_gpu_services:
                                raise FleetError(f"lease store exclusive_tags conflict on {nid}")
                            shared_gpu_services.add(svc_key)
                        else:
                            if has_non_shared_gpu_tag or shared_gpu_services:
                                raise FleetError(f"lease store exclusive_tags conflict on {nid}")
                            has_non_shared_gpu_tag = True
        payload["lease_records"] = normalized_records
        payload["leases"] = project_primary_leases(normalized_records)
    else:
        derived_records: dict[str, dict[str, Any]] = {}
        for lease in payload["leases"].values():
            lid = str(lease["lease_id"])
            if lid in derived_records:
                raise FleetError("lease store duplicate lease_id")
            derived_records[lid] = lease
        payload["lease_records"] = derived_records

    if payload["generation"] < maximum:
        raise FleetError("lease store generation moved backward")
    for event in payload["audit"]:
        fleet_common.runtime.validate_model(_LeaseAuditEventModel, event, error_cls=FleetError, message="lease audit event is invalid")
    return payload


@contextlib.contextmanager
def lease_lock(
    *,
    state_root: Path | None = None,
    exclusive: bool,
) -> Iterator[None]:
    _, lock_path = lease_paths(state_root)
    with fleet_common.runtime.file_lock(lock_path, mode=0o600):
        yield


def read_lease_store(*, state_root: Path | None = None) -> dict[str, Any]:
    root = _active_state_root(state_root)
    return state_store.read_lease_sqlite_store(
        root,
        empty_factory=empty_lease_store,
        validator=validate_lease_store,
        error_cls=FleetError,
    )


def write_lease_store(
    payload: dict[str, Any],
    *,
    state_root: Path | None = None,
) -> None:
    root = _active_state_root(state_root)
    state_store.write_lease_sqlite_store(
        root,
        payload,
        validator=validate_lease_store,
        error_cls=FleetError,
    )


def lease_is_expired(lease: dict[str, Any], *, now: dt.datetime) -> bool:
    return parse_utc(lease["expires_at"]) <= now.astimezone(dt.timezone.utc)


def _ensure_store_records_dict(store: dict[str, Any]) -> dict[str, dict[str, Any]]:
    records = store.get("lease_records")
    if not isinstance(records, dict):
        records = {
            str(lease["lease_id"]): lease
            for lease in (store.get("leases") or {}).values()
            if isinstance(lease, dict) and lease.get("lease_id")
        }
        store["lease_records"] = records
    return records


def node_leases_from_store(
    store: dict[str, Any],
    *,
    node_id: str | None = None,
    now: dt.datetime | None = None,
    active_only: bool = False,
) -> list[dict[str, Any]]:
    records = _ensure_store_records_dict(store)
    observed = now or utc_now()
    target_node = normalize_node_id(node_id) if node_id else None
    matched: list[dict[str, Any]] = []
    for lease in records.values():
        if not isinstance(lease, dict):
            continue
        if target_node is not None and lease.get("node_id") != target_node:
            continue
        if active_only and lease_is_expired(lease, now=observed):
            continue
        matched.append(lease)
    matched.sort(
        key=lambda item: (
            str(item.get("node_id") or ""),
            int(item.get("generation") or 0),
            str(item.get("lease_id") or ""),
        )
    )
    return matched


def summarize_node_slots(
    active_leases: Iterable[dict[str, Any]],
    *,
    max_slots: int,
) -> dict[str, Any]:
    effective_max = max(1, min(MAX_NODE_SLOTS, int(max_slots)))
    leases_list = [item for item in active_leases if isinstance(item, dict)]
    exclusive_locked = any(bool(item.get("exclusive_node", True)) for item in leases_list)
    allocated_slots = sum(max(1, int(item.get("slots", 1))) for item in leases_list)
    used_slots = effective_max if exclusive_locked else min(effective_max, allocated_slots)
    free_slots = 0 if exclusive_locked else max(0, effective_max - allocated_slots)
    held_tags = sorted(
        {
            str(tag)
            for item in leases_list
            for tag in (item.get("exclusive_tags") or [])
            if str(tag)
        }
    )
    return {
        "max_slots": effective_max,
        "used_slots": used_slots,
        "allocated_slots": allocated_slots,
        "free_slots": free_slots,
        "active_leases": len(leases_list),
        "exclusive_locked": exclusive_locked,
        "held_exclusive_tags": held_tags,
    }


def check_slot_admission(
    active_leases: Iterable[dict[str, Any]],
    *,
    max_slots: int,
    requested_slots: int = 1,
    exclusive_node: bool = False,
    exclusive_tags: Any = None,
) -> tuple[bool, str | None]:
    if isinstance(requested_slots, bool) or not isinstance(requested_slots, int) or not 1 <= requested_slots <= MAX_NODE_SLOTS:
        raise FleetError(f"lease slots must be between 1 and {MAX_NODE_SLOTS}")
    effective_max = max(1, min(MAX_NODE_SLOTS, int(max_slots)))
    req_tags = set(normalize_exclusive_tags(exclusive_tags))
    leases_list = [item for item in active_leases if isinstance(item, dict)]

    if leases_list:
        if exclusive_node or any(bool(item.get("exclusive_node", True)) for item in leases_list):
            return False, "node_exclusively_locked"
        held_tags = {
            str(tag)
            for item in leases_list
            for tag in (item.get("exclusive_tags") or [])
            if str(tag)
        }
        conflicts = sorted(req_tags & held_tags)
        if conflicts:
            return False, f"exclusive_tag_conflict:{','.join(conflicts)}"

    allocated = sum(max(1, int(item.get("slots", 1))) for item in leases_list)
    if allocated + requested_slots > effective_max:
        return False, "slot_capacity_full"
    return True, None


def audit_lease(
    store: dict[str, Any],
    *,
    event: str,
    lease: dict[str, Any],
    now: dt.datetime,
    reason: str,
) -> None:
    store["audit"].append(
        {
            "event": event,
            "at": now.astimezone(dt.timezone.utc).isoformat(),
            "node_id": lease["node_id"],
            "lease_id": lease["lease_id"],
            "generation": lease["generation"],
            "reason": reason[:120],
        }
    )
    store["audit"] = store["audit"][-200:]


def resolve_explicit_owner_pid(owner_pid: int | None = None) -> int | None:
    import os

    if owner_pid is not None and not isinstance(owner_pid, bool):
        return int(owner_pid) if int(owner_pid) > 1 else None
    raw = os.environ.get("OPL_FLEET_OWNER_PID", "").strip()
    if raw:
        try:
            parsed = int(raw)
            return parsed if parsed > 1 else None
        except ValueError:
            return None
    return None


def _is_local_pid_dead(pid: int) -> bool:
    import errno
    import os

    if isinstance(pid, bool) or not isinstance(pid, int) or pid <= 1:
        return False
    try:
        os.kill(pid, 0)
        return False
    except ProcessLookupError:
        return True
    except PermissionError:
        return False
    except OSError as exc:
        return exc.errno == errno.ESRCH


def _lease_has_dead_local_owner_pid(lease: dict[str, Any]) -> bool:
    import socket

    owner_host = str(lease.get("owner_host") or "").strip()
    owner_pid = lease.get("owner_pid")
    if not owner_host or isinstance(owner_pid, bool) or not isinstance(owner_pid, int) or owner_pid <= 1:
        return False
    local_candidates: set[str] = set()
    try:
        local_candidates.add(fleet_common.node_identity().lower())
    except FleetError:
        pass
    try:
        short_h = socket.gethostname().split(".")[0].strip()
        if short_h:
            local_candidates.add(short_h.lower())
            local_candidates.add(normalize_node_id(short_h).lower())
    except Exception:
        pass
    norm_oh = owner_host.lower()
    try:
        norm_oh_id = normalize_node_id(owner_host).lower()
    except FleetError:
        norm_oh_id = norm_oh
    if norm_oh not in local_candidates and norm_oh_id not in local_candidates:
        return False
    return _is_local_pid_dead(owner_pid)


def reap_expired_leases(
    store: dict[str, Any],
    *,
    now: dt.datetime,
    node_id: str | None = None,
) -> list[dict[str, Any]]:
    target_node = normalize_node_id(node_id) if node_id else None
    records = _ensure_store_records_dict(store)
    reaped: list[dict[str, Any]] = []
    for lid, lease in list(records.items()):
        if target_node and lease.get("node_id") != target_node:
            continue
        if lease_is_expired(lease, now=now):
            del records[lid]
            audit_lease(
                store,
                event="reap",
                lease=lease,
                now=now,
                reason="ttl-expired",
            )
            reaped.append(lease)
        elif _lease_has_dead_local_owner_pid(lease):
            del records[lid]
            audit_lease(
                store,
                event="reap",
                lease=lease,
                now=now,
                reason="owner-pid-dead",
            )
            reaped.append(lease)
    if reaped or "lease_records" in store:
        store["leases"] = project_primary_leases(records)
    return reaped


def public_lease(lease: dict[str, Any] | None, *, now: dt.datetime) -> dict[str, Any]:
    observed = now.astimezone(dt.timezone.utc)
    if not lease:
        return {
            "state": "available",
            "observed_at": observed.isoformat(),
            "ttl_remaining_seconds": 0,
        }
    ttl_remaining = max(0, int((parse_utc(lease["expires_at"]) - observed).total_seconds()))
    return {
        key: value
        for key, value in lease.items()
        if key != "nonce"
    } | {
        "state": "expired" if lease_is_expired(lease, now=now) else "leased",
        "observed_at": observed.isoformat(),
        "ttl_remaining_seconds": ttl_remaining,
    }


def active_node_leases(
    *,
    state_root: Path | None = None,
    now: dt.datetime | None = None,
) -> dict[str, list[dict[str, Any]]]:
    observed = now or utc_now()
    with lease_lock(state_root=state_root, exclusive=False):
        store = read_lease_store(state_root=state_root)
    grouped: dict[str, list[dict[str, Any]]] = {}
    for lease in node_leases_from_store(store, now=observed, active_only=True):
        grouped.setdefault(str(lease["node_id"]), []).append(lease)
    return grouped


def active_lease_map(
    *,
    state_root: Path | None = None,
    now: dt.datetime | None = None,
) -> dict[str, dict[str, Any]]:
    grouped = active_node_leases(state_root=state_root, now=now)
    all_active = [lease for leases in grouped.values() for lease in leases]
    return project_primary_leases(all_active)


def validate_ttl(ttl_seconds: int) -> int:
    if not 60 <= ttl_seconds <= 86_400:
        raise FleetError("lease ttl must be between 60 and 86400 seconds")
    return ttl_seconds


def build_lease(
    *,
    node_id: str,
    generation: int,
    owner_task: str,
    owner_thread: str | None,
    owner_run: str | None,
    role: str | None,
    workload_class: str,
    priority: int,
    preemptible: bool,
    phase: str,
    ttl_seconds: int,
    control_revision: str,
    admission: dict[str, Any],
    now: dt.datetime,
    dispatch_adapter_name: str = "lease-only",
    worker_binding: dict[str, str] | None = None,
    slots: int = 1,
    exclusive_node: bool = True,
    exclusive_tags: Any = None,
    owner_pid: int | None = None,
    owner_host: str | None = None,
) -> dict[str, Any]:
    if isinstance(slots, bool) or not isinstance(slots, int) or not 1 <= slots <= MAX_NODE_SLOTS:
        raise FleetError(f"lease slots must be between 1 and {MAX_NODE_SLOTS}")
    if not isinstance(exclusive_node, bool):
        raise FleetError("lease exclusive_node must be a boolean")
    normalized_tags = normalize_exclusive_tags(exclusive_tags)
    eff_pid = resolve_explicit_owner_pid(owner_pid)
    eff_host: str | None = None
    if eff_pid is not None:
        if owner_host:
            eff_host = normalize_node_id(owner_host)
        else:
            try:
                eff_host = fleet_common.node_identity()
            except FleetError:
                import socket
                eff_host = normalize_node_id(socket.gethostname().split(".")[0])
    lease = {
        "lease_id": str(uuid.uuid4()),
        "generation": generation,
        "nonce": secrets.token_hex(16),
        "node_id": normalize_node_id(node_id),
        "owner_task": validate_owner_id(owner_task, "owner task", required=True),
        "owner_thread": validate_owner_id(owner_thread, "owner thread"),
        "owner_run": validate_owner_id(owner_run, "owner run"),
        "role": validate_role(role),
        "workload_class": workload_class,
        "priority": priority,
        "preemptible": preemptible,
        "phase": phase,
        "acquired_at": now.astimezone(dt.timezone.utc).isoformat(),
        "expires_at": (
            now.astimezone(dt.timezone.utc) + dt.timedelta(seconds=validate_ttl(ttl_seconds))
        ).isoformat(),
        "control_commit": control_revision,
        "admission": admission,
        "dispatch_adapter": dispatch_adapter_name,
        "slots": slots,
        "exclusive_node": exclusive_node,
        "exclusive_tags": normalized_tags,
        **({"worker_binding": dict(worker_binding)} if worker_binding else {}),
        **({"owner_pid": eff_pid, "owner_host": eff_host} if eff_pid is not None and eff_host else {}),
    }
    return validate_lease(lease)


def acquire_lease_record(
    *,
    node_id: str,
    owner_task: str,
    owner_thread: str | None,
    owner_run: str | None,
    role: str | None,
    workload_class: str,
    priority: int,
    preemptible: bool,
    phase: str,
    ttl_seconds: int,
    control_revision: str,
    admission: dict[str, Any],
    slots: int | None = None,
    max_slots: int | None = None,
    exclusive_node: bool | None = None,
    exclusive_tags: Any = None,
    node_exclusive_tags: Any = None,
    preempt_lease_id: str | None = None,
    preempt_generation: int | None = None,
    preempt_nonce: str | None = None,
    state_root: Path | None = None,
    now: dt.datetime | None = None,
    dispatch_adapter_name: str = "lease-only",
    worker_binding: dict[str, str] | None = None,
    owner_pid: int | None = None,
    owner_host: str | None = None,
) -> dict[str, Any]:
    observed = now or utc_now()
    node_id = normalize_node_id(node_id)
    if priority < 0 or priority > 1000:
        raise FleetError("lease priority must be between 0 and 1000")

    policy_max_slots, policy_excl_tags = _lookup_node_policy_budget(node_id)
    slotted_mode_requested = any(
        arg is not None for arg in (slots, max_slots, exclusive_tags, node_exclusive_tags)
    )
    resolved_exclusive_node = (
        (not (slotted_mode_requested or (policy_max_slots is not None and policy_max_slots > 1)))
        if exclusive_node is None
        else bool(exclusive_node)
    )
    resolved_slots = 1 if slots is None else slots
    if isinstance(resolved_slots, bool) or not isinstance(resolved_slots, int) or not 1 <= resolved_slots <= MAX_NODE_SLOTS:
        raise FleetError(f"lease slots must be between 1 and {MAX_NODE_SLOTS}")

    if max_slots is not None:
        if isinstance(max_slots, bool) or not isinstance(max_slots, int) or not 1 <= max_slots <= MAX_NODE_SLOTS:
            raise FleetError(f"node max_slots must be between 1 and {MAX_NODE_SLOTS}")
        resolved_max_slots = max_slots
    elif policy_max_slots is not None:
        resolved_max_slots = policy_max_slots
    else:
        resolved_max_slots = max(1, resolved_slots) if resolved_exclusive_node else 1

    declared_node_excl = (
        set(normalize_exclusive_tags(node_exclusive_tags))
        if node_exclusive_tags is not None
        else set(policy_excl_tags)
    )
    admission_reqs = set((admission or {}).get("requirements") or [])
    effective_tags = sorted(
        set(normalize_exclusive_tags(exclusive_tags)) | (admission_reqs & declared_node_excl)
    )

    with lease_lock(state_root=state_root, exclusive=True):
        store = read_lease_store(state_root=state_root)
        store["schema"] = LEASE_SCHEMA_V3
        records = _ensure_store_records_dict(store)
        reap_expired_leases(store, now=observed, node_id=node_id)
        active_on_node = node_leases_from_store(
            store, node_id=node_id, now=observed, active_only=True
        )

        has_preempt_args = any(
            value is not None
            for value in (preempt_lease_id, preempt_generation, preempt_nonce)
        )
        if has_preempt_args:
            if not active_on_node or not all(
                value is not None
                for value in (preempt_lease_id, preempt_generation, preempt_nonce)
            ):
                raise FleetError("lease compare-and-swap mismatch")
            target = next(
                (item for item in active_on_node if item["lease_id"] == preempt_lease_id),
                None,
            )
            if (
                target is None
                or target["generation"] != preempt_generation
                or not secrets.compare_digest(target["nonce"], str(preempt_nonce))
            ):
                raise FleetError("lease compare-and-swap mismatch")
            if (
                not target["preemptible"]
                or target["workload_class"] not in PREEMPTIBLE_WORKLOAD_CLASSES
                or target["phase"] != "interruptible"
                or priority <= target["priority"]
            ):
                raise FleetError("active lease is not safely preemptible")
            remaining_after_preempt = [
                item for item in active_on_node if item["lease_id"] != target["lease_id"]
            ]
            can_fit, _ = check_slot_admission(
                remaining_after_preempt,
                max_slots=resolved_max_slots,
                requested_slots=resolved_slots,
                exclusive_node=resolved_exclusive_node,
                exclusive_tags=effective_tags,
            )
            if not can_fit:
                raise FleetError("active lease is not safely preemptible")
            del records[str(target["lease_id"])]
            audit_lease(
                store,
                event="preempt",
                lease=target,
                now=observed,
                reason=f"higher-priority-{priority}",
            )
            active_on_node = remaining_after_preempt

        admitted_ok, reject_reason = check_slot_admission(
            active_on_node,
            max_slots=resolved_max_slots,
            requested_slots=resolved_slots,
            exclusive_node=resolved_exclusive_node,
            exclusive_tags=effective_tags,
        )
        if not admitted_ok:
            if reject_reason == "node_exclusively_locked":
                raise FleetError(
                    f"node already has an active lease: {node_id}",
                    error_code="active_lease",
                )
            if reject_reason and reject_reason.startswith("exclusive_tag_conflict:"):
                conflict_tags = reject_reason.split(":", 1)[1]
                raise FleetError(
                    f"node exclusive tag conflict on {node_id}: {conflict_tags}",
                    error_code="exclusive_tag_conflict",
                )
            used_now = sum(max(1, int(item.get("slots", 1))) for item in active_on_node)
            raise FleetError(
                f"node slot capacity exceeded on {node_id}: used={used_now}/{resolved_max_slots}, requested={resolved_slots}",
                error_code="slot_capacity_exceeded",
            )

        store["generation"] += 1
        lease = build_lease(
            node_id=node_id,
            generation=store["generation"],
            owner_task=owner_task,
            owner_thread=owner_thread,
            owner_run=owner_run,
            role=role,
            workload_class=workload_class,
            priority=priority,
            preemptible=preemptible,
            phase=phase,
            ttl_seconds=ttl_seconds,
            control_revision=control_revision,
            admission=admission,
            now=observed,
            dispatch_adapter_name=dispatch_adapter_name,
            worker_binding=worker_binding,
            slots=resolved_slots,
            exclusive_node=resolved_exclusive_node,
            exclusive_tags=effective_tags,
            owner_pid=owner_pid,
            owner_host=owner_host,
        )
        records[str(lease["lease_id"])] = lease
        store["leases"] = project_primary_leases(records)
        audit_lease(
            store,
            event="acquire",
            lease=lease,
            now=observed,
            reason="controller-admitted",
        )
        write_lease_store(store, state_root=state_root)
    return lease


def assert_lease_cas(
    current: dict[str, Any] | None,
    *,
    node_id: str,
    lease_id: str,
    generation: int,
    nonce: str,
    owner_task: str,
    now: dt.datetime,
) -> dict[str, Any]:
    if not current:
        raise FleetError(f"node has no active lease: {node_id}")
    if lease_is_expired(current, now=now):
        raise FleetError("lease expired; run lease reap")
    if current["owner_task"] != validate_owner_id(
        owner_task, "owner task", required=True
    ):
        raise FleetError("lease owner mismatch")
    if (
        current["lease_id"] != lease_id
        or current["generation"] != generation
        or not secrets.compare_digest(current["nonce"], nonce)
    ):
        raise FleetError("lease compare-and-swap mismatch")
    return current


def _resolve_target_lease_for_cas(
    store: dict[str, Any],
    *,
    node_id: str,
    lease_id: str,
    owner_task: str,
) -> dict[str, Any] | None:
    records = _ensure_store_records_dict(store)
    direct = records.get(str(lease_id))
    if isinstance(direct, dict) and direct.get("node_id") == node_id:
        return direct
    on_node = node_leases_from_store(store, node_id=node_id, active_only=False)
    if not on_node:
        return None
    same_owner = next((item for item in on_node if item.get("owner_task") == owner_task), None)
    return same_owner or on_node[0]


def renew_lease_record(
    *,
    node_id: str,
    lease_id: str,
    generation: int,
    nonce: str,
    owner_task: str,
    ttl_seconds: int,
    phase: str | None = None,
    state_root: Path | None = None,
    now: dt.datetime | None = None,
) -> dict[str, Any]:
    observed = now or utc_now()
    node_id = normalize_node_id(node_id)
    with lease_lock(state_root=state_root, exclusive=True):
        store = read_lease_store(state_root=state_root)
        store["schema"] = LEASE_SCHEMA_V3
        records = _ensure_store_records_dict(store)
        candidate = _resolve_target_lease_for_cas(
            store, node_id=node_id, lease_id=lease_id, owner_task=owner_task
        )
        current = assert_lease_cas(
            candidate,
            node_id=node_id,
            lease_id=lease_id,
            generation=generation,
            nonce=nonce,
            owner_task=owner_task,
            now=observed,
        )
        next_phase = phase or current["phase"]
        if (
            next_phase not in LEASE_PHASES
            or (
                current["phase"] == "non-interruptible"
                and next_phase != "non-interruptible"
            )
        ):
            raise FleetError("lease phase transition is invalid")
        store["generation"] += 1
        renewed = validate_lease(
            {
                **current,
                "generation": store["generation"],
                "nonce": secrets.token_hex(16),
                "phase": next_phase,
                "expires_at": (
                    observed.astimezone(dt.timezone.utc)
                    + dt.timedelta(seconds=validate_ttl(ttl_seconds))
                ).isoformat(),
            }
        )
        records[str(renewed["lease_id"])] = renewed
        store["leases"] = project_primary_leases(records)
        audit_lease(
            store,
            event="renew",
            lease=renewed,
            now=observed,
            reason="owner-renewed",
        )
        write_lease_store(store, state_root=state_root)
    return renewed


def release_lease_record(
    *,
    node_id: str,
    lease_id: str,
    generation: int,
    nonce: str,
    owner_task: str,
    state_root: Path | None = None,
    now: dt.datetime | None = None,
) -> dict[str, Any]:
    observed = now or utc_now()
    node_id = normalize_node_id(node_id)
    with lease_lock(state_root=state_root, exclusive=True):
        store = read_lease_store(state_root=state_root)
        store["schema"] = LEASE_SCHEMA_V3
        records = _ensure_store_records_dict(store)
        candidate = _resolve_target_lease_for_cas(
            store, node_id=node_id, lease_id=lease_id, owner_task=owner_task
        )
        current = assert_lease_cas(
            candidate,
            node_id=node_id,
            lease_id=lease_id,
            generation=generation,
            nonce=nonce,
            owner_task=owner_task,
            now=observed,
        )
        del records[str(current["lease_id"])]
        store["leases"] = project_primary_leases(records)
        store["generation"] += 1
        audit_lease(
            store,
            event="release",
            lease=current,
            now=observed,
            reason="owner-released",
        )
        write_lease_store(store, state_root=state_root)
    return current


NETWORK_TIER_SCORES = {
    "lan": 120,
    "wan": 40,
    "remote_unreliable": 0,
}


def effective_network_tier(
    entry: dict[str, Any],
    route: dict[str, Any] | None = None,
) -> str:
    """Resolve effective network locality tier: explicit route > node policy > route heuristic."""
    route_tier = (route or {}).get("network_tier")
    if route_tier in NETWORK_TIER_SCORES:
        return str(route_tier)
    policy_tier = ((entry.get("policy") or {}).get("scheduling") or {}).get("network_tier")
    if policy_tier in NETWORK_TIER_SCORES:
        return str(policy_tier)
    if route and (route.get("local") is True or route.get("lan_host") or route.get("lan_ssh")):
        return "lan"
    return "wan"


def score_node_candidate(
    entry: dict[str, Any],
    *,
    prefer: set[str] | None = None,
    selection_status: str = "online",
    route: dict[str, Any] | None = None,
    free_slots: int | None = None,
    max_slots: int | None = None,
) -> tuple[int, dict[str, int]]:
    """Compute transparent Fleet runner-pool score (larger = preferred)."""
    policy = entry.get("policy") or {}
    inventory = entry.get("inventory") or {}
    policy_sched = policy.get("scheduling") or {}
    inv_sched = inventory.get("scheduling") or {}
    workload = (inventory.get("capabilities") or {}).get("workload") or {}

    preferred_for = {
        str(item)
        for item in (policy_sched.get("preferred_for") or inv_sched.get("preferred_for") or [])
    }
    prefer_set = {str(item) for item in (prefer or ())}
    preferred_match = min(800, 400 * len(prefer_set & preferred_for))

    availability_tier = {
        "online": 300,
        "online_drifted": 240,
        "on_demand_stale": 180,
        "wakeable": 50,
    }.get(selection_status, 0)

    network_tier = effective_network_tier(entry, route)
    network_locality = NETWORK_TIER_SCORES[network_tier]

    idle_headroom = 0
    if inv_sched.get("busy") is False:
        idle_headroom += 60
    if inv_sched.get("interactive_busy") is False:
        idle_headroom += 60
    if "controller" not in (policy.get("labels") or []):
        idle_headroom += 40
    idle_seconds = inv_sched.get("idle_seconds")
    idle_threshold = int(
        inv_sched.get("idle_threshold_seconds")
        or policy_sched.get("idle_threshold_seconds")
        or 900
    )
    if isinstance(idle_seconds, int) and idle_seconds >= idle_threshold:
        idle_headroom += 20
    load_per_core = workload.get("load_1_per_core")
    if isinstance(load_per_core, (int, float)) and not isinstance(load_per_core, bool) and load_per_core < 0.5:
        idle_headroom += 20

    raw_priority = policy_sched.get("priority")
    node_priority_raw = 500 if raw_priority is None else int(raw_priority)
    node_priority = round(node_priority_raw / 10)

    mem_gb = int((inventory.get("hardware") or {}).get("memory_bytes") or 0) // (1024**3)
    max_vram_gb = max(
        (int(gpu.get("memory_bytes") or 0) // (1024**3) for gpu in gpu_profiles(entry)),
        default=0,
    )
    resource_headroom = min(30, mem_gb // 8) + min(20, max_vram_gb // 4)

    resolved_max = max(
        1,
        int(max_slots if max_slots is not None else resolve_node_max_slots(policy, inventory)),
    )
    resolved_free = (
        resolved_max
        if free_slots is None
        else max(0, min(resolved_max, int(free_slots)))
    )
    slot_headroom = round(80 * (resolved_free / resolved_max))

    total = (
        preferred_match
        + availability_tier
        + network_locality
        + idle_headroom
        + node_priority
        + resource_headroom
        + slot_headroom
    )
    breakdown = {
        "preferred_match": preferred_match,
        "availability_tier": availability_tier,
        "network_locality": network_locality,
        "idle_headroom": idle_headroom,
        "node_priority": node_priority,
        "resource_headroom": resource_headroom,
        "slot_headroom": slot_headroom,
    }
    return total, breakdown


def _coerce_node_leases_for_selection(
    node_id: str,
    *,
    leases: dict[str, Any] | None,
    node_leases: dict[str, list[dict[str, Any]]] | None,
) -> list[dict[str, Any]]:
    if node_leases is not None:
        return [item for item in (node_leases.get(node_id) or []) if isinstance(item, dict)]
    if leases and node_id in leases:
        raw = leases[node_id]
        if isinstance(raw, list):
            return [item for item in raw if isinstance(item, dict)]
        if isinstance(raw, dict):
            return [raw]
    return []


def select_nodes(
    catalog: dict[str, Any],
    *,
    required: set[str],
    min_memory_gb: int,
    max_age_hours: int,
    gpu_api: str = "any",
    min_gpu_memory_gb: int = 0,
    gpu_model: str | None = None,
    leases: dict[str, Any] | None = None,
    node_leases: dict[str, list[dict[str, Any]]] | None = None,
    requested_slots: int = 1,
    exclusive_node: bool = False,
    exclusive_tags: Any = None,
    prefer: set[str] | None = None,
    include_wakeable: bool = False,
    include_on_demand_stale: bool = False,
    include_drifted_always_on: bool = True,
    allow_busy: bool = False,
    routes: dict[str, dict[str, Any]] | None = None,
    now: dt.datetime | None = None,
) -> list[dict[str, Any]]:
    selected = []
    route_map = routes or {}
    minimum = min_memory_gb * 1024**3
    explicit_req_tags = set(normalize_exclusive_tags(exclusive_tags))
    for entry in catalog["nodes"]:
        policy = entry.get("policy") or {}
        receipt = entry.get("receipt") or {}
        inventory = entry.get("inventory")
        if not policy.get("approved") or not isinstance(inventory, dict):
            continue

        node_id = str(entry["node_id"])
        active_on_node = _coerce_node_leases_for_selection(
            node_id, leases=leases, node_leases=node_leases
        )
        max_slots = resolve_node_max_slots(policy, inventory)
        policy_excl_tags = set(resolve_node_exclusive_tags(policy))
        effective_req_tags = explicit_req_tags | (required & policy_excl_tags)
        admissible, _ = check_slot_admission(
            active_on_node,
            max_slots=max_slots,
            requested_slots=requested_slots,
            exclusive_node=exclusive_node,
            exclusive_tags=effective_req_tags,
        )
        if not admissible:
            continue

        availability_policy = str(policy.get("availability_policy") or "always_on")
        if (
            receipt.get("state") == "CURRENT"
            and inventory_is_fresh(inventory, max_age_hours, now=now)
        ):
            selection_status = "online"
        elif (
            availability_policy == "always_on"
            and include_drifted_always_on
            and inventory_is_fresh(inventory, max_age_hours, now=now)
        ):
            selection_status = "online_drifted"
        elif availability_policy == "on_demand":
            has_power = bool((route_map.get(node_id) or {}).get("power_control"))
            if include_on_demand_stale:
                selection_status = "on_demand_stale"
            elif include_wakeable and has_power:
                selection_status = "wakeable"
            else:
                continue
        else:
            continue

        inv_sched_gate = inventory.get("scheduling") or {}
        if not allow_busy and (
            inv_sched_gate.get("busy") is True
            or inv_sched_gate.get("power_ok") is False
            or inv_sched_gate.get("storage_ok") is False
            or inv_sched_gate.get("thermal_ok") is False
        ):
            continue

        if (
            int((inventory.get("hardware") or {}).get("memory_bytes") or 0) < minimum
            or not required.issubset(node_features(entry))
            or (
                (gpu_api != "any" or min_gpu_memory_gb or gpu_model)
                and not matching_gpus(
                    entry,
                    gpu_api=gpu_api,
                    min_gpu_memory_gb=min_gpu_memory_gb,
                    gpu_model=gpu_model,
                )
            )
        ):
            continue

        slot_summary = summarize_node_slots(active_on_node, max_slots=max_slots)
        node_route = route_map.get(node_id)
        network_tier = effective_network_tier(entry, node_route)
        score, score_breakdown = score_node_candidate(
            entry,
            prefer=prefer,
            selection_status=selection_status,
            route=node_route,
            free_slots=slot_summary["free_slots"],
            max_slots=slot_summary["max_slots"],
        )
        policy_sched = policy.get("scheduling") or {}
        inv_sched = inventory.get("scheduling") or {}
        preferred_for = sorted(
            {
                str(item)
                for item in (
                    policy_sched.get("preferred_for")
                    or inv_sched.get("preferred_for")
                    or []
                )
            }
        )
        raw_priority = policy_sched.get("priority")
        node_priority = 500 if raw_priority is None else int(raw_priority)
        lease_view = (
            {"state": "available"}
            if not active_on_node
            else {
                "state": "shared",
                "active_leases": slot_summary["active_leases"],
                "used_slots": slot_summary["used_slots"],
                "free_slots": slot_summary["free_slots"],
                "max_slots": slot_summary["max_slots"],
                "held_exclusive_tags": slot_summary["held_exclusive_tags"],
            }
        )
        selected.append(
            {
                "node_id": node_id,
                "display_name": policy.get("display_name"),
                "features": sorted(node_features(entry)),
                "memory_bytes": inventory["hardware"].get("memory_bytes"),
                "gpus": gpu_profiles(entry),
                "inventory_observed_at": inventory["observed_at"],
                "scheduling": inventory.get("scheduling"),
                "lease": lease_view,
                "slots": {
                    **slot_summary,
                    "policy_exclusive_tags": sorted(policy_excl_tags),
                },
                "score": score,
                "score_breakdown": score_breakdown,
                "availability_policy": availability_policy,
                "preferred_for": preferred_for,
                "node_priority": node_priority,
                "network_tier": network_tier,
                "site": policy_sched.get("site"),
                "selection_status": selection_status,
            }
        )
    return sorted(selected, key=lambda item: (-item["score"], item["node_id"]))
