from __future__ import annotations

import ast
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import tempfile
import unittest
from unittest import mock

from tests.test_opl_fleet import fleet
from fleet import fleet_common as common
from fleet import fleet_cli as cli
from fleet import fleet_reconcile as reconcile_mod


class FleetBoundaryTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        for name, value in (
            ("INSTANCE_POINTER_PATH", self.root / "instance.json"),
            ("CONFIG_PATH", self.root / "node.json"),
            ("CONTROL_ROOT", common.CONTROL_ROOT),
        ):
            patch = mock.patch.object(common, name, value)
            patch.start()
            self.addCleanup(patch.stop)

    def instance(self, name, repository="example/instance"):
        instance = self.root / name
        (instance / "fleet").mkdir(parents=True)
        (instance / "fleet/fleet.json").write_text(json.dumps({"repository": repository}))
        (instance / "fleet/nodes.json").write_text("{}")
        return instance

    def test_explicit_instance_cannot_override_existing_node_binding(self):
        first, second = self.instance("first"), self.instance("second")
        common.write_instance_pointer(first)
        before = common.INSTANCE_POINTER_PATH.read_bytes()
        with self.assertRaisesRegex(common.FleetError, "bound to another"):
            common.configure_instance(second)
        with self.assertRaisesRegex(common.FleetError, "bound to another"):
            common.write_instance_pointer(second)
        self.assertEqual(common.INSTANCE_POINTER_PATH.read_bytes(), before)
        self.assertEqual(common.configure_instance(first), first.resolve())

    def test_concurrent_first_bind_keeps_one_instance(self):
        first, second = self.instance("first"), self.instance("second")
        def bind(instance):
            try:
                common.write_instance_pointer(instance)
                return instance.resolve()
            except common.FleetError:
                return None
        with ThreadPoolExecutor(max_workers=2) as executor:
            outcomes = list(executor.map(bind, (first, second)))
        winners = [value for value in outcomes if value is not None]
        self.assertEqual(len(winners), 1)
        self.assertEqual(common.instance_pointer(), winners[0])

    def test_missing_pointer_does_not_erase_existing_enrollment_identity(self):
        instance = self.instance("different", "example/other")
        common.CONFIG_PATH.write_text(json.dumps({"repository": "example/original"}))
        with self.assertRaisesRegex(common.FleetError, "enrollment belongs"):
            common.configure_instance(instance)
        self.assertFalse(common.INSTANCE_POINTER_PATH.exists())

    def test_matching_legacy_enrollment_can_bind_without_moving_state(self):
        instance = self.instance("original")
        common.CONFIG_PATH.write_text(json.dumps({"repository": "example/instance"}))
        before = common.STATE_ROOT
        common.write_instance_pointer(instance)
        self.assertEqual(common.configure_instance(None), instance.resolve())
        self.assertEqual(common.STATE_ROOT, before)
        self.assertEqual(common.INSTANCE_POINTER_PATH.stat().st_mode & 0o777, 0o600)

    def test_invalid_explicit_pointer_is_not_bypassed(self):
        instance = self.instance("original")
        common.INSTANCE_POINTER_PATH.write_text(json.dumps({"schema": "invalid", "path": str(instance)}))
        common.INSTANCE_POINTER_PATH.chmod(0o600)
        with self.assertRaisesRegex(common.FleetError, "pointer is invalid"):
            common.configure_instance(instance)

    def test_first_capacity_write_binds_but_plain_status_does_not(self):
        instance = self.instance("original")
        with mock.patch.object(cli, "fleet_status", return_value=0):
            self.assertEqual(cli.main(["--instance", str(instance), "status"]), 0)
        self.assertFalse(common.INSTANCE_POINTER_PATH.exists())
        with mock.patch.object(cli, "fleet_dispatch_acquire", return_value=0):
            self.assertEqual(cli.main([
                "--instance", str(instance), "dispatch", "acquire",
                "--owner-task", "task-one", "--adapter", "lease-only",
            ]), 0)
        self.assertEqual(common.instance_pointer(), instance.resolve())
        second = self.instance("second")
        with mock.patch.object(cli, "fleet_dispatch_acquire") as execute:
            with self.assertRaisesRegex(common.FleetError, "bound to another"):
                cli.main([
                    "--instance", str(second), "dispatch", "acquire",
                    "--owner-task", "task-two", "--adapter", "lease-only",
                ])
            execute.assert_not_called()

    def test_all_fleet_module_dependencies_are_acyclic(self):
        root = Path(fleet.__file__).parent / "fleet"
        files = {path.stem: path for path in root.glob("*.py")}
        graph = {name: set() for name in files}
        for name, path in files.items():
            for node in ast.walk(ast.parse(path.read_text())):
                if isinstance(node, ast.ImportFrom) and node.level == 1:
                    targets = [node.module] if node.module else [alias.name for alias in node.names]
                    graph[name].update(target for target in targets if target in graph)
        def visit(name, stack):
            self.assertNotIn(name, stack, " -> ".join([*stack, name]))
            for dependency in graph[name]:
                visit(dependency, [*stack, name])
        for name in graph:
            visit(name, [])

    def test_canonical_fleet_paths_and_legacy_read_only_fallback(self):
        self.assertTrue(str(common.DEFAULT_CONFIG_PATH).endswith(".config/opl-flow/fleet/node.json"))
        self.assertTrue(str(common.DEFAULT_ROUTES_PATH).endswith(".config/opl-flow/fleet/routes.json"))
        self.assertTrue(str(common.DEFAULT_STATE_ROOT).endswith(".local/state/opl-flow/fleet"))
        canonical = self.root / "opl-flow" / "fleet" / "node.json"
        legacy = self.root / "codex-fleet" / "node.json"
        legacy.parent.mkdir(parents=True, exist_ok=True)
        legacy.write_text(json.dumps({"node_id": "legacy-mac"}), encoding="utf-8")
        with (
            mock.patch.object(common, "DEFAULT_CONFIG_PATH", canonical),
            mock.patch.object(common, "CONFIG_PATH", canonical),
            mock.patch.object(common, "LEGACY_CONFIG_PATH", legacy),
        ):
            self.assertEqual(common.active_config_path(), legacy)
            self.assertEqual(common.node_identity(), "legacy-mac")
            canonical.parent.mkdir(parents=True, exist_ok=True)
            canonical.write_text(json.dumps({"node_id": "canonical-mac"}), encoding="utf-8")
            self.assertEqual(common.active_config_path(), canonical)
            self.assertEqual(common.node_identity(), "canonical-mac")

    def test_fleet_runner_stays_inside_opl_flow_state_and_supports_native_mode(self):
        self.assertTrue(
            str(common.DEFAULT_RUNNER_PATH).endswith(".local/state/opl-flow/fleet/runner/scripts/codex_machine_sync.py")
        )
        self.assertNotIn(".codex/skills", str(common.DEFAULT_RUNNER_PATH))
        self.assertEqual(fleet.install_runner({"mode": "native"}, "a" * 40), "a" * 40)
        self.assertEqual(fleet.install_runner(None, "b" * 40), "b" * 40)
        self.assertEqual(
            reconcile_mod.native_baseline_node_payload({"status": "current"}),
            {"ok": True, "result": {"ok": True, "drift": []}},
        )
        self.assertEqual(
            reconcile_mod.native_baseline_node_payload({"status": "drifted", "failure_ids": ["carrier_missing"]}),
            {"ok": True, "result": {"ok": False, "drift": ["flow-baseline.carrier_missing"]}},
        )

    def test_fleet_runner_core_has_zero_top_level_flow_reverse_dependencies(self):
        scripts_root = Path(fleet.__file__).resolve().parent
        fleet_pkg = scripts_root / "fleet"
        runner_core_files = (
            scripts_root / "opl_runtime.py",
            scripts_root / "opl_state_store.py",
            scripts_root / "fleet_inventory.py",
            fleet_pkg / "workspace_inventory.py",
            fleet_pkg / "fleet_common.py",
            fleet_pkg / "fleet_features.py",
            fleet_pkg / "fleet_control.py",
            fleet_pkg / "fleet_lease.py",
            fleet_pkg / "fleet_model_cache.py",
            fleet_pkg / "fleet_runner.py",
            fleet_pkg / "fleet_telemetry.py",
            fleet_pkg / "fleet_discover.py",
            fleet_pkg / "fleet_dispatch.py",
            fleet_pkg / "fleet_attempts.py",
            fleet_pkg / "fleet_queue.py",
            fleet_pkg / "fleet_cli.py",
        )
        forbidden_modules = frozenset(
            {
                "opl_ledger",
                "opl_events",
                "opl_execution",
                "opl_supervisor",
                "opl_workflow",
                "opl_task_owner",
                "opl_session_discovery",
                "opl_app_contribution",
                "opl_codex_bridge",
                "opl_antigravity_bridge",
                "opl_dsh_bridge",
                "opl_cli",
                "worktree_lifecycle",
                "worktree_fleet_audit",
                "worktree_guard_core",
                "fleet_reconcile",
                "fleet_workspace",
                "fleet_workflow",
                "fleet_flow_baseline",
                "fleet_adapter",
                "fleet_execution",
            }
        )

        def collect_module_level_imports(tree: ast.AST) -> set[str]:
            found: set[str] = set()
            stack = list(getattr(tree, "body", ()))
            while stack:
                stmt = stack.pop()
                if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                    continue
                if isinstance(stmt, ast.Import):
                    for alias in stmt.names:
                        found.add(alias.name.split(".")[-1])
                elif isinstance(stmt, ast.ImportFrom):
                    if stmt.module:
                        found.add(stmt.module.split(".")[-1])
                    for alias in stmt.names:
                        found.add(alias.name.split(".")[-1])
                else:
                    for field_val in ast.iter_child_nodes(stmt):
                        if isinstance(field_val, ast.stmt):
                            stack.append(field_val)
            return found

        for path in runner_core_files:
            with self.subTest(module=path.name):
                self.assertTrue(path.is_file(), f"missing runner core file: {path}")
                imported = collect_module_level_imports(ast.parse(path.read_text(encoding="utf-8")))
                leaked = sorted(imported & forbidden_modules)
                self.assertEqual(
                    leaked,
                    [],
                    f"{path.name} leaked top-level Flow/continuity imports: {leaked}",
                )

    def test_global_cli_overrides_preserve_readonly_external_routes_and_structured_power_errors(self):
        import datetime as dt
        import io
        import contextlib

        state_dir = self.root / "custom-state"
        routes_file = self.root / "external-routes.json"
        pointer_file = self.root / "external-pointer.json"
        inst = self.instance("external-inst")
        pointer_file.write_text(json.dumps({"path": str(inst), "future_meta": True}), encoding="utf-8")
        pointer_file.chmod(0o644)
        routes_file.write_text(
            json.dumps(
                {
                    "routes": {
                        "fictional-ws": {
                            "ssh": "fictional-ws-ssh",
                            "power_control": {
                                "kind": "wol",
                                "mac": "02:00:00:00:00:ab",
                                "broadcast": "192.0.2.255",
                                "sleep_command": "systemctl suspend",
                            },
                        }
                    }
                }
            ),
            encoding="utf-8",
        )
        routes_file.chmod(0o644)

        now = dt.datetime(2026, 12, 4, 0, 0, tzinfo=dt.timezone.utc)
        fleet.acquire_lease_record(
            node_id="fictional-ws",
            owner_task="rc-job-1",
            owner_thread="rc-job-1",
            owner_run="rc-job-1",
            role=None,
            workload_class="job",
            priority=300,
            preemptible=False,
            phase="interruptible",
            ttl_seconds=600,
            control_revision="c" * 40,
            admission={
                "checked_at": now.isoformat(),
                "inventory_age_seconds": 0,
                "requirements": [],
                "min_memory_gb": 0,
                "power_ok": True,
                "storage_ok": True,
                "thermal_ok": True,
                "interactive_busy": False,
                "busy": False,
                "work_volume_ready": True,
            },
            state_root=state_dir,
            now=now,
        )

        out = io.StringIO()
        with contextlib.redirect_stdout(out), mock.patch.object(fleet.fleet_common, "utc_now", return_value=now), mock.patch(
            "fleet.fleet_lease.utc_now", return_value=now
        ):
            rc = cli.main(
                [
                    "--instance-pointer",
                    str(pointer_file),
                    "--routes",
                    str(routes_file),
                    "--state-root",
                    str(state_dir),
                    "power",
                    "sleep",
                    "fictional-ws",
                    "--json",
                ]
            )
        self.assertEqual(rc, 1)
        payload = json.loads(out.getvalue())
        self.assertEqual(payload["schema"], "opl_fleet_error.v1")
        self.assertFalse(payload["ok"])
        self.assertEqual(payload["error_code"], "active_lease")
        self.assertEqual(routes_file.stat().st_mode & 0o777, 0o644)
        self.assertEqual(pointer_file.stat().st_mode & 0o777, 0o644)
        self.assertEqual(json.loads(pointer_file.read_text(encoding="utf-8"))["future_meta"], True)

    def test_dispatch_binding_sha256_works_without_loading_opl_execution(self):
        from fleet import fleet_dispatch

        digest = "a" * 64
        args = cli.parse_args(
            [
                "dispatch",
                "acquire",
                "--owner-task",
                "standalone-task-1",
                "--owner-thread",
                "standalone-thread-1",
                "--attempt-id",
                "att-standalone-1",
                "--binding-sha256",
                digest,
                "--adapter",
                "ssh-session",
            ]
        )
        with mock.patch.object(fleet_dispatch, "_load_execution_contract", side_effect=AssertionError("must not load opl_execution")):
            req = fleet_dispatch.dispatch_request(args)
        self.assertEqual(
            req["worker_binding"],
            {
                "attempt_id": "att-standalone-1",
                "objective_id": "standalone-task-1",
                "owner_id": "standalone-thread-1",
                "handoff_sha256": digest,
            },
        )

    def test_install_cli_runs_standalone_without_instance(self):
        import contextlib
        import io

        fake_home = self.root / "standalone-home"
        out = io.StringIO()
        with (
            mock.patch.object(common.Path, "home", return_value=fake_home),
            contextlib.redirect_stdout(out),
        ):
            rc = cli.main(["install-cli", "--json"])
        self.assertEqual(rc, 0)
        payload = json.loads(out.getvalue())
        self.assertEqual(payload["schema"], "opl_fleet_cli_install.v1")
        self.assertEqual(Path(payload["path"]), fake_home / ".local/bin/opl-fleet")
        self.assertTrue((fake_home / ".local/bin/opl-fleet").is_symlink())


if __name__ == "__main__":
    unittest.main()
