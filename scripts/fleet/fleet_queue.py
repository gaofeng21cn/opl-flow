"""Deterministic priority queueing, multi-slot bin-packing planner, and atomic batch admission."""

from __future__ import annotations

import datetime as dt
import json
from pathlib import Path
from typing import Any

from . import fleet_common
from .fleet_attempts import plan_preemption
from .fleet_common import (
    COMMIT_PATTERN,
    FleetError,
    LEASE_SCHEMA_V3,
    MAX_NODE_SLOTS,
    dispatch_adapter,
    normalize_node_id,
    parse_utc,
    utc_now,
)
from .fleet_control import control_commit, node_registry, remote_asset_catalog
from .fleet_dispatch import dispatch_candidates, read_execution_requirements
from .fleet_lease import (
    active_lease_map,
    active_node_leases,
    audit_lease,
    build_lease,
    check_slot_admission,
    lease_lock,
    node_leases_from_store,
    normalize_exclusive_tags,
    project_primary_leases,
    public_lease,
    read_lease_store,
    reap_expired_leases,
    resolve_node_exclusive_tags,
    resolve_node_max_slots,
    summarize_node_slots,
    validate_admission,
    validate_owner_id,
    validate_role,
    write_lease_store,
)
from .fleet_runner import controller_guard


QUEUE_PLAN_SCHEMA = "opl_fleet_queue_plan.v1"
QUEUE_ADMIT_SCHEMA = "opl_fleet_queue_admit.v1"
_ACTIVE_LEASE_MAP_CODE = active_lease_map.__code__


def _effective_queue_state_root(state_root: Path | None = None) -> Path:
    if state_root is not None:
        return state_root
    if fleet_common.STATE_ROOT != fleet_common.DEFAULT_STATE_ROOT:
        return fleet_common.STATE_ROOT
    return fleet_common.effective_state_root()


def _resolve_priority(item: dict[str, Any]) -> int:
    reqs = item.get("requirements")
    if isinstance(reqs, dict) and isinstance(reqs.get("priority"), int) and not isinstance(reqs["priority"], bool):
        return int(reqs["priority"])
    if isinstance(item.get("dispatch_priority"), int) and not isinstance(item["dispatch_priority"], bool):
        return int(item["dispatch_priority"])
    raw = item.get("priority")
    if isinstance(raw, str) and raw.strip().upper() in {"P0", "P1", "P2", "P3", "P4"}:
        rank = int(raw.strip()[1])
        return (4 - rank) * 200 + 100
    if isinstance(raw, int) and not isinstance(raw, bool):
        if item.get("is_bead_priority") or "issue_type" in item:
            return (4 - max(0, min(4, raw))) * 200 + 100
        return raw
    return 300


def score_queue_item(
    item: dict[str, Any],
    *,
    now: dt.datetime | None = None,
) -> tuple[int, int, int, float, int, str, str]:
    """Deterministic priority sort key (smaller tuple = admitted earlier)."""
    now_dt = now or utc_now()
    human_rank = 0 if item.get("has_human_comment") else 1
    priority = _resolve_priority(item)

    due_raw = item.get("due_at")
    due_rank = 1
    due_ts = float("inf")
    if isinstance(due_raw, str) and due_raw.strip():
        due_dt = parse_utc(due_raw)
        due_rank = 0 if due_dt <= now_dt else 1
        due_ts = due_dt.timestamp()

    unlocks = int(item.get("unlocks_count", 0))
    created_at = str(item.get("created_at") or "9999-12-31T23:59:59Z")
    objective_id = str(item.get("objective_id") or "")
    return (human_rank, -priority, due_rank, due_ts, -unlocks, created_at, objective_id)


def _collect_policy_budgets(
    catalog: dict[str, Any] | None = None,
) -> dict[str, tuple[int, set[str]]]:
    budgets: dict[str, tuple[int, set[str]]] = {}
    if isinstance(catalog, dict):
        for entry in catalog.get("nodes") or []:
            if not isinstance(entry, dict) or not entry.get("node_id"):
                continue
            nid = str(entry["node_id"])
            policy = entry.get("policy") if isinstance(entry.get("policy"), dict) else None
            inv = entry.get("inventory") if isinstance(entry.get("inventory"), dict) else None
            budgets[nid] = (
                resolve_node_max_slots(policy, inv, default=1),
                set(resolve_node_exclusive_tags(policy)),
            )
    nodes_file = fleet_common.CONTROL_ROOT / "nodes.json"
    if nodes_file.is_file():
        try:
            reg_nodes = node_registry().get("nodes") or {}
            for nid, policy in reg_nodes.items():
                if not isinstance(policy, dict) or str(nid) in budgets:
                    continue
                sched = policy.get("scheduling") if isinstance(policy.get("scheduling"), dict) else {}
                if "max_slots" in sched or "exclusive_tags" in sched:
                    budgets[str(nid)] = (
                        resolve_node_max_slots(policy, None, default=1),
                        set(resolve_node_exclusive_tags(policy)),
                    )
        except (FleetError, OSError, ValueError, KeyError):
            pass
    return budgets


def _parse_item_requirements(item: dict[str, Any]) -> tuple[dict[str, Any], int, bool | None, list[str]]:
    reqs_raw = item.get("requirements")
    if isinstance(reqs_raw, dict):
        cleaned_reqs = {k: v for k, v in reqs_raw.items() if v is not None}
        reqs = read_execution_requirements(json.dumps(cleaned_reqs))
    else:
        reqs = read_execution_requirements(None)

    raw_slots = item.get("slots") if item.get("slots") is not None else reqs.get("slots", 1)
    if isinstance(raw_slots, bool) or not isinstance(raw_slots, int) or not 1 <= raw_slots <= MAX_NODE_SLOTS:
        raise FleetError(f"queue item slots must be between 1 and {MAX_NODE_SLOTS}")

    if "exclusive_node" in item and item["exclusive_node"] is not None:
        if not isinstance(item["exclusive_node"], bool):
            raise FleetError("queue item exclusive_node must be a boolean")
        explicit_excl_node: bool | None = item["exclusive_node"]
    else:
        explicit_excl_node = reqs.get("exclusive_node")

    raw_tags = item.get("exclusive_tags") if item.get("exclusive_tags") is not None else reqs.get("exclusive_tags")
    explicit_tags = normalize_exclusive_tags(raw_tags)
    return reqs, int(raw_slots), explicit_excl_node, explicit_tags


def _coerce_initial_node_leases(
    *,
    active_leases: dict[str, Any] | None,
    active_node_leases_map: dict[str, list[dict[str, Any]]] | None,
    state_root: Path,
    now_dt: dt.datetime,
) -> dict[str, list[dict[str, Any]]]:
    sim: dict[str, list[dict[str, Any]]] = {}
    if active_node_leases_map is not None:
        for nid, entries in active_node_leases_map.items():
            clean = [dict(entry) for entry in (entries or []) if isinstance(entry, dict)]
            if clean:
                sim[str(nid)] = clean
        return sim
    if active_leases is not None:
        for nid, raw in active_leases.items():
            if isinstance(raw, list):
                clean = [dict(entry) for entry in raw if isinstance(entry, dict)]
                if clean:
                    sim[str(nid)] = clean
            elif isinstance(raw, dict):
                sim[str(nid)] = [dict(raw)]
        return sim
    if getattr(active_lease_map, "__code__", None) is _ACTIVE_LEASE_MAP_CODE:
        live = active_node_leases(state_root=state_root, now=now_dt)
        return {str(nid): [dict(entry) for entry in entries] for nid, entries in live.items() if entries}
    legacy_map = active_lease_map(state_root=state_root, now=now_dt)
    for nid, raw in legacy_map.items():
        if isinstance(raw, list):
            clean = [dict(entry) for entry in raw if isinstance(entry, dict)]
            if clean:
                sim[str(nid)] = clean
        elif isinstance(raw, dict):
            sim[str(nid)] = [dict(raw)]
    return sim


def _resolve_candidate_budget(
    cand: dict[str, Any],
    *,
    node_id: str,
    policy_budgets: dict[str, tuple[int, set[str]]],
) -> tuple[int, set[str]]:
    slot_meta = cand.get("slots")
    if isinstance(slot_meta, dict) and isinstance(slot_meta.get("max_slots"), int) and not isinstance(slot_meta.get("max_slots"), bool):
        max_slots = max(1, min(MAX_NODE_SLOTS, int(slot_meta["max_slots"])))
        excl_tags = set(normalize_exclusive_tags(slot_meta.get("policy_exclusive_tags") or []))
        if node_id in policy_budgets and not excl_tags:
            excl_tags = set(policy_budgets[node_id][1])
        return max_slots, excl_tags
    if isinstance(cand.get("max_slots"), int) and not isinstance(cand.get("max_slots"), bool):
        max_slots = max(1, min(MAX_NODE_SLOTS, int(cand["max_slots"])))
        excl_tags = set(normalize_exclusive_tags(cand.get("exclusive_tags") or []))
        if node_id in policy_budgets and not excl_tags:
            excl_tags = set(policy_budgets[node_id][1])
        return max_slots, excl_tags
    if node_id in policy_budgets:
        return policy_budgets[node_id]
    policy = cand.get("policy") if isinstance(cand.get("policy"), dict) else None
    inv_stub = {"scheduling": cand["scheduling"]} if isinstance(cand.get("scheduling"), dict) else None
    return (
        resolve_node_max_slots(policy, inv_stub, default=1),
        set(resolve_node_exclusive_tags(policy)),
    )


def _candidate_effective_leases(
    cand: dict[str, Any],
    *,
    node_id: str,
    max_slots: int,
    sim_leases: dict[str, list[dict[str, Any]]],
) -> list[dict[str, Any]]:
    current = list(sim_leases.get(node_id) or [])
    cand_lease = cand.get("lease")
    if (
        not current
        and isinstance(cand_lease, dict)
        and cand_lease.get("state") not in {"available", "shared"}
    ):
        return [
            {
                "node_id": node_id,
                "slots": max(1, int(cand_lease.get("slots") or max_slots)),
                "exclusive_node": bool(cand_lease.get("exclusive_node", True)),
                "exclusive_tags": list(cand_lease.get("exclusive_tags") or []),
                **cand_lease,
            }
        ]
    return current


def plan_queue(
    items: list[dict[str, Any]],
    *,
    active_leases: dict[str, Any] | None = None,
    active_node_leases_map: dict[str, list[dict[str, Any]]] | None = None,
    candidates_by_item: dict[str, list[dict[str, Any]]] | None = None,
    catalog: dict[str, Any] | None = None,
    policy_budget_by_node: dict[str, tuple[int, set[str]]] | None = None,
    max_concurrent: int | None = None,
    max_local_concurrent: int | None = None,
    state_root: Path | None = None,
    now: dt.datetime | None = None,
) -> dict[str, Any]:
    """Plan multi-slot bin-packing admission, mutex-tag serialization, preemption, and backpressure."""
    resolved_root = _effective_queue_state_root(state_root)
    now_dt = now or utc_now()
    if max_concurrent is not None and max_concurrent < 0:
        raise FleetError("max_concurrent must be >= 0")
    if max_local_concurrent is not None and max_local_concurrent < 0:
        raise FleetError("max_local_concurrent must be >= 0")

    sim_leases = _coerce_initial_node_leases(
        active_leases=active_leases,
        active_node_leases_map=active_node_leases_map,
        state_root=resolved_root,
        now_dt=now_dt,
    )
    policy_budgets = (
        dict(policy_budget_by_node)
        if policy_budget_by_node is not None
        else _collect_policy_budgets(catalog)
    )
    ranked = sorted(items, key=lambda entry: score_queue_item(entry, now=now_dt))

    admit_now: list[dict[str, Any]] = []
    preempt_candidates: list[dict[str, Any]] = []
    queued_backpressure: list[dict[str, Any]] = []
    admitted_count = 0
    local_admitted = 0

    for rank, item in enumerate(ranked, start=1):
        objective_id = str(item.get("objective_id") or "")
        if not objective_id:
            raise FleetError("queue item is missing objective_id")
        reqs, requested_slots, explicit_excl_node, explicit_item_tags = _parse_item_requirements(item)
        adapter = str(item.get("adapter") or reqs["adapter"])
        priority = _resolve_priority(item)

        if max_concurrent is not None and admitted_count >= max_concurrent:
            queued_backpressure.append(
                {
                    "rank": rank,
                    "objective_id": objective_id,
                    "adapter": adapter,
                    "priority": priority,
                    "wait_reason": "max_concurrent_reached",
                }
            )
            continue

        if adapter in fleet_common.LOCAL_DISPATCH_ADAPTERS:
            if max_local_concurrent is not None and local_admitted >= max_local_concurrent:
                queued_backpressure.append(
                    {
                        "rank": rank,
                        "objective_id": objective_id,
                        "adapter": adapter,
                        "priority": priority,
                        "wait_reason": "local_concurrency_limit",
                    }
                )
                continue
            admit_now.append(
                {
                    "rank": rank,
                    "objective_id": objective_id,
                    "adapter": adapter,
                    "node_id": "local",
                    "priority": priority,
                    "slots": 1,
                    "exclusive_node": False,
                    "exclusive_tags": [],
                }
            )
            admitted_count += 1
            local_admitted += 1
            continue

        # Remote / Fleet-leased adapter
        if candidates_by_item is not None and objective_id in candidates_by_item:
            candidates = list(candidates_by_item[objective_id])
        else:
            request = {
                "adapter": adapter,
                "requires_fleet": True,
                "requires": reqs["requires"],
                "prefer": reqs.get("prefer", []),
                "min_memory_gb": reqs["min_memory_gb"],
                "gpu_api": reqs["gpu_api"],
                "min_gpu_memory_gb": reqs["min_gpu_memory_gb"],
                "gpu_model": reqs["gpu_model"],
                "workload_class": reqs["workload_class"],
                "priority": priority,
                "preemptible": reqs["preemptible"],
                "phase": reqs["phase"],
                "ttl_seconds": reqs["ttl_seconds"],
                "slots": 1,
                "exclusive_node": False,
                "exclusive_tags": [],
                "node_id": item.get("node_id"),
                "role": item.get("role"),
            }
            candidates = dispatch_candidates(request, catalog=catalog, node_leases={}, now=now_dt)

        admissible_choices: list[tuple[tuple[int, int, str], str, int, bool, list[str], dict[str, Any]]] = []
        reject_reasons: list[str] = []

        for idx, cand in enumerate(candidates):
            cid = str(cand.get("node_id") or "")
            if not cid:
                continue
            if item.get("node_id") and normalize_node_id(str(item["node_id"])) != cid:
                continue
            cand_max_slots, cand_policy_tags = _resolve_candidate_budget(
                cand,
                node_id=cid,
                policy_budgets=policy_budgets,
            )
            node_current = _candidate_effective_leases(
                cand,
                node_id=cid,
                max_slots=cand_max_slots,
                sim_leases=sim_leases,
            )
            item_excl_node = (
                (cand_max_slots <= 1)
                if explicit_excl_node is None
                else bool(explicit_excl_node)
            )
            effective_tags = sorted(
                set(explicit_item_tags) | (set(reqs["requires"]) & cand_policy_tags)
            )
            can_admit, reason = check_slot_admission(
                node_current,
                max_slots=cand_max_slots,
                requested_slots=requested_slots,
                exclusive_node=item_excl_node,
                exclusive_tags=effective_tags,
            )
            if not can_admit:
                if reason:
                    reject_reasons.append(reason)
                continue

            if isinstance(cand.get("score"), int) and not isinstance(cand.get("score"), bool):
                breakdown = cand.get("score_breakdown") if isinstance(cand.get("score_breakdown"), dict) else {}
                prior_slot_bonus = int(breakdown.get("slot_headroom", 80))
                free_now = summarize_node_slots(node_current, max_slots=cand_max_slots)["free_slots"]
                live_slot_bonus = round(80 * (free_now / max(1, cand_max_slots)))
                dynamic_score = int(cand["score"]) - prior_slot_bonus + live_slot_bonus
                sort_key = (0, -dynamic_score, cid)
            else:
                sort_key = (1, idx, cid)

            admissible_choices.append(
                (sort_key, cid, cand_max_slots, item_excl_node, effective_tags, cand)
            )

        if admissible_choices:
            admissible_choices.sort(key=lambda entry: entry[0])
            _, chosen_node, chosen_max_slots, chosen_excl_node, chosen_tags, _ = admissible_choices[0]
            sim_leases.setdefault(chosen_node, []).append(
                {
                    "node_id": chosen_node,
                    "owner_task": objective_id,
                    "priority": priority,
                    "slots": requested_slots,
                    "exclusive_node": chosen_excl_node,
                    "exclusive_tags": chosen_tags,
                }
            )
            admit_now.append(
                {
                    "rank": rank,
                    "objective_id": objective_id,
                    "adapter": adapter,
                    "node_id": chosen_node,
                    "priority": priority,
                    "slots": requested_slots,
                    "exclusive_node": chosen_excl_node,
                    "exclusive_tags": chosen_tags,
                }
            )
            admitted_count += 1
            continue

        if not candidates:
            queued_backpressure.append(
                {
                    "rank": rank,
                    "objective_id": objective_id,
                    "adapter": adapter,
                    "priority": priority,
                    "wait_reason": "no_eligible_node",
                }
            )
            continue

        # Evaluate preemption on busy candidate nodes
        preemptible_match = None
        for cand in candidates:
            cid = str(cand.get("node_id") or "")
            if not cid:
                continue
            plan = plan_preemption(cid, incoming_priority=priority, state_root=resolved_root, now=now)
            if plan["preemption_possible"]:
                preemptible_match = plan
                preempt_candidates.append(
                    {
                        "incoming_objective_id": objective_id,
                        "incoming_priority": priority,
                        **plan,
                    }
                )
                break

        if preemptible_match is not None:
            wait_reason = "preemption_available"
        else:
            tag_conflicts = [r for r in reject_reasons if r.startswith("exclusive_tag_conflict:")]
            if tag_conflicts:
                merged_tags = sorted(
                    {
                        tag
                        for reason in tag_conflicts
                        for tag in reason.split(":", 1)[1].split(",")
                        if tag
                    }
                )
                wait_reason = f"exclusive_tag_conflict:{','.join(merged_tags)}"
            elif "slot_capacity_full" in reject_reasons and "node_exclusively_locked" not in reject_reasons:
                wait_reason = "slot_capacity_full"
            else:
                wait_reason = "all_eligible_nodes_busy"

        queued_backpressure.append(
            {
                "rank": rank,
                "objective_id": objective_id,
                "adapter": adapter,
                "priority": priority,
                "wait_reason": wait_reason,
            }
        )

    return {
        "schema": QUEUE_PLAN_SCHEMA,
        "admit_now": admit_now,
        "preempt_candidates": preempt_candidates,
        "queued_backpressure": queued_backpressure,
        "summary": {
            "total": len(ranked),
            "admitted": len(admit_now),
            "preempt_candidates": len(preempt_candidates),
            "queued_backpressure": len(queued_backpressure),
        },
    }


def _synthesize_batch_admission(
    *,
    item: dict[str, Any],
    reqs: dict[str, Any],
    candidate: dict[str, Any] | None,
    now_dt: dt.datetime,
) -> dict[str, Any]:
    explicit = item.get("admission")
    if isinstance(explicit, dict):
        return validate_admission(dict(explicit))
    observed_raw = (candidate or {}).get("inventory_observed_at")
    if isinstance(observed_raw, str) and observed_raw.strip():
        inv_age = max(0, int((now_dt - parse_utc(observed_raw)).total_seconds()))
    else:
        inv_age = 0
    sched = (candidate or {}).get("scheduling")
    sched_dict = sched if isinstance(sched, dict) else {}
    return validate_admission(
        {
            "checked_at": now_dt.astimezone(dt.timezone.utc).isoformat(),
            "inventory_age_seconds": inv_age,
            "requirements": sorted(set(reqs["requires"])),
            "min_memory_gb": int(reqs["min_memory_gb"]),
            "gpu_api": str(reqs["gpu_api"]),
            "min_gpu_memory_gb": int(reqs["min_gpu_memory_gb"]),
            "gpu_model": reqs["gpu_model"],
            "power_ok": sched_dict.get("power_ok", True) is not False,
            "storage_ok": sched_dict.get("storage_ok", True) is not False,
            "thermal_ok": sched_dict.get("thermal_ok", True) is not False,
            "interactive_busy": sched_dict.get("interactive_busy") is True,
            "busy": sched_dict.get("busy") is True,
            "work_volume_ready": True,
        }
    )


def admit_queue(
    items: list[dict[str, Any]],
    *,
    candidates_by_item: dict[str, list[dict[str, Any]]] | None = None,
    catalog: dict[str, Any] | None = None,
    control_revision: str | None = None,
    max_concurrent: int | None = None,
    max_local_concurrent: int | None = None,
    state_root: Path | None = None,
    now: dt.datetime | None = None,
    enforce_controller: bool = False,
) -> dict[str, Any]:
    """Atomically bin-pack and mint multi-slot v3 leases under a single exclusive lock + SQLite transaction."""
    if enforce_controller:
        controller_guard()
    resolved_root = _effective_queue_state_root(state_root)
    now_dt = now or utc_now()
    if max_concurrent is not None and max_concurrent < 0:
        raise FleetError("max_concurrent must be >= 0")
    if max_local_concurrent is not None and max_local_concurrent < 0:
        raise FleetError("max_local_concurrent must be >= 0")

    if control_revision is not None:
        if not COMMIT_PATTERN.fullmatch(control_revision):
            raise FleetError("control_revision must be a 40-character git commit SHA")
        revision = control_revision
    else:
        revision = control_commit()

    # Pre-validate items and resolve catalog/candidates OUTSIDE lease_lock (SE-R1: zero subprocess/network I/O in lock).
    ranked = sorted(items, key=lambda entry: score_queue_item(entry, now=now_dt))
    parsed_by_rank: dict[int, tuple[dict[str, Any], dict[str, Any]]] = {}
    needs_catalog = False
    for rank, item in enumerate(ranked, start=1):
        objective_id = str(item.get("objective_id") or "")
        if not objective_id:
            raise FleetError("queue item is missing objective_id")
        validate_owner_id(objective_id, "owner task", required=True)
        validate_owner_id(item.get("owner_thread"), "owner thread")
        validate_owner_id(item.get("owner_run"), "owner run")
        validate_role(item.get("role"))
        reqs, _, _, _ = _parse_item_requirements(item)
        adapter = str(item.get("adapter") or reqs["adapter"])
        dispatch_adapter(adapter)
        parsed_by_rank[rank] = (item, reqs)
        if adapter not in fleet_common.LOCAL_DISPATCH_ADAPTERS and (
            candidates_by_item is None or objective_id not in candidates_by_item
        ):
            needs_catalog = True

    resolved_catalog = catalog
    if resolved_catalog is None and needs_catalog:
        resolved_catalog = remote_asset_catalog()
    policy_budgets = _collect_policy_budgets(resolved_catalog)

    effective_candidates: dict[str, list[dict[str, Any]]] = (
        {k: list(v) for k, v in candidates_by_item.items()}
        if candidates_by_item is not None
        else {}
    )
    if needs_catalog:
        for _, (item, reqs) in parsed_by_rank.items():
            objective_id = str(item["objective_id"])
            adapter = str(item.get("adapter") or reqs["adapter"])
            if adapter in fleet_common.LOCAL_DISPATCH_ADAPTERS or objective_id in effective_candidates:
                continue
            request = {
                "adapter": adapter,
                "requires_fleet": True,
                "requires": reqs["requires"],
                "prefer": reqs.get("prefer", []),
                "min_memory_gb": reqs["min_memory_gb"],
                "gpu_api": reqs["gpu_api"],
                "min_gpu_memory_gb": reqs["min_gpu_memory_gb"],
                "gpu_model": reqs["gpu_model"],
                "workload_class": reqs["workload_class"],
                "priority": _resolve_priority(item),
                "preemptible": reqs["preemptible"],
                "phase": reqs["phase"],
                "ttl_seconds": reqs["ttl_seconds"],
                "slots": 1,
                "exclusive_node": False,
                "exclusive_tags": [],
                "node_id": item.get("node_id"),
                "role": item.get("role"),
            }
            effective_candidates[objective_id] = dispatch_candidates(
                request,
                catalog=resolved_catalog,
                node_leases={},
                now=now_dt,
            )

    admitted_results: list[dict[str, Any]] = []
    minted_remote_count = 0

    with lease_lock(state_root=resolved_root, exclusive=True):
        store = read_lease_store(state_root=resolved_root)
        store["schema"] = LEASE_SCHEMA_V3
        records = store.setdefault("lease_records", {})
        reaped = reap_expired_leases(store, now=now_dt)

        live_node_leases: dict[str, list[dict[str, Any]]] = {}
        for active_lease in node_leases_from_store(store, now=now_dt, active_only=True):
            live_node_leases.setdefault(str(active_lease["node_id"]), []).append(active_lease)

        plan = plan_queue(
            ranked,
            active_node_leases_map=live_node_leases,
            candidates_by_item=effective_candidates,
            catalog=resolved_catalog,
            policy_budget_by_node=policy_budgets,
            max_concurrent=max_concurrent,
            max_local_concurrent=max_local_concurrent,
            state_root=resolved_root,
            now=now_dt,
        )

        for adm in plan["admit_now"]:
            rank = int(adm["rank"])
            item, reqs = parsed_by_rank[rank]
            if adm["node_id"] == "local":
                admitted_results.append(
                    {
                        **adm,
                        "status": "local",
                        "dispatch_id": None,
                        "lease": None,
                        "lease_handle": None,
                    }
                )
                continue

            cid = normalize_node_id(str(adm["node_id"]))
            cand_list = effective_candidates.get(str(adm["objective_id"])) or []
            matched_cand = next(
                (c for c in cand_list if str(c.get("node_id") or "") == cid),
                None,
            )
            max_slots, _ = _resolve_candidate_budget(
                matched_cand or {},
                node_id=cid,
                policy_budgets=policy_budgets,
            )
            live_on_node = node_leases_from_store(
                store, node_id=cid, now=now_dt, active_only=True
            )
            ok, reject_reason = check_slot_admission(
                live_on_node,
                max_slots=max_slots,
                requested_slots=int(adm["slots"]),
                exclusive_node=bool(adm["exclusive_node"]),
                exclusive_tags=adm["exclusive_tags"],
            )
            if not ok:
                raise FleetError(
                    f"atomic queue batch admission invariant violated on {cid}: {reject_reason}"
                )

            admission_receipt = _synthesize_batch_admission(
                item=item,
                reqs=reqs,
                candidate=matched_cand,
                now_dt=now_dt,
            )
            workload_cls = str(reqs["workload_class"])
            default_owner_ref = (
                str(adm["objective_id"])
                if workload_cls in fleet_common.PROTECTED_WORKLOAD_CLASSES
                else None
            )
            store["generation"] += 1
            lease = build_lease(
                node_id=cid,
                generation=store["generation"],
                owner_task=str(adm["objective_id"]),
                owner_thread=item.get("owner_thread") or default_owner_ref,
                owner_run=item.get("owner_run") or default_owner_ref,
                role=item.get("role"),
                workload_class=workload_cls,
                priority=int(adm["priority"]),
                preemptible=bool(reqs["preemptible"]),
                phase=str(reqs["phase"]),
                ttl_seconds=int(reqs["ttl_seconds"]),
                control_revision=revision,
                admission=admission_receipt,
                now=now_dt,
                dispatch_adapter_name=str(adm["adapter"]),
                worker_binding=item.get("worker_binding"),
                slots=int(adm["slots"]),
                exclusive_node=bool(adm["exclusive_node"]),
                exclusive_tags=adm["exclusive_tags"],
            )
            records[str(lease["lease_id"])] = lease
            audit_lease(
                store,
                event="acquire",
                lease=lease,
                now=now_dt,
                reason="queue-batch-admitted",
            )
            minted_remote_count += 1
            admitted_results.append(
                {
                    **adm,
                    "status": "leased",
                    "dispatch_id": lease["lease_id"],
                    "lease": public_lease(lease, now=now_dt),
                    "lease_handle": {
                        "lease_id": lease["lease_id"],
                        "node_id": lease["node_id"],
                        "generation": lease["generation"],
                        "nonce": lease["nonce"],
                        "owner_task": lease["owner_task"],
                        "slots": lease["slots"],
                        "exclusive_node": lease["exclusive_node"],
                        "exclusive_tags": lease["exclusive_tags"],
                        "expires_at": lease["expires_at"],
                    },
                }
            )

        store["leases"] = project_primary_leases(records)
        if minted_remote_count > 0 or reaped:
            if minted_remote_count == 0 and reaped:
                store["generation"] += 1
            write_lease_store(store, state_root=resolved_root)

    return {
        "schema": QUEUE_ADMIT_SCHEMA,
        "observed_at": now_dt.astimezone(dt.timezone.utc).isoformat(),
        "generation": store["generation"],
        "reaped_expired": len(reaped),
        "admitted": admitted_results,
        "preempt_candidates": plan["preempt_candidates"],
        "queued_backpressure": plan["queued_backpressure"],
        "summary": {
            "total": plan["summary"]["total"],
            "admitted": len(admitted_results),
            "leased_remote": minted_remote_count,
            "admitted_local": len(admitted_results) - minted_remote_count,
            "preempt_candidates": len(plan["preempt_candidates"]),
            "queued_backpressure": len(plan["queued_backpressure"]),
        },
    }
