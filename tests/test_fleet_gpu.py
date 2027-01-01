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


if __name__ == "__main__":
    unittest.main()
