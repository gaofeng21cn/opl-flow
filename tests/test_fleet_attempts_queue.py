from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
import contextlib
import datetime as dt
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest import mock

from tests.test_opl_fleet import TEST_CONTROL_COMMIT, admission, fictional_registry
from fleet import fleet_attempts as attempts
from fleet import fleet_cli as cli
from fleet import fleet_common as common
from fleet import fleet_control as control_mod
from fleet import fleet_lease as lease_mod
from fleet import fleet_queue as queue
from scripts import opl_execution as execution


def _valid_node_policy(
    *,
    display_name: str,
    labels: list[str],
    max_slots: int | None = None,
    exclusive_tags: list[str] | None = None,
    priority: int = 700,
) -> dict:
    sched: dict = {
        "requires_ac": False,
        "min_free_gb": 20,
        "occupancy_required": False,
        "idle_threshold_seconds": 900,
        "preferred_for": ["macos-build"],
        "work_volume_required": False,
        "priority": priority,
        "network_tier": "lan",
        "site": "sg",
    }
    if max_slots is not None:
        sched["max_slots"] = max_slots
    if exclusive_tags is not None:
        sched["exclusive_tags"] = exclusive_tags
    return {
        "approved": True,
        "display_name": display_name,
        "availability_policy": "always_on",
        "labels": labels,
        "notes": [],
        "scheduling": sched,
    }


def _valid_registry_doc(nodes: dict) -> dict:
    base = deepcopy(fictional_registry())
    base["flagship_node_id"] = None
    base["runner_roles"] = {}
    base["runner_role_workloads"] = {}
    base["runner_bindings"] = {}
    base["desired_unregistered"] = []
    base["nodes"] = nodes
    return base


class FleetAttemptsAndQueueTests(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.state_root = self.root / "state"
        self.instance = self.root / "instance"
        (self.instance / "fleet").mkdir(parents=True)
        (self.instance / "fleet/fleet.json").write_text(
            json.dumps(
                {
                    "schema": "codex_fleet_control.v1",
                    "repository": "example/instance",
                    "repository_owner": "example",
                    "runner": {"mode": "native"},
                    "schedule": {"service_id": "dev.opl.fleet"},
                    "inventory": {"max_age_hours": 36},
                }
            ),
            encoding="utf-8",
        )
        (self.instance / "fleet/nodes.json").write_text(
            json.dumps(_valid_registry_doc({})),
            encoding="utf-8",
        )

        for mod, attrs in (
            (
                common,
                {
                    "STATE_ROOT": self.state_root,
                    "INSTANCE_POINTER_PATH": self.root / "instance.json",
                    "CONFIG_PATH": self.root / "node.json",
                    "CONTROL_ROOT": self.instance / "fleet",
                },
            ),
            (lease_mod, {"STATE_ROOT": self.state_root}),
        ):
            for attr, val in attrs.items():
                p = mock.patch.object(mod, attr, val)
                p.start()
                self.addCleanup(p.stop)

    def _sample_multi_slot_catalog(self, now: dt.datetime) -> dict:
        obs = now.astimezone(dt.timezone.utc).isoformat()
        return {
            "schema": "codex_fleet_assets.v1",
            "nodes": [
                {
                    "node_id": "mini-m5pro",
                    "policy": _valid_node_policy(
                        display_name="Mac mini M5 Pro",
                        labels=["controller", "macos", "tart"],
                        max_slots=4,
                        exclusive_tags=["mac-signing", "tart"],
                    ),
                    "receipt": {"state": "CURRENT", "control_commit": TEST_CONTROL_COMMIT},
                    "inventory": {
                        "observed_at": obs,
                        "execution": {"kind": "macos", "architecture": "arm64"},
                        "host": {"system": "Darwin"},
                        "hardware": {"memory_bytes": 64 * 1024**3, "gpus": []},
                        "baseline": {"codex": {"ready": True}, "tailscale": {"online": True}},
                        "software": {"git": {"present": True}, "python": {"present": True}},
                        "capabilities": {
                            "virtualization": {"tart": {"present": True}},
                            "workload": {"load_1_per_core": 0.2},
                        },
                        "scheduling": {
                            "eligible": True,
                            "power_ok": True,
                            "storage_ok": True,
                            "thermal_ok": True,
                            "busy": False,
                            "interactive_busy": False,
                            "idle_seconds": 1800,
                        },
                    },
                },
                {
                    "node_id": "mbp-m4max",
                    "policy": _valid_node_policy(
                        display_name="MacBook Pro M4 Max",
                        labels=["macos", "gpu-exclusive"],
                        max_slots=6,
                        exclusive_tags=["gpu-exclusive"],
                    ),
                    "receipt": {"state": "CURRENT", "control_commit": TEST_CONTROL_COMMIT},
                    "inventory": {
                        "observed_at": obs,
                        "execution": {"kind": "macos", "architecture": "arm64"},
                        "host": {"system": "Darwin"},
                        "hardware": {"memory_bytes": 128 * 1024**3, "gpus": []},
                        "baseline": {"codex": {"ready": True}, "tailscale": {"online": True}},
                        "software": {"git": {"present": True}, "python": {"present": True}},
                        "capabilities": {
                            "virtualization": {},
                            "workload": {"load_1_per_core": 0.15},
                        },
                        "scheduling": {
                            "eligible": True,
                            "power_ok": True,
                            "storage_ok": True,
                            "thermal_ok": True,
                            "busy": False,
                            "interactive_busy": False,
                            "idle_seconds": 1800,
                        },
                    },
                },
            ],
        }

    def test_attempt_heartbeat_stale_suspend_preemption_and_sanitized_telemetry(self) -> None:
        adm = admission(common.utc_now())
        lease = lease_mod.acquire_lease_record(
            node_id="mac-mini",
            owner_task="opl-bg",
            owner_thread=None,
            owner_run=None,
            role=None,
            workload_class="background",
            priority=200,
            preemptible=True,
            phase="interruptible",
            ttl_seconds=600,
            control_revision=TEST_CONTROL_COMMIT,
            admission=adm,
            state_root=self.state_root,
        )
        binding = {"attempt_id": "att-1", "objective_id": "opl-bg", "owner_id": "thread-bg", "handoff_sha256": "a" * 64}
        attempts.record_attempt_start(
            attempt_id="att-1",
            objective_id="opl-bg",
            owner_id="thread-bg",
            adapter="remote-codex",
            node_id="mac-mini",
            handoff_binding=binding,
            resumability={"checkpointable": True, "heartbeat_interval_seconds": 30, "max_stale_seconds": 120, "interruptible_phase": "interruptible"},
            envelope_summary={"enforced": True, "max_tokens": 1000},
            lease_id=lease["lease_id"],
            lease_generation=lease["generation"],
            lease_nonce=lease["nonce"],
            state_root=self.state_root,
            now="2026-11-24T00:00:00Z",
        )

        # Preemption check: lower priority denied, higher priority allowed
        no_preempt = attempts.plan_preemption("mac-mini", incoming_priority=150, state_root=self.state_root)
        self.assertFalse(no_preempt["preemption_possible"])
        yes_preempt = attempts.plan_preemption("mac-mini", incoming_priority=800, state_root=self.state_root)
        self.assertTrue(yes_preempt["preemption_possible"])

        # Heartbeat records budget usage and detects violation
        hb = attempts.heartbeat_attempt(
            "att-1",
            phase="testing",
            checkpoint_ref="git:repo@chk1",
            budget_usage={"tokens_used": 1200},
            state_root=self.state_root,
            now="2026-11-24T00:01:00Z",
        )
        self.assertFalse(hb["budget_within_limits"])

        # Telemetry output is strictly read-only, observation-only, and contains zero forbidden fields
        tel = attempts.observe_attempts(node_id="mac-mini", state_root=self.state_root)
        self.assertEqual(tel["schema"], "opl_fleet_attempt_telemetry.v1")
        self.assertEqual(tel["access"], "read_only")
        self.assertEqual(tel["authority"], "observation_only")
        execution.sanitize_check(tel)

        # Suspend gracefully releases lease
        susp = attempts.suspend_attempt(
            "att-1",
            checkpoint_ref="git:repo@chk2",
            reason="preempted_by_p0",
            state_root=self.state_root,
            now="2026-11-24T00:01:30Z",
        )
        self.assertTrue(susp["lease_released"])
        self.assertEqual(susp["attempt"]["state"], "suspended_checkpointed")
        self.assertEqual(lease_mod.read_lease_store(state_root=self.state_root)["leases"], {})

        # Non-interruptible attempt cannot be suspended
        attempts.record_attempt_start(
            attempt_id="att-locked",
            objective_id="opl-locked",
            owner_id="thread-2",
            adapter="local-codex",
            node_id="local",
            handoff_binding={**binding, "attempt_id": "att-locked", "objective_id": "opl-locked"},
            resumability={"checkpointable": True, "max_stale_seconds": 60, "interruptible_phase": "non-interruptible"},
            state_root=self.state_root,
            now="2026-11-24T00:00:00Z",
        )
        with self.assertRaisesRegex(common.FleetError, "non-interruptible"):
            attempts.suspend_attempt("att-locked", checkpoint_ref="git:repo@chk3", state_root=self.state_root)

        # Stale check transitions expired heartbeat to stale_unknown
        stale = attempts.check_stale_attempts(state_root=self.state_root, now="2026-11-24T00:05:00Z")
        self.assertEqual(stale["stale_count"], 1)
        self.assertEqual(stale["stale_attempts"][0]["attempt_id"], "att-locked")
        self.assertEqual(stale["stale_attempts"][0]["state"], "stale_unknown")

    def test_queue_ordering_node_capacity_and_preemption(self) -> None:
        adm = admission(common.utc_now())
        lease = lease_mod.acquire_lease_record(
            node_id="node-a",
            owner_task="opl-running",
            owner_thread=None,
            owner_run=None,
            role=None,
            workload_class="background",
            priority=200,
            preemptible=True,
            phase="interruptible",
            ttl_seconds=600,
            control_revision=TEST_CONTROL_COMMIT,
            admission=adm,
            state_root=self.state_root,
        )
        self.assertIsNotNone(lease)
        items = [
            {"objective_id": "opl-low", "adapter": "ssh-session", "priority": 100, "unlocks_count": 0},
            {"objective_id": "opl-human", "adapter": "ssh-session", "priority": 200, "has_human_comment": True},
            {"objective_id": "opl-high", "adapter": "ssh-session", "priority": 900, "unlocks_count": 3},
            {"objective_id": "opl-wait", "adapter": "ssh-session", "priority": 50},
        ]
        cands = {
            "opl-human": [{"node_id": "node-b", "lease": None}],
            "opl-high": [{"node_id": "node-a", "lease": {"owner_task": "opl-running"}}],
            "opl-low": [{"node_id": "node-b", "lease": None}],
            "opl-wait": [{"node_id": "node-b", "lease": None}],
        }
        plan = queue.plan_queue(items, candidates_by_item=cands, state_root=self.state_root)
        # opl-human gets node-b; opl-low & opl-wait cannot double-book node-b; opl-high finds preemption on node-a
        self.assertEqual([a["objective_id"] for a in plan["admit_now"]], ["opl-human"])
        self.assertEqual(plan["preempt_candidates"][0]["incoming_objective_id"], "opl-high")
        self.assertEqual(plan["preempt_candidates"][0]["node_id"], "node-a")
        self.assertEqual(plan["summary"]["queued_backpressure"], 3)

    def test_writes_instance_state_classification_for_new_cli_commands(self) -> None:
        readonly_cases = [
            ["attempt", "status"],
            ["attempt", "observe"],
            ["attempt", "preempt-plan", "node-a", "--incoming-priority", "500"],
            ["queue", "plan", "--requests-json", "[]"],
            ["dispatch", "group", "plan", "--group-json", "{}"],
            ["dispatch", "group", "status", "grp-1"],
        ]
        mutating_cases = [
            ["attempt", "heartbeat", "att-1"],
            ["attempt", "suspend", "att-1", "--checkpoint-ref", "git:repo@1"],
            ["attempt", "stale-check"],
            ["queue", "admit", "--requests-json", "[]"],
            ["dispatch", "run", "--owner-task", "opl-1", "--handoff-json", "{}"],
            ["dispatch", "complete", "--handoff-json", "{}", "--result-json", "{}"],
            ["dispatch", "group", "run", "--group-json", "{}"],
        ]
        for argv in readonly_cases:
            self.assertFalse(cli.writes_instance_state(cli.parse_args(argv)), argv)
        for argv in mutating_cases:
            self.assertTrue(cli.writes_instance_state(cli.parse_args(argv)), argv)

    def test_node_registry_validates_max_slots_and_exclusive_tags_bounds(self) -> None:
        nodes_file = self.instance / "fleet/nodes.json"
        nodes_file.write_text(
            json.dumps(
                _valid_registry_doc(
                    {
                        "mini-m5pro": _valid_node_policy(
                            display_name="Mac mini M5 Pro",
                            labels=["controller", "macos"],
                            max_slots=4,
                            exclusive_tags=["tart", "mac-signing", "tart"],
                        )
                    }
                )
            ),
            encoding="utf-8",
        )
        reg = control_mod.node_registry()
        sched = reg["nodes"]["mini-m5pro"]["scheduling"]
        self.assertEqual(sched["max_slots"], 4)
        self.assertEqual(sched["exclusive_tags"], ["mac-signing", "tart"])

        for bad_override in (
            {"max_slots": 0},
            {"max_slots": 65},
            {"max_slots": True},
            {"exclusive_tags": ["INVALID_UPPER"]},
            {"exclusive_tags": [""]},
        ):
            bad_policy = _valid_node_policy(
                display_name="Mac mini M5 Pro",
                labels=["controller", "macos"],
            )
            bad_policy["scheduling"].update(bad_override)
            nodes_file.write_text(
                json.dumps(_valid_registry_doc({"mini-m5pro": bad_policy})),
                encoding="utf-8",
            )
            with self.assertRaises(common.FleetError):
                control_mod.node_registry()

    def test_multi_slot_v3_mutex_tags_whole_node_lock_and_slot_headroom_scoring(self) -> None:
        now = dt.datetime(2026, 12, 13, 1, 0, tzinfo=dt.timezone.utc)
        (self.instance / "fleet/nodes.json").write_text(
            json.dumps(
                _valid_registry_doc(
                    {
                        "mini-m5pro": _valid_node_policy(
                            display_name="Mac mini M5 Pro",
                            labels=["controller", "macos", "tart"],
                            max_slots=4,
                            exclusive_tags=["mac-signing", "tart"],
                        ),
                        "mbp-m4max": _valid_node_policy(
                            display_name="MacBook Pro M4 Max",
                            labels=["macos", "gpu-exclusive"],
                            max_slots=6,
                            exclusive_tags=["gpu-exclusive"],
                        ),
                    }
                )
            ),
            encoding="utf-8",
        )
        catalog = self._sample_multi_slot_catalog(now)

        # Acquire 1 slot requiring "tart" -> auto-attaches policy mutex tag "tart"
        adm_tart = {**admission(now), "requirements": ["tart"]}
        lease_tart = lease_mod.acquire_lease_record(
            node_id="mini-m5pro",
            owner_task="tart-vm-1",
            owner_thread="tart-vm-1",
            owner_run="tart-vm-1",
            role=None,
            workload_class="job",
            priority=500,
            preemptible=False,
            phase="interruptible",
            ttl_seconds=600,
            control_revision=TEST_CONTROL_COMMIT,
            admission=adm_tart,
            state_root=self.state_root,
            now=now,
        )
        self.assertFalse(lease_tart["exclusive_node"])
        self.assertEqual(lease_tart["slots"], 1)
        self.assertEqual(lease_tart["exclusive_tags"], ["tart"])

        # Second "tart" workload is rejected with exclusive_tag_conflict despite 3 free slots
        with self.assertRaises(common.FleetError) as ctx_tag:
            lease_mod.acquire_lease_record(
                node_id="mini-m5pro",
                owner_task="tart-vm-2",
                owner_thread="tart-vm-2",
                owner_run="tart-vm-2",
                role=None,
                workload_class="job",
                priority=600,
                preemptible=False,
                phase="interruptible",
                ttl_seconds=600,
                control_revision=TEST_CONTROL_COMMIT,
                admission=adm_tart,
                state_root=self.state_root,
                now=now,
            )
        self.assertEqual(ctx_tag.exception.error_code, "exclusive_tag_conflict")

        # Whole-node lock is rejected while a shared slot is active
        with self.assertRaises(common.FleetError) as ctx_excl:
            lease_mod.acquire_lease_record(
                node_id="mini-m5pro",
                owner_task="whole-node-bench",
                owner_thread="whole-node-bench",
                owner_run="whole-node-bench",
                role=None,
                workload_class="job",
                priority=900,
                preemptible=False,
                phase="interruptible",
                ttl_seconds=600,
                control_revision=TEST_CONTROL_COMMIT,
                admission=admission(now),
                exclusive_node=True,
                state_root=self.state_root,
                now=now,
            )
        self.assertEqual(ctx_excl.exception.error_code, "active_lease")

        # Non-conflicting shared workloads consume remaining 3 slots (1 + 2 = 3 -> total 4/4)
        slot_2 = lease_mod.acquire_lease_record(
            node_id="mini-m5pro",
            owner_task="unit-test-2",
            owner_thread="unit-test-2",
            owner_run="unit-test-2",
            role=None,
            workload_class="job",
            priority=300,
            preemptible=False,
            phase="interruptible",
            ttl_seconds=600,
            control_revision=TEST_CONTROL_COMMIT,
            admission=admission(now),
            slots=1,
            exclusive_tags=["mac-signing"],
            state_root=self.state_root,
            now=now,
        )
        # Before filling all 4 slots, check slot_headroom score reduction on mini-m5pro (2/4 free -> 40 vs 6/6 free -> 80)
        selected_mid = lease_mod.select_nodes(
            catalog,
            required={"python"},
            min_memory_gb=16,
            max_age_hours=36,
            node_leases=lease_mod.active_node_leases(state_root=self.state_root, now=now),
            now=now,
        )
        by_id = {c["node_id"]: c for c in selected_mid}
        self.assertEqual(by_id["mini-m5pro"]["score_breakdown"]["slot_headroom"], 40)
        self.assertEqual(by_id["mbp-m4max"]["score_breakdown"]["slot_headroom"], 80)
        self.assertEqual(by_id["mini-m5pro"]["lease"]["state"], "shared")
        self.assertEqual(by_id["mini-m5pro"]["slots"]["free_slots"], 2)

        slot_3_4 = lease_mod.acquire_lease_record(
            node_id="mini-m5pro",
            owner_task="heavy-build-3",
            owner_thread="heavy-build-3",
            owner_run="heavy-build-3",
            role=None,
            workload_class="job",
            priority=400,
            preemptible=False,
            phase="interruptible",
            ttl_seconds=600,
            control_revision=TEST_CONTROL_COMMIT,
            admission=admission(now),
            slots=2,
            state_root=self.state_root,
            now=now,
        )
        self.assertEqual(slot_3_4["slots"], 2)

        # 5th slot overflows capacity -> slot_capacity_exceeded
        with self.assertRaises(common.FleetError) as ctx_cap:
            lease_mod.acquire_lease_record(
                node_id="mini-m5pro",
                owner_task="overflow-task",
                owner_thread="overflow-task",
                owner_run="overflow-task",
                role=None,
                workload_class="job",
                priority=400,
                preemptible=False,
                phase="interruptible",
                ttl_seconds=600,
                control_revision=TEST_CONTROL_COMMIT,
                admission=admission(now),
                slots=1,
                state_root=self.state_root,
                now=now,
            )
        self.assertEqual(ctx_cap.exception.error_code, "slot_capacity_exceeded")

        # Releasing one slot frees capacity immediately without disturbing sibling leases
        lease_mod.release_lease_record(
            node_id="mini-m5pro",
            lease_id=slot_2["lease_id"],
            generation=slot_2["generation"],
            nonce=slot_2["nonce"],
            owner_task="unit-test-2",
            state_root=self.state_root,
            now=now,
        )
        remaining = lease_mod.node_leases_from_store(
            lease_mod.read_lease_store(state_root=self.state_root),
            node_id="mini-m5pro",
            now=now,
            active_only=True,
        )
        self.assertEqual({r["owner_task"] for r in remaining}, {"tart-vm-1", "heavy-build-3"})

    def test_queue_bin_packing_mutex_backpressure_and_cli_queue_admit(self) -> None:
        now = dt.datetime(2026, 12, 13, 2, 0, tzinfo=dt.timezone.utc)
        (self.instance / "fleet/nodes.json").write_text(
            json.dumps(
                _valid_registry_doc(
                    {
                        "mini-m5pro": _valid_node_policy(
                            display_name="Mac mini M5 Pro",
                            labels=["controller", "macos", "tart"],
                            max_slots=4,
                            exclusive_tags=["mac-signing", "tart"],
                        )
                    }
                )
            ),
            encoding="utf-8",
        )
        common.CONFIG_PATH.write_text(
            json.dumps({"node_id": "mini-m5pro", "repository": "example/instance"}),
            encoding="utf-8",
        )
        routes_path = self.root / "routes.json"
        routes_path.write_text(
            json.dumps({"schema": "codex_fleet_routes.v1", "routes": {"mini-m5pro": {"local": True}}}),
            encoding="utf-8",
        )

        full_catalog = self._sample_multi_slot_catalog(now)
        single_node_catalog = {"schema": full_catalog["schema"], "nodes": [full_catalog["nodes"][0]]}
        requests_payload = [
            {
                "objective_id": "opl-tart-hi",
                "adapter": "ssh-session",
                "requirements": {
                    "schema": "opl_execution_requirements.v1",
                    "adapter": "ssh-session",
                    "requires": ["tart"],
                    "workload_class": "job",
                    "priority": 800,
                    "slots": 1,
                },
            },
            {
                "objective_id": "opl-tart-lo",
                "adapter": "ssh-session",
                "requirements": {
                    "schema": "opl_execution_requirements.v1",
                    "adapter": "ssh-session",
                    "requires": ["tart"],
                    "workload_class": "job",
                    "priority": 700,
                    "slots": 1,
                },
            },
            {
                "objective_id": "opl-build-2slot",
                "adapter": "ssh-session",
                "requirements": {
                    "schema": "opl_execution_requirements.v1",
                    "adapter": "ssh-session",
                    "requires": ["python"],
                    "priority": 600,
                    "slots": 2,
                },
            },
            {
                "objective_id": "opl-sign-1slot",
                "adapter": "ssh-session",
                "requirements": {
                    "schema": "opl_execution_requirements.v1",
                    "adapter": "ssh-session",
                    "requires": ["python"],
                    "priority": 500,
                    "slots": 1,
                    "exclusive_tags": ["mac-signing"],
                },
            },
            {
                "objective_id": "opl-overflow",
                "adapter": "ssh-session",
                "requirements": {
                    "schema": "opl_execution_requirements.v1",
                    "adapter": "ssh-session",
                    "requires": ["python"],
                    "priority": 400,
                    "slots": 1,
                },
            },
            {
                "objective_id": "opl-local-doc",
                "adapter": "local-codex",
                "priority": 350,
            },
        ]

        plan = queue.plan_queue(
            requests_payload,
            catalog=single_node_catalog,
            state_root=self.state_root,
            now=now,
        )
        self.assertEqual(
            [item["objective_id"] for item in plan["admit_now"]],
            ["opl-tart-hi", "opl-build-2slot", "opl-sign-1slot", "opl-local-doc"],
        )
        wait_by_id = {item["objective_id"]: item["wait_reason"] for item in plan["queued_backpressure"]}
        self.assertEqual(wait_by_id["opl-tart-lo"], "exclusive_tag_conflict:tart")
        self.assertEqual(wait_by_id["opl-overflow"], "slot_capacity_full")

        # Execute atomic CLI `opl-fleet queue admit`
        req_file = self.root / "queue-requests.json"
        cat_file = self.root / "catalog.json"
        req_file.write_text(json.dumps(requests_payload), encoding="utf-8")
        cat_file.write_text(json.dumps(single_node_catalog), encoding="utf-8")

        buf = io.StringIO()
        with (
            contextlib.redirect_stdout(buf),
            mock.patch.object(queue, "control_commit", return_value=TEST_CONTROL_COMMIT),
            mock.patch.object(queue, "utc_now", return_value=now),
        ):
            rc = cli.main(
                [
                    "--instance",
                    str(self.instance),
                    "--routes",
                    str(routes_path),
                    "--state-root",
                    str(self.state_root),
                    "queue",
                    "admit",
                    "--requests-json",
                    f"@{req_file}",
                    "--catalog-json",
                    f"@{cat_file}",
                ]
            )
        self.assertEqual(rc, 0)
        admitted_out = json.loads(buf.getvalue())
        self.assertEqual(admitted_out["schema"], "opl_fleet_queue_admit.v1")
        self.assertEqual(admitted_out["summary"]["admitted"], 4)
        self.assertEqual(admitted_out["summary"]["leased_remote"], 3)
        self.assertEqual(admitted_out["summary"]["admitted_local"], 1)
        self.assertEqual(admitted_out["summary"]["queued_backpressure"], 2)

        store = lease_mod.read_lease_store(state_root=self.state_root)
        self.assertEqual(store["schema"], "codex_fleet_leases.v3")
        self.assertEqual(len(store["lease_records"]), 3)

        # Every minted remote lease_handle supports full CAS renew + release
        first_remote = next(item for item in admitted_out["admitted"] if item["status"] == "leased")
        handle = first_remote["lease_handle"]
        renewed = lease_mod.renew_lease_record(
            node_id=handle["node_id"],
            lease_id=handle["lease_id"],
            generation=handle["generation"],
            nonce=handle["nonce"],
            owner_task=handle["owner_task"],
            ttl_seconds=1800,
            state_root=self.state_root,
            now=now,
        )
        lease_mod.release_lease_record(
            node_id=handle["node_id"],
            lease_id=handle["lease_id"],
            generation=renewed["generation"],
            nonce=renewed["nonce"],
            owner_task=handle["owner_task"],
            state_root=self.state_root,
            now=now,
        )
        self.assertEqual(len(lease_mod.read_lease_store(state_root=self.state_root)["lease_records"]), 2)

    def test_sm_r4_adversarial_concurrent_slot_contention_cas_and_reap_monotonicity(self) -> None:
        now = dt.datetime(2026, 12, 13, 3, 0, tzinfo=dt.timezone.utc)
        adm = admission(now)

        # --- SM-R4 (a.1): 10 concurrent threads contending for 4 slots -> exact 4 winners, 6 capacity rejections ---
        def _race_slot(idx: int) -> tuple[str, dict | str]:
            try:
                rec = lease_mod.acquire_lease_record(
                    node_id="mini-m5pro",
                    owner_task=f"race-slot-{idx}",
                    owner_thread=f"race-slot-{idx}",
                    owner_run=f"race-slot-{idx}",
                    role=None,
                    workload_class="job",
                    priority=300 + idx,
                    preemptible=False,
                    phase="interruptible",
                    ttl_seconds=120 if idx % 2 == 0 else 1800,
                    control_revision=TEST_CONTROL_COMMIT,
                    admission=adm,
                    slots=1,
                    max_slots=4,
                    exclusive_node=False,
                    state_root=self.state_root,
                    now=now,
                )
                return ("ok", rec)
            except common.FleetError as exc:
                return ("err", str(exc.error_code))

        with ThreadPoolExecutor(max_workers=10) as pool:
            slot_outcomes = list(pool.map(_race_slot, range(10)))
        winners = [payload for kind, payload in slot_outcomes if kind == "ok" and isinstance(payload, dict)]
        errors = [payload for kind, payload in slot_outcomes if kind == "err"]
        self.assertEqual(len(winners), 4)
        self.assertEqual(errors, ["slot_capacity_exceeded"] * 6)
        self.assertEqual(len({w["generation"] for w in winners}), 4)

        # --- SM-R4 (a.2): 6 concurrent threads contending for the same mutex tag on a 6-slot node -> exact 1 winner ---
        def _race_mutex(idx: int) -> tuple[str, dict | str]:
            try:
                rec = lease_mod.acquire_lease_record(
                    node_id="mbp-m4max",
                    owner_task=f"race-gpu-{idx}",
                    owner_thread=f"race-gpu-{idx}",
                    owner_run=f"race-gpu-{idx}",
                    role=None,
                    workload_class="job",
                    priority=500,
                    preemptible=False,
                    phase="interruptible",
                    ttl_seconds=600,
                    control_revision=TEST_CONTROL_COMMIT,
                    admission=adm,
                    slots=1,
                    max_slots=6,
                    exclusive_node=False,
                    exclusive_tags=["gpu-exclusive"],
                    state_root=self.state_root,
                    now=now,
                )
                return ("ok", rec)
            except common.FleetError as exc:
                return ("err", str(exc.error_code))

        with ThreadPoolExecutor(max_workers=6) as pool:
            mutex_outcomes = list(pool.map(_race_mutex, range(6)))
        mutex_winners = [p for kind, p in mutex_outcomes if kind == "ok" and isinstance(p, dict)]
        mutex_errors = [p for kind, p in mutex_outcomes if kind == "err"]
        self.assertEqual(len(mutex_winners), 1)
        self.assertEqual(mutex_errors, ["exclusive_tag_conflict"] * 5)

        # --- SM-R4 (b): Mid-flight lease renewal rotates CAS token while preserving all 3 sibling slot leases ---
        target = winners[0]
        stale_nonce = target["nonce"]
        stale_gen = target["generation"]
        renewed = lease_mod.renew_lease_record(
            node_id="mini-m5pro",
            lease_id=target["lease_id"],
            generation=stale_gen,
            nonce=stale_nonce,
            owner_task=target["owner_task"],
            ttl_seconds=3600,
            state_root=self.state_root,
            now=now + dt.timedelta(seconds=30),
        )
        self.assertGreater(renewed["generation"], stale_gen)
        self.assertNotEqual(renewed["nonce"], stale_nonce)

        # Stale CAS replay fails closed without corrupting any active lease
        with self.assertRaisesRegex(common.FleetError, "compare-and-swap mismatch"):
            lease_mod.renew_lease_record(
                node_id="mini-m5pro",
                lease_id=target["lease_id"],
                generation=stale_gen,
                nonce=stale_nonce,
                owner_task=target["owner_task"],
                ttl_seconds=3600,
                state_root=self.state_root,
                now=now + dt.timedelta(seconds=35),
            )
        active_four = lease_mod.node_leases_from_store(
            lease_mod.read_lease_store(state_root=self.state_root),
            node_id="mini-m5pro",
            now=now + dt.timedelta(seconds=35),
            active_only=True,
        )
        self.assertEqual(len(active_four), 4)

        # --- SM-R4 (c): Selective TTL reaping & late post-release / post-reap out-of-order rejection ---
        # Ensure at least 1 short-TTL lease (not the renewed target) expires at +300s while renewed target survives.
        unrenewed_short = next(
            (
                w
                for w in winners
                if w["lease_id"] != target["lease_id"]
                and common.parse_utc(w["expires_at"]) <= now + dt.timedelta(seconds=300)
            ),
            None,
        )
        if unrenewed_short is None:
            # Force-release and re-acquire one short-TTL slot so selective reaping is deterministically exercised
            sibling = next(w for w in winners if w["lease_id"] != target["lease_id"])
            lease_mod.release_lease_record(
                node_id="mini-m5pro",
                lease_id=sibling["lease_id"],
                generation=sibling["generation"],
                nonce=sibling["nonce"],
                owner_task=sibling["owner_task"],
                state_root=self.state_root,
                now=now + dt.timedelta(seconds=40),
            )
            lease_mod.acquire_lease_record(
                node_id="mini-m5pro",
                owner_task="short-ttl-slot",
                owner_thread="short-ttl-slot",
                owner_run="short-ttl-slot",
                role=None,
                workload_class="job",
                priority=310,
                preemptible=False,
                phase="interruptible",
                ttl_seconds=120,
                control_revision=TEST_CONTROL_COMMIT,
                admission=adm,
                slots=1,
                max_slots=4,
                exclusive_node=False,
                state_root=self.state_root,
                now=now + dt.timedelta(seconds=40),
            )

        later = now + dt.timedelta(seconds=300)
        with lease_mod.lease_lock(state_root=self.state_root, exclusive=True):
            store = lease_mod.read_lease_store(state_root=self.state_root)
            reaped = lease_mod.reap_expired_leases(store, now=later, node_id="mini-m5pro")
            if reaped:
                store["generation"] += 1
                lease_mod.write_lease_store(store, state_root=self.state_root)

        reaped_ids = {r["lease_id"] for r in reaped}
        surviving = lease_mod.node_leases_from_store(
            lease_mod.read_lease_store(state_root=self.state_root),
            node_id="mini-m5pro",
            now=later,
            active_only=True,
        )
        surviving_ids = {s["lease_id"] for s in surviving}
        self.assertTrue(reaped_ids, "short-TTL slot leases should have been reaped")
        self.assertIn(renewed["lease_id"], surviving_ids)
        self.assertFalse(reaped_ids & surviving_ids)
        self.assertEqual(len(reaped_ids) + len(surviving_ids), 4)

        # Late out-of-order release or renew from a reaped worker fails closed monotonically
        reaped_sample = reaped[0]
        with self.assertRaises(common.FleetError):
            lease_mod.release_lease_record(
                node_id="mini-m5pro",
                lease_id=reaped_sample["lease_id"],
                generation=reaped_sample["generation"],
                nonce=reaped_sample["nonce"],
                owner_task=reaped_sample["owner_task"],
                state_root=self.state_root,
                now=later,
            )

    def test_remote_asset_catalog_overlays_local_node_registry_slot_policy(self) -> None:
        now = dt.datetime(2026, 12, 14, 7, 0, tzinfo=dt.timezone.utc)
        stale_catalog = self._sample_multi_slot_catalog(now)
        stale_sched = stale_catalog["nodes"][0]["policy"]["scheduling"]
        stale_sched.pop("max_slots", None)
        stale_sched.pop("exclusive_tags", None)

        (self.instance / "fleet/nodes.json").write_text(
            json.dumps(
                _valid_registry_doc(
                    {
                        "mini-m5pro": _valid_node_policy(
                            display_name="Mac mini M5 Pro",
                            labels=["controller", "macos", "tart"],
                            max_slots=3,
                            exclusive_tags=["tart"],
                        )
                    }
                )
            ),
            encoding="utf-8",
        )
        with mock.patch.object(control_mod, "fetch_state_file", return_value=json.dumps(stale_catalog)):
            merged_catalog = control_mod.remote_asset_catalog()

        merged_sched = merged_catalog["nodes"][0]["policy"]["scheduling"]
        self.assertEqual(merged_sched["max_slots"], 3)
        self.assertEqual(merged_sched["exclusive_tags"], ["tart"])


if __name__ == "__main__":
    unittest.main()
