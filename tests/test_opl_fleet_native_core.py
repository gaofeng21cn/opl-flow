from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
import datetime as dt
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from tests.test_opl_fleet import SCRIPT, TEST_CONTROL_COMMIT, admission, fleet
import opl_state_store


REPO_ROOT = Path(__file__).resolve().parents[1]
NATIVE_BIN = REPO_ROOT / "native/opl-fleet-core/target/release/opl-fleet-core"


def _write_controller_fixture(root: Path) -> tuple[Path, Path, Path, Path]:
    home = root / "home"
    instance = root / "instance"
    state_root = root / "state"
    (home / ".config/opl-flow/fleet").mkdir(parents=True)
    (instance / "fleet").mkdir(parents=True)
    state_root.mkdir(parents=True)

    (instance / "fleet/fleet.json").write_text(
        json.dumps({"repository": "example/instance", "inventory": {"max_age_hours": 36}}),
        encoding="utf-8",
    )
    (instance / "fleet/nodes.json").write_text(
        json.dumps(
            {
                "schema": "codex_fleet_nodes.v1",
                "nodes": {
                    "ctrl-primary": {
                        "approved": True,
                        "display_name": "Controller",
                        "availability_policy": "always_on",
                        "labels": ["controller", "macos"],
                        "notes": [],
                        "scheduling": {"max_slots": 2},
                    },
                    "worker-a": {
                        "approved": True,
                        "display_name": "Worker A",
                        "availability_policy": "always_on",
                        "labels": ["macos"],
                        "notes": [],
                        "scheduling": {"max_slots": 2},
                    },
                },
                "specialized_software": [],
                "runner_roles": {},
                "runner_role_workloads": {},
                "runner_bindings": {},
                "desired_unregistered": [],
            }
        ),
        encoding="utf-8",
    )
    pointer = home / ".config/opl-flow/instance.json"
    pointer.write_text(
        json.dumps({"schema": "opl_flow_instance_pointer.v1", "path": str(instance.resolve())}),
        encoding="utf-8",
    )
    pointer.chmod(0o600)

    node_cfg = home / ".config/opl-flow/fleet/node.json"
    node_cfg.write_text(
        json.dumps({"node_id": "ctrl-primary", "repository": "example/instance"}),
        encoding="utf-8",
    )
    node_cfg.chmod(0o600)

    routes = home / ".config/opl-flow/fleet/routes.json"
    routes.write_text(
        json.dumps({"schema": "codex_fleet_routes.v1", "routes": {"ctrl-primary": {"local": True}}}),
        encoding="utf-8",
    )
    routes.chmod(0o600)
    return home, instance, state_root, routes


@unittest.skipUnless(NATIVE_BIN.is_file() and os.access(NATIVE_BIN, os.X_OK), "native opl-fleet-core binary not built")
class OplFleetNativeCoreTests(unittest.TestCase):
    def _env(self, home: Path, state_root: Path, *, disable_native: bool = False) -> dict[str, str]:
        env = {
            **os.environ,
            "HOME": str(home),
            "OPL_FLEET_STATE_ROOT": str(state_root),
            "OPL_FLOW_ROOT": str(REPO_ROOT),
        }
        if disable_native:
            env["OPL_FLEET_DISABLE_NATIVE"] = "1"
        else:
            env.pop("OPL_FLEET_DISABLE_NATIVE", None)
        return env

    def test_native_show_renew_release_and_runs_match_python_contract(self) -> None:
        now = dt.datetime.now(dt.timezone.utc).replace(microsecond=0)
        with tempfile.TemporaryDirectory() as td:
            home, _, state_root, _ = _write_controller_fixture(Path(td))
            lease = fleet.acquire_lease_record(
                node_id="worker-a",
                owner_task="task-native-1",
                owner_thread="thread-1",
                owner_run="run-1",
                role=None,
                workload_class="background",
                priority=300,
                preemptible=True,
                phase="interruptible",
                ttl_seconds=600,
                control_revision=TEST_CONTROL_COMMIT,
                admission=admission(now),
                state_root=state_root,
                now=now,
            )

            opl_state_store.append_run_history_sqlite(
                state_root,
                {
                    "run_id": "run-hist-1",
                    "started_at": now.isoformat(),
                    "finished_at": now.isoformat(),
                    "executed_on": "worker-a",
                    "status": "completed",
                    "task_category": "verify",
                    "command_summary": "pytest -q",
                },
            )

            show_native = subprocess.run(
                [str(NATIVE_BIN), "lease", "show"],
                capture_output=True,
                text=True,
                env=self._env(home, state_root),
                check=False,
            )
            self.assertEqual(show_native.returncode, 0, show_native.stderr)
            shown = json.loads(show_native.stdout)
            self.assertEqual(shown["schema"], "codex_fleet_lease_readback.v2")
            self.assertEqual(shown["controller"], "ctrl-primary")
            self.assertEqual(len(shown["leases"]), 1)
            self.assertNotIn("nonce", shown["leases"][0])

            renew_via_entry = subprocess.run(
                [
                    sys.executable,
                    str(SCRIPT),
                    "lease",
                    "renew",
                    "worker-a",
                    "--lease-id",
                    lease["lease_id"],
                    "--generation",
                    str(lease["generation"]),
                    "--nonce",
                    lease["nonce"],
                    "--owner-task",
                    "task-native-1",
                    "--ttl-seconds",
                    "900",
                    "--phase",
                    "non-interruptible",
                ],
                capture_output=True,
                text=True,
                env=self._env(home, state_root),
                check=False,
            )
            self.assertEqual(renew_via_entry.returncode, 0, renew_via_entry.stderr)
            renewed = json.loads(renew_via_entry.stdout)["lease"]
            self.assertEqual(renewed["generation"], 2)
            self.assertEqual(renewed["phase"], "non-interruptible")

            # SM-R4(c): Non-interruptible phase downgrade must fail closed.
            bad_phase = subprocess.run(
                [
                    str(NATIVE_BIN),
                    "lease",
                    "renew",
                    "worker-a",
                    "--lease-id",
                    renewed["lease_id"],
                    "--generation",
                    str(renewed["generation"]),
                    "--nonce",
                    renewed["nonce"],
                    "--owner-task",
                    "task-native-1",
                    "--phase",
                    "interruptible",
                ],
                capture_output=True,
                text=True,
                env=self._env(home, state_root),
                check=False,
            )
            self.assertEqual(bad_phase.returncode, 1)
            self.assertIn("phase transition is invalid", bad_phase.stderr)

            rel = subprocess.run(
                [
                    str(NATIVE_BIN),
                    "lease",
                    "release",
                    "worker-a",
                    "--lease-id",
                    renewed["lease_id"],
                    "--generation",
                    str(renewed["generation"]),
                    "--nonce",
                    renewed["nonce"],
                    "--owner-task",
                    "task-native-1",
                ],
                capture_output=True,
                text=True,
                env=self._env(home, state_root),
                check=False,
            )
            self.assertEqual(rel.returncode, 0, rel.stderr)
            released_payload = json.loads(rel.stdout)
            self.assertNotIn("nonce", released_payload["released"])

            runs_res = subprocess.run(
                [str(NATIVE_BIN), "runs", "--limit", "5", "--node", "worker-a", "--category", "verify"],
                capture_output=True,
                text=True,
                env=self._env(home, state_root),
                check=False,
            )
            self.assertEqual(runs_res.returncode, 0, runs_res.stderr)
            runs_payload = json.loads(runs_res.stdout)
            self.assertEqual(runs_payload["count"], 1)
            self.assertEqual(runs_payload["runs"][0]["run_id"], "run-hist-1")

    def test_cross_process_cas_contention_and_transparent_fallback(self) -> None:
        now = dt.datetime.now(dt.timezone.utc).replace(microsecond=0)
        with tempfile.TemporaryDirectory() as td:
            home, _, state_root, _ = _write_controller_fixture(Path(td))
            lease = fleet.acquire_lease_record(
                node_id="worker-a",
                owner_task="task-race",
                owner_thread=None,
                owner_run=None,
                role=None,
                workload_class="background",
                priority=200,
                preemptible=True,
                phase="interruptible",
                ttl_seconds=600,
                control_revision=TEST_CONTROL_COMMIT,
                admission=admission(now),
                state_root=state_root,
                now=now,
            )
            env = self._env(home, state_root)

            def _try_renew(use_disable: bool) -> int:
                e = dict(env)
                if use_disable:
                    e["OPL_FLEET_DISABLE_NATIVE"] = "1"
                proc = subprocess.run(
                    [
                        str(NATIVE_BIN),
                        "lease",
                        "renew",
                        "worker-a",
                        "--lease-id",
                        lease["lease_id"],
                        "--generation",
                        str(lease["generation"]),
                        "--nonce",
                        lease["nonce"],
                        "--owner-task",
                        "task-race",
                        "--ttl-seconds",
                        "600",
                    ],
                    capture_output=True,
                    text=True,
                    env=e,
                    check=False,
                )
                return proc.returncode

            with ThreadPoolExecutor(max_workers=2) as pool:
                rcs = list(pool.map(_try_renew, [False, True]))
            self.assertEqual(sorted(rcs), [0, 1])

            # Fallback check: dispatch plan --adapter local-codex falls back seamlessly to Python.
            fb = subprocess.run(
                [str(NATIVE_BIN), "dispatch", "plan", "--adapter", "local-codex"],
                capture_output=True,
                text=True,
                env=env,
                check=False,
            )
            self.assertEqual(fb.returncode, 0, fb.stderr)
            fb_payload = json.loads(fb.stdout)
            self.assertEqual(
                fb_payload.get("adapter") or (fb_payload.get("request") or {}).get("adapter"),
                "local-codex",
            )
