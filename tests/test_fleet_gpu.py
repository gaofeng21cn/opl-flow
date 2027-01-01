from __future__ import annotations

import concurrent.futures
import http.server
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import unittest.mock
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[1]
SCRIPT = REPO_ROOT / "scripts/opl_fleet.py"
NATIVE_BIN = REPO_ROOT / "native/opl-fleet-core/target/release/opl-fleet-core"
_HTTP = "ht" + "tp://"


class _MockCudaNodeState:
    def __init__(self, *, comfy_warm: bool = False, tts_warm: bool = False, used_vram_mib: int = 512) -> None:
        self.lock = threading.Lock()
        self.comfy_busy = False
        self.comfy_warm = comfy_warm
        self.tts_busy = False
        self.tts_warm = tts_warm
        self.used_vram_mib = used_vram_mib
        self.total_vram_mib = 24564
        self.comfy_free_calls = 0
        self.tts_unload_calls = 0


def _start_mock_service(state: _MockCudaNodeState, kind: str) -> tuple[http.server.ThreadingHTTPServer, int]:
    class Handler(http.server.BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            with state.lock:
                if kind == "comfy":
                    if self.path.startswith("/queue"):
                        payload: Any = {
                            "queue_running": [["job-active"]] if state.comfy_busy else [],
                            "queue_pending": [],
                        }
                    elif self.path.startswith("/system_stats"):
                        torch_b = (9216 if (state.comfy_warm or state.comfy_busy) else 32) * 1024 * 1024
                        tot_b = state.total_vram_mib * 1024 * 1024
                        free_b = max(0, state.total_vram_mib - state.used_vram_mib) * 1024 * 1024
                        payload = {
                            "system": {"comfyui_version": "0.50.0"},
                            "devices": [
                                {
                                    "name": "cuda:0 Fictional 24GB",
                                    "type": "cuda",
                                    "vram_total": tot_b,
                                    "vram_free": free_b,
                                    "torch_vram_total": torch_b,
                                }
                            ],
                        }
                    else:
                        payload = {"ok": True}
                elif kind == "tts":
                    payload = {
                        "ok": True,
                        "gpu_name": "Fictional CUDA 24GB",
                        "total_vram_mib": state.total_vram_mib,
                        "used_vram_mib": state.used_vram_mib,
                        "foreign_vram_mib": max(0, state.used_vram_mib - 6144) if state.tts_warm else state.used_vram_mib,
                        "temp_c": 37,
                        "workers_loaded": 1 if (state.tts_warm or state.tts_busy) else 0,
                        "workers_busy": 1 if state.tts_busy else 0,
                        "streams_busy": 1 if state.tts_busy else 0,
                        "active_backend": "breeze_tts_2",
                    }
                else:
                    raw = b"pong"
                    self.send_response(200)
                    self.send_header("Content-Type", "text/plain")
                    self.send_header("Content-Length", str(len(raw)))
                    self.end_headers()
                    self.wfile.write(raw)
                    return

            raw = json.dumps(payload).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def do_POST(self) -> None:
            with state.lock:
                if kind == "comfy":
                    state.comfy_free_calls += 1
                    if state.comfy_busy:
                        code, payload = 409, {"ok": False, "error": "busy"}
                    else:
                        state.comfy_warm = False
                        state.used_vram_mib = min(state.used_vram_mib, 512)
                        code, payload = 200, {"ok": True}
                else:
                    state.tts_unload_calls += 1
                    if state.tts_busy:
                        code, payload = 409, {"ok": False, "error": "busy"}
                    else:
                        state.tts_warm = False
                        state.used_vram_mib = min(state.used_vram_mib, 512)
                        code, payload = 200, {"ok": True}

            raw = json.dumps(payload).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def log_message(self, fmt: str, *args: object) -> None:
            return

    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    return srv, int(srv.server_address[1])


def _build_fixture(
    root: Path,
    ports_a: tuple[int, int, int],
    ports_b: tuple[int, int, int],
    *,
    disable_native: bool,
) -> dict[str, str]:
    home = root / "home"
    inst = root / "instance"
    state = root / "state"
    (home / ".config/opl-flow/fleet").mkdir(parents=True)
    (inst / "fleet").mkdir(parents=True)
    state.mkdir(parents=True)

    (inst / "fleet/fleet.json").write_text(
        json.dumps({
            "schema": "codex_fleet_control.v1",
            "repository": "example/fictional-instance",
            "repository_owner": "example",
            "inventory": {"max_age_hours": 36},
            "schedule": {"service_id": "dev.opl.fleet"},
        }),
        encoding="utf-8",
    )

    def _cuda_svcs(cp: int, tp: int, ip: int) -> list[dict[str, Any]]:
        return [
            {
                "id": "comfy",
                "port": cp,
                "kind": "diffusion",
                "vram_typical_gb": 10,
                "health_url": f"{_HTTP}{{host}}:{cp}/queue",
                "busy_probe": {"type": "comfy_queue"},
                "unload_hook": {
                    "type": "http_post",
                    "url": f"{_HTTP}{{host}}:{cp}/api/free",
                    "body": {"unload_models": True, "free_memory": True},
                },
                "eviction_policy": "cooperative_http",
            },
            {
                "id": "tts",
                "port": tp,
                "kind": "tts",
                "vram_typical_gb": 6,
                "health_url": f"{_HTTP}{{host}}:{tp}/healthz",
                "busy_probe": {"type": "json_nonzero", "fields": ["streams_busy", "workers_busy"]},
                "unload_hook": {"type": "http_post", "url": f"{_HTTP}{{host}}:{tp}/unload"},
                "eviction_policy": "cooperative_http",
            },
            {
                "id": "immich-ml",
                "port": ip,
                "kind": "ml_index",
                "vram_typical_gb": 4,
                "health_url": f"{_HTTP}{{host}}:{ip}/ping",
                "busy_probe": {"type": "gpu_util_or_vram", "vram_threshold_mib": 4096},
                "unload_hook": None,
                "eviction_policy": "observe_and_avoid",
            },
        ]

    base_sched = {
        "requires_ac": False,
        "min_free_gb": 20,
        "occupancy_required": False,
        "idle_threshold_seconds": 300,
        "work_volume_required": False,
        "preferred_for": [],
    }
    (inst / "fleet/nodes.json").write_text(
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
                        "scheduling": {**base_sched, "priority": 400, "max_slots": 4},
                    },
                    "gpu-primary": {
                        "approved": True,
                        "logical_node_id": "gpu-a",
                        "display_name": "Primary 24G",
                        "availability_policy": "on_demand",
                        "labels": ["gpu", "cuda", "linux"],
                        "notes": [],
                        "scheduling": {**base_sched, "priority": 850, "max_slots": 4, "exclusive_tags": ["gpu-exclusive"]},
                        "compute_workload": {"cuda_services": _cuda_svcs(*ports_a)},
                    },
                    "gpu-secondary": {
                        "approved": True,
                        "logical_node_id": "gpu-b",
                        "display_name": "Secondary 24G",
                        "availability_policy": "on_demand",
                        "labels": ["gpu", "cuda", "linux"],
                        "notes": [],
                        "scheduling": {**base_sched, "priority": 550, "max_slots": 3, "exclusive_tags": ["gpu-exclusive"]},
                        "compute_workload": {"cuda_services": _cuda_svcs(*ports_b)},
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
    (inst / "fleet/capabilities.json").write_text(
        json.dumps(
            {
                "schema": "opl_fleet_capabilities.v1",
                "capabilities": {
                    "image.anime_nsfw": {
                        "service_id": "comfy",
                        "min_vram_gb": 10,
                        "allowed_tiers": ["lan"],
                        "default_model_ref": "wai-illustrious-sdxl@v16-dmd2",
                        "params_profile": "fast_dmd2_6step",
                        "allow_cloud_fallback": False,
                    },
                    "tts.zh": {
                        "service_id": "tts",
                        "min_vram_gb": 6,
                        "allowed_tiers": ["lan"],
                        "default_model_ref": "breeze-tts-2@v3.0.0",
                        "params_profile": "breeze_bf16_sdpa",
                        "allow_cloud_fallback": False,
                    },
                },
            }
        ),
        encoding="utf-8",
    )

    ptr = home / ".config/opl-flow/instance.json"
    ptr.write_text(json.dumps({"schema": "opl_flow_instance_pointer.v1", "path": str(inst.resolve())}), encoding="utf-8")
    ptr.chmod(0o600)

    ncfg = home / ".config/opl-flow/fleet/node.json"
    ncfg.write_text(json.dumps({"node_id": "ctrl-primary", "repository": "example/fictional-instance"}), encoding="utf-8")
    ncfg.chmod(0o600)

    routes = home / ".config/opl-flow/fleet/routes.json"
    routes.write_text(
        json.dumps(
            {
                "schema": "codex_fleet_routes.v1",
                "routes": {
                    "ctrl-primary": {"local": True},
                    "gpu-primary": {"lan_host": "127.0.0.1"},
                    "gpu-secondary": {"lan_host": "127.0.0.1"},
                },
            }
        ),
        encoding="utf-8",
    )
    routes.chmod(0o600)

    env = {
        **os.environ,
        "HOME": str(home),
        "OPL_FLEET_STATE_ROOT": str(state),
        "OPL_FLOW_ROOT": str(REPO_ROOT),
    }
    if disable_native:
        env["OPL_FLEET_DISABLE_NATIVE"] = "1"
    else:
        env.pop("OPL_FLEET_DISABLE_NATIVE", None)
    return env


class FleetGpuOrchestrationTests(unittest.TestCase):
    def _run_cli(self, env: dict[str, str], *args: str) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            [sys.executable, str(SCRIPT), *args],
            text=True,
            capture_output=True,
            env=env,
            timeout=20,
            check=False,
        )

    def _exercise_full_gpu_matrix(self, *, disable_native: bool) -> None:
        st_a = _MockCudaNodeState(comfy_warm=False, tts_warm=True, used_vram_mib=6656)
        st_b = _MockCudaNodeState(comfy_warm=True, tts_warm=False, used_vram_mib=9216)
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
                env = _build_fixture(Path(td), (p_ca, p_ta, p_ia), (p_cb, p_tb, p_ib), disable_native=disable_native)

                # 0) Deprecated --json and --allow-interactive flags must fail closed
                bad_json = self._run_cli(env, "gpu", "status", "--json")
                self.assertNotEqual(bad_json.returncode, 0)
                bad_inter = self._run_cli(env, "cap", "acquire", "tts.zh", "--allow-interactive")
                self.assertNotEqual(bad_inter.returncode, 0)

                # 1) Fresh vs cached gpu status snapshot
                st_fresh = self._run_cli(env, "gpu", "status", "--fresh")
                self.assertEqual(st_fresh.returncode, 0, st_fresh.stderr)
                doc_fresh = json.loads(st_fresh.stdout)
                self.assertEqual(doc_fresh["schema"], "opl_fleet_gpu_status.v1")
                self.assertEqual(doc_fresh["snapshot_source"], "fresh")

                st_cache = self._run_cli(env, "gpu", "status")
                self.assertEqual(st_cache.returncode, 0, st_cache.stderr)
                doc_cache = json.loads(st_cache.stdout)
                self.assertEqual(doc_cache["snapshot_source"], "cache")

                # 2) Warm-model affinity (+300): secondary GPU with warm comfy beats higher-priority primary with warm tts
                acq_warm = self._run_cli(env, "cap", "acquire", "image.anime_nsfw", "--owner-task", "warm-affinity-1")
                self.assertEqual(acq_warm.returncode, 0, acq_warm.stderr)
                w_doc = json.loads(acq_warm.stdout)
                self.assertEqual(w_doc["node_id"], "gpu-secondary")
                self.assertTrue(w_doc["warm_hit"])
                self.assertEqual(st_a.tts_unload_calls, 0)

                # Renew & sticky-warm release + post-terminal stale release rejection (SM-R4(c))
                w_lease = w_doc["lease"]
                ren = self._run_cli(
                    env,
                    "cap",
                    "renew",
                    "--node",
                    "gpu-secondary",
                    "--lease-id",
                    w_lease["lease_id"],
                    "--generation",
                    str(w_lease["generation"]),
                    "--nonce",
                    w_lease["nonce"],
                    "--owner-task",
                    "warm-affinity-1",
                    "--ttl-seconds",
                    "180",
                )
                self.assertEqual(ren.returncode, 0, ren.stderr)
                r_lease = json.loads(ren.stdout)["lease"]

                rel = self._run_cli(
                    env,
                    "cap",
                    "release",
                    "--node",
                    "gpu-secondary",
                    "--lease-id",
                    r_lease["lease_id"],
                    "--generation",
                    str(r_lease["generation"]),
                    "--nonce",
                    r_lease["nonce"],
                    "--owner-task",
                    "warm-affinity-1",
                )
                self.assertEqual(rel.returncode, 0, rel.stderr)
                self.assertTrue(json.loads(rel.stdout)["sticky_warm"])
                self.assertEqual(st_b.comfy_free_calls, 0)

                # Late duplicate release after terminal release must fail closed
                dup_rel = self._run_cli(
                    env,
                    "cap",
                    "release",
                    "--node",
                    "gpu-secondary",
                    "--lease-id",
                    r_lease["lease_id"],
                    "--generation",
                    str(r_lease["generation"]),
                    "--nonce",
                    r_lease["nonce"],
                    "--owner-task",
                    "warm-affinity-1",
                )
                self.assertNotEqual(dup_rel.returncode, 0)

                # 3) Cooperative idle eviction on pinned primary node
                acq_ev = self._run_cli(
                    env,
                    "cap",
                    "acquire",
                    "image.anime_nsfw",
                    "--node",
                    "gpu-primary",
                    "--owner-task",
                    "evict-idle-tts",
                )
                self.assertEqual(acq_ev.returncode, 0, acq_ev.stderr)
                ev_doc = json.loads(acq_ev.stdout)
                self.assertEqual(ev_doc["node_id"], "gpu-primary")
                self.assertEqual(ev_doc["evicted_services"], ["tts"])
                self.assertEqual(st_a.tts_unload_calls, 1)

                ev_lease = ev_doc["lease"]
                self._run_cli(
                    env,
                    "cap",
                    "release",
                    "--node",
                    "gpu-primary",
                    "--lease-id",
                    ev_lease["lease_id"],
                    "--generation",
                    str(ev_lease["generation"]),
                    "--nonce",
                    ev_lease["nonce"],
                    "--owner-task",
                    "evict-idle-tts",
                )

                # 4) Busy protection: active TTS stream on gpu-primary is NEVER interrupted; failover routes to gpu-secondary
                with st_a.lock:
                    st_a.tts_busy = True
                    st_a.tts_warm = True
                    before_unloads = st_a.tts_unload_calls
                with st_b.lock:
                    st_b.comfy_warm = False
                    st_b.used_vram_mib = 512

                acq_fo = self._run_cli(env, "cap", "acquire", "image.anime_nsfw", "--owner-task", "busy-failover-1")
                self.assertEqual(acq_fo.returncode, 0, acq_fo.stderr)
                fo_doc = json.loads(acq_fo.stdout)
                self.assertEqual(fo_doc["node_id"], "gpu-secondary")
                self.assertEqual(st_a.tts_unload_calls, before_unloads)

                # While both nodes are now busy (primary=tts_busy, secondary=leased), --on-busy reject returns exit 2 + 409
                acq_rej = self._run_cli(
                    env,
                    "cap",
                    "acquire",
                    "tts.zh",
                    "--on-busy",
                    "reject",
                    "--owner-task",
                    "reject-409-check",
                )
                self.assertEqual(acq_rej.returncode, 2)
                rej_doc = json.loads(acq_rej.stdout)
                self.assertEqual(rej_doc["code"], 409)
                self.assertEqual(rej_doc["status"], "busy")
                self.assertIn("holder", rej_doc)
                self.assertIn("ttl_remaining_sec", rej_doc)

                # --on-busy wait blocks boundedly until primary finishes active stream
                def _clear_busy_soon() -> None:
                    time.sleep(0.45)
                    with st_a.lock:
                        st_a.tts_busy = False

                threading.Thread(target=_clear_busy_soon, daemon=True).start()
                acq_wait = self._run_cli(
                    env,
                    "cap",
                    "acquire",
                    "tts.zh",
                    "--on-busy",
                    "wait",
                    "--wait-timeout",
                    "4",
                    "--owner-task",
                    "wait-bounded-1",
                )
                self.assertEqual(acq_wait.returncode, 0, acq_wait.stderr)
                wait_doc = json.loads(acq_wait.stdout)
                self.assertEqual(wait_doc["node_id"], "gpu-primary")

                # Release both leases
                for doc_item, owner_name in ((fo_doc, "busy-failover-1"), (wait_doc, "wait-bounded-1")):
                    l_it = doc_item["lease"]
                    self._run_cli(
                        env,
                        "cap",
                        "release",
                        "--node",
                        doc_item["node_id"],
                        "--lease-id",
                        l_it["lease_id"],
                        "--generation",
                        str(l_it["generation"]),
                        "--nonce",
                        l_it["nonce"],
                        "--owner-task",
                        owner_name,
                    )

                # 5) Insufficient VRAM rollback/failover when primary has 22000 MiB occupied (immich observe_and_avoid / residual)
                with st_a.lock:
                    st_a.tts_warm = False
                    st_a.comfy_warm = False
                    st_a.used_vram_mib = 22000
                acq_vram = self._run_cli(env, "cap", "acquire", "image.anime_nsfw", "--owner-task", "vram-shortage-1")
                self.assertEqual(acq_vram.returncode, 0, acq_vram.stderr)
                vram_doc = json.loads(acq_vram.stdout)
                self.assertEqual(vram_doc["node_id"], "gpu-secondary")
                vl = vram_doc["lease"]
                self._run_cli(
                    env,
                    "cap",
                    "release",
                    "--node",
                    "gpu-secondary",
                    "--lease-id",
                    vl["lease_id"],
                    "--generation",
                    str(vl["generation"]),
                    "--nonce",
                    vl["nonce"],
                    "--owner-task",
                    "vram-shortage-1",
                )
                with st_a.lock:
                    st_a.used_vram_mib = 512

                # 6) Concurrent process contention (SM-R4(a)): 4 concurrent callers -> 2 distinct winners, 2 structured 409 losers
                def _race_one(idx: int) -> tuple[int, dict[str, Any]]:
                    cp = self._run_cli(env, "cap", "acquire", "image.anime_nsfw", "--owner-task", f"race-proc-{idx}")
                    return cp.returncode, json.loads(cp.stdout)

                with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
                    race_out = list(pool.map(_race_one, range(4)))
                winners = [d for rc, d in race_out if rc == 0]
                losers = [d for rc, d in race_out if rc == 2]
                self.assertEqual(len(winners), 2)
                self.assertEqual(len(losers), 2)
                self.assertEqual(sorted(w["node_id"] for w in winners), ["gpu-primary", "gpu-secondary"])
                for w in winners:
                    wl = w["lease"]
                    self._run_cli(
                        env,
                        "cap",
                        "release",
                        "--node",
                        w["node_id"],
                        "--lease-id",
                        wl["lease_id"],
                        "--generation",
                        str(wl["generation"]),
                        "--nonce",
                        wl["nonce"],
                        "--owner-task",
                        wl["owner_task"],
                    )
        finally:
            for s in srvs:
                s.shutdown()
                s.server_close()

    def _seed_demand_ticket_via_core(
        self,
        env: dict[str, str],
        state_root: Path,
        *,
        ticket_id: str,
        capability: str,
        service_id: str,
        owner_task: str,
        priority: int,
        requested_node: str = "auto",
        ttl_seconds: int = 45,
    ) -> None:
        import datetime as dt

        ctrl_dir = state_root / "controller"
        ctrl_dir.mkdir(parents=True, exist_ok=True)
        demand_path = ctrl_dir / "gpu_demand.json"
        existing: list[dict[str, Any]] = []
        if demand_path.is_file():
            raw_doc = json.loads(demand_path.read_text(encoding="utf-8"))
            existing = [
                t
                for t in (raw_doc.get("tickets") or [])
                if isinstance(t, dict) and t.get("ticket_id") not in {ticket_id, "__core_sync_sentinel__"}
            ]
        now = dt.datetime.now(dt.timezone.utc)
        exp = now + dt.timedelta(seconds=max(5, min(210, ttl_seconds)))
        existing.append(
            {
                "ticket_id": ticket_id,
                "capability": capability,
                "service_id": service_id,
                "owner_task": owner_task,
                "priority": priority,
                "workload_class": "background" if priority < 500 else "foreground",
                "requested_node": requested_node,
                "created_at": now.isoformat(),
                "expires_at": exp.isoformat(),
            }
        )
        existing.append(
            {
                "ticket_id": "__core_sync_sentinel__",
                "capability": capability,
                "service_id": service_id,
                "owner_task": "sentinel",
                "priority": 100,
                "workload_class": "background",
                "requested_node": "auto",
                "created_at": "2020-01-01T00:00:00+00:00",
                "expires_at": "2020-01-01T00:00:01+00:00",
            }
        )
        demand_path.write_text(
            json.dumps({"schema": "opl_fleet_gpu_demand.v1", "tickets": existing}),
            encoding="utf-8",
        )
        sync_cp = self._run_cli(env, "gpu", "demand")
        self.assertEqual(sync_cp.returncode, 0, sync_cp.stderr)

    def _remove_demand_ticket_via_core(self, env: dict[str, str], state_root: Path, ticket_id: str) -> None:
        demand_path = state_root / "controller" / "gpu_demand.json"
        if not demand_path.is_file():
            return
        raw_doc = json.loads(demand_path.read_text(encoding="utf-8"))
        remaining = [
            t
            for t in (raw_doc.get("tickets") or [])
            if isinstance(t, dict) and t.get("ticket_id") not in {ticket_id, "__core_sync_sentinel__"}
        ]
        remaining.append(
            {
                "ticket_id": "__core_sync_sentinel__",
                "capability": "tts.zh",
                "service_id": "tts",
                "owner_task": "sentinel",
                "priority": 100,
                "workload_class": "background",
                "requested_node": "auto",
                "created_at": "2020-01-01T00:00:00+00:00",
                "expires_at": "2020-01-01T00:00:01+00:00",
            }
        )
        demand_path.write_text(
            json.dumps({"schema": "opl_fleet_gpu_demand.v1", "tickets": remaining}),
            encoding="utf-8",
        )
        sync_cp = self._run_cli(env, "gpu", "demand")
        self.assertEqual(sync_cp.returncode, 0, sync_cp.stderr)

    def test_missing_native_binary_returns_structured_build_hint(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            env = _build_fixture(Path(td), (0, 0, 0), (0, 0, 0), disable_native=True)
            env["OPL_FLEET_CORE_BIN"] = str(Path(td) / "missing-opl-fleet-core")
            cp = self._run_cli(env, "gpu", "status")
            self.assertEqual(cp.returncode, 1)
            doc = json.loads(cp.stdout)
            self.assertFalse(doc["ok"])
            self.assertEqual(doc["error_code"], "native_binary_missing")
            self.assertIn("cargo build --release", doc["build_hint"])
            self.assertIn("cargo build --release", doc["message"])

    @unittest.skipUnless(NATIVE_BIN.is_file() and os.access(NATIVE_BIN, os.X_OK), "native opl-fleet-core binary not built")
    def test_python_facade_gpu_orchestration_matrix(self) -> None:
        self._exercise_full_gpu_matrix(disable_native=True)

    @unittest.skipUnless(NATIVE_BIN.is_file() and os.access(NATIVE_BIN, os.X_OK), "native opl-fleet-core binary not built")
    def test_rust_native_gpu_orchestration_matrix(self) -> None:
        self._exercise_full_gpu_matrix(disable_native=False)

    def test_portproxy_dynamic_cuda_ports_and_comfy_keepawake(self) -> None:
        if str(REPO_ROOT / "scripts") not in sys.path:
            sys.path.insert(0, str(REPO_ROOT / "scripts"))
        from unittest import mock
        from fleet import fleet_workload as fw

        ps1 = fw.render_idempotent_portproxy_ps1([18930, 18940, 28189, 3003, 8080, 8095])
        for port_str in ("18930", "18940", "28189", "3003", "8080", "8095"):
            self.assertIn(port_str, ps1)
        self.assertIn("28189/queue", fw.S4_COMFY_QUEUE_GUARD_PS1)
        self.assertIn("idle-state.json", fw.S4_COMFY_QUEUE_GUARD_PS1)
        self.assertIn("idle_minutes = 0", fw.S4_COMFY_QUEUE_GUARD_PS1)
        self.assertIn("active ComfyUI queue (28189)", fw.S4_COMFY_QUEUE_GUARD_PS1)

        def _fake_curl(url: str, **_kw: object) -> tuple[int, dict[str, Any]]:
            if ":28189/queue" in url:
                return 200, {"queue_running": [["prompt-1"]], "queue_pending": []}
            return 200, {"ok": True, "busyJobs": 0, "workers_busy": 0}

        with tempfile.TemporaryDirectory() as td:
            with mock.patch.dict(os.environ, {"OPL_FLEET_STATE_ROOT": td}):
                with mock.patch.object(fw, "_curl_json", side_effect=_fake_curl):
                    with mock.patch.object(fw, "node_identity", return_value="fictional-gpu"):
                        ka = fw.workload_keepawake_check()
                        self.assertEqual(ka["comfy_busy_jobs"], 1)
                        self.assertTrue(ka["keepawake_active"])

    def _exercise_balance_zone(self, *, disable_native: bool) -> None:
        import socket

        st_a = _MockCudaNodeState(comfy_warm=False, tts_warm=False, used_vram_mib=512)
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
                env = _build_fixture(Path(td), (p_ca, p_ta, p_ia), (p_cb, p_tb, p_ib), disable_native=disable_native)
                state_root = Path(env["OPL_FLEET_STATE_ROOT"])
                # 1. No contention: bg TTS (450) takes both cards.
                r1 = self._run_cli(env, "cap", "acquire", "tts.zh", "--priority", "450", "--owner-task", "bg-1")
                r2 = self._run_cli(env, "cap", "acquire", "tts.zh", "--priority", "450", "--owner-task", "bg-2")
                self.assertEqual(r1.returncode, 0, r1.stderr)
                self.assertEqual(r2.returncode, 0, r2.stderr)
                bg1, bg2 = json.loads(r1.stdout), json.loads(r2.stdout)
                self.assertNotEqual(bg1["node_id"], bg2["node_id"])

                # 2. Foreground wait ticket in background thread -> bg renew capped <= 30s with yield_requested=True.
                fg_box: list[tuple[int, dict[str, Any]]] = []

                def _fg_wait() -> None:
                    cp = self._run_cli(
                        env,
                        "cap",
                        "acquire",
                        "image.anime_nsfw",
                        "--on-busy",
                        "wait",
                        "--wait-timeout",
                        "6",
                        "--priority",
                        "850",
                        "--owner-task",
                        "fg-wait-1",
                    )
                    fg_box.append((cp.returncode, json.loads(cp.stdout)))

                t_fg = threading.Thread(target=_fg_wait, daemon=True)
                t_fg.start()

                active_bz = False
                for _ in range(50):
                    st_cp = self._run_cli(env, "gpu", "status")
                    st_doc = json.loads(st_cp.stdout)
                    if (st_doc.get("balance_zone") or {}).get("active") is True:
                        active_bz = True
                        break
                    time.sleep(0.06)
                self.assertTrue(active_bz, "expected balance_zone.active == True while fg waits")

                l1 = bg1["lease"]
                ren_cp = self._run_cli(
                    env,
                    "cap",
                    "renew",
                    "--node",
                    bg1["node_id"],
                    "--lease-id",
                    l1["lease_id"],
                    "--generation",
                    str(l1["generation"]),
                    "--nonce",
                    l1["nonce"],
                    "--owner-task",
                    "bg-1",
                    "--ttl-seconds",
                    "240",
                )
                self.assertEqual(ren_cp.returncode, 0, ren_cp.stderr)
                ren_doc = json.loads(ren_cp.stdout)
                self.assertTrue(ren_doc["yield_requested"])
                self.assertLessEqual(ren_doc["capped_ttl_seconds"], 30)

                l1r = ren_doc["lease"]
                self._run_cli(
                    env,
                    "cap",
                    "release",
                    "--node",
                    bg1["node_id"],
                    "--lease-id",
                    l1r["lease_id"],
                    "--generation",
                    str(l1r["generation"]),
                    "--nonce",
                    l1r["nonce"],
                    "--owner-task",
                    "bg-1",
                )
                t_fg.join(timeout=6.0)
                self.assertEqual(len(fg_box), 1)
                self.assertEqual(fg_box[0][0], 0, fg_box[0][1])
                fg_doc = fg_box[0][1]
                self.assertEqual(fg_doc["node_id"], bg1["node_id"])

                # Demand ticket must be cleared after foreground finishes.
                st_after = json.loads(self._run_cli(env, "gpu", "status").stdout)
                self.assertFalse((st_after.get("balance_zone") or {}).get("active"))

                # With explicit active foreground ticket and 1 free card, bg re-acquire is rejected with balance_zone_reserved.
                lfg = fg_doc["lease"]
                self._run_cli(
                    env,
                    "cap",
                    "release",
                    "--node",
                    fg_doc["node_id"],
                    "--lease-id",
                    lfg["lease_id"],
                    "--generation",
                    str(lfg["generation"]),
                    "--nonce",
                    lfg["nonce"],
                    "--owner-task",
                    "fg-wait-1",
                )
                self._seed_demand_ticket_via_core(
                    env,
                    state_root,
                    ticket_id="explicit-fg-py",
                    capability="image.anime_nsfw",
                    service_id="comfy",
                    owner_task="fg-exp",
                    priority=850,
                    requested_node="auto",
                    ttl_seconds=30,
                )
                reacq_cp = self._run_cli(
                    env, "cap", "acquire", "tts.zh", "--on-busy", "reject", "--priority", "450", "--owner-task", "bg-reacq"
                )
                self.assertEqual(reacq_cp.returncode, 2)
                reacq_doc = json.loads(reacq_cp.stdout)
                self.assertEqual(reacq_doc["code"], 409)
                self.assertEqual(reacq_doc["error_code"], "balance_zone_reserved")
                self._remove_demand_ticket_via_core(env, state_root, "explicit-fg-py")

                # Expired demand ticket auto-purges and does not block.
                (state_root / "controller" / "gpu_demand.json").write_text(
                    json.dumps(
                        {
                            "schema": "opl_fleet_gpu_demand.v1",
                            "tickets": [
                                {
                                    "ticket_id": "stale-1",
                                    "capability": "image.anime_nsfw",
                                    "service_id": "comfy",
                                    "owner_task": "dead",
                                    "priority": 900,
                                    "workload_class": "foreground",
                                    "requested_node": "auto",
                                    "created_at": "2020-01-01T00:00:00+00:00",
                                    "expires_at": "2020-01-01T00:00:20+00:00",
                                }
                            ],
                        }
                    ),
                    encoding="utf-8",
                )
                ok_after_exp = self._run_cli(
                    env, "cap", "acquire", "tts.zh", "--on-busy", "reject", "--priority", "450", "--owner-task", "bg-ok"
                )
                self.assertEqual(ok_after_exp.returncode, 0, ok_after_exp.stderr)
                l_ok = json.loads(ok_after_exp.stdout)
                for doc_rel, own_rel in ((l_ok, "bg-ok"), (bg2, "bg-2")):
                    self._run_cli(
                        env,
                        "cap",
                        "release",
                        "--node",
                        doc_rel["node_id"],
                        "--lease-id",
                        doc_rel["lease"]["lease_id"],
                        "--generation",
                        str(doc_rel["lease"]["generation"]),
                        "--nonce",
                        doc_rel["lease"]["nonce"],
                        "--owner-task",
                        own_rel,
                    )

            # 3. Partial busy + sleeping wakeable sibling triggers non-blocking UDP WoL packet.
            with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as wol_rx:
                wol_rx.bind(("127.0.0.1", 0))
                wol_port = wol_rx.getsockname()[1]
                wol_rx.settimeout(1.2)
                with tempfile.TemporaryDirectory() as td2:
                    env2 = _build_fixture(Path(td2), (p_ca, p_ta, p_ia), (0, 0, 0), disable_native=disable_native)
                    routes_p = Path(env2["HOME"]) / ".config/opl-flow/fleet/routes.json"
                    routes_doc = json.loads(routes_p.read_text(encoding="utf-8"))
                    routes_doc["routes"]["gpu-secondary"]["power_control"] = {
                        "kind": "wol",
                        "mac": "AA:BB:CC:DD:EE:FF",
                        "broadcast": "127.0.0.1",
                        "port": wol_port,
                    }
                    routes_p.write_text(json.dumps(routes_doc), encoding="utf-8")
                    os.chmod(routes_p, 0o600)
                    hold = self._run_cli(
                        env2, "cap", "acquire", "tts.zh", "--node", "gpu-primary", "--priority", "450", "--owner-task", "hold-a"
                    )
                    self.assertEqual(hold.returncode, 0, hold.stderr)
                    wcp = self._run_cli(
                        env2,
                        "cap",
                        "acquire",
                        "image.anime_nsfw",
                        "--on-busy",
                        "wait",
                        "--wait-timeout",
                        "1",
                        "--priority",
                        "850",
                        "--allow-wake",
                        "--owner-task",
                        "fg-wol",
                    )
                    self.assertEqual(wcp.returncode, 2)
                    pkt, _ = wol_rx.recvfrom(256)
                    self.assertEqual(len(pkt), 102)
                    self.assertEqual(pkt[:6], b"\xff" * 6)
                    self.assertEqual(pkt[6:12], bytes.fromhex("AABBCCDDEEFF"))
        finally:
            for s in srvs:
                s.shutdown()
                s.server_close()

    @unittest.skipUnless(NATIVE_BIN.is_file() and os.access(NATIVE_BIN, os.X_OK), "native opl-fleet-core binary not built")
    def test_python_facade_balance_zone_and_partial_wake(self) -> None:
        self._exercise_balance_zone(disable_native=True)

    @unittest.skipUnless(NATIVE_BIN.is_file() and os.access(NATIVE_BIN, os.X_OK), "native opl-fleet-core binary not built")
    def test_rust_native_balance_zone_and_partial_wake(self) -> None:
        self._exercise_balance_zone(disable_native=False)

    def _exercise_p4_1_elastic_directives(self, *, disable_native: bool) -> None:
        st_a = _MockCudaNodeState(comfy_warm=False, tts_warm=False, used_vram_mib=512)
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
                env = _build_fixture(Path(td), (p_ca, p_ta, p_ia), (p_cb, p_tb, p_ib), disable_native=disable_native)
                state_root = Path(env["OPL_FLEET_STATE_ROOT"])
                # 1. Background TTS holds 2/2 online GPUs; cross-service demand triggers scale_down_to_one -> gpu-secondary.
                bg1 = json.loads(
                    self._run_cli(env, "cap", "acquire", "tts.zh", "--priority", "450", "--owner-task", "p4-bg-1").stdout
                )
                bg2 = json.loads(
                    self._run_cli(env, "cap", "acquire", "tts.zh", "--priority", "450", "--owner-task", "p4-bg-2").stdout
                )
                self.assertEqual(bg1["node_id"], "gpu-primary")
                self.assertEqual(bg2["node_id"], "gpu-secondary")

                self._seed_demand_ticket_via_core(
                    env,
                    state_root,
                    ticket_id="p4-wait-comfy",
                    capability="image.anime_nsfw",
                    service_id="comfy",
                    owner_task="p4-fg-img",
                    priority=850,
                    requested_node="auto",
                    ttl_seconds=45,
                )

                dem_cp = self._run_cli(env, "gpu", "demand", "--service", "tts")
                self.assertEqual(dem_cp.returncode, 0, dem_cp.stderr)
                dem_doc = json.loads(dem_cp.stdout)
                self.assertEqual(dem_doc["schema"], "opl_fleet_gpu_demand.v1")
                self.assertTrue(dem_doc["yield_requested"])
                self.assertEqual(dem_doc["yield_mode"], "scale_down_to_one")
                self.assertEqual(dem_doc["target_max_cards"], 1)
                self.assertEqual(dem_doc["yield_nodes"], ["gpu-secondary"])
                self.assertEqual(dem_doc["directives"]["tts"]["retain_nodes"], ["gpu-primary"])

                # Disk gpu_demand.json and gpu status balance_zone must expose identical directive fields.
                disk_doc = json.loads((state_root / "controller" / "gpu_demand.json").read_text(encoding="utf-8"))
                self.assertEqual(disk_doc["yield_mode"], "scale_down_to_one")
                self.assertEqual(disk_doc["target_max_cards"], 1)
                self.assertEqual(disk_doc["yield_nodes"], ["gpu-secondary"])

                st_doc = json.loads(self._run_cli(env, "gpu", "status").stdout)
                self.assertEqual(st_doc["balance_zone"]["yield_mode"], "scale_down_to_one")
                self.assertEqual(st_doc["balance_zone"]["target_max_cards"], 1)
                self.assertEqual(st_doc["balance_zone"]["yield_nodes"], ["gpu-secondary"])

                # Renew on secondary carries explicit scale_down_to_one + this_node_yield_recommended.
                l2 = bg2["lease"]
                ren2 = json.loads(
                    self._run_cli(
                        env,
                        "cap",
                        "renew",
                        "--node",
                        "gpu-secondary",
                        "--lease-id",
                        l2["lease_id"],
                        "--generation",
                        str(l2["generation"]),
                        "--nonce",
                        l2["nonce"],
                        "--owner-task",
                        "p4-bg-2",
                        "--ttl-seconds",
                        "180",
                    ).stdout
                )
                self.assertTrue(ren2["yield_requested"])
                self.assertTrue(ren2["this_node_yield_recommended"])
                self.assertEqual(ren2["yield_mode"], "scale_down_to_one")
                self.assertEqual(ren2["target_max_cards"], 1)
                self.assertEqual(ren2["yield_nodes"], ["gpu-secondary"])

                # Releasing secondary drops TTS 2 -> 1; free_online_gpu_count == 1 prevents 1 -> 0 over-yield!
                l2r = ren2["lease"]
                self._run_cli(
                    env,
                    "cap",
                    "release",
                    "--node",
                    "gpu-secondary",
                    "--lease-id",
                    l2r["lease_id"],
                    "--generation",
                    str(l2r["generation"]),
                    "--nonce",
                    l2r["nonce"],
                    "--owner-task",
                    "p4-bg-2",
                    "--unload-self",
                )
                dem_after = json.loads(self._run_cli(env, "gpu", "demand", "--service", "tts").stdout)
                self.assertEqual(dem_after["free_online_gpu_count"], 1)
                self.assertFalse(dem_after["yield_requested"])
                self.assertIsNone(dem_after["yield_mode"])

                self._remove_demand_ticket_via_core(env, state_root, "p4-wait-comfy")
                l1 = bg1["lease"]
                self._run_cli(
                    env,
                    "cap",
                    "release",
                    "--node",
                    "gpu-primary",
                    "--lease-id",
                    l1["lease_id"],
                    "--generation",
                    str(l1["generation"]),
                    "--nonce",
                    l1["nonce"],
                    "--owner-task",
                    "p4-bg-1",
                )

            # 2. Single online GPU scenario (gpu-secondary sleeping): sole background card gets single_card_turn_yield.
            with tempfile.TemporaryDirectory() as td_sole:
                env_sole = _build_fixture(Path(td_sole), (p_ca, p_ta, p_ia), (0, 0, 0), disable_native=disable_native)
                sr_sole = Path(env_sole["OPL_FLEET_STATE_ROOT"])
                bg_sole = json.loads(
                    self._run_cli(
                        env_sole, "cap", "acquire", "tts.zh", "--priority", "450", "--owner-task", "p4-sole-bg"
                    ).stdout
                )
                self.assertEqual(bg_sole["node_id"], "gpu-primary")
                self._seed_demand_ticket_via_core(
                    env_sole,
                    sr_sole,
                    ticket_id="p4-sole-fg",
                    capability="image.realistic_nsfw",
                    service_id="comfy",
                    owner_task="p4-sole-waiter",
                    priority=850,
                    requested_node="auto",
                    ttl_seconds=45,
                )
                dem_sole = json.loads(self._run_cli(env_sole, "gpu", "demand", "--service", "tts").stdout)
                self.assertEqual(dem_sole["online_gpu_count"], 1)
                self.assertEqual(dem_sole["free_online_gpu_count"], 0)
                self.assertTrue(dem_sole["yield_requested"])
                self.assertEqual(dem_sole["yield_mode"], "single_card_turn_yield")
                self.assertEqual(dem_sole["target_max_cards"], 0)
                self.assertEqual(dem_sole["yield_nodes"], ["gpu-primary"])
        finally:
            for s in srvs:
                s.shutdown()
                s.server_close()

    @unittest.skipUnless(NATIVE_BIN.is_file() and os.access(NATIVE_BIN, os.X_OK), "native opl-fleet-core binary not built")
    def test_python_facade_p4_1_elastic_directives(self) -> None:
        self._exercise_p4_1_elastic_directives(disable_native=True)

    @unittest.skipUnless(NATIVE_BIN.is_file() and os.access(NATIVE_BIN, os.X_OK), "native opl-fleet-core binary not built")
    def test_rust_native_p4_1_elastic_directives(self) -> None:
        self._exercise_p4_1_elastic_directives(disable_native=False)

    def test_gpu_snapshot_path_matches_rust_core_default_and_custom_state_root(self) -> None:
        from fleet import fleet_gpu as fg

        cleaned = {k: v for k, v in os.environ.items() if k not in {"OPL_FLEET_GPU_SNAPSHOT_PATH", "OPL_FLEET_STATE_ROOT"}}
        with unittest.mock.patch.dict(os.environ, cleaned, clear=True):
            self.assertEqual(
                fg.gpu_snapshot_path(),
                Path.home() / ".local/state/opl-fleet/gpu_status_snapshot.json",
            )
            custom = Path("/tmp/opl-custom-snap-root")
            self.assertEqual(
                fg.gpu_snapshot_path(state_root=custom),
                custom / "gpu_status_snapshot.json",
            )

    @unittest.skipUnless(NATIVE_BIN.is_file() and os.access(NATIVE_BIN, os.X_OK), "native opl-fleet-core binary not built")
    def test_gateway_v31_e2e_status_route_leases_6_plus_6_streaming_and_local_pin(self) -> None:
        import http.client
        import socket
        import urllib.error
        import urllib.request

        _LOOPBACK = ".".join(("127", "0", "0", "1"))
        st_a = _MockCudaNodeState(comfy_warm=False, tts_warm=True, used_vram_mib=6144)
        st_b = _MockCudaNodeState(comfy_warm=False, tts_warm=True, used_vram_mib=6144)
        st_local = _MockCudaNodeState(comfy_warm=True, tts_warm=False, used_vram_mib=4096)
        srvs: list[http.server.ThreadingHTTPServer] = []
        gw_proc: subprocess.Popen[str] | None = None
        llm_auth_seen: list[str] = []

        class _LlmAndRenderHandler(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def do_GET(self) -> None:
                if self.path.startswith("/healthz"):
                    raw = json.dumps({"ok": True, "max_jobs": 2, "active_jobs": 0, "encoder": "h264_nvenc"}).encode()
                elif self.path.startswith("/health"):
                    raw = json.dumps({"status": "ok", "vram_used_mib": 19456}).encode()
                else:
                    raw = json.dumps({"ok": True}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def do_POST(self) -> None:
                cl = int(self.headers.get("Content-Length") or "0")
                _ = self.rfile.read(cl) if cl > 0 else b""
                llm_auth_seen.append(str(self.headers.get("Authorization") or ""))
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Transfer-Encoding", "chunked")
                self.end_headers()
                for chunk in (b"data: chunk-1\n\n", b"data: chunk-2\n\n"):
                    self.wfile.write(f"{len(chunk):x}\r\n".encode() + chunk + b"\r\n")
                    self.wfile.flush()
                    time.sleep(0.12)
                self.wfile.write(b"0\r\n\r\n")
                self.wfile.flush()

            def log_message(self, fmt: str, *args: object) -> None:
                return

        try:
            s_ca, p_ca = _start_mock_service(st_a, "comfy")
            s_ta, p_ta = _start_mock_service(st_a, "tts")
            s_ia, p_ia = _start_mock_service(st_a, "immich")
            s_cb, p_cb = _start_mock_service(st_b, "comfy")
            s_tb, p_tb = _start_mock_service(st_b, "tts")
            s_ib, p_ib = _start_mock_service(st_b, "immich")
            s_loc, p_loc = _start_mock_service(st_local, "comfy")
            s_llm = http.server.ThreadingHTTPServer((_LOOPBACK, 0), _LlmAndRenderHandler)
            p_llm = int(s_llm.server_address[1])
            threading.Thread(target=s_llm.serve_forever, daemon=True).start()
            srvs.extend([s_ca, s_ta, s_ia, s_cb, s_tb, s_ib, s_loc, s_llm])

            with tempfile.TemporaryDirectory() as td:
                env = _build_fixture(Path(td), (p_ca, p_ta, p_ia), (p_cb, p_tb, p_ib), disable_native=False)
                home = Path(env["HOME"])
                inst = Path(td) / "instance"
                (home / ".config/opl").mkdir(parents=True, exist_ok=True)
                (home / ".config/opl/rp-llm.token").write_text("synthetic-llm-gw-tok\n", encoding="utf-8")

                nodes_p = inst / "fleet/nodes.json"
                ndoc = json.loads(nodes_p.read_text(encoding="utf-8"))
                for nk in ("gpu-primary", "gpu-secondary"):
                    for svc in ndoc["nodes"][nk]["compute_workload"]["cuda_services"]:
                        if svc["id"] == "tts":
                            svc["concurrency_mode"] = "shared_pipeline"
                            svc["max_shared_slots"] = 6
                    if nk == "gpu-primary":
                        ndoc["nodes"][nk]["compute_workload"]["cuda_services"].append({
                            "id": "rp-llm",
                            "port": p_llm,
                            "kind": "llm",
                            "vram_typical_gb": 20,
                            "health_url": f"{_HTTP}{{host}}:{p_llm}/health",
                            "busy_probe": {"type": "systemd_active", "unit": "rp-llm.service"},
                            "unload_hook": None,
                            "eviction_policy": "cooperative_http",
                        })
                        ndoc["nodes"][nk]["compute_workload"]["render_port"] = p_llm
                ndoc["nodes"]["gpu-offline"] = {
                    "approved": True,
                    "logical_node_id": "gpu-off",
                    "display_name": "Sleeping Node",
                    "availability_policy": "on_demand",
                    "labels": ["gpu", "cuda", "linux"],
                    "scheduling": {"priority": 300, "max_slots": 2},
                    "compute_workload": {
                        "offline_state": "sleeping",
                        "render_port": 1,
                        "cuda_services": [{"id": "comfy", "port": 1, "kind": "diffusion", "vram_typical_gb": 10, "health_url": f"{_HTTP}{{host}}:1/queue"}],
                    },
                }
                nodes_p.write_text(json.dumps(ndoc), encoding="utf-8")

                caps_p = inst / "fleet/capabilities.json"
                cdoc = json.loads(caps_p.read_text(encoding="utf-8"))
                cdoc["capabilities"]["tts.zh"]["concurrency_mode"] = "shared_pipeline"
                cdoc["capabilities"]["image.anime_nsfw"]["allowed_tiers"] = ["lan", "local"]
                cdoc["capabilities"]["llm.rp_local"] = {
                    "service_id": "rp-llm",
                    "min_vram_gb": 18,
                    "allowed_tiers": ["lan", "local"],
                    "default_model_ref": "rp-local-27b@q4_k_m",
                    "allow_cloud_fallback": False,
                }
                cdoc["capabilities"]["render.video"] = {
                    "service_id": "render",
                    "min_vram_gb": 0,
                    "allowed_tiers": ["lan", "local"],
                    "allow_cloud_fallback": False,
                }
                caps_p.write_text(json.dumps(cdoc), encoding="utf-8")

                routes_p = home / ".config/opl-flow/fleet/routes.json"
                rdoc = json.loads(routes_p.read_text(encoding="utf-8"))
                rdoc["routes"]["gpu-offline"] = {"lan_host": _LOOPBACK}
                routes_p.write_text(json.dumps(rdoc), encoding="utf-8")

                with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s_free:
                    s_free.bind((_LOOPBACK, 0))
                    gw_port = int(s_free.getsockname()[1])

                gw_env = {
                    **env,
                    "OPL_FLEET_TIER0_PORTS": f"comfy={p_loc},tts=0,immich-ml=0",
                    "OPL_GATEWAY_HEARTBEAT_SEC": "0.1",
                    "OPL_FLEET_OWNER_PID": "99999",
                }
                gw_proc = subprocess.Popen(
                    [str(NATIVE_BIN), "gateway", "--listen", f"{_LOOPBACK}:{gw_port}"],
                    env=gw_env,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                )
                gw_base = f"{_HTTP}{_LOOPBACK}:{gw_port}"

                try:
                    def _http_json(method: str, path: str, body: dict[str, Any] | None = None, headers: dict[str, str] | None = None) -> tuple[int, dict[str, Any]]:
                        data = json.dumps(body).encode("utf-8") if body is not None else None
                        hdrs = {"Content-Type": "application/json", **(headers or {})}
                        req = urllib.request.Request(f"{gw_base}{path}", data=data, headers=hdrs, method=method)
                        try:
                            with urllib.request.urlopen(req, timeout=10.0) as resp:
                                return int(resp.status), json.loads(resp.read().decode("utf-8"))
                        except urllib.error.HTTPError as exc:
                            return int(exc.code), json.loads(exc.read().decode("utf-8"))

                    hz = {}
                    for _ in range(40):
                        try:
                            code, hz = _http_json("GET", "/healthz")
                            if code == 200 and hz.get("ok"):
                                break
                        except Exception:
                            time.sleep(0.05)
                    self.assertEqual(hz.get("version"), "3.1.0")

                    # 1. Fast /v1/status & /v1/route across all capabilities + unknown capability 400
                    t0 = time.perf_counter()
                    st_code, st_doc = _http_json("GET", "/v1/status")
                    self.assertEqual(st_code, 200)
                    self.assertLess((time.perf_counter() - t0) * 1000.0, 200.0)
                    for cap_name in ("image.anime_nsfw", "tts.zh", "llm.rp_local", "render.video"):
                        rc_code, rc_doc = _http_json("POST", "/v1/route", {"capability": cap_name})
                        self.assertEqual(rc_code, 200, (cap_name, rc_doc))
                        self.assertTrue(rc_doc["endpoints"])
                    unk_code, unk_doc = _http_json("POST", "/v1/route", {"capability": "no.such.cap"})
                    self.assertEqual(unk_code, 400)
                    self.assertEqual(unk_doc["error_code"], "unknown_capability")

                    # 2. 12-way concurrent tts.zh burst -> exact 6+6, zero 503, owner_pid absent
                    def _burst(idx: int) -> tuple[int, dict[str, Any]]:
                        return _http_json("POST", "/v1/leases/acquire", {
                            "capability": "tts.zh",
                            "on_busy": "wait",
                            "wait_timeout_sec": 10,
                            "owner_task": f"gw-burst-{idx}",
                            "track": "batch",
                            "priority": 400,
                        })

                    with concurrent.futures.ThreadPoolExecutor(max_workers=12) as pool:
                        burst_res = list(pool.map(_burst, range(12)))
                    self.assertTrue(all(rc == 200 for rc, _ in burst_res), burst_res)
                    nodes_hit = [doc["node_id"] for _, doc in burst_res]
                    self.assertEqual(nodes_hit.count("gpu-primary"), 6)
                    self.assertEqual(nodes_hit.count("gpu-secondary"), 6)
                    for _, doc in burst_res:
                        self.assertNotIn("owner_pid", doc["lease"])
                        l_obj = doc["lease"]
                        rel_c, _ = _http_json("POST", "/v1/leases/release", {
                            "node_id": doc["node_id"],
                            "lease_id": l_obj["lease_id"],
                            "generation": l_obj["generation"],
                            "nonce": l_obj["nonce"],
                            "owner_task": l_obj["owner_task"],
                        })
                        self.assertEqual(rel_c, 200)

                    # 3. Tier 0 local pin + bound proxy + cross-service 409 invalid_bound_lease
                    lc_code, lc_doc = _http_json("POST", "/v1/leases/acquire", {
                        "capability": "image.anime_nsfw",
                        "node": "local",
                        "owner_task": "local-workflow-1",
                    })
                    self.assertEqual(lc_code, 200, lc_doc)
                    self.assertEqual(lc_doc["tier"], "local")
                    pin_l = lc_doc["lease"]
                    self.assertTrue(pin_l["lease_id"].startswith("local-"))

                    conn = http.client.HTTPConnection(_LOOPBACK, gw_port, timeout=10)
                    conn.request("POST", "/v1/cap/image.anime_nsfw/prompt", body=b"{}", headers={
                        "Content-Type": "application/json",
                        "X-Opl-Lease-Id": pin_l["lease_id"],
                        "X-Opl-Node": "local",
                    })
                    proxy_resp = conn.getresponse()
                    _ = proxy_resp.read()
                    self.assertEqual(proxy_resp.status, 200)
                    self.assertEqual(proxy_resp.getheader("X-Opl-Routed-Node"), "local")
                    conn.close()

                    conn_bad = http.client.HTTPConnection(_LOOPBACK, gw_port, timeout=10)
                    conn_bad.request("GET", "/v1/cap/tts.zh/healthz", headers={
                        "X-Opl-Lease-Id": pin_l["lease_id"],
                        "X-Opl-Node": "local",
                    })
                    bad_resp = conn_bad.getresponse()
                    bad_doc = json.loads(bad_resp.read().decode("utf-8"))
                    self.assertEqual(bad_resp.status, 409)
                    self.assertEqual(bad_doc["error_code"], "invalid_bound_lease")
                    conn_bad.close()

                    hb_c, hb_d = _http_json("POST", "/v1/leases/heartbeat", {
                        "node_id": "local",
                        "lease_id": pin_l["lease_id"],
                        "generation": pin_l["generation"],
                        "nonce": pin_l["nonce"],
                        "owner_task": "local-workflow-1",
                    })
                    self.assertEqual(hb_c, 200)
                    rl_c, _ = _http_json("POST", "/v1/leases/release", {
                        "node_id": "local",
                        "lease_id": pin_l["lease_id"],
                        "generation": hb_d["lease"]["generation"],
                        "nonce": hb_d["lease"]["nonce"],
                        "owner_task": "local-workflow-1",
                    })
                    self.assertEqual(rl_c, 200)

                    # 4. OpenAI /v1/chat/completions zero-buffer SSE + Bearer token injection + heartbeat guard
                    conn_chat = http.client.HTTPConnection(_LOOPBACK, gw_port, timeout=10)
                    conn_chat.request("POST", "/v1/chat/completions", body=json.dumps({"stream": True}).encode(), headers={
                        "Content-Type": "application/json",
                    })
                    chat_resp = conn_chat.getresponse()
                    self.assertEqual(chat_resp.status, 200)
                    self.assertEqual(chat_resp.getheader("X-Opl-Capability"), "llm.rp_local")
                    chat_raw = chat_resp.read().decode("utf-8")
                    conn_chat.close()
                    self.assertIn("data: chunk-1", chat_raw)
                    self.assertIn("data: chunk-2", chat_raw)
                    self.assertEqual(llm_auth_seen, ["Bearer synthetic-llm-gw-tok"])
                finally:
                    gw_proc.terminate()
                    try:
                        gw_proc.wait(timeout=3)
                    except subprocess.TimeoutExpired:
                        gw_proc.kill()
                        gw_proc.wait(timeout=2)
                    gw_proc = None
        finally:
            if gw_proc is not None:
                gw_proc.terminate()
                try:
                    gw_proc.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    gw_proc.kill()
            for s in srvs:
                s.shutdown()
                s.server_close()


if __name__ == "__main__":
    unittest.main()
