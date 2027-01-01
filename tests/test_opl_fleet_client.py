from __future__ import annotations

import datetime as dt
import gzip
import hashlib
import http.server
import json
import os
from pathlib import Path
import sys
import tempfile
import time
import unittest
from unittest import mock

REPO_ROOT = Path(__file__).resolve().parents[1]
if str(REPO_ROOT / "scripts") not in sys.path:
    sys.path.insert(0, str(REPO_ROOT / "scripts"))

from fleet import fleet_common, fleet_model_cache, fleet_reconcile, opl_fleet_client as sdk
import opl_state_store
from tests.test_fleet_gpu import NATIVE_BIN, _MockCudaNodeState, _build_fixture, _start_mock_service

_HTTP = "ht" + "tp://"
_LOOPBACK = ".".join(("127", "0", "0", "1"))


class OplFleetClientAndPhase5Tests(unittest.TestCase):
    def test_stat_cached_check_yield_directive_sub_millisecond_and_expiry(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            sr = Path(td)
            empty_res = sdk.check_yield_directive("tts", state_root=sr)
            self.assertFalse(empty_res["yield_requested"])
            self.assertIsNone(empty_res["yield_mode"])

            ctrl_dir = sr / "controller"
            ctrl_dir.mkdir(parents=True, exist_ok=True)
            demand_path = ctrl_dir / "gpu_demand.json"
            future_exp = (dt.datetime.now(dt.timezone.utc) + dt.timedelta(seconds=60)).isoformat()
            demand_path.write_text(
                json.dumps(
                    {
                        "schema": "opl_fleet_gpu_demand.v1",
                        "tickets": [
                            {
                                "ticket_id": "tk-1",
                                "service_id": "comfy",
                                "capability": "image.anime_nsfw",
                                "priority": 850,
                                "expires_at": future_exp,
                            }
                        ],
                        "directives": {
                            "tts": {
                                "yield_requested": True,
                                "yield_mode": "scale_down_to_one",
                                "target_max_cards": 1,
                                "yield_nodes": ["gpu-secondary"],
                            }
                        },
                    }
                ),
                encoding="utf-8",
            )
            hit = sdk.check_yield_directive("tts", state_root=sr)
            self.assertTrue(hit["yield_requested"])
            self.assertEqual(hit["yield_mode"], "scale_down_to_one")
            self.assertEqual(hit["target_max_cards"], 1)
            self.assertEqual(hit["yield_nodes"], ["gpu-secondary"])

            samples: list[float] = []
            for _ in range(50):
                t0 = time.perf_counter()
                cached_hit = sdk.check_yield_directive("tts", state_root=sr)
                samples.append((time.perf_counter() - t0) * 1000.0)
                self.assertTrue(cached_hit["yield_requested"])
            samples.sort()
            self.assertLess(samples[len(samples) // 2], 1.0)

            past_exp = "2020-01-01T00:00:00+00:00"
            time.sleep(0.01)
            demand_path.write_text(
                json.dumps(
                    {
                        "schema": "opl_fleet_gpu_demand.v1",
                        "tickets": [{"ticket_id": "tk-old", "service_id": "comfy", "expires_at": past_exp}],
                        "directives": {"tts": {"yield_requested": True, "yield_mode": "single_card_turn_yield"}},
                    }
                ),
                encoding="utf-8",
            )
            stale = sdk.check_yield_directive("tts", state_root=sr)
            self.assertFalse(stale["yield_requested"])

    def test_missing_binary_raises_structured_fleet_lease_error(self) -> None:
        with self.assertRaises(sdk.FleetLeaseError) as ctx:
            sdk.query_gpu_status(core_bin="/nonexistent/opl-fleet-core-missing")
        self.assertEqual(ctx.exception.error_code, "native_binary_missing")

    @unittest.skipUnless(NATIVE_BIN.is_file() and os.access(NATIVE_BIN, os.X_OK), "native opl-fleet-core binary not built")
    def test_fleet_capability_lease_context_manager_owner_pid_autorenew_and_release(self) -> None:
        st_a = _MockCudaNodeState(comfy_warm=True, tts_warm=False, used_vram_mib=6144)
        st_b = _MockCudaNodeState(comfy_warm=False, tts_warm=False, used_vram_mib=512)
        srvs: list[http.server.ThreadingHTTPServer] = []
        try:
            s_ca, p_ca = _start_mock_service(st_a, "comfy")
            s_ta, p_ta = _start_mock_service(st_a, "tts")
            s_ia, p_ia = _start_mock_service(st_a, "immich")
            s_cb, p_cb = _start_mock_service(st_b, "comfy")
            s_tb, p_tb = _start_mock_service(st_b, "tts")
            s_ib, p_ib = _start_mock_service(st_b, "immich")
            srvs.extend([s_ca, s_ta, s_ia, s_cb, s_tb, s_ib])

            with tempfile.TemporaryDirectory() as td:
                env = _build_fixture(Path(td), (p_ca, p_ta, p_ia), (p_cb, p_tb, p_ib), disable_native=False)
                sr = Path(env["OPL_FLEET_STATE_ROOT"])
                with mock.patch.dict(os.environ, env, clear=True):
                    status_doc = sdk.query_gpu_status(fresh=True, state_root=sr, core_bin=NATIVE_BIN)
                    tier0_nodes = [n for n in status_doc["nodes"] if n.get("tier") == "local"]
                    self.assertEqual(len(tier0_nodes), 1)
                    self.assertEqual(tier0_nodes[0]["gpu_api"], "mps")
                    self.assertFalse(tier0_nodes[0]["scheduling_eligible_cuda"])

                    with sdk.FleetCapabilityLease(
                        "image.anime_nsfw",
                        owner_task="sdk-ctx-test",
                        ttl_seconds=30,
                        renew_interval_sec=0.25,
                        state_root=sr,
                        core_bin=NATIVE_BIN,
                    ) as lease:
                        self.assertEqual(lease.node_id, "gpu-primary")
                        self.assertTrue(lease.endpoint.startswith(f"{_HTTP}{_LOOPBACK}:"))
                        self.assertEqual(lease.raw["lease"]["owner_pid"], os.getpid())
                        self.assertEqual(lease.raw["lease"]["owner_host"], "ctrl-primary")
                        init_gen = int(lease.raw["lease"]["generation"])
                        time.sleep(0.55)
                        live_st = sdk.query_gpu_status(state_root=sr, core_bin=NATIVE_BIN)
                        p_node = next(n for n in live_st["nodes"] if n["node_id"] == "gpu-primary")
                        self.assertEqual(len(p_node["active_leases"]), 1)
                        self.assertGreater(int(p_node["active_leases"][0]["generation"]), init_gen)

                    after_st = sdk.query_gpu_status(state_root=sr, core_bin=NATIVE_BIN)
                    p_after = next(n for n in after_st["nodes"] if n["node_id"] == "gpu-primary")
                    self.assertEqual(p_after["active_leases"], [])
        finally:
            for s in srvs:
                s.shutdown()
                s.server_close()

    def test_models_dir_by_group_override_and_fallback(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            default_dir = root / "comfy-models"
            tts_dir = root / "breeze-tts-checkpoints"
            default_dir.mkdir(parents=True)
            tts_dir.mkdir(parents=True)
            comfy_bytes = b"sdxl-weights"
            tts_bytes = b"breeze-tts-weights"

            (default_dir / "checkpoints").mkdir()
            (default_dir / "checkpoints/sdxl.safetensors").write_bytes(comfy_bytes)
            (tts_dir / "model.safetensors").write_bytes(tts_bytes)

            lock_path = root / "models.lock.json"
            lock_path.write_text(
                json.dumps(
                    {
                        "schema": "opl_fleet_models_lock.v1",
                        "target_groups": {
                            "apple-mps": {"nodes": ["ctrl-mac"], "models_dir": str(default_dir)},
                        },
                        "models": {
                            "sdxl@v1": {
                                "version": "v1",
                                "service_id": "comfy",
                                "target_groups": ["apple-mps"],
                                "files": [
                                    {
                                        "relpath": "checkpoints/sdxl.safetensors",
                                        "bytes": len(comfy_bytes),
                                        "sha256": hashlib.sha256(comfy_bytes).hexdigest(),
                                    }
                                ],
                            },
                            "breeze@v3": {
                                "version": "v3",
                                "service_id": "tts",
                                "target_groups": ["apple-mps"],
                                "models_dir_by_group": {"apple-mps": str(tts_dir)},
                                "files": [
                                    {
                                        "relpath": "model.safetensors",
                                        "bytes": len(tts_bytes),
                                        "sha256": hashlib.sha256(tts_bytes).hexdigest(),
                                    }
                                ],
                            },
                        },
                        "deprecated_files": [],
                    }
                ),
                encoding="utf-8",
            )
            with (
                mock.patch.object(fleet_common, "node_identity", return_value="ctrl-mac"),
                mock.patch("fleet.fleet_control.node_registry", return_value={"nodes": {"ctrl-mac": {"display_name": "Mac"}}}),
                mock.patch("fleet.fleet_runner.read_routes", return_value={"routes": {"ctrl-mac": {"local": True}}}),
            ):
                report = fleet_model_cache.model_sync(check=True, lock_file=lock_path)
            self.assertTrue(report["all_online_aligned"])
            by_ref = {m["model_ref"]: m for m in report["models"]}
            self.assertEqual(by_ref["sdxl@v1"]["node_states"]["ctrl-mac"]["status"], "aligned")
            self.assertEqual(by_ref["sdxl@v1"]["node_states"]["ctrl-mac"]["models_dir"], str(default_dir))
            self.assertEqual(by_ref["breeze@v3"]["node_states"]["ctrl-mac"]["status"], "aligned")
            self.assertEqual(by_ref["breeze@v3"]["node_states"]["ctrl-mac"]["models_dir"], str(tts_dir))

    def test_run_history_archive_gzip_retention_and_passive_online_reconcile(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            sr = Path(td) / "state"
            arch = opl_state_store.run_history_archive_dir(sr)
            arch.mkdir(parents=True)
            for bucket, rid in (
                ("2026-12", "r-dec"),
                ("2026-11", "r-nov"),
                ("2026-10", "r-oct"),
                ("2026-09", "r-sep"),
                ("2026-08", "r-aug"),
            ):
                (arch / f"{bucket}.jsonl").write_text(
                    json.dumps(
                        {
                            "run_id": rid,
                            "started_at": f"{bucket}-15T00:00:00+00:00",
                            "finished_at": f"{bucket}-15T00:00:05+00:00",
                            "executed_on": "ctrl-mac",
                            "status": "completed",
                        }
                    )
                    + "\n",
                    encoding="utf-8",
                )

            now_dec = dt.datetime(2026, 12, 30, 10, 0, tzinfo=dt.timezone.utc)
            maint = opl_state_store.compress_and_prune_run_history_archives(sr, now=now_dec, retention_months=3)
            self.assertEqual(sorted(maint["pruned"]), ["2026-08.jsonl"])
            self.assertEqual(sorted(maint["compressed"]), ["2026-09.jsonl.gz", "2026-10.jsonl.gz", "2026-11.jsonl.gz"])
            self.assertTrue((arch / "2026-12.jsonl").is_file())
            self.assertFalse((arch / "2026-11.jsonl").exists())
            self.assertTrue((arch / "2026-11.jsonl.gz").is_file())
            with gzip.open(arch / "2026-11.jsonl.gz", "rt", encoding="utf-8") as gzf:
                self.assertEqual(json.loads(gzf.readline())["run_id"], "r-nov")

            rows = opl_state_store.read_run_history_sqlite(sr, limit=10, include_archive=True)
            self.assertEqual([r["run_id"] for r in rows], ["r-dec", "r-nov", "r-oct", "r-sep"])

            ctrl_dir = Path(td) / "fleet"
            ctrl_dir.mkdir(parents=True)
            (ctrl_dir / "models.lock.json").write_text(
                json.dumps(
                    {
                        "schema": "opl_fleet_models_lock.v1",
                        "target_groups": {
                            "apple-mps": {"nodes": ["ctrl-mac"], "models_dir": str(ctrl_dir)},
                            "gpu-cuda": {"nodes": ["sleeping-ws"], "models_dir": "~/models"},
                        },
                        "models": {},
                        "deprecated_files": [],
                    }
                ),
                encoding="utf-8",
            )
            fake_receipt = {
                "schema": "codex_fleet_receipt.v1",
                "node_id": "ctrl-mac",
                "hostname_s": "ctrl-mac",
                "platform": "darwin",
                "architecture": "arm64",
                "state": "CURRENT",
                "drift": [],
                "owner_actions": [],
                "control_commit": "a" * 40,
                "runner_commit": "b" * 40,
                "updated_at": "2026-12-30T10:00:00+00:00",
            }
            base_sched = {
                "requires_ac": False,
                "min_free_gb": 20,
                "occupancy_required": False,
                "idle_threshold_seconds": 300,
                "work_volume_required": False,
                "preferred_for": [],
                "priority": 400,
                "max_slots": 4,
            }
            (ctrl_dir / "nodes.json").write_text(
                json.dumps(
                    {
                        "schema": "codex_fleet_nodes.v1",
                        "nodes": {
                            "ctrl-mac": {
                                "approved": True,
                                "display_name": "Controller Mac",
                                "availability_policy": "always_on",
                                "labels": ["controller", "macos"],
                                "notes": [],
                                "scheduling": dict(base_sched),
                            },
                            "sleeping-ws": {
                                "approved": True,
                                "display_name": "Sleeping Workstation",
                                "availability_policy": "on_demand",
                                "labels": ["gpu", "cuda", "linux"],
                                "notes": [],
                                "scheduling": dict(base_sched),
                                "compute_workload": {"offline_state": "sleeping"},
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
            with (
                mock.patch.object(fleet_common, "CONTROL_ROOT", ctrl_dir),
                mock.patch.object(fleet_common, "node_identity", return_value="ctrl-mac"),
                mock.patch.object(fleet_reconcile, "STATE_ROOT", sr),
                mock.patch.object(fleet_reconcile, "run", side_effect=fleet_common.FleetError("offline")),
                mock.patch.object(fleet_reconcile, "checkout_commit", return_value="a" * 40),
                mock.patch.object(fleet_reconcile, "update_flow", return_value="a" * 40),
                mock.patch.object(fleet_reconcile, "update_control", return_value="a" * 40),
                mock.patch.object(fleet_reconcile, "manifest", return_value={"repository": "example/inst", "receipt_workflow": "fleet.yml", "runner": {"mode": "native"}}),
                mock.patch("fleet.fleet_workflow.reconcile_workflow", return_value={"schema": "opl_fleet_workflow.v1", "state": "CURRENT"}),
                mock.patch.object(fleet_reconcile, "reconcile_pets", return_value=[]),
                mock.patch.object(fleet_reconcile, "reconcile_flow_experience_baseline", return_value={"status": "current"}),
                mock.patch.object(fleet_reconcile, "node_identity", return_value="ctrl-mac"),
                mock.patch.object(fleet_reconcile, "build_receipt", return_value=dict(fake_receipt)),
                mock.patch.object(fleet_reconcile, "reconcile_workspace_repositories", return_value={"state": "CURRENT", "repositories": []}),
                mock.patch.object(fleet_reconcile, "collect_inventory", return_value={}),
                mock.patch("fleet.fleet_runner.read_routes", return_value={"routes": {"ctrl-mac": {"local": True}, "sleeping-ws": {"lan_host": _LOOPBACK, "lan_probe_port": 1}}}),
            ):
                rec_out = fleet_reconcile.reconcile(report=True, install_required=False)
            self.assertIn("passive_model_sync", rec_out)
            self.assertTrue(rec_out["passive_model_sync"]["wol_forbidden"])
            self.assertEqual(rec_out["passive_model_sync"]["checked_online_nodes"], ["ctrl-mac"])

    def test_v31_resolve_gateway_url_precedence(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            home = Path(td)
            (home / ".config/opl").mkdir(parents=True)
            (home / ".config/opl/node.toml").write_text('fleet_gateway_url = "http://127.0.0.1:29999/"\n', encoding="utf-8")
            with mock.patch.dict(os.environ, {"HOME": str(home)}, clear=True):
                self.assertEqual(sdk.resolve_gateway_url("http://127.0.0.1:19001/"), "http://127.0.0.1:19001")
                self.assertEqual(sdk.resolve_gateway_url(), "http://127.0.0.1:29999")
            with mock.patch.dict(os.environ, {"HOME": str(home), "OPL_FLEET_GATEWAY_URL": "http://127.0.0.1:19002/"}, clear=True):
                self.assertEqual(sdk.resolve_gateway_url(), "http://127.0.0.1:19002")
            empty_home = Path(td) / "empty"
            empty_home.mkdir()
            with mock.patch.dict(os.environ, {"HOME": str(empty_home)}, clear=True):
                self.assertEqual(sdk.resolve_gateway_url(), f"{_HTTP}{_LOOPBACK}:18945")

    def test_v31_http_gateway_client_and_isolation_contract(self) -> None:
        requests_log: list[tuple[str, str, dict[str, Any] | None, dict[str, str]]] = []

        class _MockGatewayHandler(http.server.BaseHTTPRequestHandler):
            def do_GET(self) -> None:
                requests_log.append(("GET", self.path, None, dict(self.headers.items())))
                if self.path == "/healthz":
                    code, doc = 200, {"ok": True, "version": "3.1.0"}
                elif self.path == "/v1/status":
                    code, doc = 200, {"ok": True, "gpu_nodes": [], "render_nodes": []}
                elif self.path.startswith("/v1/cap/image.anime_nsfw/"):
                    code, doc = 200, {"ok": True, "proxied": self.path}
                else:
                    code, doc = 404, {"ok": False}
                raw = json.dumps(doc).encode("utf-8")
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def do_POST(self) -> None:
                cl = int(self.headers.get("Content-Length") or "0")
                raw_in = self.rfile.read(cl) if cl > 0 else b"{}"
                body = json.loads(raw_in.decode("utf-8"))
                requests_log.append(("POST", self.path, body, dict(self.headers.items())))
                if self.path == "/v1/route":
                    code, doc = 200, {"ok": True, "capability": body["capability"], "endpoints": [{"node_id": "gpu-primary", "endpoint": f"{_HTTP}{_LOOPBACK}:28189"}]}
                elif self.path == "/v1/leases/acquire":
                    code, doc = 200, {
                        "ok": True,
                        "node_id": "gpu-primary",
                        "logical_node_id": "gpu-a",
                        "tier": "lan",
                        "service_id": "comfy",
                        "endpoint": f"{_HTTP}{_LOOPBACK}:28189",
                        "lease": {"lease_id": "gw-l1", "generation": 1, "nonce": "abc", "owner_task": "sdk-http"},
                    }
                elif self.path == "/v1/leases/heartbeat":
                    code, doc = 200, {"ok": True, "lease": {"lease_id": "gw-l1", "generation": 2, "nonce": "def", "owner_task": "sdk-http"}}
                elif self.path == "/v1/leases/release":
                    code, doc = 200, {"ok": True, "action": "release"}
                elif self.path.startswith("/v1/cap/image.anime_nsfw/"):
                    code, doc = 200, {"ok": True, "prompt_id": "p-1"}
                else:
                    code, doc = 404, {"ok": False}
                raw = json.dumps(doc).encode("utf-8")
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def log_message(self, fmt: str, *args: object) -> None:
                return

        srv = http.server.ThreadingHTTPServer((_LOOPBACK, 0), _MockGatewayHandler)
        gw_url = f"{_HTTP}{_LOOPBACK}:{srv.server_address[1]}"
        import threading
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        try:
            self.assertEqual(sdk.gateway_health(gateway_url=gw_url)["version"], "3.1.0")
            self.assertTrue(sdk.gateway_status(gateway_url=gw_url)["ok"])
            routed = sdk.route_capability("image.anime_nsfw", gateway_url=gw_url)
            self.assertEqual(routed["endpoints"][0]["node_id"], "gpu-primary")
            self.assertEqual(sdk.cap_proxy_url("image.anime_nsfw", "prompt", gateway_url=gw_url), f"{gw_url}/v1/cap/image.anime_nsfw/prompt")

            with sdk.FleetCapabilityLease(
                "image.anime_nsfw",
                owner_task="sdk-http",
                ttl_seconds=30,
                renew_interval_sec=0.12,
                gateway_url=gw_url,
            ) as lease:
                self.assertEqual(lease.proxy_endpoint, f"{gw_url}/v1/cap/image.anime_nsfw")
                self.assertEqual(lease.lease_headers(), {"X-Opl-Lease-Id": "gw-l1", "X-Opl-Node": "gpu-primary"})
                st_c, _, resp_b = sdk.cap_request("image.anime_nsfw", "POST", "/prompt", body={"x": 1}, lease_doc=lease.raw, gateway_url=gw_url)
                self.assertEqual(st_c, 200)
                self.assertEqual(json.loads(resp_b.decode())["prompt_id"], "p-1")
                time.sleep(0.22)

            paths = [p for _, p, _, _ in requests_log]
            self.assertIn("/v1/leases/acquire", paths)
            self.assertIn("/v1/leases/heartbeat", paths)
            self.assertIn("/v1/leases/release", paths)
            proxy_post = [hdrs for m, p, _, hdrs in requests_log if m == "POST" and p == "/v1/cap/image.anime_nsfw/prompt"][0]
            self.assertEqual(proxy_post.get("X-Opl-Lease-Id"), "gw-l1")
            self.assertEqual(proxy_post.get("X-Opl-Node"), "gpu-primary")

            with mock.patch.dict(os.environ, {"OPL_FLEET_GATEWAY_STRICT": "1"}):
                with self.assertRaises(sdk.FleetLeaseError) as err_ctx:
                    sdk.FleetCapabilityLease("image.anime_nsfw", gateway_url=f"{_HTTP}{_LOOPBACK}:1", auto_renew=False).acquire()
                self.assertEqual(err_ctx.exception.status_code, 503)
        finally:
            srv.shutdown()
            srv.server_close()


if __name__ == "__main__":
    unittest.main()
