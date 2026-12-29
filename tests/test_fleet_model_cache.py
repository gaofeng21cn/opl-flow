from concurrent.futures import ThreadPoolExecutor
from contextlib import redirect_stdout
import io
import json
import os
from pathlib import Path
import tempfile
import threading
import unittest
from unittest import mock

from tests.test_opl_fleet import fleet
from fleet import fleet_model_cache as cache


class FleetModelCacheTests(unittest.TestCase):
    def setUp(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.enterContext(fleet.fleet_common.runtime_path_overrides(state_root=root / "state"))
        self.root = root / "nvme"
        self.nas = root / "nas"
        self.source = self.nas / "alpha"
        (self.source / "parts").mkdir(parents=True)
        (self.source / "config").write_bytes(b"ab")
        (self.source / "parts/weights").write_bytes(b"123456")

    def cli(self, action, *args):
        with redirect_stdout(io.StringIO()) as output:
            code = fleet.main(["model", action, "--cache-root", str(self.root), *args])
        self.assertEqual(code, 0)
        return json.loads(output.getvalue())

    def ensure(self, name="alpha", **kwargs):
        return fleet.ensure_model(name, self.source, cache_root=self.root, **kwargs)

    def test_cli_nas_root_direct_source_hit_status_and_lru(self):
        first = self.cli("ensure", "--model", "alpha", "--source", str(self.nas))
        self.assertEqual(first["status"], "staged")
        self.assertEqual(first["source_path"], str(self.source))
        self.assertEqual((self.root / "alpha/parts/weights").read_bytes(), b"123456")
        self.ensure("beta")
        self.ensure("gamma")
        hit = self.cli("ensure", "--model", "alpha", "--source", str(self.source), "--verify", "--json")
        self.assertEqual(hit["status"], "cached")
        self.assertGreater(hit["last_used_at"], first["last_used_at"])
        status = self.cli("status", "--json")
        self.assertEqual(status["total_bytes"], 24)
        self.assertEqual(status["total_gb"], 24 / 1024**3)
        self.assertEqual([m["file_count"] for m in status["models"]], [2, 2, 2])
        self.assertEqual(self.cli("evict", "--max-gb", str(8 / 1024**3))["evicted"], ["beta", "gamma"])
        self.assertEqual(self.cli("evict", "--model", "alpha")["evicted"], ["alpha"])
        self.assertEqual(self.cli("status")["models"], [])

    def test_invalid_ids_and_missing_source(self):
        for name in ("../etc", "/abs", ".staging", ".locks", "", "a/b", "a\\b", "a\x00b", ".", ".."):
            with self.subTest(name=name), self.assertRaises(fleet.FleetError):
                self.ensure(name)
            with self.subTest(evict=name), self.assertRaises(fleet.FleetError):
                fleet.evict_models(cache_root=self.root, model_id=name)
        with self.assertRaises(fleet.FleetError):
            fleet.ensure_model("alpha", self.nas / "missing", cache_root=self.root)

    def test_verify_checks_each_file_and_source_changes_invalidate_hits(self):
        first = self.ensure()
        target = self.root / "alpha"
        (target / "config").write_bytes(b"abc")
        (target / "parts/weights").write_bytes(b"12345")
        self.assertEqual(self.ensure(verify=True)["status"], "staged")
        self.assertEqual((target / "parts/weights").read_bytes(), b"123456")
        (self.source / "config").write_bytes(b"new")
        changed = self.ensure()
        self.assertEqual(changed["status"], "staged")
        self.assertNotEqual(changed["fingerprint"], first["fingerprint"])
        self.assertEqual((target / "config").read_bytes(), b"new")

    def test_read_only_nas_can_be_cached_and_evicted_without_changing_its_permissions(self):
        for directory in (self.source, self.source / "parts"):
            self.addCleanup(directory.chmod, 0o755)
            directory.chmod(0o555)
        self.assertEqual(self.ensure()["status"], "staged")
        self.assertEqual(self.ensure(verify=True)["status"], "cached")
        self.assertEqual(fleet.evict_models(cache_root=self.root, model_id="alpha")["evicted"], ["alpha"])
        for directory in (self.source, self.source / "parts"):
            self.assertEqual(directory.stat().st_mode & 0o777, 0o555)

    def test_concurrent_ensure_publishes_once_and_merges_pins(self):
        start = threading.Barrier(2, timeout=10)

        def run(lease):
            start.wait()
            return self.ensure(lease_id=lease, timeout_seconds=10)["status"]

        with ThreadPoolExecutor(max_workers=2) as pool:
            self.assertCountEqual(pool.map(run, ["one", "two"]), ["staged", "cached"])
        self.assertEqual((self.root / "alpha/parts/weights").read_bytes(), b"123456")
        self.assertEqual(self.ensure(verify=True)["pinned_leases"], ["one", "two"])

    def test_resume_cleans_own_staging_and_falls_back_without_rsync(self):
        stale = self.root / ".staging/alpha.1234.orphan"
        stale.mkdir(parents=True)
        (stale / "partial").write_bytes(b"partial")
        other = self.root / ".staging/alpha.v2.1234.pending"
        other.mkdir()
        with mock.patch.object(cache.shutil, "which", return_value=None), mock.patch.dict(
            os.environ, OPL_FLEET_MODEL_CACHE_DIR=str(self.root)
        ):
            self.assertEqual(fleet.ensure_model("alpha", self.nas)["status"], "staged")
            self.assertEqual(fleet.ensure_model("alpha", self.nas, verify=True)["status"], "cached")
        self.assertFalse(stale.exists())
        self.assertTrue(other.exists())

    def test_failed_switch_restores_previous_weights_and_allows_retry(self):
        self.ensure(lease_id="one")
        (self.source / "config").write_bytes(b"next")
        target = self.root / "alpha"
        replace = os.replace

        def fail_switch(src, dst):
            if dst == target and ".old." not in Path(src).name:
                raise OSError("interrupted")
            return replace(src, dst)

        with mock.patch.object(os, "replace", side_effect=fail_switch), self.assertRaisesRegex(OSError, "interrupted"):
            self.ensure()
        self.assertEqual((target / "config").read_bytes(), b"ab")
        self.assertEqual(self.ensure()["pinned_leases"], ["one"])
        self.assertEqual((target / "config").read_bytes(), b"next")
        self.assertEqual(list((self.root / ".staging").iterdir()), [])

    def test_live_lease_blocks_direct_and_lru_eviction_until_release(self):
        self.ensure(lease_id="expired")
        self.ensure(lease_id="live")
        self.ensure("beta")
        with mock.patch.object(cache, "active_node_leases", return_value={"gpu": [{"lease_id": "live"}]}) as leases:
            model = self.cli("status")["models"][0]
            self.assertEqual(model["pinned_leases"], ["expired", "live"])
            self.assertEqual(model["active_pins"], ["live"])
            with self.assertRaisesRegex(fleet.FleetError, "model is pinned by an active lease: alpha"):
                self.cli("evict", "--model", "alpha")
            result = self.cli("evict", "--max-gb", "0")
            self.assertEqual(result["evicted"], ["beta"])
            self.assertEqual(result["skipped_pinned"], ["alpha"])
            self.assertTrue((self.root / "alpha").is_dir())
            leases.return_value = {}
            self.assertEqual(self.cli("evict", "--model", "alpha")["evicted"], ["alpha"])

    def test_fill_reserves_incoming_bytes_and_tolerates_missing_lease_store(self):
        self.ensure(lease_id="gone")
        with mock.patch.object(cache, "active_node_leases", side_effect=fleet.FleetError("missing store")):
            self.assertEqual(fleet.model_status(cache_root=self.root)["models"][0]["active_pins"], [])
            self.ensure("beta", max_gb=8 / 1024**3)
        self.assertEqual([m["model_id"] for m in self.cli("status")["models"]], ["beta"])

    def test_declarative_model_sync_check_apply_prune_and_readonly_update_radar(self):
        import hashlib

        v16_bytes = b"synthetic-wai-v16-weights"
        v16_sha = hashlib.sha256(v16_bytes).hexdigest()
        lora_bytes = b"synthetic-dmd2-lora"
        lora_sha = hashlib.sha256(lora_bytes).hexdigest()

        inst_fleet = self.root.parent / "instance_fleet"
        inst_fleet.mkdir(parents=True, exist_ok=True)
        local_models = self.root.parent / "local_models"
        nas_models = self.root.parent / "nas_models"
        (local_models / "checkpoints").mkdir(parents=True, exist_ok=True)
        (nas_models / "checkpoints").mkdir(parents=True, exist_ok=True)
        (nas_models / "loras").mkdir(parents=True, exist_ok=True)

        # Seed NAS with locked v16 + lora, while local_models initially only has deprecated v14!
        (nas_models / "checkpoints/model_v16.safetensors").write_bytes(v16_bytes)
        (nas_models / "loras/fast_4step.safetensors").write_bytes(lora_bytes)
        (local_models / "checkpoints/model_v14.safetensors").write_bytes(b"legacy-v14")

        (inst_fleet / "capabilities.json").write_text(
            json.dumps({
                "schema": "opl_fleet_capabilities.v1",
                "capabilities": {
                    "image.anime_nsfw": {
                        "service_id": "comfy",
                        "min_vram_gb": 10,
                        "default_model_ref": "synth-illustrious@v16",
                    }
                },
            }),
            encoding="utf-8",
        )
        lock_file = inst_fleet / "models.lock.json"
        lock_file.write_text(
            json.dumps({
                "schema": "opl_fleet_models_lock.v1",
                "target_groups": {
                    "apple-mps": {"nodes": ["ctrl-local"], "models_dir": str(local_models)},
                    "gpu-cuda": {"nodes": ["gpu-sleep"], "models_dir": "~/ai/comfy/models"},
                },
                "models": {
                    "synth-illustrious@v16": {
                        "model_ref": "synth-illustrious@v16",
                        "version": "16.0+dmd2",
                        "upstream_revision": "rev-old-11111111",
                        "service_id": "comfy",
                        "target_groups": ["apple-mps", "gpu-cuda"],
                        "upstream_repo": "example-org/synth-illustrious",
                        "files": [
                            {
                                "relpath": "checkpoints/model_v16.safetensors",
                                "bytes": len(v16_bytes),
                                "sha256": v16_sha,
                                "upstream_url": None,
                            },
                            {
                                "relpath": "loras/fast_4step.safetensors",
                                "bytes": len(lora_bytes),
                                "sha256": lora_sha,
                                "upstream_url": None,
                            },
                        ],
                    }
                },
                "deprecated_files": [
                    {
                        "relpath": "checkpoints/model_v14.safetensors",
                        "target_groups": ["apple-mps", "gpu-cuda"],
                        "superseded_by": "synth-illustrious@v16",
                        "reason": "Superseded by v16",
                    }
                ],
            }),
            encoding="utf-8",
        )

        fake_reg = {
            "nodes": {
                "ctrl-local": {"approved": True, "display_name": "Local Mac"},
                "gpu-sleep": {"approved": True, "display_name": "Sleeping GPU", "compute_workload": {"offline_state": "sleeping"}},
            }
        }
        fake_routes = {
            "routes": {
                "ctrl-local": {"local": True},
                "gpu-sleep": {"lan_host": "192.0.2.55", "power_control": {"kind": "wol"}},
            }
        }

        with (
            mock.patch("fleet.fleet_control.node_registry", return_value=fake_reg),
            mock.patch("fleet.fleet_runner.read_routes", return_value=fake_routes),
            mock.patch("fleet.fleet_common.node_identity", return_value="ctrl-local"),
            mock.patch.object(cache, "_fast_tcp_check", return_value=(False, "timed out")),
        ):
            # 1) --check detects drifted local_models and sleeping gpu-sleep without blocking
            with redirect_stdout(io.StringIO()) as out_chk:
                rc = fleet.main(["model", "sync", "--check", "--lock-file", str(lock_file)])
            self.assertEqual(rc, 0)
            chk = json.loads(out_chk.getvalue())
            self.assertEqual(chk["schema"], "opl_fleet_model_sync.v1")
            self.assertFalse(chk["all_online_aligned"])
            by_nid = {n["node_id"]: n for n in chk["nodes"]}
            self.assertEqual(by_nid["ctrl-local"]["alignment_status"], "drifted")
            self.assertEqual(by_nid["gpu-sleep"]["alignment_status"], "sleeping")
            self.assertEqual(chk["models"][0]["capabilities"], ["image.anime_nsfw"])

            # 2) SM-R3 safety guard: --prune-deprecated refuses to delete v14 BEFORE v16 is aligned!
            prune_early = cache.model_sync(
                check=False,
                apply=False,
                prune_deprecated=True,
                lock_file=lock_file,
            )
            self.assertTrue((local_models / "checkpoints/model_v14.safetensors").is_file())
            self.assertEqual(prune_early["prune_actions"][0]["action"], "skipped_superseding_model_not_aligned")

            # 3) Corrupted NAS bytes/sha256 must fail closed without polluting target file
            (nas_models / "loras/fast_4step.safetensors").write_bytes(b"corrupted-length!!!")
            with self.assertRaises(fleet.FleetError):
                cache._stage_local_verified(
                    nas_models / "loras/fast_4step.safetensors",
                    local_models,
                    "loras/fast_4step.safetensors",
                    len(lora_bytes),
                    lora_sha,
                )
            self.assertFalse((local_models / "loras/fast_4step.safetensors").exists())
            (nas_models / "loras/fast_4step.safetensors").write_bytes(lora_bytes)

            # 4) --apply from NAS aligns v16 + lora, leaving status as prunable_legacy until pruned
            applied = cache.model_sync(
                check=False,
                apply=True,
                prune_deprecated=False,
                nas_root=nas_models,
                lock_file=lock_file,
            )
            self.assertTrue(applied["all_online_aligned"])
            by_nid_app = {n["node_id"]: n for n in applied["nodes"]}
            self.assertEqual(by_nid_app["ctrl-local"]["alignment_status"], "prunable_legacy")
            self.assertEqual((local_models / "checkpoints/model_v16.safetensors").read_bytes(), v16_bytes)

            # 5) --prune-deprecated now safely deletes legacy v14 and transitions to aligned!
            pruned = cache.model_sync(
                check=False,
                apply=False,
                prune_deprecated=True,
                lock_file=lock_file,
            )
            by_nid_pr = {n["node_id"]: n for n in pruned["nodes"]}
            self.assertEqual(by_nid_pr["ctrl-local"]["alignment_status"], "aligned")
            self.assertFalse((local_models / "checkpoints/model_v14.safetensors").exists())

            # 6) Read-only weekly radar check-updates detects upstream revision drift WITHOUT modifying lockfile or weights
            lock_before = lock_file.read_bytes()
            with mock.patch.object(
                cache,
                "_probe_upstream_model_metadata",
                return_value={
                    "probe_status": "probed",
                    "source_type": "huggingface_api",
                    "upstream_revision": "rev-new-222222229999",
                    "upstream_last_modified": "2026-12-29T00:00:00Z",
                    "error": None,
                },
            ):
                with redirect_stdout(io.StringIO()) as out_upd:
                    rc_u = fleet.main(["model", "check-updates", "--lock-file", str(lock_file)])
                self.assertEqual(rc_u, 0)
                upd = json.loads(out_upd.getvalue())
            self.assertEqual(upd["schema"], "opl_fleet_model_updates.v1")
            self.assertTrue(upd["read_only"])
            self.assertTrue(upd["auto_upgrade_forbidden"])
            self.assertEqual(upd["updates_available_count"], 1)
            self.assertTrue(upd["models"][0]["update_available"])
            self.assertEqual(lock_file.read_bytes(), lock_before)

