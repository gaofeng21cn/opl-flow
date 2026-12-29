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
