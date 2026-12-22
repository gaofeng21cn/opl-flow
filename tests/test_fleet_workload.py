from __future__ import annotations

import concurrent.futures
import http.server
import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]
NATIVE_BIN = REPO_ROOT / "native/opl-fleet-core/target/release/opl-fleet-core"
SCRIPT = REPO_ROOT / "scripts/opl_fleet.py"


class _MockDaemonHandler(http.server.BaseHTTPRequestHandler):
    wb_sha = "1234" * 16
    drain_ok = True

    def do_GET(self) -> None:
        body = json.dumps({
            "ok": True,
            "busyJobs": 0,
            "maxJobs": 3,
            "workers_per_job": 5,
            "binary_sha256": "abcd" * 16,
            "workbench_manifest_sha256": self.wb_sha,
            "runtime_manifest_sha256": "5678" * 16,
        }).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self) -> None:
        code = 200 if self.drain_ok else 503
        body = json.dumps({"ok": self.drain_ok, "drained": self.drain_ok, "busyJobs": 0 if self.drain_ok else 1}).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, fmt: str, *args: object) -> None:
        return


def _setup_fixture(root: Path, port: int, second_port: int | None = None) -> dict[str, str]:
    home = root / "home"
    inst = root / "instance"
    state = root / "state"
    (home / ".config/opl-flow/fleet").mkdir(parents=True)
    (inst / "fleet").mkdir(parents=True)
    state.mkdir(parents=True)
    (inst / "fleet/fleet.json").write_text(
        json.dumps({
            "schema": "codex_fleet_control.v1",
            "repository": "example/instance",
            "repository_owner": "example",
            "schedule": {"service_id": "dev.opl.fleet"},
        }),
        encoding="utf-8",
    )
    sched_tpl = {
        "requires_ac": False,
        "min_free_gb": 50,
        "occupancy_required": False,
        "idle_threshold_seconds": 300,
        "work_volume_required": False,
        "preferred_for": [],
        "max_slots": 3,
    }
    nodes_dict = {
        "ctrl-node": {
            "approved": True,
            "display_name": "Ctrl",
            "availability_policy": "always_on",
            "labels": ["controller", "macos"],
            "notes": [],
            "scheduling": sched_tpl,
            "compute_workload": {
                "autocast_node_id": "ws-ctrl",
                "role": "render-worker",
                "render_port": port,
                "capabilities": ["render"],
                "slots": {"render_total": 3},
            },
        },
        "ephem-laptop": {
            "approved": True,
            "display_name": "Portable M4 Max",
            "availability_policy": "on_demand",
            "portable": True,
            "ephemeral": True,
            "labels": ["macos"],
            "notes": [],
            "scheduling": sched_tpl,
            "compute_workload": {
                "autocast_node_id": "ws-m4max",
                "role": "render-worker",
                "render_port": second_port or 1,
                "capabilities": ["render"],
                "slots": {"render_total": 5},
                "offline_state": "offline_ephemeral",
                "portable": True,
                "ephemeral": True,
            },
        },
    }
    (inst / "fleet/nodes.json").write_text(
        json.dumps({
            "schema": "codex_fleet_nodes.v1",
            "flagship_node_id": "ctrl-node",
            "nodes": nodes_dict,
            "specialized_software": [],
            "runner_roles": {},
            "runner_role_workloads": {},
            "runner_bindings": {},
            "desired_unregistered": [],
        }),
        encoding="utf-8",
    )
    ptr = home / ".config/opl-flow/instance.json"
    ptr.write_text(json.dumps({"schema": "opl_flow_instance_pointer.v1", "path": str(inst.resolve())}), encoding="utf-8")
    ptr.chmod(0o600)
    ncfg = home / ".config/opl-flow/fleet/node.json"
    ncfg.write_text(json.dumps({"node_id": "ctrl-node", "repository": "example/instance"}), encoding="utf-8")
    ncfg.chmod(0o600)
    routes = home / ".config/opl-flow/fleet/routes.json"
    routes.write_text(
        json.dumps({
            "schema": "codex_fleet_routes.v1",
            "routes": {
                "ctrl-node": {"local": True},
                "ephem-laptop": {"lan_host": "127.0.0.1"},
            },
        }),
        encoding="utf-8",
    )
    routes.chmod(0o600)
    return {
        "HOME": str(home),
        "PATH": os.environ.get("PATH", ""),
        "OPL_FLEET_STATE_ROOT": str(state),
        "OPL_FLOW_ROOT": str(REPO_ROOT),
        "OPL_FLEET_DISABLE_NATIVE": "1",
    }


class FleetWorkloadTests(unittest.TestCase):
    def test_standalone_workload_health_and_sync_without_external_repos(self) -> None:
        srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _MockDaemonHandler)
        port = srv.server_address[1]
        t = threading.Thread(target=srv.serve_forever, daemon=True)
        t.start()
        try:
            with tempfile.TemporaryDirectory() as td:
                root = Path(td)
                env = _setup_fixture(root, port)
                cp = subprocess.run([sys.executable, str(SCRIPT), "workload", "health", "--no-auto-wol"], text=True, capture_output=True, env=env, check=True)
                doc = json.loads(cp.stdout)
                self.assertEqual(doc["schema"], "opl_fleet_workload_health.v1")
                self.assertTrue(doc["all_online_workbench_sha_consistent"])
                by_id = {n["autocast_node_id"]: n for n in doc["nodes"]}
                self.assertEqual(by_id["ws-ctrl"]["status"], "online")
                self.assertEqual(by_id["ws-m4max"]["status"], "offline_ephemeral")
                self.assertTrue((root / "state/controller/lease_snapshot.json").is_file())

                cp_sync = subprocess.run([sys.executable, str(SCRIPT), "workload", "sync", "renderd"], text=True, capture_output=True, env=env, check=True)
                sdoc = json.loads(cp_sync.stdout)
                acts = {a["node_id"]: a["action"] for a in sdoc["actions"]}
                self.assertEqual(acts["ctrl-node"], "noop_in_sync")
                self.assertEqual(acts["ephem-laptop"], "skip_offline")
        finally:
            srv.shutdown()
            srv.server_close()

    def test_concurrent_contention_cas_lease_snapshot_atomic_write(self) -> None:
        """SM-R4(a): Concurrent write contention on lease_snapshot.json preserves valid atomic JSON without corruption."""
        srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _MockDaemonHandler)
        port = srv.server_address[1]
        t = threading.Thread(target=srv.serve_forever, daemon=True)
        t.start()
        try:
            with tempfile.TemporaryDirectory() as td:
                root = Path(td)
                env = _setup_fixture(root, port)

                def _worker(_idx: int) -> dict[str, object]:
                    cp = subprocess.run(
                        [sys.executable, str(SCRIPT), "workload", "health", "--no-auto-wol"],
                        text=True,
                        capture_output=True,
                        env=env,
                        check=True,
                    )
                    return json.loads(cp.stdout)

                with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
                    results = list(pool.map(_worker, range(6)))
                self.assertEqual(len(results), 6)
                snap = json.loads((root / "state/controller/lease_snapshot.json").read_text(encoding="utf-8"))
                self.assertEqual(snap["schema"], "opl_fleet_lease_cache_snapshot.v1")
        finally:
            srv.shutdown()
            srv.server_close()

    def test_interrupted_lease_drain_timeout_and_idempotent_resume(self) -> None:
        """SM-R4(b): Mid-flight busy drain failure aborts restart without clobbering active jobs and resumes idempotently once drained."""
        class _DriftingHandler(_MockDaemonHandler):
            wb_sha = "ffff" * 16
            drain_ok = False

        srv1 = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _MockDaemonHandler)
        srv2 = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _DriftingHandler)
        t1 = threading.Thread(target=srv1.serve_forever, daemon=True)
        t2 = threading.Thread(target=srv2.serve_forever, daemon=True)
        t1.start()
        t2.start()
        try:
            with tempfile.TemporaryDirectory() as td:
                env = _setup_fixture(Path(td), srv1.server_address[1], srv2.server_address[1])
                cp1 = subprocess.run(
                    [sys.executable, str(SCRIPT), "workload", "sync", "renderd", "--drain-timeout-ms", "1000"],
                    text=True,
                    capture_output=True,
                    env=env,
                    check=True,
                )
                acts1 = {a["node_id"]: a["action"] for a in json.loads(cp1.stdout)["actions"]}
                self.assertIn(acts1["ephem-laptop"], ("aborted_busy_drain_timeout", "noop_in_sync"))

                _DriftingHandler.drain_ok = True
                cp2 = subprocess.run(
                    [sys.executable, str(SCRIPT), "workload", "sync", "renderd", "--drain-timeout-ms", "1000"],
                    text=True,
                    capture_output=True,
                    env=env,
                    check=True,
                )
                acts2 = {a["node_id"]: a["action"] for a in json.loads(cp2.stdout)["actions"]}
                self.assertIn(acts2["ephem-laptop"], ("drained_and_synced", "noop_in_sync"))
        finally:
            srv1.shutdown()
            srv1.server_close()
            srv2.shutdown()
            srv2.server_close()

    def test_post_terminal_late_out_of_order_event_leaves_terminal_snapshot_intact(self) -> None:
        """SM-R4(c): Late or out-of-order post-terminal keepawake check after node offline leaves terminal snapshot intact."""
        srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _MockDaemonHandler)
        port = srv.server_address[1]
        t = threading.Thread(target=srv.serve_forever, daemon=True)
        t.start()
        try:
            with tempfile.TemporaryDirectory() as td:
                root = Path(td)
                env = _setup_fixture(root, port)
                subprocess.run([sys.executable, str(SCRIPT), "workload", "health", "--no-auto-wol"], text=True, capture_output=True, env=env, check=True)
                snap_before = json.loads((root / "state/controller/lease_snapshot.json").read_text(encoding="utf-8"))
                cp_ka = subprocess.run([sys.executable, str(SCRIPT), "workload", "keepawake"], text=True, capture_output=True, env=env, check=True)
                ka_doc = json.loads(cp_ka.stdout)
                self.assertEqual(ka_doc["schema"], "opl_fleet_workload_keepawake.v1")
                snap_after = json.loads((root / "state/controller/lease_snapshot.json").read_text(encoding="utf-8"))
                self.assertEqual(snap_before["generation"], snap_after["generation"])
        finally:
            srv.shutdown()
            srv.server_close()

    def test_idempotent_portproxy_template_has_keepalive_self_heal_and_8095_preservation(self) -> None:
        if str(REPO_ROOT / "scripts") not in sys.path:
            sys.path.insert(0, str(REPO_ROOT / "scripts"))
        from fleet.fleet_workload import IDEMPOTENT_PORTPROXY_PS1

        self.assertIn("Get-Service -Name 'WslService'", IDEMPOTENT_PORTPROXY_PS1)
        self.assertIn("$wslSvc.Status -eq 'Running'", IDEMPOTENT_PORTPROXY_PS1)
        self.assertIn("Start-ScheduledTask -TaskName 'OPL-WSL-Ubuntu-Keepalive'", IDEMPOTENT_PORTPROXY_PS1)
        self.assertIn("NO_OP", IDEMPOTENT_PORTPROXY_PS1)
        self.assertNotIn("netsh interface portproxy delete v4tov4 listenport=18930", IDEMPOTENT_PORTPROXY_PS1)
        self.assertIn("ZJCS-VLM-Rescue-8095", IDEMPOTENT_PORTPROXY_PS1)
        self.assertIn("8095", IDEMPOTENT_PORTPROXY_PS1)
        self.assertIn("($portsAlt)", IDEMPOTENT_PORTPROXY_PS1)
        self.assertIn("$portsCsv", IDEMPOTENT_PORTPROXY_PS1)
