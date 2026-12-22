from __future__ import annotations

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
    def do_GET(self) -> None:
        body = json.dumps({
            "ok": True,
            "busyJobs": 0,
            "maxJobs": 3,
            "workers_per_job": 5,
            "binary_sha256": "abcd" * 16,
            "workbench_manifest_sha256": "1234" * 16,
            "runtime_manifest_sha256": "5678" * 16,
        }).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self) -> None:
        body = json.dumps({"ok": True, "drained": True, "busyJobs": 0}).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, fmt: str, *args: object) -> None:
        return


class FleetWorkloadTests(unittest.TestCase):
    def test_standalone_workload_health_and_sync_without_external_repos(self) -> None:
        srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _MockDaemonHandler)
        port = srv.server_address[1]
        t = threading.Thread(target=srv.serve_forever, daemon=True)
        t.start()
        try:
            with tempfile.TemporaryDirectory() as td:
                root = Path(td)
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
                (inst / "fleet/nodes.json").write_text(
                    json.dumps({
                        "schema": "codex_fleet_nodes.v1",
                        "flagship_node_id": "ctrl-node",
                        "nodes": {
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
                                    "render_port": 1,
                                    "capabilities": ["render"],
                                    "slots": {"render_total": 5},
                                    "offline_state": "offline_ephemeral",
                                    "portable": True,
                                    "ephemeral": True,
                                },
                            },
                        },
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
                env = {
                    "HOME": str(home),
                    "PATH": os.environ.get("PATH", ""),
                    "OPL_FLEET_STATE_ROOT": str(state),
                    "OPL_FLOW_ROOT": str(REPO_ROOT),
                }
                cp = subprocess.run([sys.executable, str(SCRIPT), "workload", "health", "--no-auto-wol"], text=True, capture_output=True, env=env, check=True)
                doc = json.loads(cp.stdout)
                self.assertEqual(doc["schema"], "opl_fleet_workload_health.v1")
                self.assertTrue(doc["all_online_workbench_sha_consistent"])
                by_id = {n["autocast_node_id"]: n for n in doc["nodes"]}
                self.assertEqual(by_id["ws-ctrl"]["status"], "online")
                self.assertEqual(by_id["ws-m4max"]["status"], "offline_ephemeral")
                self.assertTrue((state / "controller/lease_snapshot.json").is_file())

                cp_sync = subprocess.run([sys.executable, str(SCRIPT), "workload", "sync", "renderd"], text=True, capture_output=True, env=env, check=True)
                sdoc = json.loads(cp_sync.stdout)
                acts = {a["node_id"]: a["action"] for a in sdoc["actions"]}
                self.assertEqual(acts["ctrl-node"], "noop_in_sync")
                self.assertEqual(acts["ephem-laptop"], "skip_offline")
        finally:
            srv.shutdown()
            srv.server_close()
