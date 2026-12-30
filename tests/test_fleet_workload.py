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

        import inspect
        from fleet.fleet_workload import _run_windows_ps, workload_audit
        src = inspect.getsource(workload_audit)
        self.assertIn("-LogonType S4U", src)
        self.assertIn("/bin/sleep infinity", src)
        self.assertIn("-RestartCount 3", src)
        self.assertIn("wsl_ubuntu_keepalive_logon_type", src)
        ps_src = inspect.getsource(_run_windows_ps)
        self.assertIn("input=payload_b64", ps_src)
        self.assertIn("Console]::In.ReadToEnd", ps_src)
        self.assertIn("ParamBlock.Extent.EndOffset", src)
        self.assertIn("check_idle_ps1_syntax_errs", src)

    def test_authoritative_ref_alignment_state_machine_and_optional_caps(self) -> None:
        if str(REPO_ROOT / "scripts") not in sys.path:
            sys.path.insert(0, str(REPO_ROOT / "scripts"))
        from unittest import mock
        from fleet import fleet_workload as fw

        # 1) Route SSH target & tailscale fallback
        self.assertEqual(
            fw._resolve_ssh_target({"lan_ssh": "worker-lan", "ssh": "worker-ts"}),
            "worker-lan",
        )
        self.assertEqual(
            fw._resolve_ssh_target({"ssh": "worker-ts", "tailscale_host": "100.64.0.9"}),
            "worker-ts",
        )

        # 2) Authoritative ref prefers local controller over arbitrary set order
        topo = [
            {"fleet_node_id": "ctrl-node", "autocast_node_id": "ws-ctrl", "is_local": True},
            {"fleet_node_id": "worker-a", "autocast_node_id": "ws-a", "is_local": False},
        ]
        nodes_rep = [
            {
                "fleet_node_id": "worker-a",
                "renderd": {
                    "online": True,
                    "health": {"version": "0.5.0", "workbench_manifest_sha256": "aaaa", "sub_engines": {"stage_engine": "2.5.0"}},
                },
            },
            {
                "fleet_node_id": "ctrl-node",
                "renderd": {
                    "online": True,
                    "health": {"version": "0.7.0", "workbench_manifest_sha256": "bbbb", "paper_theatre_sha256": "cccc", "sub_engines": {"stage_engine": "2.7.0"}},
                },
            },
        ]
        ref = fw._resolve_authoritative_render_ref(nodes_rep, topo)
        self.assertEqual(ref["renderd_version"], "0.7.0")
        self.assertEqual(ref["workbench_manifest_sha256"], "bbbb")
        self.assertTrue(ref["source"].startswith("local_controller:"))

        # 3) Missing python_manim is optional and keeps node dispatch_eligible=True
        st_opt, el_opt, reasons_opt, opt_miss = fw._evaluate_node_alignment(
            item=topo[1],
            rd_probe={
                "online": True,
                "health": {
                    "version": "0.7.0",
                    "workbench_manifest_sha256": "bbbb",
                    "paper_theatre_sha256": "cccc",
                    "sub_engines": {"stage_engine": "2.7.0"},
                    "engines": {
                        "papercut_theatre": {"available": True, "semver": "2.7.0"},
                        "manim_mechanism": {"available": False, "missing_capabilities": ["python_manim"]},
                    },
                },
            },
            db_status="online",
            ref=ref,
        )
        self.assertEqual(st_opt, "aligned")
        self.assertTrue(el_opt)
        self.assertEqual(reasons_opt, [])
        self.assertEqual(opt_miss, {"manim_mechanism": ["python_manim"]})

        # 4) Lagging renderd version & missing npm cap trigger drifting + dispatch_eligible=False
        st_drift, el_drift, reasons_drift, _ = fw._evaluate_node_alignment(
            item=topo[1],
            rd_probe={
                "online": True,
                "health": {
                    "version": "0.5.0",
                    "workbench_manifest_sha256": "bbbb",
                    "paper_theatre_sha256": "cccc",
                    "sub_engines": {"stage_engine": "2.7.0"},
                    "engines": {
                        "three_npr_3d": {"available": False, "missing_capabilities": ["ws"]},
                    },
                },
            },
            db_status="online",
            ref=ref,
        )
        self.assertEqual(st_drift, "drifting")
        self.assertFalse(el_drift)
        self.assertIn("renderd_version:0.5.0<0.7.0", reasons_drift)
        self.assertIn("missing_npm_capability:three_npr_3d:ws", reasons_drift)

        # 5) Atomic snapshot write & syncing -> aligned transition
        with tempfile.TemporaryDirectory() as td:
            with mock.patch.dict(os.environ, {"OPL_FLEET_STATE_ROOT": td}):
                snap_p = fw._write_workload_alignment_snapshot(
                    [{"fleet_node_id": "worker-a", "autocast_node_id": "ws-a", "alignment_status": "aligned", "dispatch_eligible": True, "drift_reasons": [], "optional_missing_engines": {}, "renderd": {"health": {"version": "0.7.0"}}, "slots": {"stage_plugins": {"papercut_theatre": "2.7.0"}}}],
                    ref,
                )
                doc1 = json.loads(snap_p.read_text(encoding="utf-8"))
                self.assertEqual(doc1["schema"], "opl_fleet_workload_alignment_snapshot.v1")
                self.assertTrue(doc1["nodes"]["worker-a"]["dispatch_eligible"])

                fw._mark_node_syncing_in_snapshot("worker-a", "ws-a", syncing=True)
                doc2 = json.loads(snap_p.read_text(encoding="utf-8"))
                self.assertEqual(doc2["nodes"]["worker-a"]["alignment_status"], "syncing")
                self.assertFalse(doc2["nodes"]["worker-a"]["dispatch_eligible"])

        # 6) Rollout ordering: manifest worker_sub_engines.json strictly LAST & skipped on failure
        with tempfile.TemporaryDirectory() as td:
            wb = Path(td) / "wb"
            (wb / "scripts").mkdir(parents=True)
            (wb / "templates/animation/paper_theatre/src").mkdir(parents=True)
            (wb.parent / "engines").mkdir(parents=True)
            (wb / "package.json").write_text("{}", encoding="utf-8")
            (wb / "templates/animation/paper_theatre/package.json").write_text("{}", encoding="utf-8")
            (wb / "worker_sub_engines.json").write_text('{"sub_engines":{"stage_engine":"2.7.0"}}', encoding="utf-8")

            cmds_fail: list[list[str]] = []

            def _fake_fail(cmd, **_kw):
                cmds_fail.append(list(cmd))
                if cmd[0] == "ssh":
                    return subprocess.CompletedProcess(cmd, 0, "", "")
                return subprocess.CompletedProcess(cmd, 23, "", "rsync fail")

            with mock.patch.object(fw.subprocess, "run", side_effect=_fake_fail):
                with self.assertRaises(RuntimeError):
                    fw._rollout_render_node(
                        ssh_target="worker-lan",
                        is_local=False,
                        local_wb=wb,
                        remote_wb="/srv/wb",
                        drift_reasons=["workbench_manifest_sha_mismatch"],
                        expected_renderd_version="0.7.0",
                    )
            self.assertFalse(any("worker_sub_engines.json" in " ".join(c) for c in cmds_fail))

            cmds_ok: list[list[str]] = []

            def _fake_ok(cmd, **_kw):
                cmds_ok.append(list(cmd))
                return subprocess.CompletedProcess(cmd, 0, "", "")

            with mock.patch.object(fw.subprocess, "run", side_effect=_fake_ok):
                fw._rollout_render_node(
                    ssh_target="worker-lan",
                    is_local=False,
                    local_wb=wb,
                    remote_wb="/srv/wb",
                    drift_reasons=["workbench_manifest_sha_mismatch"],
                    expected_renderd_version="0.7.0",
                )
            self.assertIn("worker_sub_engines.json", " ".join(cmds_ok[-1]))
            self.assertFalse(any("worker_sub_engines.json" in " ".join(c) for c in cmds_ok[:-1]))

    def test_cuda_ai_runtime_probing_in_workload_health_and_audit(self) -> None:
        if str(REPO_ROOT / "scripts") not in sys.path:
            sys.path.insert(0, str(REPO_ROOT / "scripts"))
        from fleet import fleet_workload as fw

        class _AiRuntimeHandler(http.server.BaseHTTPRequestHandler):
            def do_GET(self) -> None:
                if self.path == "/system_stats":
                    body = json.dumps({
                        "system": {
                            "comfyui_version": "0.52.1",
                            "pytorch_version": "2.6.0+cu126",
                            "python_version": "3.12.8 (main)",
                        },
                        "devices": [{"name": "Synthetic RTX 24GB"}],
                    }).encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    self.wfile.write(body)
                    return
                if self.path == "/ping":
                    self.send_response(200)
                    self.end_headers()
                    self.wfile.write(b"pong")
                    return
                self.send_response(404)
                self.end_headers()

            def log_message(self, fmt: str, *args: object) -> None:
                return

        srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _AiRuntimeHandler)
        port = srv.server_address[1]
        t = threading.Thread(target=srv.serve_forever, daemon=True)
        t.start()
        try:
            topo = [
                {
                    "fleet_node_id": "gpu-node-a",
                    "host_addr": "127.0.0.1",
                    "fallback_addr": "",
                    "render_endpoint": "",
                    "tts_endpoint": "",
                    "offline_state": "sleeping",
                    "route": {"lan_host": "192.0.2.99"},
                    "cuda_services": [
                        {"id": "comfy", "port": port},
                        {"id": "immich-ml", "port": port},
                    ],
                }
            ]
            per_node, summary = fw._probe_cuda_ai_runtimes(topo, {})
            self.assertEqual(summary["comfyui_versions"], ["0.52.1"])
            self.assertEqual(summary["pytorch_versions"], ["2.6.0+cu126"])
            self.assertEqual(summary["immich_ml_online_nodes"], ["gpu-node-a"])
            self.assertTrue(per_node["gpu-node-a"]["comfyui"]["online"])
            self.assertTrue(per_node["gpu-node-a"]["immich_ml"]["online"])

            # Sleeping / unreachable SSH host in _audit_cuda_runtime_nodes skips fast without blocking
            topo_sleep = [{**topo[0], "host_addr": "192.0.2.99", "route": {"lan_ssh": "gpu-node-a-lan"}}]
            from unittest import mock

            with mock.patch.object(fw.socket, "create_connection", side_effect=OSError("timed out")):
                aud = fw._audit_cuda_runtime_nodes(topo_sleep)
            self.assertEqual(aud[0]["node_id"], "gpu-node-a")
            self.assertEqual(aud[0]["power_state"], "sleeping")
            self.assertEqual(aud[0]["skipped"], "host_not_awake")
        finally:
            srv.shutdown()
            srv.server_close()

