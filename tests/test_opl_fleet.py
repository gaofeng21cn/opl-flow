from __future__ import annotations

import base64
import copy
import contextlib
import datetime as dt
import hashlib
import importlib.util
import io
import json
import os
import plistlib
import stat
import subprocess
import sys
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest import mock


SCRIPT = Path(__file__).resolve().parents[1] / "scripts/opl_fleet.py"
sys.path.insert(0, str(SCRIPT.parent))
SPEC = importlib.util.spec_from_file_location("opl_fleet", SCRIPT)
assert SPEC and SPEC.loader
fleet = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = fleet
SPEC.loader.exec_module(fleet)


# --- patch seam helpers ------------------------------------------------
# The implementation lives in fleet.* domain modules.  A public
# symbol may be bound (defined or imported) by several modules plus the
# facade.  patch_fleet/set_fleet discover every current binding by object
# identity at patch time, so the original `fleet.*` patch/assignment
# semantics stay on the true globals without maintaining a second map.

FLEET_PART_MODULES = (
    "fleet_common",
    "fleet_control",
    "fleet_features",
    "fleet_lease",
    "fleet_reconcile",
    "fleet_runner",
    "fleet_telemetry",
    "fleet_discover",
    "fleet_dispatch",
    "fleet_workspace",
    "fleet_workflow",
    "fleet_cli",
)


def _fleet_modules():
    parts = sys.modules["fleet"]
    return [fleet, *(getattr(parts, mod_name) for mod_name in FLEET_PART_MODULES)]


def _binding_modules(name):
    if name == "CONTROL_ROOT":
        # The facade proxies CONTROL_ROOT dynamically through __getattr__;
        # fleet_common is the single mutable owner and must not get a stale
        # static copy on the facade.
        return [sys.modules["fleet"].fleet_common]
    value = getattr(fleet, name)
    return [
        mod
        for mod in _fleet_modules()
        if hasattr(mod, name) and getattr(mod, name) is value
    ]


@contextlib.contextmanager
def patch_fleet(name, *args, **kwargs):
    """Patch every current binding of a fleet symbol with one shared mock."""
    modules = _binding_modules(name)
    patcher = mock.patch.object(modules[0], name, *args, **kwargs)
    patched = patcher.start()
    restored = [(mod, getattr(mod, name)) for mod in modules[1:]]
    for mod in modules[1:]:
        setattr(mod, name, patched)
    try:
        yield patched
    finally:
        for mod, previous in reversed(restored):
            setattr(mod, name, previous)
        patcher.stop()


def set_fleet(name, value):
    """Assign a fleet symbol on every current binding (mirrors old fleet.X = v)."""
    for mod in _binding_modules(name):
        setattr(mod, name, value)





TEST_CONTROL_COMMIT = "c" * 40


def receipt(node_id: str = "studio-primary") -> dict[str, object]:
    return {
        "schema": "codex_fleet_receipt.v1",
        "node_id": node_id,
        "hostname_s": node_id,
        "platform": "darwin",
        "architecture": "arm64",
        "state": "CURRENT",
        "drift": [],
        "owner_actions": [],
        "control_commit": "a" * 40,
        "runner_commit": "b" * 40,
        "updated_at": "2026-07-26T00:00:00+00:00",
    }


def inventory(node_id: str = "studio-primary") -> dict[str, object]:
    return {
        "schema": "codex_fleet_inventory.v1",
        "node_id": node_id,
        "observed_at": "2026-07-27T00:00:00+00:00",
        "host": {
            "system": "windows",
            "os_name": "Windows 11 Pro",
            "os_version": "10.0.26200",
            "build": "26200",
            "manufacturer": "Example",
            "model": "Compute Box",
            "model_identifier": None,
        },
        "execution": {
            "kind": "wsl",
            "os_name": "Ubuntu",
            "os_version": "24.04",
            "kernel": "6.6.0-microsoft",
            "architecture": "x86_64",
        },
        "hardware": {
            "cpu_model": "Example CPU",
            "logical_cores": 16,
            "memory_bytes": 64 * 1024**3,
            "gpus": [
                {
                    "name": "Example GPU",
                    "memory_bytes": 24 * 1024**3,
                    "driver_version": "32.0.16.1074",
                }
            ],
        },
        "storage": {
            "scope": "execution-home",
            "total_bytes": 1024**4,
            "free_bytes": 512 * 1024**3,
        },
        "baseline": {
            "codex": {
                "ready": True,
                "kind": "windows_app_wsl",
                "version": "1.2.3",
            },
            "ssh": {"installed": True, "listening": True},
            "tailscale": {
                "installed": True,
                "online": True,
                "version": "1.84.0",
                "owner": "windows",
            },
        },
        "software": {
            "git": {"present": True, "version": "git version 2.50.0"},
            "docker": {"present": True, "version": "Docker version 28.0.0"},
        },
        "specialized_software": [
            {
                "id": "gpu-fan-management",
                "purpose": "GPU fan and thermal management",
                "name": "Fan Control",
                "version": "V230",
            }
        ],
    }


def dispatchable_inventory(node_id: str) -> dict[str, object]:
    payload = inventory(node_id)
    payload["observed_at"] = (
        fleet.dt.datetime.now(fleet.dt.timezone.utc)
        .replace(microsecond=0)
        .isoformat()
    )
    payload["capabilities"] = {
        "power": {"source": "ac"},
        "gui": {"interactive_session": False, "idle_seconds": None},
        "workload": {"busy": False, "thermal_state": "nominal"},
    }
    payload["scheduling"] = {
        "requires_ac": False,
        "power_ok": True,
        "preferred_for": ["gpu-compute"],
        "occupancy_required": True,
        "idle_threshold_seconds": 900,
        "interactive_session": False,
        "interactive_busy": False,
        "idle_seconds": None,
        "busy": False,
        "storage_ok": True,
        "thermal_ok": True,
        "eligible": True,
    }
    payload["remote_control"] = {
        "startup_configured": True,
        "running": True,
    }
    return payload


def admission(
    now: fleet.dt.datetime,
    *,
    required: list[str] | None = None,
    min_memory_gb: int = 0,
) -> dict[str, object]:
    return {
        "checked_at": now.astimezone(fleet.dt.timezone.utc).isoformat(),
        "inventory_age_seconds": 0,
        "requirements": sorted(required or []),
        "min_memory_gb": min_memory_gb,
        "power_ok": True,
        "storage_ok": True,
        "thermal_ok": True,
        "interactive_busy": False,
        "busy": False,
        "work_volume_ready": True,
    }


def lease_binding(
    now: fleet.dt.datetime,
    *,
    role: str | None = None,
    required: list[str] | None = None,
    min_memory_gb: int = 0,
) -> dict[str, object]:
    return {
        "role": role,
        "control_revision": TEST_CONTROL_COMMIT,
        "admission": admission(
            now,
            required=required,
            min_memory_gb=min_memory_gb,
        ),
    }


def fictional_node_policy(labels: list[str]) -> dict[str, object]:
    return {
        "approved": True,
        "display_name": "Fictional Windows Node",
        "availability_policy": "on_demand",
        "labels": labels,
        "notes": [],
        "scheduling": {
            "requires_ac": False,
            "min_free_gb": 100,
            "occupancy_required": True,
            "idle_threshold_seconds": 900,
            "preferred_for": ["test-workload"],
            "work_volume_required": False,
        },
    }


def fictional_registry() -> dict[str, object]:
    return {
        "schema": "codex_fleet_nodes.v1",
        "nodes": {
            "fictional-gpu-a": fictional_node_policy(
                [
                    "gpu",
                    "hyperv",
                    "windows",
                    "windows-clean-guest-reserve",
                    "wsl",
                ]
            ),
            "fictional-gpu-b": fictional_node_policy(
                ["gpu", "windows", "wsl"]
            ),
        },
        "specialized_software": [],
        "runner_roles": {
            "fictional-gpu-role": ["fictional-gpu-a", "fictional-gpu-b"],
            "fictional-reserve-role": ["fictional-gpu-a"],
            "fictional-runner-role": ["fictional-gpu-a"],
        },
        "runner_role_workloads": {
            "fictional-reserve-role": ["guest", "vm"],
        },
        "runner_bindings": {
            "fictional-runner-role": {
                "launch_mode": "windows-session-task",
                "min_memory_gb": 32,
                "node_id": "fictional-gpu-a",
                "repository": "example/fleet-fixture",
                "required_features": ["windows", "wsl"],
                "runner_name": "fictional-windows-runner",
            },
        },
        "desired_unregistered": [],
    }


def write_pet_source(root: Path) -> tuple[dict[str, object], dict[str, str]]:
    source = root / "assets/pets/fixture-pet"
    source.mkdir(parents=True)
    metadata = {
        "id": "fixture-pet",
        "displayName": "Fixture Pet",
        "description": "test pet",
        "spriteVersionNumber": 2,
        "spritesheetPath": "spritesheet.webp",
    }
    (source / "pet.json").write_text(json.dumps(metadata), encoding="utf-8")
    (source / "spritesheet.webp").write_bytes(b"test-webp")
    digests = {
        name: hashlib.sha256((source / name).read_bytes()).hexdigest()
        for name in fleet.PET_FILES
    }
    manifest = {
        "schema": "codex_fleet_pet_manifest.v1",
        "pets": [{"id": "fixture-pet", "files": digests}],
    }
    (root / "assets/pets/manifest.json").write_text(
        json.dumps(manifest),
        encoding="utf-8",
    )
    spec = {"user_assets": {"pets_manifest": "assets/pets/manifest.json"}}
    return spec, digests


def git(repository: Path, *arguments: str) -> str:
    return fleet.run(["git", "-C", str(repository), *arguments]).stdout.strip()


def commit_file(repository: Path, content: str, message: str) -> str:
    (repository / "tracked.txt").write_text(content, encoding="utf-8")
    git(repository, "add", "tracked.txt")
    git(repository, "commit", "-m", message)
    return git(repository, "rev-parse", "HEAD")


def repository_fixture(
    root: Path,
    *,
    default_branch: str = "main",
) -> tuple[Path, Path, Path]:
    remote = root / "demo.git"
    fleet.run(
        ["git", "init", "--bare", f"--initial-branch={default_branch}", str(remote)]
    )
    seed = root / "seed"
    fleet.run(["git", "init", f"--initial-branch={default_branch}", str(seed)])
    git(seed, "config", "user.name", "Fleet Test")
    git(seed, "config", "user.email", "fleet@example.invalid")
    commit_file(seed, "one\n", "initial")
    git(seed, "remote", "add", "origin", str(remote))
    git(seed, "push", "-u", "origin", default_branch)
    workspace = root / "workspace"
    workspace.mkdir()
    checkout = workspace / "demo"
    fleet.run(["git", "clone", str(remote), str(checkout)])
    git(checkout, "config", "user.name", "Fleet Test")
    git(checkout, "config", "user.email", "fleet@example.invalid")
    return seed, workspace, checkout


class CodexFleetTests(unittest.TestCase):
    def test_fetch_state_file_retries_a_transient_failure(self) -> None:
        failed = fleet.subprocess.CompletedProcess(
            ["gh", "api"], 1, "", "temporary network failure"
        )
        succeeded = fleet.subprocess.CompletedProcess(
            ["gh", "api"], 0, '{"schema":"codex_fleet_assets.v1"}', ""
        )
        with (
            patch_fleet("manifest", return_value={"repository": "example/fleet"}),
            patch_fleet("run", side_effect=[failed, succeeded]) as command,
            mock.patch("fleet.fleet_reconcile.time.sleep") as sleep,
        ):
            payload = fleet.fetch_state_file("ASSETS.json")
        self.assertEqual(payload, succeeded.stdout)
        self.assertEqual(command.call_count, 2)
        command.assert_called_with(mock.ANY, check=False, timeout=10)
        sleep.assert_called_once_with(0.25)

    def test_fetch_state_file_retries_a_timed_out_read(self) -> None:
        timed_out = fleet.subprocess.TimeoutExpired(["gh", "api"], timeout=10)
        succeeded = fleet.subprocess.CompletedProcess(
            ["gh", "api"], 0, '{"schema":"codex_fleet_assets.v1"}', ""
        )
        with (
            patch_fleet("manifest", return_value={"repository": "example/fleet"}),
            patch_fleet("run", side_effect=[timed_out, succeeded]) as command,
            mock.patch("fleet.fleet_reconcile.time.sleep") as sleep,
        ):
            payload = fleet.fetch_state_file("ASSETS.json")
        self.assertEqual(payload, succeeded.stdout)
        self.assertEqual(command.call_count, 2)
        command.assert_called_with(mock.ANY, check=False, timeout=10)
        sleep.assert_called_once_with(0.25)

    def test_fetch_state_file_bounds_repeated_timeouts(self) -> None:
        timed_out = fleet.subprocess.TimeoutExpired(["gh", "api"], timeout=10)
        with (
            patch_fleet("manifest", return_value={"repository": "example/fleet"}),
            patch_fleet("run", side_effect=timed_out) as command,
            mock.patch("fleet.fleet_reconcile.time.sleep") as sleep,
        ):
            with self.assertRaisesRegex(
                fleet.FleetError,
                r"unavailable after 3 attempts: ASSETS\.json: request timed out after 10 seconds",
            ):
                fleet.fetch_state_file("ASSETS.json")
        self.assertEqual(command.call_count, 3)
        self.assertEqual([call.args for call in sleep.call_args_list], [(0.25,), (0.75,)])

    def test_fetch_state_file_bounds_retries_and_reports_failure(self) -> None:
        failed = fleet.subprocess.CompletedProcess(
            ["gh", "api"], 1, "", "HTTP 503 service unavailable\nrequest id: demo"
        )
        with (
            patch_fleet("manifest", return_value={"repository": "example/fleet"}),
            patch_fleet("run", return_value=failed) as command,
            mock.patch("fleet.fleet_reconcile.time.sleep") as sleep,
        ):
            with self.assertRaisesRegex(
                fleet.FleetError,
                r"unavailable after 3 attempts: ASSETS\.json: HTTP 503 service unavailable request id: demo",
            ):
                fleet.fetch_state_file("ASSETS.json")
        self.assertEqual(command.call_count, 3)
        self.assertEqual([call.args for call in sleep.call_args_list], [(0.25,), (0.75,)])

    def test_nodes_json_exposes_controller_identity_for_data_job_consumers(self) -> None:
        catalog = {
            "schema": "codex_fleet_nodes.v1",
            "nodes": [],
        }
        with (
            patch_fleet("remote_asset_catalog", return_value=catalog),
            patch_fleet("controller_guard", return_value="controller-node"),
            mock.patch("sys.stdout", new_callable=io.StringIO) as stdout,
        ):
            self.assertEqual(fleet.fleet_nodes(json_output=True), 0)
        payload = json.loads(stdout.getvalue())
        self.assertEqual(payload["controller"], "controller-node")
        self.assertEqual(payload["schema"], "codex_fleet_nodes.v1")

    def test_repository_remote_parser_accepts_only_configured_owner(self) -> None:
        self.assertEqual(
            fleet.github_repository_from_remote(
                "git@github.com:example/opl-flow.git",
                expected_owner="example",
            ),
            "example/opl-flow",
        )
        self.assertEqual(
            fleet.github_repository_from_remote(
                "ssh://git@ssh.github.com:443/example/opl-flow.git",
                expected_owner="example",
            ),
            "example/opl-flow",
        )
        self.assertIsNone(
            fleet.github_repository_from_remote(
                "https://github.com/another/opl-flow.git",
                expected_owner="example",
            )
        )

    def test_repository_sync_fast_forwards_clean_main(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            root = Path(temp_dir)
            seed, workspace, checkout = repository_fixture(root)
            expected = commit_file(seed, "two\n", "second")
            git(seed, "push", "origin", "main")
            with patch_fleet("STATE_ROOT", root / "state"):
                report = fleet.reconcile_workspace_repositories(
                    root=workspace,
                    fetch=True,
                    apply=True,
                    expected_owner=None,
                )
            actual = git(checkout, "rev-parse", "HEAD")
        self.assertEqual(report["state"], "CURRENT")
        self.assertEqual(report["repositories"][0]["state"], "UPDATED")
        self.assertEqual(report["repositories"][0]["local_commit"], expected)
        self.assertEqual(actual, expected)

    def test_repository_sync_accepts_remote_default_master(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            root = Path(temp_dir)
            _, workspace, checkout = repository_fixture(root, default_branch="master")
            with patch_fleet("STATE_ROOT", root / "state"):
                report = fleet.reconcile_workspace_repositories(
                    root=workspace,
                    fetch=True,
                    apply=True,
                    expected_owner=None,
                )
        entry = report["repositories"][0]
        self.assertEqual(entry["default_branch"], "master")
        self.assertEqual(entry["branch"], "master")
        self.assertEqual(entry["state"], "CURRENT")
        self.assertEqual(checkout, workspace / "demo")

    def test_repository_sync_prefers_branch_upstream_remote(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            root = Path(temp_dir)
            _, workspace, checkout = repository_fixture(root)
            git(checkout, "remote", "rename", "origin", "gh-https")
            with patch_fleet("STATE_ROOT", root / "state"):
                report = fleet.reconcile_workspace_repositories(
                    root=workspace,
                    fetch=False,
                    apply=False,
                    expected_owner=None,
                )
        entry = report["repositories"][0]
        self.assertEqual(entry["state"], "CURRENT")
        self.assertEqual(entry["remote"], "gh-https")

    def test_repository_sync_uses_upstream_when_remote_head_is_absent(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            root = Path(temp_dir)
            _, workspace, checkout = repository_fixture(root)
            git(checkout, "symbolic-ref", "--delete", "refs/remotes/origin/HEAD")

            entry = fleet.reconcile_repository(
                checkout,
                fetch=False,
                apply=False,
                expected_owner=None,
            )

        self.assertIsNotNone(entry)
        self.assertEqual(entry["default_branch"], "main")
        self.assertEqual(entry["state"], "CURRENT")

    def test_repository_sync_preserves_dirty_main(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            root = Path(temp_dir)
            seed, workspace, checkout = repository_fixture(root)
            original = git(checkout, "rev-parse", "HEAD")
            commit_file(seed, "two\n", "second")
            git(seed, "push", "origin", "main")
            (checkout / "tracked.txt").write_text("local edit\n", encoding="utf-8")
            with patch_fleet("STATE_ROOT", root / "state"):
                report = fleet.reconcile_workspace_repositories(
                    root=workspace,
                    fetch=True,
                    apply=True,
                    expected_owner=None,
                )
            actual = git(checkout, "rev-parse", "HEAD")
            content = (checkout / "tracked.txt").read_text()
        entry = report["repositories"][0]
        self.assertEqual(entry["state"], "DIRTY")
        self.assertEqual(entry["behind"], 1)
        self.assertEqual(actual, original)
        self.assertEqual(content, "local edit\n")

    def test_repository_sync_preserves_task_branch(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            root = Path(temp_dir)
            _, workspace, checkout = repository_fixture(root)
            git(checkout, "remote", "rename", "origin", "gh-https")
            git(checkout, "checkout", "-b", "task/example")
            task_head = commit_file(checkout, "task\n", "task")
            with patch_fleet("STATE_ROOT", root / "state"):
                report = fleet.reconcile_workspace_repositories(
                    root=workspace,
                    fetch=True,
                    apply=True,
                    expected_owner=None,
                )
            actual = git(checkout, "rev-parse", "HEAD")
        entry = report["repositories"][0]
        self.assertEqual(entry["state"], "TASK_BRANCH")
        self.assertEqual(entry["remote"], "gh-https")
        self.assertEqual(entry["branch"], "task/example")
        self.assertEqual(actual, task_head)

    def test_repository_sync_preserves_diverged_main(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            root = Path(temp_dir)
            seed, workspace, checkout = repository_fixture(root)
            local_head = commit_file(checkout, "local\n", "local")
            commit_file(seed, "remote\n", "remote")
            git(seed, "push", "origin", "main")
            with patch_fleet("STATE_ROOT", root / "state"):
                report = fleet.reconcile_workspace_repositories(
                    root=workspace,
                    fetch=True,
                    apply=True,
                    expected_owner=None,
                )
            actual = git(checkout, "rev-parse", "HEAD")
        entry = report["repositories"][0]
        self.assertEqual(entry["state"], "DIVERGED")
        self.assertEqual(entry["ahead"], 1)
        self.assertEqual(entry["behind"], 1)
        self.assertEqual(actual, local_head)

    def test_repository_sync_reports_fetch_timeout(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            root = Path(temp_dir)
            _, workspace, checkout = repository_fixture(root)
            expected = git(checkout, "rev-parse", "HEAD")
            original = fleet.git_value

            def timeout_fetch(
                repository: Path,
                arguments: list[str],
                **kwargs: object,
            ) -> object:
                if arguments[:2] == ["fetch", "--prune"]:
                    raise fleet.subprocess.TimeoutExpired(arguments, 1)
                return original(repository, arguments, **kwargs)

            with patch_fleet("git_value", side_effect=timeout_fetch):
                report = fleet.reconcile_workspace_repositories(
                    root=workspace,
                    fetch=True,
                    apply=True,
                    expected_owner=None,
                )
            actual = git(checkout, "rev-parse", "HEAD")
        self.assertEqual(report["state"], "ATTENTION")
        self.assertEqual(report["repositories"][0]["state"], "FETCH_TIMEOUT")
        self.assertEqual(actual, expected)

    def test_repository_apply_requires_fresh_fetch(self) -> None:
        with self.assertRaisesRegex(fleet.FleetError, "requires a fresh fetch"):
            fleet.reconcile_workspace_repositories(fetch=False, apply=True)

    def test_instance_control_reuses_current_main_with_unrelated_edits(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            seed, _, checkout = repository_fixture(Path(directory))
            (seed / "fleet").mkdir()
            (seed / "fleet/nodes.json").write_text("{}\n", encoding="utf-8")
            git(seed, "add", "fleet/nodes.json")
            git(seed, "commit", "-m", "add Fleet config")
            git(seed, "push", "origin", "main")
            git(checkout, "pull", "--ff-only")
            original = git(checkout, "rev-parse", "HEAD")
            draft = checkout / "tracked.txt"
            draft.write_text("local draft\n", encoding="utf-8")
            with patch_fleet("CONTROL_ROOT", checkout / "fleet"):
                self.assertEqual(fleet.update_control(), original)

                commit_file(seed, "remote update\n", "advance main")
                git(seed, "push", "origin", "main")
                with self.assertRaisesRegex(fleet.FleetError, "dirty and cannot update"):
                    fleet.update_control()
                self.assertEqual(git(checkout, "rev-parse", "HEAD"), original)

                (checkout / "fleet/nodes.json").write_text('{"draft": true}\n', encoding="utf-8")
                with self.assertRaisesRegex(fleet.FleetError, "checkout is dirty$"):
                    fleet.update_control()

            self.assertEqual(draft.read_text(encoding="utf-8"), "local draft\n")

    def test_reconcile_marks_repository_attention_without_leaking_names(self) -> None:
        with (
            patch_fleet("run"),
            patch_fleet("control_commit", return_value="a" * 40),
            patch_fleet("checkout_commit", return_value="c" * 40),
            patch_fleet("update_flow", return_value="c" * 40),
            patch_fleet("update_control", return_value="a" * 40),
            patch_fleet("restart_after_flow_update"),
            patch_fleet(
    "manifest",
                return_value={
                    "repository": "example/fleet",
                    "runner": {},
                    "receipt_workflow": "receipt.yml",
                },
            ),
            patch_fleet("reconcile_pets"),
            patch_fleet("reconcile_workflow", return_value={"state": "CURRENT"}),
            patch_fleet("install_runner", return_value="b" * 40) as install_runner,
            patch_fleet(
                "fetch_skill_reference",
                return_value={"discovery_roots": []},
            ) as fetch_reference,
            patch_fleet(
                "reconcile_flow_experience_baseline",
                return_value={"status": "current"},
            ) as reconcile_baseline,
            patch_fleet(
    "runner_call",
                return_value={"ok": True, "result": {"ok": True, "drift": []}},
            ),
            patch_fleet("build_receipt", side_effect=lambda *args, **kwargs: receipt()),
            patch_fleet(
    "reconcile_workspace_repositories",
                return_value={
                    "state": "ATTENTION",
                    "repositories": [
                        {"repository": "private/name", "state": "DIRTY", "ahead": 0, "behind": 0},
                    ],
                },
            ) as repos,
            patch_fleet("collect_inventory", return_value={}),
            patch_fleet("node_registry", return_value={}),
            patch_fleet("atomic_json") as atomic_json,
        ):
            clean_base_result = fleet.reconcile(report=False, install_required=False)
            install_runner.assert_called_once_with({}, "a" * 40)
            fetch_reference.assert_called_once_with({}, "b" * 40)
            reconcile_baseline.assert_called_once_with()
            self.assertEqual(clean_base_result["state"], "CURRENT")
            self.assertEqual(clean_base_result["drift"], [])
            entry = repos.return_value["repositories"][0]
            self.assertIn(
                mock.call(fleet.STATE_ROOT / "repositories.json", repos.return_value),
                atomic_json.call_args_list,
            )
            entry["behind"] = 2
            deferred_result = fleet.reconcile(report=False, install_required=False)
            self.assertEqual(deferred_result["state"], "CURRENT")
            self.assertEqual(deferred_result["drift"], [])
            for state, ahead, behind in (
                ("DIRTY", 0, None), ("DIRTY", 1, 0), ("DIRTY", 1, 1),
                ("LOCAL_AHEAD", 1, 0), ("FETCH_TIMEOUT", None, None), ("FETCH_FAILED", None, None),
                ("TASK_BRANCH", None, None),
            ):
                with self.subTest(state=state, ahead=ahead, behind=behind):
                    entry.update(state=state, ahead=ahead, behind=behind)
                    result = fleet.reconcile(report=False, install_required=False)
                    self.assertEqual(result["state"], "CURRENT")
                    self.assertEqual(result["drift"], [])
            for state, ahead, behind in (
                ("DIVERGED", 1, 1),
                ("UPDATE_FAILED", 0, 1),
            ):
                with self.subTest(state=state, ahead=ahead, behind=behind):
                    entry.update(state=state, ahead=ahead, behind=behind)
                    result = fleet.reconcile(report=False, install_required=False)
                    self.assertEqual(result["state"], "UPDATE_REQUIRED")
                    self.assertEqual(result["drift"], ["development-repositories.attention"])
                    self.assertNotIn("private/name", json.dumps(result))
            entry.update(state="TASK_BRANCH", ahead=None, behind=None)
            task_branch_result = fleet.reconcile(report=False, install_required=False)
        self.assertEqual(task_branch_result["state"], "CURRENT")
        self.assertEqual(task_branch_result["drift"], [])

    def test_effective_codex_home_uses_windows_profile_in_wsl(self) -> None:
        def fake_run(command: list[str], **_: object) -> object:
            if command[0].endswith("cmd.exe"):
                return fleet.subprocess.CompletedProcess(
                    command, 0, "C:\\Users\\owner\r\n", ""
                )
            return fleet.subprocess.CompletedProcess(
                command, 0, "/mnt/c/Users/owner\n", ""
            )

        with (
            mock.patch.dict(fleet.os.environ, {}, clear=True),
            mock.patch.object(fleet.platform, "release", return_value="WSL2-microsoft"),
            mock.patch.object(fleet.Path, "is_file", return_value=True),
            mock.patch.object(fleet.shutil, "which", return_value="/usr/bin/wslpath"),
            patch_fleet("run", side_effect=fake_run),
        ):
            result = fleet.effective_codex_home()
        self.assertEqual(result, Path("/mnt/c/Users/owner/.codex"))

    def test_reconcile_pets_backs_up_replaces_and_reaches_fixed_point(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            root = Path(temp_dir)
            control = root / "control"
            control.mkdir()
            spec, digests = write_pet_source(control)
            codex_home = root / "codex"
            old = codex_home / "pets/fixture-pet"
            old.mkdir(parents=True)
            (old / "pet.json").write_text("old", encoding="utf-8")
            (old / "spritesheet.webp").write_bytes(b"old")
            state = root / "state"

            first = fleet.reconcile_pets(
                spec,
                codex_home=codex_home,
                control_root=control,
                state_root=state,
            )
            backup_count = len(list((state / "backups/pets").iterdir()))
            second = fleet.reconcile_pets(
                spec,
                codex_home=codex_home,
                control_root=control,
                state_root=state,
            )

            self.assertEqual(first, ["fixture-pet"])
            self.assertEqual(second, [])
            self.assertEqual(backup_count, 1)
            self.assertTrue(fleet.pet_files_match(old, digests))

    def test_reconcile_pets_rolls_back_failed_install_verification(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            root = Path(temp_dir)
            control = root / "control"
            control.mkdir()
            spec, _ = write_pet_source(control)
            codex_home = root / "codex"
            target = codex_home / "pets/fixture-pet"
            target.mkdir(parents=True)
            (target / "pet.json").write_text("old", encoding="utf-8")
            (target / "spritesheet.webp").write_bytes(b"old")
            original = {path.name: path.read_bytes() for path in target.iterdir()}
            real_match = fleet.pet_files_match
            calls = 0

            def fail_installed(path: Path, expected: dict[str, str]) -> bool:
                nonlocal calls
                calls += 1
                if calls == 3:
                    return False
                return real_match(path, expected)

            with patch_fleet("pet_files_match", side_effect=fail_installed):
                with self.assertRaisesRegex(fleet.FleetError, "installed pet"):
                    fleet.reconcile_pets(
                        spec,
                        codex_home=codex_home,
                        control_root=control,
                        state_root=root / "state",
                    )

            restored = {path.name: path.read_bytes() for path in target.iterdir()}
        self.assertEqual(restored, original)

    def test_pet_manifest_rejects_changed_source_bytes(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            root = Path(temp_dir)
            spec, _ = write_pet_source(root)
            (root / "assets/pets/fixture-pet/spritesheet.webp").write_bytes(b"changed")
            with self.assertRaisesRegex(fleet.FleetError, "digest changed"):
                fleet.pet_manifest(spec, control_root=root)

    def test_node_id_is_stable_and_path_safe(self) -> None:
        self.assertEqual(fleet.normalize_node_id("Studio Primary.local"), "studio-primary-local")
        with self.assertRaises(fleet.FleetError):
            fleet.normalize_node_id("../../owner")

    def test_run_tolerates_non_utf8_owner_output(self) -> None:
        result = fleet.run(
            [
                sys.executable,
                "-c",
                "import sys; sys.stdout.buffer.write(bytes([0xb3]))",
            ]
        )
        self.assertEqual(result.stdout, "\ufffd")

    def test_flow_update_restarts_into_new_script_bytes(self) -> None:
        with mock.patch.object(fleet.os, "execv") as restart:
            fleet.restart_after_flow_update("a" * 40, "b" * 40)
        restart.assert_called_once_with(
            sys.executable,
            [sys.executable, str(SCRIPT.resolve()), *sys.argv[1:]],
        )

        with mock.patch.object(fleet.os, "execv") as restart:
            fleet.restart_after_flow_update("a" * 40, "a" * 40)
        restart.assert_not_called()

    def test_receipt_allows_extra_fields_and_rejects_missing_or_invalid_fields(self) -> None:
        payload = receipt()
        payload["future_receipt_field"] = "ignored-forward-compat"
        validated = fleet.validate_receipt(payload)
        self.assertEqual(validated["node_id"], "studio-primary")
        self.assertEqual(validated["future_receipt_field"], "ignored-forward-compat")

        missing = receipt()
        missing.pop("node_id")
        with self.assertRaisesRegex(fleet.FleetError, "fields"):
            fleet.validate_receipt(missing)

        bad_commit = receipt()
        bad_commit["control_commit"] = "not-a-sha"
        with self.assertRaises(fleet.FleetError):
            fleet.validate_receipt(bad_commit)

    def test_record_receipt_allows_extra_report_and_receipt_fields(self) -> None:
        nested_receipt = receipt("fictional-render-node")
        nested_receipt["future_receipt_flag"] = True
        payload = {
            "schema": "codex_fleet_report.v1",
            "receipt": nested_receipt,
            "inventory": inventory("fictional-render-node"),
            "future_report_meta": {"v": 2},
        }
        encoded = base64.urlsafe_b64encode(
            json.dumps(payload).encode("utf-8")
        ).decode("ascii")
        with tempfile.TemporaryDirectory() as temp_dir:
            root = Path(temp_dir)
            with patch_fleet("node_registry", return_value=fictional_registry()):
                destination = fleet.record_receipt(root, encoded)
            stored_receipt = json.loads(destination.read_text(encoding="utf-8"))
        self.assertEqual(stored_receipt["node_id"], "fictional-render-node")
        self.assertTrue(stored_receipt["future_receipt_flag"])

    def test_record_receipt_generates_status_without_payload_bytes(self) -> None:
        payload = receipt()
        encoded = base64.urlsafe_b64encode(
            json.dumps(payload).encode("utf-8")
        ).decode("ascii")
        with tempfile.TemporaryDirectory() as temp_dir:
            root = Path(temp_dir)
            with patch_fleet(
                "node_registry", return_value=fictional_registry()
            ):
                destination = fleet.record_receipt(root, encoded)
            status = (root / "STATUS.md").read_text(encoding="utf-8")
            stored = json.loads(destination.read_text(encoding="utf-8"))
        self.assertEqual(stored, payload)
        self.assertIn("studio-primary", status)
        self.assertNotIn("should-not-be-accepted", status)

    def test_record_report_writes_inventory_and_human_assets(self) -> None:
        payload = {
            "schema": "codex_fleet_report.v1",
            "receipt": receipt("fictional-render-node"),
            "inventory": inventory("fictional-render-node"),
        }
        encoded = base64.urlsafe_b64encode(
            json.dumps(payload).encode("utf-8")
        ).decode("ascii")
        registry = fictional_registry()
        render_policy = fictional_node_policy(["gpu", "windows", "wsl"])
        render_policy["display_name"] = "Fictional Render Node"
        render_policy["notes"] = [
            {
                "category": "hardware-control",
                "summary": "GPU 风扇由专用 Windows 控制软件管理",
            }
        ]
        registry["nodes"]["fictional-render-node"] = render_policy
        with tempfile.TemporaryDirectory() as temp_dir:
            root = Path(temp_dir)
            with patch_fleet("node_registry", return_value=registry):
                destination = fleet.record_receipt(root, encoded)
            stored = json.loads(
                destination.with_name("inventory.json").read_text(encoding="utf-8")
            )
            assets = (root / "ASSETS.md").read_text(encoding="utf-8")
            catalog = json.loads((root / "ASSETS.json").read_text(encoding="utf-8"))
        self.assertEqual(stored["hardware"]["gpus"][0]["name"], "Example GPU")
        self.assertIn("Fan Control", assets)
        self.assertIn("# OPL Fleet 资产清单", assets)
        self.assertIn("## 设备总览", assets)
        self.assertIn("GPU 风扇由专用 Windows 控制软件管理", assets)
        self.assertIn("#### 运维注意事项", assets)
        self.assertEqual(catalog["schema"], "codex_fleet_assets.v1")

    def test_select_nodes_filters_capability_memory_and_freshness(self) -> None:
        item = {
            "node_id": "fictional-gpu-node",
            "policy": {
                "approved": True,
                "display_name": "Windows NUC",
                "labels": ["windows", "wsl", "gpu"],
                "notes": [],
            },
            "receipt": receipt("fictional-gpu-node"),
            "inventory": inventory("fictional-gpu-node"),
        }
        item["inventory"]["observed_at"] = (
            fleet.dt.datetime.now(fleet.dt.timezone.utc)
            .replace(microsecond=0)
            .isoformat()
        )
        selected = fleet.select_nodes(
            {"nodes": [item]},
            required={"gpu", "docker"},
            min_memory_gb=32,
            max_age_hours=36,
        )
        rejected = fleet.select_nodes(
            {"nodes": [item]},
            required={"apple-silicon"},
            min_memory_gb=32,
            max_age_hours=36,
        )
        self.assertEqual(
            [entry["node_id"] for entry in selected],
            ["fictional-gpu-node"],
        )
        self.assertEqual(rejected, [])

    def test_execution_requirements_json_normalizes_gpu_intent(self) -> None:
        request = fleet.dispatch_request(
            fleet.argparse.Namespace(
                requirements_json=json.dumps(
                    {
                        "schema": "opl_execution_requirements.v1",
                        "adapter": "ssh-session",
                        "requires": ["windows", "wsl"],
                        "min_memory_gb": 32,
                        "gpu_api": "cuda",
                        "min_gpu_memory_gb": 20,
                        "gpu_model": "RTX 4090",
                        "workload_class": "background",
                        "priority": 300,
                        "preemptible": True,
                        "phase": "interruptible",
                        "ttl_seconds": 3600,
                    }
                ),
                adapter=None,
                node_id=None,
                role=None,
                requires=None,
                min_memory_gb=None,
                gpu_api=None,
                min_gpu_memory_gb=None,
                gpu_model=None,
                workload_class=None,
                priority=None,
                preemptible=None,
                phase=None,
                ttl_seconds=None,
            )
        )
        self.assertEqual(request["adapter"], "ssh-session")
        self.assertEqual(request["gpu_api"], "cuda")
        self.assertEqual(request["min_gpu_memory_gb"], 20)
        self.assertEqual(request["gpu_model"], "RTX 4090")
        self.assertEqual(request["requires"], ["cuda", "gpu", "windows", "wsl"])

    def test_cuda_metal_model_and_gpu_memory_filter_the_same_gpu(self) -> None:
        cuda_inventory = dispatchable_inventory("fictional-cuda")
        cuda_inventory["hardware"]["gpus"] = [
            {
                "name": "NVIDIA GeForce RTX 4090",
                "memory_bytes": 24 * 1024**3,
                "driver_version": "999.1",
            }
        ]
        metal_inventory = dispatchable_inventory("fictional-metal")
        metal_inventory["host"]["system"] = "darwin"
        metal_inventory["execution"] = {
            "kind": "native",
            "os_name": "macOS",
            "os_version": "26.0",
            "kernel": "25.0",
            "architecture": "arm64",
        }
        metal_inventory["hardware"]["memory_bytes"] = 64 * 1024**3
        metal_inventory["hardware"]["gpus"] = [{"name": "Apple M4 Max"}]
        catalog = {
            "nodes": [
                {
                    "node_id": "fictional-cuda",
                    "policy": fictional_node_policy(["windows", "wsl", "gpu"]),
                    "receipt": receipt("fictional-cuda"),
                    "inventory": cuda_inventory,
                },
                {
                    "node_id": "fictional-metal",
                    "policy": fictional_node_policy(["macos", "apple-silicon"]),
                    "receipt": receipt("fictional-metal"),
                    "inventory": metal_inventory,
                },
            ]
        }
        cuda = fleet.select_nodes(
            catalog,
            required={"gpu", "cuda"},
            min_memory_gb=16,
            max_age_hours=36,
            gpu_api="cuda",
            min_gpu_memory_gb=20,
            gpu_model="RTX 4090",
        )
        metal = fleet.select_nodes(
            catalog,
            required={"gpu", "metal"},
            min_memory_gb=16,
            max_age_hours=36,
            gpu_api="metal",
            min_gpu_memory_gb=32,
            gpu_model="M4 Max",
        )
        rejected = fleet.select_nodes(
            catalog,
            required={"gpu", "cuda"},
            min_memory_gb=16,
            max_age_hours=36,
            gpu_api="cuda",
            min_gpu_memory_gb=25,
            gpu_model="RTX 4090",
        )
        self.assertEqual([item["node_id"] for item in cuda], ["fictional-cuda"])
        self.assertEqual([item["node_id"] for item in metal], ["fictional-metal"])
        self.assertEqual(rejected, [])

    def test_windows_gpu_peers_have_equal_policy_and_selection_weight(self) -> None:
        registry = fictional_registry()
        entries = []
        for node_id in ("fictional-gpu-a", "fictional-gpu-b"):
            entries.append(
                {
                    "node_id": node_id,
                    "policy": registry["nodes"][node_id],
                    "receipt": receipt(node_id),
                    "inventory": dispatchable_inventory(node_id),
                }
            )
        selected = fleet.select_nodes(
            {"nodes": list(reversed(entries))},
            required={"windows", "wsl", "gpu", "docker"},
            min_memory_gb=32,
            max_age_hours=36,
        )
        self.assertEqual(
            [entry["node_id"] for entry in selected],
            ["fictional-gpu-a", "fictional-gpu-b"],
        )
        self.assertEqual(
            registry["nodes"]["fictional-gpu-a"]["scheduling"],
            registry["nodes"]["fictional-gpu-b"]["scheduling"],
        )

    def test_reserve_capabilities_require_live_hyperv_and_system_broker(self) -> None:
        registry = fictional_registry()
        entries = []
        for node_id in ("fictional-gpu-a", "fictional-gpu-b"):
            live_inventory = dispatchable_inventory(node_id)
            if node_id == "fictional-gpu-a":
                live_inventory["capabilities"]["virtualization"] = {
                    "hypervisor_ready": True,
                    "hyper_v": {"present": True},
                    "hyper_v_broker": {
                        "available": True,
                        "system_owned": True,
                    },
                }
            entries.append(
                {
                    "node_id": node_id,
                    "policy": registry["nodes"][node_id],
                    "receipt": receipt(node_id),
                    "inventory": live_inventory,
                }
            )
        self.assertNotIn(
            "windows-clean-guest-reserve",
            fleet.node_features(entries[0]),
        )
        self.assertEqual(
            fleet.node_features(entries[0], live_only_observed=True)
            & {"hyperv", "windows-clean-guest-reserve"},
            {"hyperv", "windows-clean-guest-reserve"},
        )
        selected = fleet.select_nodes(
            {"nodes": entries},
            required={
                "windows",
                "wsl",
                "hyperv",
                "windows-clean-guest-reserve",
            },
            min_memory_gb=32,
            max_age_hours=36,
        )
        self.assertEqual(selected, [])
        self.assertEqual(
            registry["runner_roles"]["fictional-reserve-role"],
            ["fictional-gpu-a"],
        )
        fleet.assert_runner_role_workload(
            "fictional-reserve-role",
            "guest",
            registry=registry,
        )
        with self.assertRaisesRegex(fleet.FleetError, "does not allow workload"):
            fleet.assert_runner_role_workload(
                "fictional-reserve-role",
                "background",
                registry=registry,
            )

    def test_fictional_registry_validates_without_production_identities(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            root = Path(temp_dir)
            (root / "nodes.json").write_text(
                json.dumps(fictional_registry()),
                encoding="utf-8",
            )
            registry = fleet.node_registry(control_root=root)
        self.assertEqual(
            registry["runner_bindings"]["fictional-runner-role"]["repository"],
            "example/fleet-fixture",
        )

    def test_instance_configuration_owns_the_registry(self) -> None:
        previous = fleet.CONTROL_ROOT
        with tempfile.TemporaryDirectory() as temp_dir:
            instance = Path(temp_dir)
            control = instance / "fleet"
            control.mkdir()
            (control / "nodes.json").write_text(
                json.dumps(fictional_registry()), encoding="utf-8"
            )
            (control / "fleet.json").write_text("{}\n", encoding="utf-8")
            try:
                with patch_fleet("INSTANCE_POINTER_PATH", instance / "pointer.json"), patch_fleet("CONFIG_PATH", instance / "node.json"):
                    fleet.configure_instance(instance)
                    registry = fleet.node_registry()
                    self.assertEqual(fleet.CONTROL_ROOT, control.resolve())
            finally:
                set_fleet("CONTROL_ROOT", previous)
        self.assertEqual(registry["schema"], "codex_fleet_nodes.v1")

    def test_instance_configuration_is_required(self) -> None:
        with (
            tempfile.TemporaryDirectory() as temp_dir,
            mock.patch.dict(fleet.os.environ, {}, clear=True),
            patch_fleet(
                "INSTANCE_POINTER_PATH", Path(temp_dir) / "missing.json"
            ),
        ):
            with self.assertRaisesRegex(fleet.FleetError, "pass --instance"):
                fleet.configure_instance(None)

    def test_instance_pointer_is_private_and_resolves_fleet_root(self) -> None:
        previous = fleet.CONTROL_ROOT
        with tempfile.TemporaryDirectory() as temp_dir:
            root = Path(temp_dir)
            instance = root / "instance"
            (instance / "fleet").mkdir(parents=True)
            for name in ("fleet.json", "nodes.json"):
                (instance / "fleet" / name).write_text("{}\n", encoding="utf-8")
            pointer = root / "instance.json"
            pointer.write_text(
                json.dumps(
                    {
                        "schema": "opl_flow_instance_pointer.v1",
                        "path": str(instance),
                    }
                ),
                encoding="utf-8",
            )
            pointer.chmod(0o600)
            try:
                with (
                    mock.patch.dict(fleet.os.environ, {}, clear=True),
                    patch_fleet("INSTANCE_POINTER_PATH", pointer),
                    patch_fleet("CONFIG_PATH", root / "node.json"),
                ):
                    self.assertEqual(fleet.configure_instance(None), instance.resolve())
            finally:
                set_fleet("CONTROL_ROOT", previous)

    def test_install_fleet_command_creates_stable_owner_entry(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            home = Path(temp_dir)
            with mock.patch.object(fleet.Path, "home", return_value=home):
                destination = fleet.install_fleet_command()
            self.assertEqual(destination, home / ".local/bin/opl-fleet")
            self.assertEqual(destination.resolve(), SCRIPT.resolve())

    def test_reconcile_updates_flow_before_instance_control(self) -> None:
        order: list[str] = []

        def update_flow() -> str:
            order.append("flow")
            return "b" * 40

        def restart(previous: str, current: str) -> None:
            order.append(f"restart:{previous}:{current}")

        def update_control() -> str:
            order.append("instance")
            raise fleet.FleetError("dirty instance checkout")

        with (
            patch_fleet("run") as command,
            patch_fleet("checkout_commit", return_value="a" * 40),
            patch_fleet("update_flow", side_effect=update_flow),
            patch_fleet(
    "restart_after_flow_update",
                side_effect=restart,
            ),
            patch_fleet("update_control", side_effect=update_control),
            patch_fleet(
                "manifest",
                return_value={"repository": "example/fleet", "runner": {}, "receipt_workflow": "receipt.yml"},
            ),
            patch_fleet("reconcile_pets"),
            patch_fleet("reconcile_workflow", return_value={"state": "CURRENT"}),
            patch_fleet("install_runner", return_value="b" * 40),
            patch_fleet("fetch_skill_reference", return_value={"discovery_roots": []}),
            patch_fleet("reconcile_flow_experience_baseline", return_value={"status": "current"}),
            patch_fleet("runner_call", return_value={"ok": True, "result": {"ok": True, "drift": []}}),
            patch_fleet("build_receipt", side_effect=lambda *args, **kwargs: receipt()),
            patch_fleet(
                "reconcile_workspace_repositories",
                return_value={"state": "CURRENT", "repositories": []},
            ),
            patch_fleet("collect_inventory", return_value={}),
            patch_fleet("node_registry", return_value={}),
            patch_fleet("atomic_json") as atomic_json,
        ):
            result = fleet.reconcile(report=False, install_required=False)

        self.assertEqual(result["state"], "CURRENT")
        self.assertEqual(
            order,
            ["flow", f"restart:{'a' * 40}:{'b' * 40}", "instance"],
        )
        self.assertNotIn(mock.call(["gh", "auth", "status"]), command.mock_calls)
        notes_calls = [
            call.args[1]
            for call in atomic_json.call_args_list
            if call.args[0] == fleet.STATE_ROOT / "reconcile-notes.json"
        ]
        self.assertEqual(len(notes_calls), 1)
        self.assertTrue(
            any("instance self-update skipped" in note for note in notes_calls[0]["notes"])
        )

    def test_lease_lifecycle_enforces_owner_and_compare_and_swap(self) -> None:
        now = fleet.dt.datetime(2026, 7, 27, tzinfo=fleet.dt.timezone.utc)
        with tempfile.TemporaryDirectory() as temp_dir:
            state_root = Path(temp_dir)
            lease = fleet.acquire_lease_record(
                node_id="fictional-node",
                owner_task="task-a",
                owner_thread="thread-a",
                owner_run="run-a",
                workload_class="background",
                priority=100,
                preemptible=True,
                phase="interruptible",
                ttl_seconds=300,
                **lease_binding(now),
                state_root=state_root,
                now=now,
            )
            self.assertEqual(
                (state_root / "controller/leases.sqlite3").stat().st_mode & 0o777,
                0o600,
            )
            with self.assertRaisesRegex(fleet.FleetError, "already has"):
                fleet.acquire_lease_record(
                    node_id="fictional-node",
                    owner_task="task-b",
                    owner_thread=None,
                    owner_run=None,
                    workload_class="background",
                    priority=101,
                    preemptible=True,
                    phase="interruptible",
                    ttl_seconds=300,
                    **lease_binding(now),
                    state_root=state_root,
                    now=now,
                )
            with self.assertRaisesRegex(fleet.FleetError, "owner mismatch"):
                fleet.renew_lease_record(
                    node_id="fictional-node",
                    lease_id=lease["lease_id"],
                    generation=lease["generation"],
                    nonce=lease["nonce"],
                    owner_task="task-b",
                    ttl_seconds=300,
                    state_root=state_root,
                    now=now,
                )
            renewed = fleet.renew_lease_record(
                node_id="fictional-node",
                lease_id=lease["lease_id"],
                generation=lease["generation"],
                nonce=lease["nonce"],
                owner_task="task-a",
                ttl_seconds=300,
                phase="non-interruptible",
                state_root=state_root,
                now=now,
            )
            with self.assertRaisesRegex(fleet.FleetError, "safely preemptible"):
                fleet.acquire_lease_record(
                    node_id="fictional-node",
                    owner_task="task-b",
                    owner_thread=None,
                    owner_run=None,
                    workload_class="foreground",
                    priority=1000,
                    preemptible=False,
                    phase="interruptible",
                    ttl_seconds=300,
                    **lease_binding(now),
                    preempt_lease_id=renewed["lease_id"],
                    preempt_generation=renewed["generation"],
                    preempt_nonce=renewed["nonce"],
                    state_root=state_root,
                    now=now,
                )
            with self.assertRaisesRegex(fleet.FleetError, "compare-and-swap"):
                fleet.release_lease_record(
                    node_id="fictional-node",
                    lease_id=lease["lease_id"],
                    generation=lease["generation"],
                    nonce=lease["nonce"],
                    owner_task="task-a",
                    state_root=state_root,
                    now=now,
                )
            released = fleet.release_lease_record(
                node_id="fictional-node",
                lease_id=renewed["lease_id"],
                generation=renewed["generation"],
                nonce=renewed["nonce"],
                owner_task="task-a",
                state_root=state_root,
                now=now,
            )
            store = fleet.read_lease_store(state_root=state_root)
        self.assertEqual(released["phase"], "non-interruptible")
        self.assertEqual(store["leases"], {})
        self.assertEqual(
            [event["event"] for event in store["audit"]],
            ["acquire", "renew", "release"],
        )

    def test_local_dispatch_is_explicitly_local_without_a_fleet_instance(self) -> None:
        result = fleet.main(
            [
                "dispatch",
                "plan",
                "--adapter",
                "local-codex",
            ]
        )
        self.assertEqual(result, 0)

    def test_dispatch_plan_admits_native_remote_codex(self) -> None:
        request = fleet.argparse.Namespace(
            adapter="remote-codex",
            node_id=None,
            role=None,
            requires="gpu",
            min_memory_gb=24,
            workload_class="job",
            priority=500,
            preemptible=False,
            phase="non-interruptible",
            ttl_seconds=3600,
        )
        catalog = {
            "nodes": [
                {
                    "node_id": "fictional-gpu-a",
                    "policy": {
                        "approved": True,
                        "display_name": "GPU A",
                        "labels": ["windows"],
                    },
                    "receipt": {"state": "CURRENT"},
                    "inventory": dispatchable_inventory("fictional-gpu-a"),
                }
            ]
        }
        with (
            patch_fleet("remote_asset_catalog", return_value=catalog),
            patch_fleet(
    "manifest",
                return_value={"inventory": {"max_age_hours": 36}},
            ),
            patch_fleet("active_lease_map", return_value={}),
        ):
            normalized = fleet.dispatch_request(request)
            result = fleet.dispatch_plan_payload(normalized)
        self.assertEqual(result["status"], "ready-to-acquire")
        self.assertEqual(result["selection"]["candidate_count"], 1)
        self.assertIn("native Codex App", result["next_action"])

    def test_dispatch_plan_rejects_remote_codex_without_daemon(self) -> None:
        request = fleet.argparse.Namespace(
            adapter="remote-codex",
            node_id="fictional-gpu-a",
            role=None,
            requires="windows,wsl",
            min_memory_gb=24,
            workload_class="background",
            priority=300,
            preemptible=True,
            phase="interruptible",
            ttl_seconds=3600,
        )
        candidate = dispatchable_inventory("fictional-gpu-a")
        candidate["remote_control"]["running"] = False
        catalog = {
            "nodes": [
                {
                    "node_id": "fictional-gpu-a",
                    "policy": {"approved": True, "display_name": "GPU A"},
                    "receipt": {"state": "CURRENT"},
                    "inventory": candidate,
                }
            ]
        }
        with (
            patch_fleet("remote_asset_catalog", return_value=catalog),
            patch_fleet("manifest", return_value={"inventory": {"max_age_hours": 36}}),
            patch_fleet("active_lease_map", return_value={}),
        ):
            result = fleet.dispatch_plan_payload(fleet.dispatch_request(request))
        self.assertEqual(result["status"], "unavailable")
        self.assertEqual(result["selection"]["candidate_count"], 0)

    def test_remote_codex_acquire_uses_native_transport_and_keeps_fleet_gates(self) -> None:
        now = fleet.dt.datetime(2026, 8, 2, tzinfo=fleet.dt.timezone.utc)
        node_id = "fictional-gpu-a"
        node_inventory = dispatchable_inventory(node_id)
        node_inventory["observed_at"] = now.isoformat()
        catalog = {
            "nodes": [
                {
                    "node_id": node_id,
                    "policy": {
                        "approved": True,
                        "display_name": "GPU A",
                        "labels": ["windows"],
                    },
                    "receipt": {"state": "CURRENT"},
                    "inventory": node_inventory,
                }
            ]
        }
        doctor = {
            "approved": True,
            "receipt_state": "CURRENT",
            "inventory_fresh": True,
            "codex_ready": True,
            "ssh": {"reachable": False},
            "tailscale": {"online": False},
            "scheduling": {
                "power_ok": True,
                "storage_ok": True,
                "thermal_ok": True,
                "interactive_busy": False,
                "busy": False,
            },
            "work_volume": {"ready": True},
            "features": ["windows", "wsl"],
            "memory_bytes": 64 * 1024**3,
            "gpus": [],
            "inventory_age_seconds": 0,
            "checked_at": now.isoformat(),
            "admission_ready": False,
        }
        args = fleet.argparse.Namespace(
            adapter="remote-codex",
            requirements_json=None,
            node_id=node_id,
            role=None,
            requires="windows,wsl",
            min_memory_gb=24,
            gpu_api="any",
            min_gpu_memory_gb=0,
            gpu_model=None,
            workload_class="background",
            priority=300,
            preemptible=True,
            phase="interruptible",
            ttl_seconds=3600,
            owner_task="dispatch-task",
            owner_thread="dispatch-thread",
            owner_run="dispatch-run",
            preempt_lease_id=None,
            preempt_generation=None,
            preempt_nonce=None,
        )
        with tempfile.TemporaryDirectory() as temp_dir:
            previous_state_root = fleet.STATE_ROOT
            try:
                set_fleet("STATE_ROOT", Path(temp_dir))
                with (
                    patch_fleet("controller_guard"),
                    patch_fleet("node_registry", return_value=fictional_registry()),
                    patch_fleet("remote_asset_catalog", return_value=catalog),
                    patch_fleet("manifest", return_value={"inventory": {"max_age_hours": 36}}),
                    patch_fleet("doctor_result", return_value=doctor) as doctor_mock,
                    patch_fleet("control_commit", return_value=TEST_CONTROL_COMMIT),
                    patch_fleet("utc_now", return_value=now),
                    contextlib.redirect_stdout(io.StringIO()) as output,
                ):
                    self.assertEqual(fleet.fleet_dispatch_acquire(args), 0)
                payload = json.loads(output.getvalue())
            finally:
                set_fleet("STATE_ROOT", previous_state_root)
        doctor_mock.assert_called_once_with(node_id, catalog=catalog)
        self.assertEqual(payload["lease"]["dispatch_adapter"], "remote-codex")
        self.assertEqual(payload["executor"]["kind"], "native-codex-app")
        self.assertFalse(payload["executor"]["stores_prompt_or_session"])

    def test_remote_control_inventory_is_strictly_sanitized(self) -> None:
        payload = dispatchable_inventory("fictional-node")
        self.assertIs(fleet.validate_inventory(payload), payload)
        payload["remote_control"]["environment_id"] = "must-not-be-stored"
        with self.assertRaisesRegex(Exception, "forbidden identity field"):
            fleet.validate_inventory(payload)

    def test_wsl_remote_control_probe_validates_the_app_login_task(self) -> None:
        inventory_module = sys.modules["fleet_inventory"]
        with mock.patch.object(
            inventory_module,
            "powershell_json",
            return_value={"startup_configured": True, "running": True},
        ) as powershell:
            status = inventory_module.remote_control_status(True)
        script = powershell.call_args.args[0]
        self.assertEqual(status, {"startup_configured": True, "running": True})
        self.assertIn("MSFT_TaskLogonTrigger", script)
        self.assertIn("$logon -and", script)
        self.assertIn("explorer.exe", script)
        self.assertIn(inventory_module.WINDOWS_CODEX_APP_ID, script)
        self.assertNotIn("remote-control start", script)

    def test_dispatch_lease_only_acquire_verify_release(self) -> None:
        now = fleet.dt.datetime(2026, 7, 30, tzinfo=fleet.dt.timezone.utc)
        catalog = {
            "nodes": [
                {
                    "node_id": "fictional-gpu-a",
                    "policy": {"approved": True, "display_name": "GPU A"},
                    "receipt": {"state": "CURRENT"},
                    "inventory": dispatchable_inventory("fictional-gpu-a"),
                }
            ]
        }
        catalog["nodes"][0]["inventory"]["observed_at"] = now.isoformat()
        doctor = {
            "approved": True,
            "receipt_state": "CURRENT",
            "inventory_fresh": True,
            "codex_ready": True,
            "ssh": {"reachable": True},
            "tailscale": {"online": True},
            "scheduling": {
                "power_ok": True,
                "storage_ok": True,
                "thermal_ok": True,
                "interactive_busy": False,
                "busy": False,
            },
            "work_volume": {"ready": True},
            "features": ["gpu", "windows", "wsl"],
            "memory_bytes": 64 * 1024**3,
            "inventory_age_seconds": 0,
            "checked_at": now.isoformat(),
            "admission_ready": True,
        }
        args = fleet.argparse.Namespace(
            adapter="lease-only",
            node_id=None,
            role=None,
            requires="gpu",
            min_memory_gb=24,
            workload_class="background",
            priority=300,
            preemptible=True,
            phase="interruptible",
            ttl_seconds=3600,
            owner_task="dispatch-task",
            owner_thread="dispatch-thread",
            owner_run="dispatch-run",
            preempt_lease_id=None,
            preempt_generation=None,
            preempt_nonce=None,
        )
        with tempfile.TemporaryDirectory() as temp_dir:
            state_root = Path(temp_dir)
            previous_state_root = fleet.STATE_ROOT
            try:
                set_fleet("STATE_ROOT", state_root)
                with (
                    patch_fleet("controller_guard", return_value="controller"),
                    patch_fleet("node_registry", return_value=fictional_registry()),
                    patch_fleet("remote_asset_catalog", return_value=catalog),
                    patch_fleet(
    "manifest",
                        return_value={"inventory": {"max_age_hours": 36}},
                    ),
                    patch_fleet("doctor_result", return_value=doctor),
                    patch_fleet("control_commit", return_value=TEST_CONTROL_COMMIT),
                    patch_fleet("utc_now", return_value=now),
                ):
                    with contextlib.redirect_stdout(io.StringIO()) as output:
                        self.assertEqual(fleet.fleet_dispatch_acquire(args), 0)
                    acquired = json.loads(output.getvalue())
                    dispatch_id = acquired["dispatch_id"]
                    self.assertEqual(acquired["status"], "leased")
                    self.assertEqual(acquired["lease"]["node_id"], "fictional-gpu-a")

                    verify_args = fleet.argparse.Namespace(
                        dispatch_id=dispatch_id,
                        min_ttl_seconds=300,
                        max_admission_age_seconds=300,
                    )
                    with contextlib.redirect_stdout(io.StringIO()) as verify_output:
                        self.assertEqual(fleet.fleet_dispatch_verify(verify_args), 0)
                    verified = json.loads(verify_output.getvalue())
                    self.assertTrue(verified["verification"]["verified"])

                    release_args = fleet.argparse.Namespace(
                        dispatch_id=dispatch_id,
                        owner_task="dispatch-task",
                    )
                    with contextlib.redirect_stdout(io.StringIO()) as release_output:
                        self.assertEqual(fleet.fleet_dispatch_release(release_args), 0)
                    released = json.loads(release_output.getvalue())
                    self.assertEqual(released["status"], "released")
                    self.assertEqual(fleet.active_lease_map(), {})
            finally:
                set_fleet("STATE_ROOT", previous_state_root)

    def test_dispatch_acquire_skips_offline_candidate_after_fresh_doctor(self) -> None:
        now = fleet.dt.datetime(2026, 8, 1, tzinfo=fleet.dt.timezone.utc)
        healthy = {
            "approved": True,
            "receipt_state": "CURRENT",
            "inventory_fresh": True,
            "codex_ready": True,
            "ssh": {"reachable": True},
            "tailscale": {"online": True},
            "scheduling": {
                "power_ok": True,
                "storage_ok": True,
                "thermal_ok": True,
                "interactive_busy": False,
                "busy": False,
            },
            "work_volume": {"ready": True},
            "features": ["cuda", "gpu", "windows", "wsl"],
            "memory_bytes": 64 * 1024**3,
            "gpus": [
                {
                    "name": "NVIDIA GeForce RTX 4090",
                    "apis": ["cuda"],
                    "memory_bytes": 24 * 1024**3,
                    "driver_version": "999.1",
                }
            ],
            "inventory_age_seconds": 0,
            "checked_at": now.isoformat(),
            "admission_ready": True,
        }
        offline = json.loads(json.dumps(healthy))
        offline["ssh"]["reachable"] = False
        offline["tailscale"]["online"] = False
        offline["admission_ready"] = False
        args = fleet.argparse.Namespace(
            adapter="ssh-session",
            requirements_json=None,
            node_id=None,
            role=None,
            requires="cuda,windows,wsl",
            min_memory_gb=32,
            gpu_api="cuda",
            min_gpu_memory_gb=20,
            gpu_model=None,
            workload_class="background",
            priority=300,
            preemptible=True,
            phase="interruptible",
            ttl_seconds=3600,
            owner_task="dispatch-task",
            owner_thread="dispatch-thread",
            owner_run="dispatch-run",
            preempt_lease_id=None,
            preempt_generation=None,
            preempt_nonce=None,
        )
        candidates = [
            {"node_id": "fictional-gpu-a"},
            {"node_id": "fictional-gpu-b"},
        ]
        with tempfile.TemporaryDirectory() as temp_dir:
            previous_state_root = fleet.STATE_ROOT
            try:
                set_fleet("STATE_ROOT", Path(temp_dir))
                with (
                    patch_fleet("controller_guard"),
                    patch_fleet("dispatch_candidates", return_value=candidates),
                    patch_fleet("node_registry", return_value=fictional_registry()),
                    patch_fleet("doctor_result", side_effect=[offline, healthy]),
                    patch_fleet("control_commit", return_value=TEST_CONTROL_COMMIT),
                    patch_fleet("utc_now", return_value=now),
                    contextlib.redirect_stdout(io.StringIO()) as output,
                ):
                    self.assertEqual(fleet.fleet_dispatch_acquire(args), 0)
                payload = json.loads(output.getvalue())
            finally:
                set_fleet("STATE_ROOT", previous_state_root)
        self.assertEqual(payload["lease"]["node_id"], "fictional-gpu-b")
        self.assertEqual(payload["lease"]["dispatch_adapter"], "ssh-session")

    def test_ssh_session_uses_structured_argv_without_shell_interpolation(self) -> None:
        remote_result = {
            "schema": "codex_fleet_ssh_execution_result.v1",
            "started_at": "2026-08-01T00:00:00+00:00",
            "finished_at": "2026-08-01T00:00:01+00:00",
            "exit_code": 0,
            "timed_out": False,
            "stdout": "ok\n",
            "stderr": "",
            "stdout_truncated": False,
            "stderr_truncated": False,
        }
        argument = "value; touch /tmp/must-not-run"
        with (
            patch_fleet(
    "read_routes",
                return_value={
                    "schema": "codex_fleet_routes.v1",
                    "routes": {"fictional-gpu-a": {"ssh": "fictional-gpu-a"}},
                },
            ),
            patch_fleet(
    "run",
                return_value=mock.Mock(
                    returncode=0,
                    stdout=json.dumps(remote_result),
                    stderr="",
                ),
            ) as run_mock,
        ):
            result = fleet.execute_ssh_session(
                "fictional-gpu-a",
                argv=["printf", "%s", argument],
                cwd=None,
                timeout_seconds=60,
            )
        invocation = run_mock.call_args.args[0]
        input_payload = json.loads(run_mock.call_args.kwargs["input_text"])
        self.assertTrue(result["known"])
        self.assertNotIn(argument, " ".join(invocation))
        self.assertEqual(input_payload["argv"], ["printf", "%s", argument])

    def test_data_job_admission_ignores_compute_scheduling_gates(self) -> None:
        doctor = {
            "node_id": "fictional-node",
            "checked_at": "2026-08-04T00:00:00+00:00",
            "approved": True,
            "receipt_state": "CURRENT",
            "inventory_fresh": True,
            "features": ["python"],
            "availability": "online",
            "ssh": {"reachable": True},
            "tailscale": {"online": True},
            "scheduling": {
                "eligible": False,
                "interactive_busy": True,
                "busy": True,
                "storage_ok": False,
            },
        }
        with patch_fleet("doctor_result", return_value=doctor):
            admission = fleet.data_job_admission("fictional-node")
        self.assertTrue(admission["ready"])
        self.assertEqual(admission["failures"], [])
        self.assertTrue(admission["scheduling_observed"]["interactive_busy"])

    def test_data_job_admission_accepts_any_reachable_controlled_route(self) -> None:
        doctor = {
            "node_id": "fictional-node",
            "checked_at": "2026-08-04T00:00:00+00:00",
            "approved": True,
            "receipt_state": "CURRENT",
            "inventory_fresh": True,
            "features": ["python"],
            "availability": "online",
            "ssh": {"reachable": True},
            "tailscale": {"online": False},
            "scheduling": {},
        }
        with patch_fleet("doctor_result", return_value=doctor):
            admission = fleet.data_job_admission("fictional-node")
        self.assertTrue(admission["ready"])
        self.assertTrue(admission["route_ready"])

    def test_data_job_admission_requires_current_node_and_data_route(self) -> None:
        doctor = {
            "node_id": "fictional-node",
            "checked_at": "2026-08-04T00:00:00+00:00",
            "approved": True,
            "receipt_state": "UPDATE_REQUIRED",
            "inventory_fresh": True,
            "features": ["python"],
            "availability": "transport_degraded",
            "ssh": {"reachable": False},
            "tailscale": {"online": True},
            "scheduling": {},
        }
        with patch_fleet("doctor_result", return_value=doctor):
            admission = fleet.data_job_admission("fictional-node")
        self.assertFalse(admission["ready"])
        self.assertEqual(
            admission["failures"],
            ["node_not_current", "data_route_unavailable"],
        )

    def test_data_job_runs_without_capacity_lease_and_fetches_artifact(self) -> None:
        execution = {
            "known": True,
            "result": {
                "schema": "codex_fleet_ssh_execution_result.v1",
                "started_at": "2026-08-04T00:00:00+00:00",
                "finished_at": "2026-08-04T00:00:01+00:00",
                "exit_code": 0,
                "timed_out": False,
                "stdout": "{}\n",
                "stderr": "",
                "stdout_truncated": False,
                "stderr_truncated": False,
            },
        }
        with tempfile.TemporaryDirectory() as temp_dir:
            destination = Path(temp_dir) / "artifact"
            with (
                patch_fleet("controller_guard", return_value="controller"),
                patch_fleet(
                    "data_job_admission",
                    return_value={"ready": True, "node_id": "fictional-node"},
                ),
                patch_fleet("execute_ssh_session", return_value=execution) as execute,
                patch_fleet(
                    "fetch_data_job_artifact",
                    return_value={
                        "status": "fetched",
                        "source": ".local/state/task/output",
                        "destination": str(destination),
                    },
                ) as fetch,
            ):
                result = fleet.run_data_job(
                    "fictional-node",
                    argv=["python3", "-"],
                    stdin_text="print('ok')",
                    cwd=None,
                    timeout_seconds=60,
                    artifact_path=".local/state/task/output",
                    artifact_destination=destination,
                )
        self.assertEqual(result["status"], "completed")
        execute.assert_called_once_with(
            "fictional-node",
            argv=["python3", "-"],
            cwd=None,
            timeout_seconds=60,
            stdin_text="print('ok')",
            allow_local=True,
        )
        fetch.assert_called_once()

    def test_data_job_skips_unready_node_without_execution(self) -> None:
        with (
            patch_fleet("controller_guard", return_value="controller"),
            patch_fleet(
                "data_job_admission",
                return_value={
                    "ready": False,
                    "node_id": "fictional-node",
                    "failures": ["node_not_current"],
                },
            ),
            patch_fleet("execute_ssh_session") as execute,
        ):
            result = fleet.run_data_job(
                "fictional-node",
                argv=["true"],
                stdin_text=None,
                cwd=None,
                timeout_seconds=60,
                artifact_path=None,
                artifact_destination=None,
            )
        self.assertEqual(result["status"], "skipped")
        execute.assert_not_called()

    def test_data_job_artifact_path_is_home_relative(self) -> None:
        self.assertEqual(
            fleet.validate_data_job_artifact_path(".local/state/task/output"),
            ".local/state/task/output",
        )
        for invalid in (
            "/tmp/output",
            "../output",
            "a/../output",
            "~/output",
            "output dir",
            "output;touch-pwned",
            "output$(touch-pwned)",
            "output*",
            "output:alternate",
        ):
            with self.assertRaisesRegex(fleet.FleetError, "HOME-relative"):
                fleet.validate_data_job_artifact_path(invalid)

    def test_data_job_artifact_fetch_does_not_replace_existing_destination(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            destination = Path(temp_dir) / "artifact"
            destination.mkdir()
            marker = destination / "keep.txt"
            marker.write_text("keep", encoding="utf-8")
            with self.assertRaisesRegex(fleet.FleetError, "already exists"):
                fleet.fetch_data_job_artifact(
                    "fictional-node",
                    artifact_path=".local/state/task/output",
                    destination=destination,
                    timeout_seconds=60,
                )
            self.assertEqual(marker.read_text(encoding="utf-8"), "keep")

    def test_unknown_ssh_result_retains_lease_and_blocks_retry_claim(self) -> None:
        now = fleet.dt.datetime(2026, 8, 1, tzinfo=fleet.dt.timezone.utc)
        lease = fleet.build_lease(
            node_id="fictional-gpu-a",
            generation=1,
            owner_task="task-a",
            owner_thread="thread-a",
            owner_run="run-a",
            role=None,
            workload_class="background",
            priority=300,
            preemptible=True,
            phase="interruptible",
            ttl_seconds=3600,
            control_revision=TEST_CONTROL_COMMIT,
            admission=admission(now),
            now=now,
            dispatch_adapter_name="ssh-session",
        )
        args = fleet.argparse.Namespace(
            dispatch_id=lease["lease_id"],
            owner_task="task-a",
            owner_thread="thread-a",
            owner_run="run-a",
            argv_json='["true"]',
            cwd=None,
            timeout_seconds=60,
            min_ttl_seconds=30,
            max_admission_age_seconds=300,
        )
        with (
            patch_fleet("controller_guard"),
            patch_fleet("dispatch_lease", return_value=lease),
            patch_fleet("verify_lease_record", return_value={"verified": True}),
            patch_fleet(
    "execute_ssh_session",
                return_value={
                    "known": False,
                    "reason": "ssh-transport-failed",
                    "transport_returncode": 255,
                },
            ),
            patch_fleet("control_commit", return_value=TEST_CONTROL_COMMIT),
            patch_fleet("node_registry", return_value=fictional_registry()),
            patch_fleet("utc_now", return_value=now),
            patch_fleet("release_lease_record") as release_mock,
            contextlib.redirect_stdout(io.StringIO()) as output,
        ):
            self.assertEqual(fleet.fleet_dispatch_execute(args), 1)
        payload = json.loads(output.getvalue())
        self.assertEqual(payload["status"], "unknown")
        self.assertTrue(payload["lease_retained"])
        self.assertTrue(payload["release_required"])
        release_mock.assert_not_called()

    def test_completed_ssh_result_requires_explicit_release(self) -> None:
        now = fleet.dt.datetime(2026, 8, 1, tzinfo=fleet.dt.timezone.utc)
        lease = fleet.build_lease(
            node_id="fictional-gpu-a",
            generation=1,
            owner_task="task-a",
            owner_thread="thread-a",
            owner_run="run-a",
            role=None,
            workload_class="background",
            priority=300,
            preemptible=True,
            phase="interruptible",
            ttl_seconds=3600,
            control_revision=TEST_CONTROL_COMMIT,
            admission=admission(now),
            now=now,
            dispatch_adapter_name="ssh-session",
        )
        result = {
            "schema": "codex_fleet_ssh_execution_result.v1",
            "started_at": now.isoformat(),
            "finished_at": (now + fleet.dt.timedelta(seconds=1)).isoformat(),
            "exit_code": 0,
            "timed_out": False,
            "stdout": "done\n",
            "stderr": "",
            "stdout_truncated": False,
            "stderr_truncated": False,
        }
        args = fleet.argparse.Namespace(
            dispatch_id=lease["lease_id"],
            owner_task="task-a",
            owner_thread="thread-a",
            owner_run="run-a",
            argv_json='["true"]',
            cwd=None,
            timeout_seconds=60,
            min_ttl_seconds=30,
            max_admission_age_seconds=300,
        )
        with (
            patch_fleet("controller_guard"),
            patch_fleet("dispatch_lease", return_value=lease),
            patch_fleet("verify_lease_record", return_value={"verified": True}),
            patch_fleet(
    "execute_ssh_session",
                return_value={"known": True, "result": result},
            ),
            patch_fleet("control_commit", return_value=TEST_CONTROL_COMMIT),
            patch_fleet("node_registry", return_value=fictional_registry()),
            patch_fleet("utc_now", return_value=now),
            patch_fleet("release_lease_record") as release_mock,
            contextlib.redirect_stdout(io.StringIO()) as output,
        ):
            self.assertEqual(fleet.fleet_dispatch_execute(args), 0)
        payload = json.loads(output.getvalue())
        self.assertEqual(payload["status"], "completed")
        self.assertTrue(payload["release_required"])
        self.assertEqual(payload["result"]["stdout"], "done\n")
        release_mock.assert_not_called()

    def test_expired_lease_is_reaped_before_reacquire(self) -> None:
        now = fleet.dt.datetime(2026, 7, 27, tzinfo=fleet.dt.timezone.utc)
        later = now + fleet.dt.timedelta(seconds=61)
        with tempfile.TemporaryDirectory() as temp_dir:
            state_root = Path(temp_dir)
            first = fleet.acquire_lease_record(
                node_id="fictional-node",
                owner_task="task-a",
                owner_thread=None,
                owner_run=None,
                workload_class="experiment",
                priority=1,
                preemptible=True,
                phase="interruptible",
                ttl_seconds=60,
                **lease_binding(now),
                state_root=state_root,
                now=now,
            )
            self.assertEqual(
                fleet.active_lease_map(state_root=state_root, now=later),
                {},
            )
            second = fleet.acquire_lease_record(
                node_id="fictional-node",
                owner_task="task-b",
                owner_thread=None,
                owner_run=None,
                workload_class="background",
                priority=2,
                preemptible=True,
                phase="interruptible",
                ttl_seconds=60,
                **lease_binding(later),
                state_root=state_root,
                now=later,
            )
            store = fleet.read_lease_store(state_root=state_root)
        self.assertNotEqual(first["lease_id"], second["lease_id"])
        self.assertEqual(
            [event["event"] for event in store["audit"]],
            ["acquire", "reap", "acquire"],
        )

    def test_concurrent_acquire_has_one_winner(self) -> None:
        now = fleet.dt.datetime(2026, 7, 27, tzinfo=fleet.dt.timezone.utc)
        with tempfile.TemporaryDirectory() as temp_dir:
            state_root = Path(temp_dir)

            def attempt(owner: str) -> str:
                try:
                    fleet.acquire_lease_record(
                        node_id="fictional-node",
                        owner_task=owner,
                        owner_thread=None,
                        owner_run=None,
                        workload_class="background",
                        priority=10,
                        preemptible=True,
                        phase="interruptible",
                        ttl_seconds=300,
                        **lease_binding(now),
                        state_root=state_root,
                        now=now,
                    )
                    return "acquired"
                except fleet.FleetError:
                    return "rejected"

            with ThreadPoolExecutor(max_workers=2) as executor:
                outcomes = list(executor.map(attempt, ("task-a", "task-b")))
            store = fleet.read_lease_store(state_root=state_root)
        self.assertEqual(sorted(outcomes), ["acquired", "rejected"])
        self.assertEqual(len(store["leases"]), 1)

    def test_preemption_requires_safe_incumbent_and_higher_priority(self) -> None:
        now = fleet.dt.datetime(2026, 7, 27, tzinfo=fleet.dt.timezone.utc)
        with tempfile.TemporaryDirectory() as temp_dir:
            state_root = Path(temp_dir)
            lease = fleet.acquire_lease_record(
                node_id="fictional-node",
                owner_task="task-a",
                owner_thread=None,
                owner_run=None,
                workload_class="background",
                priority=100,
                preemptible=True,
                phase="interruptible",
                ttl_seconds=300,
                **lease_binding(now),
                state_root=state_root,
                now=now,
            )
            with self.assertRaisesRegex(fleet.FleetError, "safely preemptible"):
                fleet.acquire_lease_record(
                    node_id="fictional-node",
                    owner_task="task-b",
                    owner_thread=None,
                    owner_run=None,
                    workload_class="foreground",
                    priority=100,
                    preemptible=False,
                    phase="interruptible",
                    ttl_seconds=300,
                    **lease_binding(now),
                    preempt_lease_id=lease["lease_id"],
                    preempt_generation=lease["generation"],
                    preempt_nonce=lease["nonce"],
                    state_root=state_root,
                    now=now,
                )
            successor = fleet.acquire_lease_record(
                node_id="fictional-node",
                owner_task="task-b",
                owner_thread=None,
                owner_run=None,
                workload_class="foreground",
                priority=101,
                preemptible=False,
                phase="interruptible",
                ttl_seconds=300,
                **lease_binding(now),
                preempt_lease_id=lease["lease_id"],
                preempt_generation=lease["generation"],
                preempt_nonce=lease["nonce"],
                state_root=state_root,
                now=now,
            )
        self.assertEqual(successor["owner_task"], "task-b")
        self.assertFalse(successor["preemptible"])
        for workload_class in ("p0-release", "foreground", "guest", "job", "vm"):
            with self.subTest(workload_class=workload_class):
                with self.assertRaisesRegex(fleet.FleetError, "workload policy"):
                    fleet.build_lease(
                        node_id="fictional-node",
                        generation=1,
                        owner_task="task-protected",
                        owner_thread=None,
                        owner_run=None,
                        workload_class=workload_class,
                        priority=1000,
                        preemptible=True,
                        phase="interruptible",
                        ttl_seconds=300,
                        **lease_binding(now),
                        now=now,
                    )

    def test_protected_lease_requires_thread_and_run_identity(self) -> None:
        now = fleet.dt.datetime(2026, 7, 27, tzinfo=fleet.dt.timezone.utc)
        with self.assertRaisesRegex(
            fleet.FleetError,
            "requires owner thread and owner run",
        ):
            fleet.build_lease(
                node_id="fictional-node",
                generation=1,
                owner_task="task-protected",
                owner_thread=None,
                owner_run=None,
                workload_class="job",
                priority=1000,
                preemptible=False,
                phase="interruptible",
                ttl_seconds=300,
                **lease_binding(now, role="fictional-role"),
                now=now,
            )

    def test_admission_rejects_power_interactive_busy_and_thermal_drift(self) -> None:
        doctor = {
            "approved": True,
            "receipt_state": "CURRENT",
            "inventory_fresh": True,
            "codex_ready": True,
            "ssh": {"reachable": True},
            "tailscale": {"online": True},
            "scheduling": {
                "power_ok": False,
                "storage_ok": True,
                "thermal_ok": False,
                "interactive_busy": True,
                "busy": True,
            },
            "work_volume": {"ready": True},
            "features": ["gpu"],
            "memory_bytes": 64 * 1024**3,
            "admission_ready": False,
        }
        with self.assertRaisesRegex(
            fleet.FleetError,
            "ac-required.*thermal-gate.*interactive-busy.*busy",
        ):
            fleet.assert_lease_admission(
                doctor,
                required={"gpu"},
                min_memory_gb=32,
            )
        doctor["scheduling"] = {
            **doctor["scheduling"],
            "power_ok": True,
            "thermal_ok": True,
            "interactive_busy": None,
            "busy": False,
        }
        with self.assertRaisesRegex(fleet.FleetError, "occupancy-unknown"):
            fleet.assert_lease_admission(
                doctor,
                required={"gpu"},
                min_memory_gb=32,
            )

    def test_ssh_only_admission_ignores_unrelated_repository_receipt_drift(self) -> None:
        doctor = {
            "approved": True,
            "receipt_state": "UPDATE_REQUIRED",
            "control_current": True,
            "inventory_fresh": True,
            "codex_ready": True,
            "ssh": {"reachable": True},
            "tailscale": {"online": True},
            "scheduling": {
                "power_ok": True,
                "storage_ok": True,
                "thermal_ok": True,
                "interactive_busy": False,
                "busy": False,
            },
            "work_volume": {"ready": True},
            "features": ["ssh"],
            "memory_bytes": 16 * 1024**3,
            "gpus": [],
            "admission_ready": False,
        }

        fleet.assert_lease_admission(
            doctor,
            required={"ssh"},
            min_memory_gb=16,
        )

    def test_ssh_only_admission_keeps_controller_ssh_and_resource_gates(self) -> None:
        doctor = {
            "approved": True,
            "receipt_state": "UPDATE_REQUIRED",
            "control_current": True,
            "inventory_fresh": True,
            "codex_ready": True,
            "ssh": {"reachable": True},
            "tailscale": {"online": True},
            "scheduling": {
                "power_ok": True,
                "storage_ok": True,
                "thermal_ok": True,
                "interactive_busy": False,
                "busy": False,
            },
            "work_volume": {"ready": True},
            "features": ["ssh"],
            "memory_bytes": 16 * 1024**3,
            "gpus": [],
            "admission_ready": False,
        }
        failures = (
            ("control_current", False, "controller-not-current"),
            ("ssh", {"reachable": False}, "ssh-unreachable"),
            ("memory_bytes", 15 * 1024**3, "memory"),
        )

        for field, value, expected in failures:
            with self.subTest(field=field):
                candidate = copy.deepcopy(doctor)
                candidate[field] = value
                with self.assertRaisesRegex(fleet.FleetError, expected):
                    fleet.assert_lease_admission(
                        candidate,
                        required={"ssh"},
                        min_memory_gb=16,
                    )

    def test_required_work_volume_is_fail_closed(self) -> None:
        result = fleet.work_volume_status(
            node_id="fictional-macos-node",
            route={},
            local=False,
            ssh_alias="fictional-macos-node",
            required=True,
        )
        self.assertEqual(
            result,
            {"required": True, "configured": False, "ready": False},
        )

    def test_required_work_volume_accepts_matching_writable_apfs_space(self) -> None:
        volume_uuid = "12345678-1234-1234-1234-123456789abc"
        volume = fleet.subprocess.CompletedProcess(
            ["diskutil"],
            0,
            plistlib.dumps(
                {
                    "VolumeUUID": volume_uuid.upper(),
                    "FilesystemType": "apfs",
                    "MountPoint": "/Volumes/Fictional",
                }
            ).decode("utf-8"),
            "",
        )
        usage = fleet.subprocess.CompletedProcess(
            ["python3"],
            0,
            json.dumps(
                {
                    "exists": True,
                    "writable": True,
                    "free_bytes": 200 * 1024**3,
                }
            ),
            "",
        )
        with patch_fleet("run", side_effect=[volume, usage]):
            result = fleet.work_volume_status(
                node_id="fictional-macos-node",
                route={
                    "work_volume": {
                        "volume_uuid": volume_uuid,
                        "filesystem": "apfs",
                        "min_free_gb": 100,
                        "probe_subpath": "Fictional Work",
                    }
                },
                local=False,
                ssh_alias="fictional-macos-node",
                required=True,
            )
        self.assertTrue(result["identity_match"])
        self.assertTrue(result["probe_exists"])
        self.assertTrue(result["writable"])
        self.assertTrue(result["ready"])

    def test_work_volume_route_rejects_path_escape(self) -> None:
        with self.assertRaisesRegex(fleet.FleetError, "route is invalid"):
            fleet.validate_work_volume_route(
                {
                    "volume_uuid": "12345678-1234-1234-1234-123456789abc",
                    "filesystem": "apfs",
                    "min_free_gb": 100,
                    "probe_subpath": "../private",
                }
            )

    def test_runner_control_route_uses_stdin_for_remote_shell_script(self) -> None:
        route = {
            "fictional-workstation": {
                "ssh": "fictional-workstation",
                "runner_control": {
                    "shell": "posix",
                    "start": "echo start",
                    "stop": "echo stop",
                    "status": "printf '{\"enabled\":false,\"online\":false,\"processes\":0}'",
                },
            }
        }
        completed = fleet.subprocess.CompletedProcess(
            ["ssh"],
            0,
            '{"enabled":false,"online":false,"processes":0}',
            "",
        )
        with (
            patch_fleet(
    "read_routes",
                return_value={"schema": "codex_fleet_routes.v1", "routes": route},
            ),
            patch_fleet("run", return_value=completed) as command,
        ):
            result = fleet.runner_control_call("fictional-workstation", "status")
        self.assertEqual(result["processes"], 0)
        self.assertEqual(
            command.call_args.kwargs["input_text"],
            route["fictional-workstation"]["runner_control"]["status"],
        )
        self.assertEqual(command.call_args.args[0][-1], "-s")

    def test_runner_transaction_start_and_stop_release_controller_lease(self) -> None:
        test_now = fleet.dt.datetime.now(fleet.dt.timezone.utc).replace(microsecond=0)
        checked_at = test_now.isoformat()
        binding = {
            "launch_mode": "windows-session-task",
            "min_memory_gb": 60,
            "node_id": "fictional-workstation",
            "repository": "example/fixture-app",
            "required_features": ["docker", "windows", "wsl"],
            "runner_name": "fictional-windows-runner",
        }
        registry = {
            "runner_roles": {"fictional-runner": ["fictional-workstation"]},
            "runner_bindings": {"fictional-runner": binding},
        }
        doctor = {
            "approved": True,
            "receipt_state": "CURRENT",
            "inventory_fresh": True,
            "codex_ready": True,
            "ssh": {"reachable": True},
            "tailscale": {"online": True},
            "scheduling": {
                "power_ok": True,
                "storage_ok": True,
                "thermal_ok": True,
                "interactive_busy": False,
                "busy": False,
            },
            "work_volume": {"ready": True},
            "features": ["docker", "windows", "wsl"],
            "memory_bytes": 60 * 1024**3,
            "checked_at": checked_at,
            "inventory_age_seconds": 0,
        }
        start_args = mock.Mock(
            role="fictional-runner",
            owner_task="runner-task",
            owner_thread="runner-thread",
            owner_run="runner-run",
            workload_class="background",
            priority=300,
            preemptible=True,
            phase="interruptible",
            ttl_seconds=600,
            min_ttl_seconds=60,
            max_admission_age_seconds=300,
            startup_timeout_seconds=1,
        )
        stop_args = mock.Mock(
            role="fictional-runner",
            owner_task="runner-task",
            shutdown_timeout_seconds=1,
        )
        control_statuses = iter(
            [
                {"enabled": False, "online": False, "processes": 0},
                {"enabled": True, "online": True, "processes": 1},
                {"enabled": False, "online": False, "processes": 0},
            ]
        )

        def runner_control(
            _node_id: str,
            action: str,
            **_kwargs: object,
        ) -> dict[str, object]:
            if action == "status":
                return next(control_statuses)
            return {"ok": True, "action": action}
        with tempfile.TemporaryDirectory() as temp_dir:
            with (
                patch_fleet("STATE_ROOT", Path(temp_dir)),
                patch_fleet("controller_guard", return_value="controller"),
                patch_fleet("node_registry", return_value=registry),
                patch_fleet("runner_binding", return_value=binding),
                patch_fleet("doctor_result", return_value=doctor),
                patch_fleet("assert_lease_admission"),
                patch_fleet(
    "build_admission_receipt",
                    return_value={
                        "checked_at": checked_at,
                        "inventory_age_seconds": 0,
                        "requirements": ["docker", "windows", "wsl"],
                        "min_memory_gb": 60,
                        "power_ok": True,
                        "storage_ok": True,
                        "thermal_ok": True,
                        "interactive_busy": False,
                        "busy": False,
                        "work_volume_ready": True,
                    },
                ),
                patch_fleet("control_commit", return_value=TEST_CONTROL_COMMIT),
                patch_fleet("utc_now", return_value=test_now),
                patch_fleet(
    "runner_control_call",
                    side_effect=runner_control,
                ),
                patch_fleet(
    "github_runner_state",
                    side_effect=[
                        {"registered": True, "online": False, "busy": False},
                    ],
                ),
                patch_fleet(
    "wait_runner_state",
                    side_effect=[
                        {"registered": True, "online": True, "busy": False},
                        {"registered": True, "online": False, "busy": False},
                    ],
                ),
            ):
                self.assertEqual(fleet.fleet_runner_start(start_args), 0)
                self.assertIsNotNone(fleet.read_runner_transaction("fictional-runner"))
                self.assertEqual(fleet.fleet_runner_stop(stop_args), 0)
                self.assertIsNone(fleet.read_runner_transaction("fictional-runner"))
                self.assertEqual(fleet.active_lease_map(state_root=Path(temp_dir)), {})

    def test_runner_renew_persists_new_generation_and_nonce(self) -> None:
        test_now = fleet.dt.datetime(2026, 7, 29, tzinfo=fleet.dt.timezone.utc)
        binding = {
            "repository": "example/fleet-fixture",
            "runner_name": "fictional-windows-runner",
        }
        with tempfile.TemporaryDirectory() as temp_dir:
            state_root = Path(temp_dir)
            lease = fleet.acquire_lease_record(
                node_id="fictional-workstation",
                owner_task="runner-task",
                owner_thread="runner-thread",
                owner_run="runner-run",
                role="fictional-runner",
                workload_class="job",
                priority=300,
                preemptible=False,
                phase="non-interruptible",
                ttl_seconds=600,
                control_revision=TEST_CONTROL_COMMIT,
                admission=admission(test_now),
                state_root=state_root,
                now=test_now,
            )
            transaction = fleet.runner_transaction_from_lease(
                role="fictional-runner",
                binding=binding,
                lease=lease,
                ttl_seconds=600,
            )
            with (
                patch_fleet("STATE_ROOT", state_root),
                patch_fleet("controller_guard", return_value="controller"),
                patch_fleet(
    "runner_control_call",
                    return_value={"enabled": True, "online": True, "processes": 1},
                ),
                patch_fleet(
    "github_runner_state",
                    return_value={"registered": True, "online": True, "busy": False},
                ),
                patch_fleet("utc_now", return_value=test_now),
                contextlib.redirect_stdout(io.StringIO()),
            ):
                fleet.atomic_json(
                    fleet.runner_transaction_path("fictional-runner"),
                    transaction,
                )
                self.assertEqual(
                    fleet.fleet_runner_renew(
                        mock.Mock(
                            role="fictional-runner",
                            owner_task="runner-task",
                            ttl_seconds=900,
                        )
                    ),
                    0,
                )
                renewed_transaction = fleet.read_runner_transaction(
                    "fictional-runner"
                )
                active = fleet.active_lease_map(
                    state_root=state_root,
                    now=test_now,
                )["fictional-workstation"]
        self.assertNotEqual(renewed_transaction["nonce"], lease["nonce"])
        self.assertGreater(renewed_transaction["generation"], lease["generation"])
        self.assertEqual(
            renewed_transaction["generation"],
            active["generation"],
        )
        self.assertEqual(renewed_transaction["nonce"], active["nonce"])
        self.assertEqual(renewed_transaction["ttl_seconds"], 900)

    def test_start_failure_retains_recovery_and_lease_when_shutdown_is_unconfirmed(
        self,
    ) -> None:
        test_now = fleet.dt.datetime.now(fleet.dt.timezone.utc).replace(microsecond=0)
        checked_at = test_now.isoformat()
        binding = {
            "launch_mode": "windows-session-task",
            "min_memory_gb": 32,
            "node_id": "fictional-workstation",
            "repository": "example/fleet-fixture",
            "required_features": ["windows", "wsl"],
            "runner_name": "fictional-windows-runner",
        }
        registry = {
            "runner_roles": {"fictional-runner": ["fictional-workstation"]},
            "runner_role_workloads": {},
            "runner_bindings": {"fictional-runner": binding},
        }
        runner_args = mock.Mock(
            role="fictional-runner",
            owner_task="runner-task",
            owner_thread="runner-thread",
            owner_run="runner-run",
            workload_class="job",
            priority=300,
            preemptible=False,
            phase="non-interruptible",
            ttl_seconds=600,
            min_ttl_seconds=60,
            max_admission_age_seconds=300,
            startup_timeout_seconds=1,
        )
        with tempfile.TemporaryDirectory() as temp_dir:
            state_root = Path(temp_dir)
            with (
                patch_fleet("STATE_ROOT", state_root),
                patch_fleet("controller_guard", return_value="controller"),
                patch_fleet("node_registry", return_value=registry),
                patch_fleet("runner_binding", return_value=binding),
                patch_fleet(
    "runner_control_call",
                    side_effect=lambda _node, action, **_kwargs: (
                        {"enabled": False, "online": False, "processes": 0}
                        if action == "status"
                        else {"ok": True, "action": action}
                    ),
                ),
                patch_fleet(
    "github_runner_state",
                    return_value={"registered": True, "online": False, "busy": False},
                ),
                patch_fleet("doctor_result", return_value={}),
                patch_fleet("assert_lease_admission"),
                patch_fleet(
    "build_admission_receipt",
                    return_value={
                        "checked_at": checked_at,
                        "inventory_age_seconds": 0,
                        "requirements": ["windows", "wsl"],
                        "min_memory_gb": 32,
                        "power_ok": True,
                        "storage_ok": True,
                        "thermal_ok": True,
                        "interactive_busy": False,
                        "busy": False,
                        "work_volume_ready": True,
                    },
                ),
                patch_fleet("verify_lease_record"),
                patch_fleet("control_commit", return_value=TEST_CONTROL_COMMIT),
                patch_fleet("utc_now", return_value=test_now),
                patch_fleet(
    "wait_runner_processes",
                    side_effect=[
                        {"enabled": True, "online": False, "processes": 0},
                        {"enabled": True, "online": True, "processes": 1},
                    ],
                ) as wait_processes,
                patch_fleet(
    "wait_runner_state",
                    return_value={"registered": True, "online": True, "busy": False},
                ),
            ):
                with self.assertRaisesRegex(
                    fleet.FleetError,
                    "cleanup failed",
                ):
                    fleet.fleet_runner_start(runner_args)
                transaction = fleet.read_runner_transaction("fictional-runner")
                active = fleet.active_lease_map(
                    state_root=state_root,
                    now=test_now,
                )
        self.assertIsNotNone(transaction)
        self.assertIn("fictional-workstation", active)
        self.assertFalse(wait_processes.call_args_list[0].kwargs["expect_zero"])

    def test_runner_stop_uses_transaction_identity_and_disables_enabled_service(
        self,
    ) -> None:
        test_now = fleet.dt.datetime(2026, 7, 29, tzinfo=fleet.dt.timezone.utc)
        binding = {
            "repository": "example/original-fixture",
            "runner_name": "fictional-original-runner",
        }
        with tempfile.TemporaryDirectory() as temp_dir:
            state_root = Path(temp_dir)
            lease = fleet.acquire_lease_record(
                node_id="fictional-workstation",
                owner_task="runner-task",
                owner_thread="runner-thread",
                owner_run="runner-run",
                role="fictional-runner",
                workload_class="job",
                priority=300,
                preemptible=False,
                phase="non-interruptible",
                ttl_seconds=600,
                control_revision=TEST_CONTROL_COMMIT,
                admission=admission(test_now),
                state_root=state_root,
                now=test_now,
            )
            transaction = fleet.runner_transaction_from_lease(
                role="fictional-runner",
                binding=binding,
                lease=lease,
                ttl_seconds=600,
            )
            with (
                patch_fleet("STATE_ROOT", state_root),
                patch_fleet("controller_guard", return_value="controller"),
                patch_fleet("utc_now", return_value=test_now),
                patch_fleet(
    "runner_control_call",
                    return_value={"ok": True, "action": "stop"},
                ) as control,
                patch_fleet(
    "wait_runner_processes",
                    return_value={"enabled": False, "online": False, "processes": 0},
                ),
                patch_fleet(
    "wait_runner_state",
                    return_value={"registered": True, "online": False, "busy": False},
                ) as wait_state,
                contextlib.redirect_stdout(io.StringIO()),
            ):
                fleet.atomic_json(
                    fleet.runner_transaction_path("fictional-runner"),
                    transaction,
                )
                self.assertEqual(
                    fleet.fleet_runner_stop(
                        mock.Mock(
                            role="fictional-runner",
                            owner_task="runner-task",
                            shutdown_timeout_seconds=1,
                        )
                    ),
                    0,
                )
        control.assert_called_once_with(
            "fictional-workstation",
            "stop",
            check=False,
        )
        wait_state.assert_called_once_with(
            "example/original-fixture",
            "fictional-original-runner",
            expect_online=False,
            timeout_seconds=1,
        )

    def test_doctor_uses_live_inventory_for_capabilities(self) -> None:
        node_id = "fictional-node"
        stale = dispatchable_inventory(node_id)
        stale["software"] = {}
        live = dispatchable_inventory(node_id)
        started = fleet.dt.datetime(2026, 7, 27, tzinfo=fleet.dt.timezone.utc)
        finished = started + fleet.dt.timedelta(seconds=10)
        live["observed_at"] = (started + fleet.dt.timedelta(seconds=5)).isoformat()
        collected = False

        def collect_live(*_args: object) -> dict[str, object]:
            nonlocal collected
            collected = True
            return live

        def clock() -> fleet.dt.datetime:
            return finished if collected else started

        catalog = {
            "schema": "codex_fleet_assets.v1",
            "nodes": [
                {
                    "node_id": node_id,
                    "policy": {
                        "approved": True,
                        "display_name": "Fictional",
                        "labels": ["development"],
                        "notes": [],
                        "scheduling": {
                            "requires_ac": False,
                            "min_free_gb": 1,
                            "preferred_for": [],
                        },
                    },
                    "receipt": receipt(node_id),
                    "inventory": stale,
                }
            ],
        }
        routes = {
            node_id: {
                "local": True,
                "tailscale_host": "fictional-node",
            }
        }
        with tempfile.TemporaryDirectory() as temp_dir:
            with (
                patch_fleet("collect_inventory", side_effect=collect_live),
                patch_fleet("utc_now", side_effect=clock),
                patch_fleet(
    "manifest",
                    return_value={"inventory": {"max_age_hours": 36}},
                ),
                patch_fleet("node_registry", return_value={"nodes": {}}),
                patch_fleet("tailscale_online", return_value=True),
                patch_fleet(
    "work_volume_status",
                    return_value={"required": False, "configured": False, "ready": True},
                ),
            ):
                result = fleet.doctor_result(
                    node_id,
                    catalog=catalog,
                    routes=routes,
                    state_root=Path(temp_dir),
                )
        self.assertIn("docker", result["features"])
        self.assertTrue(result["live_inventory"])
        self.assertTrue(result["inventory_fresh"])
        self.assertEqual(result["inventory_age_seconds"], 5)

    def test_docker_feature_uses_daemon_readiness_with_legacy_fallback(self) -> None:
        for detail, expected in (
            ({"present": True}, True),
            ({"present": False}, False),
            ({"present": True, "daemon_ready": True}, True),
            ({"present": True, "daemon_ready": False}, False),
            ({"present": False, "daemon_ready": True}, False),
        ):
            with self.subTest(detail=detail):
                entry = {
                    "policy": {"labels": ["docker"]},
                    "inventory": {"software": {"docker": detail}},
                }
                self.assertEqual("docker" in fleet.node_features(entry), expected)

    def test_doctor_reports_docker_and_l0_warnings(self) -> None:
        node_id = "fictional-node"
        unavailable = {"present": True, "daemon_ready": False, "daemon_state": "unreachable"}
        daemon_warning = {"code": "docker_daemon_unreachable", "daemon_state": "unreachable"}
        missing = ["fd", "ffmpeg"]
        l0_warning = {"code": "l0_cli_missing", "missing": missing}
        scenarios = (
            ({}, {}, {**unavailable, "daemon_state": "timeout"}, [l0_warning, {"code": "docker_daemon_timeout"}]),
            ({"labels": ["docker"]}, {}, unavailable, [l0_warning, daemon_warning]),
            ({"required_features": ["docker"]}, {}, unavailable, [l0_warning, daemon_warning]),
            ({}, {"runner": {"node_id": node_id, "required_features": ["docker"]}}, unavailable, [l0_warning, daemon_warning]),
            ({}, {"runner": {"node_id": "other-node", "required_features": ["docker"]}}, unavailable, [l0_warning]),
            ({"labels": ["docker"]}, {}, {"present": True}, []),
        )
        for policy, bindings, docker, expected in scenarios:
            with (
                self.subTest(policy=policy, bindings=bindings, docker=docker),
                tempfile.TemporaryDirectory() as temp_dir,
                patch_fleet("manifest", return_value={"inventory": {"max_age_hours": 36}}),
                patch_fleet("node_registry", return_value={"runner_bindings": bindings}),
                patch_fleet("tailscale_online", return_value=None),
                patch_fleet("work_volume_status", return_value={"ready": True}),
            ):
                snapshot = dispatchable_inventory(node_id)
                snapshot["software"]["docker"] = docker
                if expected:
                    snapshot["baseline"]["l0_cli"] = {"ready": False, "missing": missing}
                result = fleet.doctor_result(
                    node_id,
                    catalog={"nodes": [{"node_id": node_id, "policy": policy, "inventory": snapshot}]},
                    routes={},
                    state_root=Path(temp_dir),
                )
                self.assertCountEqual(result["warnings"], expected)
                self.assertEqual("docker" in result["features"], "daemon_ready" not in docker)

    def test_doctor_classifies_on_demand_unreachable_separately(self) -> None:
        node_id = "fictional-node"
        catalog = {
            "schema": "codex_fleet_assets.v1",
            "nodes": [
                {
                    "node_id": node_id,
                    "policy": {
                        "approved": True,
                        "display_name": "Fictional",
                        "availability_policy": "on_demand",
                        "labels": ["development"],
                        "notes": [],
                    },
                    "receipt": receipt(node_id),
                    "inventory": inventory(node_id),
                }
            ],
        }
        timeout = fleet.subprocess.CompletedProcess(
            ["ssh"], 255, "", "connection timed out"
        )
        with tempfile.TemporaryDirectory() as temp_dir:
            with (
                patch_fleet("run", return_value=timeout),
                patch_fleet("tailscale_online", return_value=False),
                patch_fleet(
    "work_volume_status",
                    return_value={"required": False, "configured": False, "ready": True},
                ),
                patch_fleet(
    "manifest",
                    return_value={"inventory": {"max_age_hours": 36}},
                ),
            ):
                result = fleet.doctor_result(
                    node_id,
                    catalog=catalog,
                    routes={node_id: {"ssh": "fictional-node"}},
                    state_root=Path(temp_dir),
                )
        self.assertEqual(result["availability_policy"], "on_demand")
        self.assertEqual(result["availability"], "offline_expected")
        self.assertEqual(result["ssh"]["probe_attempts"], 1)
        self.assertFalse(result["ssh"]["transient_failure"])
        self.assertFalse(result["ready_for_dispatch"])

    def test_doctor_reprobes_ssh_when_tailnet_is_online(self) -> None:
        node_id = "fictional-node"
        catalog = {
            "schema": "codex_fleet_assets.v1",
            "nodes": [
                {
                    "node_id": node_id,
                    "policy": {
                        "approved": True,
                        "display_name": "Fictional",
                        "availability_policy": "on_demand",
                        "labels": ["development"],
                        "notes": [],
                    },
                    "receipt": receipt(node_id),
                    "inventory": inventory(node_id),
                }
            ],
        }
        timeout = fleet.subprocess.CompletedProcess(
            ["ssh"], 255, "", "connection timed out"
        )
        success = fleet.subprocess.CompletedProcess(["ssh"], 0, "", "")
        live = fleet.subprocess.CompletedProcess(
            ["ssh"], 0, json.dumps(inventory(node_id)), ""
        )
        with tempfile.TemporaryDirectory() as temp_dir:
            with (
                patch_fleet("run", side_effect=[timeout, success, live]) as run_mock,
                patch_fleet("tailscale_online", return_value=True),
                patch_fleet(
                    "work_volume_status",
                    return_value={"required": False, "configured": False, "ready": True},
                ),
                patch_fleet(
                    "manifest",
                    return_value={"inventory": {"max_age_hours": 36}},
                ),
                patch_fleet("control_commit", return_value="c" * 40),
            ):
                result = fleet.doctor_result(
                    node_id,
                    catalog=catalog,
                    routes={
                        node_id: {
                            "ssh": "fictional-node",
                            "tailscale_host": "fictional-node",
                        }
                    },
                    state_root=Path(temp_dir),
                )
        self.assertEqual(result["availability"], "online")
        self.assertTrue(result["ssh"]["reachable"])
        self.assertEqual(result["ssh"]["probe_attempts"], 2)
        self.assertTrue(result["ssh"]["transient_failure"])
        self.assertIn("ConnectTimeout=6", run_mock.call_args_list[0].args[0])
        self.assertIn("ConnectTimeout=15", run_mock.call_args_list[1].args[0])

    def test_doctor_reports_tailnet_ssh_failure_as_transport_degraded(self) -> None:
        node_id = "fictional-node"
        catalog = {
            "schema": "codex_fleet_assets.v1",
            "nodes": [
                {
                    "node_id": node_id,
                    "policy": {
                        "approved": True,
                        "display_name": "Fictional",
                        "availability_policy": "on_demand",
                        "labels": ["development"],
                        "notes": [],
                    },
                    "receipt": receipt(node_id),
                    "inventory": inventory(node_id),
                }
            ],
        }
        timeout = fleet.subprocess.CompletedProcess(
            ["ssh"], 255, "", "connection timed out"
        )
        with tempfile.TemporaryDirectory() as temp_dir:
            with (
                patch_fleet("run", side_effect=[timeout, timeout]),
                patch_fleet("tailscale_online", return_value=True),
                patch_fleet(
                    "work_volume_status",
                    return_value={"required": False, "configured": False, "ready": True},
                ),
                patch_fleet(
                    "manifest",
                    return_value={"inventory": {"max_age_hours": 36}},
                ),
                patch_fleet("control_commit", return_value="c" * 40),
            ):
                result = fleet.doctor_result(
                    node_id,
                    catalog=catalog,
                    routes={
                        node_id: {
                            "ssh": "fictional-node",
                            "tailscale_host": "fictional-node",
                        }
                    },
                    state_root=Path(temp_dir),
                )
        self.assertEqual(result["availability"], "transport_degraded")
        self.assertFalse(result["ssh"]["reachable"])
        self.assertEqual(result["ssh"]["probe_attempts"], 2)
        self.assertFalse(result["ssh"]["transient_failure"])

    def test_doctor_keeps_always_on_unreachable_as_unreachable(self) -> None:
        node_id = "fictional-node"
        catalog = {
            "schema": "codex_fleet_assets.v1",
            "nodes": [
                {
                    "node_id": node_id,
                    "policy": {
                        "approved": True,
                        "display_name": "Fictional",
                        "availability_policy": "always_on",
                        "labels": ["development"],
                        "notes": [],
                    },
                    "receipt": receipt(node_id),
                    "inventory": inventory(node_id),
                }
            ],
        }
        timeout = fleet.subprocess.CompletedProcess(
            ["ssh"], 255, "", "connection timed out"
        )
        with tempfile.TemporaryDirectory() as temp_dir:
            with (
                patch_fleet("run", return_value=timeout),
                patch_fleet("tailscale_online", return_value=False),
                patch_fleet(
    "work_volume_status",
                    return_value={"required": False, "configured": False, "ready": True},
                ),
                patch_fleet(
    "manifest",
                    return_value={"inventory": {"max_age_hours": 36}},
                ),
            ):
                result = fleet.doctor_result(
                    node_id,
                    catalog=catalog,
                    routes={node_id: {"ssh": "fictional-node"}},
                    state_root=Path(temp_dir),
                )
        self.assertEqual(result["availability"], "unreachable")

    def test_lease_show_hides_nonce(self) -> None:
        now = fleet.dt.datetime(2026, 7, 27, tzinfo=fleet.dt.timezone.utc)
        with tempfile.TemporaryDirectory() as temp_dir:
            state_root = Path(temp_dir)
            fleet.acquire_lease_record(
                node_id="fictional-node",
                owner_task="task-a",
                owner_thread=None,
                owner_run=None,
                workload_class="background",
                priority=100,
                preemptible=True,
                phase="interruptible",
                ttl_seconds=300,
                **lease_binding(now),
                state_root=state_root,
                now=now,
            )
            output = io.StringIO()
            with (
                patch_fleet("STATE_ROOT", state_root),
                patch_fleet("controller_guard", return_value="controller"),
                patch_fleet("node_identity", return_value="controller"),
                patch_fleet("utc_now", return_value=now),
                contextlib.redirect_stdout(output),
            ):
                fleet.fleet_lease_show(mock.Mock(node_id=None))
        payload = json.loads(output.getvalue())
        self.assertEqual(payload["schema"], "codex_fleet_lease_readback.v2")
        self.assertEqual(payload["observed_at"], now.isoformat())
        self.assertEqual(payload["leases"][0]["state"], "leased")
        self.assertEqual(payload["leases"][0]["ttl_remaining_seconds"], 300)
        self.assertNotIn("nonce", payload["leases"][0])

    def test_lease_verify_binds_role_owner_admission_and_control(self) -> None:
        now = fleet.dt.datetime(2026, 7, 27, tzinfo=fleet.dt.timezone.utc)
        lease = fleet.build_lease(
            node_id="fictional-node",
            generation=7,
            owner_task="task-a",
            owner_thread="thread-a",
            owner_run="run-a",
            workload_class="job",
            priority=500,
            preemptible=False,
            phase="interruptible",
            ttl_seconds=600,
            **lease_binding(
                now,
                role="fictional-runner",
                required=["docker", "gpu"],
                min_memory_gb=32,
            ),
            now=now,
        )
        registry = {
            "runner_roles": {"fictional-runner": ["fictional-node"]},
        }
        result = fleet.verify_lease_record(
            lease,
            node_id="fictional-node",
            role="fictional-runner",
            lease_id=lease["lease_id"],
            generation=7,
            owner_task="task-a",
            owner_thread="thread-a",
            owner_run="run-a",
            workload_class="job",
            phase="interruptible",
            preemptible=False,
            min_ttl_seconds=300,
            required={"docker", "gpu"},
            min_memory_gb=32,
            max_admission_age_seconds=300,
            expected_control_commit=TEST_CONTROL_COMMIT,
            current_control_commit=TEST_CONTROL_COMMIT,
            registry=registry,
            now=now,
        )
        self.assertTrue(result["verified"])
        self.assertEqual(result["control_commit"], TEST_CONTROL_COMMIT)
        self.assertEqual(result["lease"]["role"], "fictional-runner")
        self.assertFalse(result["lease"]["preemptible"])
        self.assertEqual(result["lease"]["admission"]["checked_at"], now.isoformat())
        self.assertNotIn("nonce", result["lease"])
        with self.assertRaisesRegex(fleet.FleetError, "preemptible"):
            fleet.verify_lease_record(
                lease,
                node_id="fictional-node",
                role="fictional-runner",
                lease_id=lease["lease_id"],
                generation=7,
                owner_task="task-a",
                owner_thread="thread-a",
                owner_run="run-a",
                workload_class="job",
                phase="interruptible",
                preemptible=True,
                min_ttl_seconds=300,
                required={"docker", "gpu"},
                min_memory_gb=32,
                max_admission_age_seconds=300,
                expected_control_commit=TEST_CONTROL_COMMIT,
                current_control_commit=TEST_CONTROL_COMMIT,
                registry=registry,
                now=now,
            )
        with self.assertRaisesRegex(fleet.FleetError, "admission-freshness"):
            fleet.verify_lease_record(
                lease,
                node_id="fictional-node",
                role="fictional-runner",
                lease_id=lease["lease_id"],
                generation=7,
                owner_task="task-a",
                owner_thread="thread-a",
                owner_run="run-a",
                workload_class="job",
                phase="interruptible",
                preemptible=False,
                min_ttl_seconds=1,
                required={"docker", "gpu"},
                min_memory_gb=32,
                max_admission_age_seconds=300,
                expected_control_commit=TEST_CONTROL_COMMIT,
                current_control_commit=TEST_CONTROL_COMMIT,
                registry=registry,
                now=now + fleet.dt.timedelta(seconds=301),
            )
        with self.assertRaisesRegex(
            fleet.FleetError,
            "controller-currentness",
        ):
            fleet.verify_lease_record(
                lease,
                node_id="fictional-node",
                role="fictional-runner",
                lease_id=lease["lease_id"],
                generation=7,
                owner_task="task-a",
                owner_thread="thread-a",
                owner_run="run-a",
                workload_class="job",
                phase="interruptible",
                preemptible=False,
                min_ttl_seconds=1,
                required={"docker", "gpu"},
                min_memory_gb=32,
                max_admission_age_seconds=300,
                expected_control_commit=TEST_CONTROL_COMMIT,
                current_control_commit="d" * 40,
                registry=registry,
                now=now,
            )

    def test_empty_v1_lease_store_migrates_without_fabricating_leases(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            state_root = Path(temp_dir)
            path = state_root / "controller/leases.json"
            path.parent.mkdir(parents=True)
            path.write_text(
                json.dumps(
                    {
                        "schema": "codex_fleet_leases.v1",
                        "generation": 0,
                        "leases": {},
                        "audit": [],
                    }
                ),
                encoding="utf-8",
            )
            path.chmod(0o600)
            store = fleet.read_lease_store(state_root=state_root)
        self.assertEqual(store["schema"], "codex_fleet_leases.v3")
        self.assertEqual(store["leases"], {})

    def test_install_missing_skills_reports_owner_actions_without_skills_cli(self) -> None:
        reference = {
            "discovery_roots": [".codex/skills"],
            "packages": {
                "codex-bundled": {
                    "required": True,
                    "ownership": "codex",
                    "install": {"kind": "codex-owned"},
                    "skills": ["pet"],
                },
                "owner-skill": {
                    "required": True,
                    "ownership": "external",
                    "install": {
                        "kind": "skills-cli",
                        "command": "npx skills add example/skills -g -a codex -s helper -y"
                    },
                    "skills": ["helper"],
                },
                "upstream-skill": {
                    "required": True,
                    "ownership": "external",
                    "install": {
                        "kind": "codex-skill-installer",
                        "command": "python ~/.codex/skills/.system/skill-installer/scripts/"
                        "install-skill-from-github.py --repo example/skills --path skills/upstream",
                    },
                    "skills": ["upstream"],
                },
            },
        }
        with (
            patch_fleet("skill_present", side_effect=[False, False, False]),
            patch_fleet("run") as command,
        ):
            actions = fleet.install_missing_owner_skills(reference)
        self.assertEqual(actions, ["codex-bundled", "owner-skill", "upstream-skill"])
        command.assert_not_called()

    def test_fetch_skill_reference_accepts_current_schema(self) -> None:
        payload = {
            "schema": fleet.SKILL_REFERENCE_SCHEMA,
            "discovery_roots": [".codex/skills"],
            "packages": {},
        }
        with tempfile.TemporaryDirectory() as temp_dir:
            root = Path(temp_dir)
            reference_path = root / "contracts/skill-reference.json"
            reference_path.parent.mkdir(parents=True)
            reference_path.write_text(json.dumps(payload), encoding="utf-8")
            with patch_fleet("validated_control_checkout", return_value=root) as checkout:
                reference = fleet.fetch_skill_reference(
                    {
                        "repository": "example/instance",
                        "skill_reference": "contracts/skill-reference.json",
                    },
                    "a" * 40,
                )
        checkout.assert_called_once_with("example/instance", "a" * 40)
        self.assertEqual(reference["schema"], "codex_skill_reference.v2")

    def test_fetch_skill_reference_rejects_checkout_escape(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            root = Path(temp_dir)
            with (
                patch_fleet("validated_control_checkout", return_value=root),
                self.assertRaisesRegex(fleet.FleetError, "escapes the Instance checkout"),
            ):
                fleet.fetch_skill_reference(
                    {
                        "repository": "example/instance",
                        "skill_reference": "../skill-reference.json",
                    },
                    "a" * 40,
                )

    def test_validated_control_checkout_resolves_instance_repository_root(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            root = Path(temp_dir)
            fleet.run(["git", "init", "--initial-branch=main", str(root)])
            git(root, "config", "user.name", "Test User")
            git(root, "config", "user.email", "test@example.com")
            (root / "fleet").mkdir()
            (root / "fleet/fleet.json").write_text("{}\n", encoding="utf-8")
            git(root, "add", "fleet/fleet.json")
            git(root, "commit", "-m", "fixture")
            git(root, "remote", "add", "origin", "git@github.com:example/instance.git")
            revision = git(root, "rev-parse", "HEAD")
            with patch_fleet("CONTROL_ROOT", root / "fleet"):
                checkout = fleet.validated_control_checkout(
                    "example/instance",
                    revision,
                )
        self.assertEqual(checkout, root.resolve())

    def test_install_runner_uses_verified_instance_revision_without_gh(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            root = Path(temp_dir)
            state_root = root / "state"
            state_root.mkdir()
            runner = root / "codex_machine_sync.py"
            runner.write_text("# installed\n", encoding="utf-8")
            revision = "a" * 40
            (state_root / "runner.json").write_text(
                json.dumps({"repository": "example/instance", "commit": revision}),
                encoding="utf-8",
            )
            with (
                patch_fleet("STATE_ROOT", state_root),
                patch_fleet("RUNNER_PATH", runner),
                patch_fleet("validated_control_checkout", return_value=root) as checkout,
                patch_fleet("run") as command,
            ):
                installed = fleet.install_runner(
                    {
                        "repository": "example/instance",
                        "source_path": "skills/codex-machine-sync",
                    },
                    revision,
                )
        self.assertEqual(installed, revision)
        checkout.assert_called_once_with("example/instance", revision)
        command.assert_not_called()

    def test_fetch_skill_reference_rejects_legacy_schema(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            root = Path(temp_dir)
            reference_path = root / "contracts/skill-reference.json"
            reference_path.parent.mkdir(parents=True)
            reference_path.write_text(
                json.dumps({"schema": "codex_skill_reference.v1"}),
                encoding="utf-8",
            )
            with (
                patch_fleet("validated_control_checkout", return_value=root),
                self.assertRaisesRegex(fleet.FleetError, "owner skill reference"),
            ):
                fleet.fetch_skill_reference(
                    {
                        "repository": "example/instance",
                        "skill_reference": "contracts/skill-reference.json",
                    },
                    "a" * 40,
                )

    def test_install_missing_skills_uses_owner_native_opl_route(self) -> None:
        reference = {
            "discovery_roots": [".codex/skills"],
            "packages": {
                "opl-flow": {
                    "required": True,
                    "ownership": "external",
                    "install": {
                        "kind": "opl-package",
                    },
                    "skills": ["opl-flow"],
                },
            },
        }
        with (
            patch_fleet("skill_present", side_effect=[False, True]),
            patch_fleet("codex_plugin_skill_roots", return_value=()),
            patch_fleet("run") as command,
        ):
            actions = fleet.install_missing_owner_skills(reference)
        self.assertEqual(actions, [])
        command.assert_called_once_with(
            ["opl", "pack", "ensure", "opl-flow", "--json"]
        )

    def test_codex_plugin_skill_roots_reads_enabled_native_sources(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            plugin_root = Path(temp_dir) / "opl-flow"
            skill_root = plugin_root / "skills"
            (skill_root / "opl-flow").mkdir(parents=True)
            (skill_root / "opl-flow" / "SKILL.md").write_text(
                "# OPL Flow\n", encoding="utf-8"
            )
            completed = fleet.subprocess.CompletedProcess(
                ["codex", "plugin", "list", "--json"],
                0,
                json.dumps(
                    {
                        "installed": [
                            {
                                "pluginId": "opl-flow@opl-flow",
                                "installed": True,
                                "enabled": True,
                                "source": {"path": str(plugin_root)},
                            },
                            {
                                "pluginId": "disabled@example",
                                "installed": True,
                                "enabled": False,
                                "source": {"path": str(plugin_root / "disabled")},
                            },
                        ]
                    }
                ),
                "",
            )
            with (
                mock.patch.object(fleet.shutil, "which", return_value="/usr/bin/codex"),
                patch_fleet("effective_codex_home", return_value=Path(temp_dir) / "codex"),
                patch_fleet("run", return_value=completed) as command,
            ):
                roots = fleet.codex_plugin_skill_roots()
        fleet_reconcile = sys.modules["fleet"].fleet_reconcile
        self.assertEqual(roots, (skill_root,))
        command.assert_called_once_with(
            ["codex", "plugin", "list", "--json"],
            check=False,
            timeout=fleet_reconcile.CODEX_PLUGIN_LIST_TIMEOUT_SECONDS,
        )

    def test_codex_plugin_skill_roots_scopes_queries_to_valid_local_marketplaces(self) -> None:
        fleet_reconcile = sys.modules["fleet"].fleet_reconcile
        with tempfile.TemporaryDirectory() as temp_dir:
            root = Path(temp_dir)
            codex_home = root / "codex"
            marketplace = root / "marketplace"
            plugin_root = marketplace / "plugins/opl-flow"
            skill_root = plugin_root / "skills"
            (marketplace / ".agents/plugins").mkdir(parents=True)
            (plugin_root / ".codex-plugin").mkdir(parents=True)
            (skill_root / "opl-flow").mkdir(parents=True)
            (plugin_root / ".codex-plugin/plugin.json").write_text(
                json.dumps({"name": "opl-flow", "version": "0.1.31"}),
                encoding="utf-8",
            )
            (skill_root / "opl-flow/SKILL.md").write_text("# OPL Flow\n", encoding="utf-8")
            (marketplace / ".agents/plugins/marketplace.json").write_text(
                json.dumps({
                    "name": "fixture",
                    "plugins": [{
                        "name": "opl-flow",
                        "source": {"source": "local", "path": "./plugins/opl-flow"},
                    }],
                }),
                encoding="utf-8",
            )
            codex_home.mkdir()
            (codex_home / "config.toml").write_text(
                "\n".join([
                    "[marketplaces.fixture]",
                    'source_type = "local"',
                    f"source = {json.dumps(str(marketplace))}",
                    "[marketplaces.stale]",
                    'source_type = "local"',
                    f"source = {json.dumps(str(root / 'missing'))}",
                    '[plugins."opl-flow@fixture"]',
                    "enabled = true",
                    '[plugins."old@stale"]',
                    "enabled = true",
                ]),
                encoding="utf-8",
            )
            completed = fleet.subprocess.CompletedProcess(
                ["codex", "plugin", "list", "-m", "fixture", "--json"],
                0,
                json.dumps({"installed": []}),
                "",
            )
            with (
                mock.patch.object(fleet.shutil, "which", return_value="/usr/bin/codex"),
                patch_fleet("effective_codex_home", return_value=codex_home),
                patch_fleet("run", return_value=completed) as command,
            ):
                roots = fleet.codex_plugin_skill_roots()
        self.assertEqual(roots, (skill_root.resolve(),))
        command.assert_called_once_with(
            ["codex", "plugin", "list", "-m", "fixture", "--json"],
            check=False,
            timeout=fleet_reconcile.CODEX_PLUGIN_LIST_TIMEOUT_SECONDS,
        )

    def test_codex_plugin_skill_roots_falls_back_to_local_sources_on_timeout(self) -> None:
        fleet_reconcile = sys.modules["fleet"].fleet_reconcile
        with tempfile.TemporaryDirectory() as temp_dir:
            root = Path(temp_dir)
            codex_home = root / "codex"
            codex_home.mkdir()
            expected = root / "fallback/skills"
            with (
                mock.patch.object(fleet.shutil, "which", return_value="/usr/bin/codex"),
                patch_fleet("effective_codex_home", return_value=codex_home),
                patch_fleet("run", side_effect=subprocess.TimeoutExpired(["codex"], 8)),
                mock.patch.object(
                    fleet_reconcile,
                    "_configured_local_plugin_skill_roots",
                    return_value=(expected,),
                ),
            ):
                roots = fleet.codex_plugin_skill_roots()
        self.assertEqual(roots, (expected,))

    def test_codex_plugin_skill_roots_reads_safe_local_sources_without_codex(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            root = Path(temp_dir)
            codex_home = root / "codex"
            marketplace = root / "marketplace"
            plugin_root = marketplace / "plugins/opl-flow"
            skill_root = plugin_root / "skills"
            (marketplace / ".agents/plugins").mkdir(parents=True)
            (plugin_root / ".codex-plugin").mkdir(parents=True)
            (skill_root / "opl-flow").mkdir(parents=True)
            (plugin_root / ".codex-plugin/plugin.json").write_text(
                json.dumps({"name": "opl-flow", "version": "0.1.31"}),
                encoding="utf-8",
            )
            (skill_root / "opl-flow/SKILL.md").write_text(
                "# OPL Flow\n",
                encoding="utf-8",
            )
            (marketplace / ".agents/plugins/marketplace.json").write_text(
                json.dumps({
                    "name": "fixture",
                    "plugins": [{
                        "name": "opl-flow",
                        "source": {"source": "local", "path": "./plugins/opl-flow"},
                    }],
                }),
                encoding="utf-8",
            )
            codex_home.mkdir()
            (codex_home / "config.toml").write_text(
                "\n".join([
                    "[marketplaces.fixture]",
                    'source_type = "local"',
                    f"source = {json.dumps(str(marketplace))}",
                    "",
                    '[plugins."opl-flow@fixture"]',
                    "enabled = true",
                    "",
                ]),
                encoding="utf-8",
            )
            with (
                mock.patch.object(fleet.shutil, "which", return_value=None),
                patch_fleet("effective_codex_home", return_value=codex_home),
                patch_fleet("run") as command,
            ):
                roots = fleet.codex_plugin_skill_roots()
        self.assertEqual(roots, (skill_root.resolve(),))
        command.assert_not_called()

    def test_codex_plugin_skill_roots_accepts_marketplace_root_plugin(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            root = Path(temp_dir)
            codex_home = root / "codex"
            marketplace = root / "opl-flow"
            skill_root = marketplace / "skills"
            (marketplace / ".agents/plugins").mkdir(parents=True)
            (marketplace / ".codex-plugin").mkdir()
            (skill_root / "opl-flow").mkdir(parents=True)
            (marketplace / ".codex-plugin/plugin.json").write_text(
                json.dumps({"name": "opl-flow", "version": "0.1.31"}),
                encoding="utf-8",
            )
            (skill_root / "opl-flow/SKILL.md").write_text(
                "# OPL Flow\n",
                encoding="utf-8",
            )
            (marketplace / ".agents/plugins/marketplace.json").write_text(
                json.dumps({
                    "name": "opl-flow",
                    "plugins": [{
                        "name": "opl-flow",
                        "source": {"source": "local", "path": "./"},
                    }],
                }),
                encoding="utf-8",
            )
            codex_home.mkdir()
            (codex_home / "config.toml").write_text(
                "\n".join([
                    "[marketplaces.opl-flow]",
                    'source_type = "local"',
                    f"source = {json.dumps(str(marketplace))}",
                    "",
                    '[plugins."opl-flow@opl-flow"]',
                    "enabled = true",
                    "",
                ]),
                encoding="utf-8",
            )
            with (
                mock.patch.object(fleet.shutil, "which", return_value=None),
                patch_fleet("effective_codex_home", return_value=codex_home),
            ):
                roots = fleet.codex_plugin_skill_roots()
        self.assertEqual(roots, (skill_root.resolve(),))

    def test_codex_plugin_skill_roots_rejects_local_source_escape(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            root = Path(temp_dir)
            codex_home = root / "codex"
            marketplace = root / "marketplace"
            outside = root / "outside"
            (marketplace / ".agents/plugins").mkdir(parents=True)
            (outside / ".codex-plugin").mkdir(parents=True)
            (outside / "skills/opl-flow").mkdir(parents=True)
            (outside / ".codex-plugin/plugin.json").write_text(
                json.dumps({"name": "opl-flow", "version": "0.1.31"}),
                encoding="utf-8",
            )
            (outside / "skills/opl-flow/SKILL.md").write_text(
                "# OPL Flow\n",
                encoding="utf-8",
            )
            (marketplace / ".agents/plugins/marketplace.json").write_text(
                json.dumps({
                    "name": "fixture",
                    "plugins": [{
                        "name": "opl-flow",
                        "source": {"source": "local", "path": "../outside"},
                    }],
                }),
                encoding="utf-8",
            )
            codex_home.mkdir()
            (codex_home / "config.toml").write_text(
                "\n".join([
                    "[marketplaces.fixture]",
                    'source_type = "local"',
                    f"source = {json.dumps(str(marketplace))}",
                    "",
                    '[plugins."opl-flow@fixture"]',
                    "enabled = true",
                    "",
                ]),
                encoding="utf-8",
            )
            with (
                mock.patch.object(fleet.shutil, "which", return_value=None),
                patch_fleet("effective_codex_home", return_value=codex_home),
            ):
                roots = fleet.codex_plugin_skill_roots()
        self.assertEqual(roots, ())

    @unittest.skipIf(sys.platform == "win32", "fixture requires unprivileged symlinks")
    def test_codex_plugin_skill_roots_rejects_local_source_symlink(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            root = Path(temp_dir)
            codex_home = root / "codex"
            marketplace = root / "marketplace"
            outside = root / "outside"
            (marketplace / ".agents/plugins").mkdir(parents=True)
            (marketplace / "plugins").mkdir()
            (outside / ".codex-plugin").mkdir(parents=True)
            (outside / "skills/opl-flow").mkdir(parents=True)
            (outside / ".codex-plugin/plugin.json").write_text(
                json.dumps({"name": "opl-flow", "version": "0.1.31"}),
                encoding="utf-8",
            )
            (outside / "skills/opl-flow/SKILL.md").write_text(
                "# OPL Flow\n",
                encoding="utf-8",
            )
            (marketplace / "plugins/opl-flow").symlink_to(outside, target_is_directory=True)
            (marketplace / ".agents/plugins/marketplace.json").write_text(
                json.dumps({
                    "name": "fixture",
                    "plugins": [{
                        "name": "opl-flow",
                        "source": {"source": "local", "path": "./plugins/opl-flow"},
                    }],
                }),
                encoding="utf-8",
            )
            codex_home.mkdir()
            (codex_home / "config.toml").write_text(
                "\n".join([
                    "[marketplaces.fixture]",
                    'source_type = "local"',
                    f"source = {json.dumps(str(marketplace))}",
                    "",
                    '[plugins."opl-flow@fixture"]',
                    "enabled = true",
                    "",
                ]),
                encoding="utf-8",
            )
            with (
                mock.patch.object(fleet.shutil, "which", return_value=None),
                patch_fleet("effective_codex_home", return_value=codex_home),
            ):
                roots = fleet.codex_plugin_skill_roots()
        self.assertEqual(roots, ())

    def test_owner_native_install_accepts_plugin_managed_skills(self) -> None:
        reference = {
            "discovery_roots": [".codex/skills"],
            "packages": {
                "opl-flow": {
                    "required": True,
                    "ownership": "external",
                    "install": {
                        "kind": "opl-package",
                    },
                    "skills": ["opl-flow"],
                },
            },
        }
        with tempfile.TemporaryDirectory() as temp_dir:
            home = Path(temp_dir) / "home"
            plugin_skills = Path(temp_dir) / "plugin" / "skills"
            (plugin_skills / "opl-flow").mkdir(parents=True)
            (plugin_skills / "opl-flow" / "SKILL.md").write_text(
                "# OPL Flow\n", encoding="utf-8"
            )
            with (
                mock.patch.object(fleet.Path, "home", return_value=home),
                patch_fleet(
    "codex_plugin_skill_roots",
                    side_effect=[(), (plugin_skills,)],
                ),
                patch_fleet("run") as command,
            ):
                actions = fleet.install_missing_owner_skills(reference)
        self.assertEqual(actions, [])
        command.assert_called_once_with(
            ["opl", "pack", "ensure", "opl-flow", "--json"]
        )

    def test_macos_schedule_has_owner_tool_paths(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            home = Path(temp_dir)
            with (
                mock.patch.object(fleet.Path, "home", return_value=home),
                patch_fleet(
                    "STATE_ROOT", home / ".local/state/opl-flow/fleet"
                ),
                mock.patch.object(fleet.os, "getuid", return_value=501),
                patch_fleet("run") as command,
            ):
                fleet.install_macos_schedule(3, 15)
            plist_path = home / "Library/LaunchAgents/dev.one-person-lab.opl-fleet.plist"
            payload = plistlib.loads(plist_path.read_bytes())
        self.assertEqual(
            payload["ProgramArguments"],
            [
                str(home / ".local/bin/opl-fleet"),
                "reconcile",
                "--report",
                "--install-required",
            ],
        )
        self.assertEqual(
            payload["EnvironmentVariables"]["PATH"].split(":"),
            [
                str(home / ".local/bin"),
                "/opt/homebrew/bin",
                "/usr/local/bin",
                "/usr/bin",
                "/bin",
                "/usr/sbin",
                "/sbin",
            ],
        )
        self.assertEqual(payload["EnvironmentVariables"]["HOME"], str(home))
        self.assertEqual(command.call_count, 2)

    def test_reconcile_installs_required_components_by_default(self) -> None:
        args = fleet.parse_args(["reconcile", "--report"])
        self.assertTrue(args.install_required)

        diagnostic_args = fleet.parse_args(
            ["reconcile", "--report", "--no-install-required"]
        )
        self.assertFalse(diagnostic_args.install_required)

    def test_wsl_schedule_uses_absolute_windows_launcher(self) -> None:
        def fake_run(command: list[str], **_: object) -> object:
            stdout = ""
            if command[:2] == ["wslpath", "-w"]:
                stdout = f"C:\\Windows\\System32\\{Path(command[2]).name}\n"
            return fleet.subprocess.CompletedProcess(command, 0, stdout, "")

        with (
            mock.patch.dict(fleet.os.environ, {"WSL_DISTRO_NAME": "Ubuntu"}),
            mock.patch.object(fleet.Path, "is_file", return_value=True),
            patch_fleet("run", side_effect=fake_run) as command,
        ):
            fleet.install_wsl_schedule(3, 15)
        task_command = command.call_args_list[-1].args[0]
        action = task_command[task_command.index("/TR") + 1]
        self.assertEqual(
            action,
            "C:\\Windows\\System32\\cmd.exe /d /c "
            "C:\\Windows\\System32\\wsl.exe -d Ubuntu -- "
            f"{Path.home() / '.local/bin/opl-fleet'} "
            "reconcile --report --install-required "
            "1>>%TEMP%\\opl-fleet-reconcile.stdout.log "
            "2>>%TEMP%\\opl-fleet-reconcile.stderr.log",
        )
        self.assertLessEqual(len(action), 261)

    def test_linux_schedule_installs_required_components(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            home = Path(temp_dir)
            with (
                mock.patch.object(fleet.Path, "home", return_value=home),
                patch_fleet("run") as command,
            ):
                fleet.install_linux_schedule(3, 15)
            service = (
                home / ".config/systemd/user/opl-fleet.service"
            ).read_text(encoding="utf-8")
        self.assertIn(
            f"ExecStart={home / '.local/bin/opl-fleet'} "
            "reconcile --report --install-required\n",
            service,
        )
        self.assertEqual(command.call_count, 2)

    def test_wsl_schedule_rejects_unsafe_distro_name(self) -> None:
        with mock.patch.dict(
            fleet.os.environ, {"WSL_DISTRO_NAME": "Ubuntu & whoami"}
        ):
            with self.assertRaisesRegex(fleet.FleetError, "task-safe"):
                fleet.install_wsl_schedule(3, 15)

    def test_receipt_contains_only_sanitized_node_state(self) -> None:
        payload = {
            "ok": True,
            "result": {
                "ok": True,
                "drift": [],
                "private_path": "should-not-leak",
                "logs": ["secret"],
            },
        }
        with mock.patch.object(fleet.socket, "gethostname", return_value="Studio"):
            result = fleet.build_receipt(
                "Studio",
                payload,
                owner_actions=[],
                control_revision="a" * 40,
                runner_revision="b" * 40,
            )
        self.assertEqual(set(result), fleet.RECEIPT_FIELDS)
        self.assertNotIn("private_path", result)
        self.assertNotIn("should-not-leak", json.dumps(result))
        self.assertEqual(result["state"], "CURRENT")

    def test_fleet_models_accept_forward_compatible_extra_fields(self) -> None:
        now = fleet.dt.datetime(2026, 8, 1, tzinfo=fleet.dt.timezone.utc)
        adm = admission(now)
        adm["future_admission_flag"] = "ignored"
        self.assertEqual(fleet.validate_admission(copy.deepcopy(adm))["future_admission_flag"], "ignored")
        bad_adm = admission(now)
        bad_adm["min_memory_gb"] = "16"
        with self.assertRaises(fleet.FleetError):
            fleet.validate_admission(bad_adm)

        lease = fleet.build_lease(
            node_id="fictional-workstation",
            generation=1,
            owner_task="opl-1",
            owner_thread=None,
            owner_run=None,
            role="fictional-runner",
            workload_class="background",
            priority=300,
            preemptible=False,
            phase="interruptible",
            ttl_seconds=600,
            control_revision=TEST_CONTROL_COMMIT,
            admission=adm,
            now=now,
            worker_binding={
                "attempt_id": "att-1",
                "objective_id": "opl-1",
                "owner_id": "thread-1",
                "handoff_sha256": "a" * 64,
                "future_binding_hint": "v2",
            },
        )
        lease["future_lease_field"] = True
        self.assertTrue(fleet.validate_lease(copy.deepcopy(lease))["future_lease_field"])

        store = {
            "schema": "codex_fleet_leases.v2",
            "generation": 1,
            "leases": {"fictional-workstation": copy.deepcopy(lease)},
            "audit": [
                {
                    "event": "acquire",
                    "at": now.isoformat(),
                    "node_id": "fictional-workstation",
                    "lease_id": lease["lease_id"],
                    "generation": 1,
                    "reason": "test",
                    "future_audit_tag": "ignored",
                }
            ],
            "future_store_meta": {"version": 2},
        }
        self.assertEqual(fleet.validate_lease_store(store)["future_store_meta"], {"version": 2})

        # INV-S03-01: shared_pipeline concurrent leases (gpu-shared, legacy gpu-exclusive, mixed)
        def _mk_shared_lease(lid: str, gen: int, tags: list[str], *, shared: bool = True, svc: str = "tts") -> dict:
            rec = {
                **lease,
                "lease_id": lid,
                "node_id": "fictional-workstation",
                "generation": gen,
                "exclusive_node": False,
                "exclusive_tags": sorted(tags),
                "service_id": svc,
            }
            if shared:
                rec["shared_pipeline"] = True
            return rec

        l1_new = _mk_shared_lease("11111111-1111-4111-8111-111111111111", 1, ["gpu-shared"])
        l2_new = _mk_shared_lease("22222222-2222-4222-8222-222222222222", 2, ["gpu-shared"])
        l3_legacy = _mk_shared_lease("33333333-3333-4333-8333-333333333333", 3, ["gpu-exclusive"])
        l4_legacy = _mk_shared_lease("44444444-4444-4444-8444-444444444444", 4, ["gpu-exclusive"])
        l5_nonshared = _mk_shared_lease(
            "55555555-5555-4555-8555-555555555555", 5, ["gpu-exclusive"], shared=False, svc="comfy"
        )
        l6_diff_svc = _mk_shared_lease(
            "66666666-6666-4666-8666-666666666666", 6, ["gpu-shared"], shared=True, svc="comfy"
        )
        l7_other_tag_a = _mk_shared_lease(
            "77777777-7777-4777-8777-777777777777", 7, ["custom-lock", "gpu-shared"]
        )
        l8_other_tag_b = _mk_shared_lease(
            "88888888-8888-4888-8888-888888888888", 8, ["custom-lock", "gpu-shared"]
        )

        def _store_with(*recs: dict) -> dict:
            return {
                "schema": "codex_fleet_leases.v3",
                "generation": 10,
                "leases": {"fictional-workstation": recs[0]},
                "lease_records": {r["lease_id"]: r for r in recs},
                "audit": [],
            }

        fleet.validate_lease_store(_store_with(l1_new, l2_new))
        fleet.validate_lease_store(_store_with(l3_legacy, l4_legacy))
        fleet.validate_lease_store(_store_with(l1_new, l3_legacy))
        with self.assertRaises(fleet.FleetError):
            fleet.validate_lease_store(_store_with(l1_new, l5_nonshared))
        with self.assertRaises(fleet.FleetError):
            fleet.validate_lease_store(_store_with(l3_legacy, l5_nonshared))
        with self.assertRaises(fleet.FleetError):
            fleet.validate_lease_store(_store_with(l1_new, l6_diff_svc))
        with self.assertRaises(fleet.FleetError):
            fleet.validate_lease_store(_store_with(l7_other_tag_a, l8_other_tag_b))

        req = fleet.validate_execution_requirements(
            {
                "schema": "opl_execution_requirements.v1",
                "requires": ["gpu"],
                "future_req_hint": "ignored",
            }
        )
        self.assertEqual(req["requires"], ["gpu"])
        with self.assertRaises(fleet.FleetError):
            fleet.validate_execution_requirements(
                {"schema": "opl_execution_requirements.v1", "min_memory_gb": "64"}
            )

        exec_result = fleet.validate_execution_result(
            {
                "schema": "codex_fleet_ssh_execution_result.v1",
                "started_at": now.isoformat(),
                "finished_at": now.isoformat(),
                "exit_code": 0,
                "timed_out": False,
                "stdout": "ok",
                "stderr": "",
                "stdout_truncated": False,
                "stderr_truncated": False,
                "future_exec_metric": 12,
            }
        )
        self.assertEqual(exec_result["future_exec_metric"], 12)
        with self.assertRaises(fleet.FleetError):
            fleet.validate_execution_result(
                {
                    "schema": "codex_fleet_ssh_execution_result.v1",
                    "started_at": now.isoformat(),
                    "finished_at": now.isoformat(),
                    "exit_code": "0",
                    "timed_out": False,
                    "stdout": "",
                    "stderr": "",
                    "stdout_truncated": False,
                    "stderr_truncated": False,
                }
            )

        with tempfile.TemporaryDirectory() as temp_dir:
            root = Path(temp_dir)
            routes_path = root / "routes.json"
            routes_payload = {
                "schema": "codex_fleet_routes.v1",
                "future_routes_meta": "ignored",
                "routes": {
                    "fictional-ws": {
                        "ssh": "fictional-ws",
                        "future_route_note": "ignored",
                        "work_volume": {
                            "volume_uuid": "12345678-1234-4234-8234-123456789abc",
                            "filesystem": "apfs",
                            "min_free_gb": 10,
                            "probe_subpath": "work",
                            "future_vol_tag": True,
                        },
                        "runner_control": {
                            "shell": "posix",
                            "start": "echo start",
                            "stop": "echo stop",
                            "status": "echo status",
                            "future_ctrl_tag": True,
                        },
                        "power_control": {
                            "kind": "wol",
                            "mac": "00:11:22:33:44:55",
                            "broadcast": "192.168.1.255",
                            "future_power_tag": True,
                        },
                    }
                },
            }
            routes_path.write_text(json.dumps(routes_payload), encoding="utf-8")
            routes_path.chmod(0o600)
            with patch_fleet("ROUTES_PATH", routes_path):
                loaded_routes = fleet.read_routes()
            self.assertEqual(loaded_routes["future_routes_meta"], "ignored")

            tx_payload = {
                "schema": "codex_fleet_runner_transaction.v2",
                "role": "fictional-runner",
                "node_id": "fictional-workstation",
                "repository": "example/fleet-fixture",
                "runner_name": "runner-1",
                "lease_id": lease["lease_id"],
                "generation": 1,
                "nonce": "a" * 32,
                "owner_task": "runner-task",
                "owner_thread": "runner-thread",
                "owner_run": "runner-run",
                "workload_class": "background",
                "phase": "interruptible",
                "started_at": now.isoformat(),
                "ttl_seconds": 600,
                "renewed_at": now.isoformat(),
                "lease_expires_at": (now + fleet.dt.timedelta(seconds=600)).isoformat(),
                "future_tx_note": "ignored",
            }
            with (
                patch_fleet("STATE_ROOT", root),
                patch_fleet("control_commit", return_value=TEST_CONTROL_COMMIT),
            ):
                tx_path = fleet.runner_transaction_path("fictional-runner")
                tx_path.parent.mkdir(parents=True, exist_ok=True)
                tx_path.write_text(json.dumps(tx_payload), encoding="utf-8")
                tx_path.chmod(0o600)
                loaded_tx = fleet.read_runner_transaction("fictional-runner")
                self.assertIsNotNone(loaded_tx)
                self.assertEqual(loaded_tx["future_tx_note"], "ignored")

                tx_path.write_text(
                    json.dumps({**tx_payload, "ttl_seconds": "600"}),
                    encoding="utf-8",
                )
                with self.assertRaises(fleet.FleetError):
                    fleet.read_runner_transaction("fictional-runner")


class WorkspaceProfileTests(unittest.TestCase):
    def profile_catalog(self) -> dict[str, object]:
        return {
            "$schema": "https://one-person-lab.dev/schemas/opl-flow/fleet-workspace-profile.v1.json",
            "schema": "opl_fleet_workspace_profiles.v1",
            "profiles": {
                "test-profile": {
                    "node_ids": ["test-node"],
                    "workspace_root": "~/workspace",
                    "environment_contract": "environment.json",
                    "repositories": [
                        {
                            "repository": "example/project",
                            "directory": "project",
                            "branch": "main",
                            "remote": "https://github.com/example/project.git",
                            "role": "authority",
                            "required": True,
                        }
                    ],
                    "ledger": {
                        "repository_directory": "project",
                        "role": "maintainer",
                    },
                    "automation_placements": [],
                }
            },
        }

    def test_workspace_profile_rejects_duplicate_node_or_repository(self) -> None:
        payload = self.profile_catalog()
        duplicate = copy.deepcopy(payload["profiles"]["test-profile"])
        duplicate["repositories"].append(copy.deepcopy(duplicate["repositories"][0]))
        payload["profiles"]["second-profile"] = duplicate
        with self.assertRaisesRegex(fleet.FleetError, "nodes are invalid"):
            fleet.validate_workspace_profiles(payload)

    def test_workspace_catalog_uses_the_fleet_control_root_directly(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            control_root = Path(temp_dir)
            (control_root / "workspace-profiles.json").write_text(
                json.dumps(self.profile_catalog()),
                encoding="utf-8",
            )

            catalog = fleet.workspace_profile_catalog(control_root=control_root)

        self.assertIn("test-profile", catalog["profiles"])

    def test_workspace_profile_rejects_unsafe_directory(self) -> None:
        for directory in ("../project", "app/../project", "app/./project", "app//project", "app/.git/project", "/project", "C:/project"):
            with self.subTest(directory=directory):
                payload = self.profile_catalog()
                payload["profiles"]["test-profile"]["repositories"][0]["directory"] = directory
                with self.assertRaisesRegex(fleet.FleetError, "repository directory"):
                    fleet.validate_workspace_profiles(payload)

    def test_nested_repository_bootstrap_preserves_path_and_commit(self) -> None:
        workspace = sys.modules["fleet"].fleet_workspace
        payload = self.profile_catalog()
        profile = payload["profiles"]["test-profile"]
        profile["repositories"][0]["directory"] = "app/project"
        profile["ledger"]["repository_directory"] = "app/project"
        fleet.validate_workspace_profiles(payload)
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp)
            seed = base / "seed"
            subprocess.run(["git", "init", "-q", "--initial-branch=main", str(seed)], check=True)
            subprocess.run(["git", "-C", str(seed), "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-q", "--allow-empty", "-m", "seed"], check=True)
            commit = subprocess.check_output(["git", "-C", str(seed), "rev-parse", "HEAD"], text=True).strip()

            def local_clone(command, **kwargs):
                command = list(command)
                command[-2] = str(seed)
                return subprocess.run(command, capture_output=True, text=True, **kwargs)

            with mock.patch.object(workspace, "run", side_effect=local_clone):
                workspace._clone_missing(profile, [{"repository": "example/project", "state": "MISSING", "github_commit": commit}], root=base / "workspace")
            actual = subprocess.check_output(["git", "-C", str(base / "workspace/app/project"), "rev-parse", "HEAD"], text=True).strip()
            self.assertEqual(actual, commit)

    def test_nested_repository_rejects_symlink_parent_and_overlapping_roots(self) -> None:
        workspace = sys.modules["fleet"].fleet_workspace
        payload = self.profile_catalog()
        spec = payload["profiles"]["test-profile"]["repositories"][0]
        spec["directory"] = "app/project"
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp) / "workspace"
            outside = Path(temp) / "outside"
            root.mkdir()
            outside.mkdir()
            (root / "app").symlink_to(outside, target_is_directory=True)
            result = workspace._repository_entry(spec, root=root, fetch=False, fresh_github=False)
            self.assertEqual(result["state"], "PATH_UNSAFE")
            with self.assertRaisesRegex(fleet.FleetError, "symlink"):
                workspace._clone_missing(payload["profiles"]["test-profile"], [{"repository": "example/project", "state": "MISSING"}], root=root)
            self.assertEqual(list(outside.iterdir()), [])
        payload["profiles"]["test-profile"]["repositories"].append({**spec, "repository": "example/other", "remote": "https://github.com/example/other.git", "directory": "app"})
        with self.assertRaisesRegex(fleet.FleetError, "overlap"):
            fleet.validate_workspace_profiles(payload)

    def test_workspace_accepts_equivalent_github_ssh_remote(self) -> None:
        workspace = sys.modules["fleet"].fleet_workspace
        spec = self.profile_catalog()["profiles"]["test-profile"]["repositories"][0]
        for remote in ("git@github.com:example/project.git", "ssh://ssh.github.com:443/example/project.git"):
            with self.subTest(remote=remote), tempfile.TemporaryDirectory() as temp:
                path = Path(temp) / "project"
                (path / ".git").mkdir(parents=True)
                with (
                    mock.patch.object(workspace, "git_value", return_value=subprocess.CompletedProcess([], 0, remote, "")),
                    mock.patch.object(workspace, "reconcile_repository", return_value={"repository": "example/project", "state": "CURRENT", "branch": "main", "default_branch": "main"}),
                    mock.patch.object(workspace, "_worktree_count", return_value=1),
                ):
                    result = workspace._repository_entry(spec, root=Path(temp), fetch=False, fresh_github=False)
                self.assertEqual(result["state"], "CURRENT")

    def test_workspace_profile_rejects_ledger_outside_repository_allowlist(self) -> None:
        payload = self.profile_catalog()
        payload["profiles"]["test-profile"]["ledger"][
            "repository_directory"
        ] = "another-repository"
        with self.assertRaisesRegex(fleet.FleetError, "workspace ledger is invalid"):
            fleet.validate_workspace_profiles(payload)

    def test_ledger_readback_delegates_and_preserves_public_fields(self) -> None:
        profile = self.profile_catalog()["profiles"]["test-profile"]
        workspace_module = sys.modules["fleet"].fleet_workspace
        root = Path("/unused/workspace")
        expected = {"role": "maintainer", "state": "CURRENT", "fresh_pull": True, "readable": True}
        with mock.patch.object(workspace_module.opl_ledger, "workspace_readback", return_value=expected) as read:
            result = fleet.ledger_readback(profile, root=root, fresh_pull=True)
        read.assert_called_once_with(root / "project", "maintainer", fresh_pull=True)
        self.assertEqual(result, {"repository_directory": "project", **expected})

    def test_workspace_sync_delegates_storage_to_ledger(self) -> None:
        profile = self.profile_catalog()["profiles"]["test-profile"]
        workspace_module = sys.modules["fleet"].fleet_workspace
        root = Path("/unused/workspace")
        with mock.patch.object(workspace_module.opl_ledger, "sync_workspace_ledger") as sync:
            fleet.sync_ledger(profile, root=root)
        sync.assert_called_once_with(root / "project", "maintainer")

    def test_workspace_sync_preserves_ledger_failure(self) -> None:
        profile = self.profile_catalog()["profiles"]["test-profile"]
        workspace_module = sys.modules["fleet"].fleet_workspace
        with mock.patch.object(
            workspace_module.opl_ledger, "sync_workspace_ledger",
            side_effect=workspace_module.opl_ledger.LedgerError("workspace ledger pull failed"),
        ):
            with self.assertRaisesRegex(fleet.FleetError, "workspace ledger pull failed"):
                fleet.sync_ledger(profile, root=Path("/unused/workspace"))

    def test_workspace_sync_is_all_or_nothing_on_preflight_blocker(self) -> None:
        profile = self.profile_catalog()["profiles"]["test-profile"]
        before = {
            "schema": "opl_fleet_workspace_readback.v1",
            "profile_id": "test-profile",
            "state": "ATTENTION",
            "repositories": [
                {"repository": "example/project", "required": True, "state": "DIRTY"}
            ],
        }
        with (
            patch_fleet("workspace_profile", return_value=profile),
            patch_fleet("profile_workspace_root", return_value=Path("/tmp/workspace")),
            patch_fleet("workspace_readback", return_value=before),
            mock.patch.object(
                sys.modules["fleet"].fleet_workspace,
                "_clone_missing",
            ) as clone,
        ):
            result = fleet.sync_workspace("test-profile")
        self.assertFalse(result["applied"])
        clone.assert_not_called()

    def test_claim_check_requires_fresh_github_currentness(self) -> None:
        current = {
            "schema": "opl_fleet_workspace_readback.v1",
            "profile_id": "test-profile",
            "state": "CURRENT",
        }
        with patch_fleet("workspace_readback", return_value=current) as readback:
            result = fleet.workspace_command("test-profile", "claim-check")
        self.assertTrue(result["claim_ready"])
        readback.assert_called_once_with(
            "test-profile",
            fetch=True,
            fresh_github=True,
            fresh_ledger=True,
        )

    def test_workspace_readback_rejects_missing_runtime_command(self) -> None:
        profile = self.profile_catalog()["profiles"]["test-profile"]
        repository = {
            "repository": "example/project",
            "directory": "project",
            "branch": "main",
            "required": True,
            "local_commit": "a" * 40,
            "remote_commit": "a" * 40,
            "github_commit": "a" * 40,
            "worktree_count": 1,
            "state": "CURRENT",
        }
        workspace_module = sys.modules["fleet"].fleet_workspace
        with (
            patch_fleet("workspace_profile", return_value=profile),
            patch_fleet("profile_workspace_root", return_value=Path("/tmp/workspace")),
            mock.patch.object(
                workspace_module,
                "_repository_entry",
                return_value=repository,
            ),
            patch_fleet(
                "profile_environment_contract",
                return_value={"runtime_requirements": {"commands": ["bd", "git"]}},
            ),
            patch_fleet("profile_environment_fingerprint", return_value="b" * 64),
            patch_fleet(
                "ledger_readback",
                return_value={"state": "CURRENT", "fresh_pull": True},
            ),
            mock.patch.object(workspace_module.shutil, "which", side_effect=[None, "/usr/bin/git"]),
        ):
            result = fleet.workspace_readback(
                "test-profile",
                fetch=True,
                fresh_github=True,
            )
        self.assertEqual(result["state"], "ATTENTION")
        self.assertEqual(result["missing_commands"], ["bd"])
        self.assertEqual(result["attention_count"], 1)

    def test_workspace_profiles_and_environment_allow_extra_fields(self) -> None:
        payload = self.profile_catalog()
        payload["future_catalog_note"] = "ignored"
        profile = payload["profiles"]["test-profile"]
        profile["future_profile_note"] = "ignored"
        profile["repositories"][0]["future_repo_tag"] = "ignored"
        profile["ledger"]["future_ledger_tag"] = "ignored"
        profile["automation_placements"].append(
            {
                "id": "patrol",
                "singleton_key": "patrol:main",
                "role": "github_patrol",
                "migration_order": 1,
                "desired_state": "active",
                "future_placement_tag": "ignored",
            }
        )
        validated = fleet.validate_workspace_profiles(payload)
        self.assertEqual(validated["future_catalog_note"], "ignored")

        bad_payload = self.profile_catalog()
        bad_payload["profiles"]["test-profile"]["repositories"][0]["required"] = "yes"
        with self.assertRaises(fleet.FleetError):
            fleet.validate_workspace_profiles(bad_payload)

        previous = fleet.CONTROL_ROOT
        try:
            with tempfile.TemporaryDirectory() as temp_dir:
                control_root = Path(temp_dir)
                (control_root / "environment.json").write_text(
                    json.dumps(
                        {
                            "runtime_requirements": {
                                "commands": ["bd", "git"],
                                "future_runtime_hint": "ignored",
                            }
                        }
                    ),
                    encoding="utf-8",
                )
                set_fleet("CONTROL_ROOT", control_root)
                env = sys.modules["fleet"].fleet_workspace.profile_environment_contract(profile)
                self.assertEqual(env["runtime_requirements"]["commands"], ["bd", "git"])
        finally:
            set_fleet("CONTROL_ROOT", previous)

    def test_doctor_rejects_receipt_from_old_instance_revision(self) -> None:
        node_id = "fictional-node"
        live = dispatchable_inventory(node_id)
        live["observed_at"] = "2026-08-04T00:00:00+00:00"
        catalog = {
            "schema": "codex_fleet_assets.v1",
            "nodes": [
                {
                    "node_id": node_id,
                    "policy": {
                        "approved": True,
                        "display_name": "Fictional",
                        "availability_policy": "always_on",
                        "labels": ["development"],
                        "notes": [],
                        "scheduling": {
                            "requires_ac": False,
                            "min_free_gb": 1,
                            "preferred_for": [],
                        },
                    },
                    "receipt": receipt(node_id),
                    "inventory": live,
                }
            ],
        }
        with tempfile.TemporaryDirectory() as temp_dir:
            with (
                patch_fleet("control_commit", return_value="f" * 40),
                patch_fleet("collect_inventory", return_value=live),
                patch_fleet("node_registry", return_value={"nodes": {}}),
                patch_fleet("tailscale_online", return_value=True),
                patch_fleet(
                    "work_volume_status",
                    return_value={"required": False, "configured": False, "ready": True},
                ),
                patch_fleet("manifest", return_value={"inventory": {"max_age_hours": 36}}),
            ):
                result = fleet.doctor_result(
                    node_id,
                    catalog=catalog,
                    routes={node_id: {"local": True, "tailscale_host": node_id}},
                    state_root=Path(temp_dir),
                    now=fleet.dt.datetime(2026, 8, 4, tzinfo=fleet.dt.timezone.utc),
                )
        self.assertFalse(result["control_current"])
        self.assertFalse(result["admission_ready"])
        self.assertFalse(result["ready_for_dispatch"])

    def test_select_nodes_scores_prefer_idle_headroom_and_priority(self) -> None:
        ctrl_inv = dispatchable_inventory("fictional-controller")
        ctrl_inv["scheduling"]["interactive_busy"] = True
        ctrl_inv["scheduling"]["idle_seconds"] = 10
        ctrl_policy = {
            **fictional_node_policy(["controller", "linux-host"]),
            "scheduling": {
                "requires_ac": False,
                "min_free_gb": 50,
                "occupancy_required": True,
                "idle_threshold_seconds": 900,
                "preferred_for": ["mac-gui"],
                "work_volume_required": False,
                "priority": 300,
            },
        }
        worker_low_inv = dispatchable_inventory("fictional-worker-low")
        worker_low_inv["scheduling"]["idle_seconds"] = 1800
        worker_low_policy = {
            **fictional_node_policy(["windows", "wsl", "docker"]),
            "scheduling": {
                "requires_ac": False,
                "min_free_gb": 50,
                "occupancy_required": True,
                "idle_threshold_seconds": 900,
                "preferred_for": ["gpu-compute"],
                "work_volume_required": False,
                "priority": 400,
            },
        }
        worker_best_inv = dispatchable_inventory("fictional-worker-best")
        worker_best_inv["scheduling"]["idle_seconds"] = 1800
        worker_best_inv["capabilities"]["workload"] = {"load_1_per_core": 0.1, "busy": False, "thermal_state": "nominal"}
        worker_best_policy = {
            **fictional_node_policy(["windows", "wsl", "docker"]),
            "scheduling": {
                "requires_ac": False,
                "min_free_gb": 50,
                "occupancy_required": True,
                "idle_threshold_seconds": 900,
                "preferred_for": ["linux-offload", "android-emulator"],
                "work_volume_required": False,
                "priority": 750,
            },
        }
        catalog = {
            "nodes": [
                {"node_id": "fictional-controller", "policy": ctrl_policy, "receipt": receipt("fictional-controller"), "inventory": ctrl_inv},
                {"node_id": "fictional-worker-low", "policy": worker_low_policy, "receipt": receipt("fictional-worker-low"), "inventory": worker_low_inv},
                {"node_id": "fictional-worker-best", "policy": worker_best_policy, "receipt": receipt("fictional-worker-best"), "inventory": worker_best_inv},
            ]
        }
        ranked = fleet.select_nodes(
            catalog,
            required=set(),
            min_memory_gb=16,
            max_age_hours=36,
            prefer={"linux-offload"},
        )
        self.assertEqual(
            [item["node_id"] for item in ranked],
            ["fictional-worker-best", "fictional-worker-low", "fictional-controller"],
        )
        self.assertGreater(ranked[0]["score_breakdown"]["preferred_match"], 0)
        self.assertGreater(ranked[0]["score"], ranked[1]["score"])
        self.assertGreater(ranked[1]["score"], ranked[2]["score"])

    def test_select_nodes_supports_on_demand_stale_and_wakeable_policies(self) -> None:
        stale_inv = dispatchable_inventory("fictional-ondemand")
        stale_inv["observed_at"] = "2026-01-01T00:00:00+00:00"
        stale_inv["capabilities"]["android_emulator"] = {"present": True}
        old_receipt = {**receipt("fictional-ondemand"), "state": "UPDATE_REQUIRED"}
        policy = {
            **fictional_node_policy(["windows", "wsl"]),
            "availability_policy": "on_demand",
            "scheduling": {
                "requires_ac": False,
                "min_free_gb": 50,
                "occupancy_required": True,
                "idle_threshold_seconds": 900,
                "preferred_for": ["android-emulator"],
                "work_volume_required": False,
                "priority": 750,
            },
        }
        catalog = {
            "nodes": [
                {"node_id": "fictional-ondemand", "policy": policy, "receipt": old_receipt, "inventory": stale_inv}
            ]
        }
        routes = {
            "fictional-ondemand": {
                "ssh": "fictional-ssh",
                "lan_host": "192.0.2.10",
                "lan_ssh": "fictional-lan-ssh",
                "power_control": {
                    "kind": "wol",
                    "mac": "00:11:22:33:44:55",
                    "broadcast": "192.0.2.255",
                    "port": 9,
                },
            }
        }
        self.assertEqual(
            fleet.select_nodes(catalog, required={"android-emulator"}, min_memory_gb=16, max_age_hours=36),
            [],
        )
        wakeable = fleet.select_nodes(
            catalog,
            required={"android-emulator"},
            min_memory_gb=16,
            max_age_hours=36,
            prefer={"android-emulator"},
            include_wakeable=True,
            routes=routes,
        )
        self.assertEqual(len(wakeable), 1)
        self.assertEqual(wakeable[0]["selection_status"], "wakeable")
        on_demand = fleet.select_nodes(
            catalog,
            required={"android-emulator"},
            min_memory_gb=16,
            max_age_hours=36,
            include_on_demand_stale=True,
            routes=routes,
        )
        self.assertEqual(len(on_demand), 1)
        self.assertEqual(on_demand[0]["selection_status"], "on_demand_stale")

    def test_node_registry_accepts_optional_priority_and_rejects_invalid_priority(self) -> None:
        reg = fictional_registry()
        reg["nodes"]["fictional-gpu-a"]["scheduling"]["priority"] = 750
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            (root / "nodes.json").write_text(json.dumps(reg), encoding="utf-8")
            validated = fleet.node_registry(control_root=root)
            self.assertEqual(validated["nodes"]["fictional-gpu-a"]["scheduling"]["priority"], 750)
            reg["nodes"]["fictional-gpu-a"]["scheduling"]["priority"] = True
            (root / "nodes.json").write_text(json.dumps(reg), encoding="utf-8")
            with self.assertRaisesRegex(fleet.FleetError, "scheduling policy"):
                fleet.node_registry(control_root=root)
            reg["nodes"]["fictional-gpu-a"]["scheduling"]["priority"] = 1001
            (root / "nodes.json").write_text(json.dumps(reg), encoding="utf-8")
            with self.assertRaisesRegex(fleet.FleetError, "scheduling policy"):
                fleet.node_registry(control_root=root)

    def test_routes_validate_power_control_and_lan_fields(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            rp = Path(td) / "routes.json"
            payload = {
                "schema": "codex_fleet_routes.v1",
                "routes": {
                    "fictional-ws": {
                        "ssh": "fictional-ws",
                        "lan_host": "192.0.2.5",
                        "lan_ssh": "fictional-ws-lan",
                        "power_control": {
                            "kind": "wol",
                            "mac": "00:11:22:33:44:55",
                            "broadcast": "192.0.2.255",
                            "port": 9,
                            "relay_ssh_host": "fictional-home",
                        },
                    }
                },
            }
            rp.write_text(json.dumps(payload), encoding="utf-8")
            rp.chmod(0o600)
            previous = fleet.ROUTES_PATH
            try:
                set_fleet("ROUTES_PATH", rp)
                loaded = fleet.read_routes()
                self.assertEqual(loaded["routes"]["fictional-ws"]["lan_ssh"], "fictional-ws-lan")
                payload["routes"]["fictional-ws"]["power_control"]["mac"] = "not-a-mac"
                rp.write_text(json.dumps(payload), encoding="utf-8")
                with self.assertRaisesRegex(fleet.FleetError, "invalid"):
                    fleet.read_routes()
                payload["routes"]["fictional-ws"]["power_control"]["mac"] = "00:11:22:33:44:55"
                payload["routes"]["fictional-ws"]["power_control"]["broadcast"] = "bad-ip"
                rp.write_text(json.dumps(payload), encoding="utf-8")
                with self.assertRaisesRegex(fleet.FleetError, "invalid"):
                    fleet.read_routes()
            finally:
                set_fleet("ROUTES_PATH", previous)

    def test_execution_requirements_normalizes_prefer_list(self) -> None:
        validated = fleet.validate_execution_requirements(
            {
                "schema": "opl_execution_requirements.v1",
                "requires": ["wsl"],
                "prefer": ["linux-offload", "android-emulator"],
            }
        )
        self.assertEqual(validated["prefer"], ["android-emulator", "linux-offload"])

    def test_fleet_run_pool_executes_remote_fallbacks_local_wakes_and_dry_runs(self) -> None:
        now = fleet.dt.datetime(2026, 8, 1, tzinfo=fleet.dt.timezone.utc)
        inv = dispatchable_inventory("fictional-gpu-a")
        inv["observed_at"] = now.isoformat()
        policy = {
            **fictional_node_policy(["windows", "wsl", "docker"]),
            "availability_policy": "on_demand",
            "scheduling": {
                "requires_ac": False,
                "min_free_gb": 50,
                "occupancy_required": True,
                "idle_threshold_seconds": 900,
                "preferred_for": ["linux-offload"],
                "work_volume_required": False,
                "priority": 750,
            },
        }
        catalog = {
            "nodes": [
                {"node_id": "fictional-gpu-a", "policy": policy, "receipt": receipt("fictional-gpu-a"), "inventory": inv}
            ]
        }
        routes = {
            "routes": {
                "fictional-gpu-a": {
                    "ssh": "fictional-gpu-a-ssh",
                    "power_control": {
                        "kind": "wol",
                        "mac": "00:11:22:33:44:55",
                        "broadcast": "192.0.2.255",
                        "port": 9,
                    },
                }
            }
        }
        doctor_ok = {
            "approved": True,
            "availability_policy": "on_demand",
            "receipt_state": "UPDATE_REQUIRED",
            "inventory_fresh": False,
            "codex_ready": True,
            "ssh": {"reachable": True},
            "tailscale": {"online": False},
            "scheduling": {
                "power_ok": True,
                "storage_ok": True,
                "thermal_ok": True,
                "interactive_busy": False,
                "busy": False,
            },
            "work_volume": {"ready": True},
            "features": ["docker", "windows", "wsl"],
            "memory_bytes": 64 * 1024**3,
            "gpus": [],
            "inventory_age_seconds": 0,
            "checked_at": now.isoformat(),
            "admission_ready": False,
            "ready_for_dispatch": False,
            "live_run_ready": True,
        }
        exec_ok = {
            "known": True,
            "result": {
                "schema": "codex_fleet_ssh_execution_result.v1",
                "started_at": now.isoformat(),
                "finished_at": now.isoformat(),
                "exit_code": 0,
                "timed_out": False,
                "stdout": "remote-ok\n",
                "stderr": "",
                "stdout_truncated": False,
                "stderr_truncated": False,
            },
        }
        with tempfile.TemporaryDirectory() as td:
            previous_state = fleet.STATE_ROOT
            try:
                set_fleet("STATE_ROOT", Path(td))
                with (
                    patch_fleet("controller_guard"),
                    patch_fleet("remote_asset_catalog", return_value=catalog),
                    patch_fleet("read_routes", return_value=routes),
                    patch_fleet("manifest", return_value={"inventory": {"max_age_hours": 36}}),
                    patch_fleet("control_commit", return_value=TEST_CONTROL_COMMIT),
                    patch_fleet("utc_now", return_value=now),
                    patch_fleet("doctor_result", return_value=doctor_ok),
                ):
                    with (
                        patch_fleet("probe_route_reachability", return_value={"reachable": True, "channel": "default", "ssh_alias": "fictional-gpu-a-ssh"}),
                        patch_fleet("execute_ssh_session", return_value=exec_ok),
                    ):
                        planned = fleet.fleet_run_pool(
                            argv=["echo", "hi"],
                            requires="wsl",
                            prefer="linux-offload",
                            dry_run=True,
                            state_root=Path(td),
                        )
                        self.assertEqual(planned["status"], "planned")
                        self.assertEqual(planned["executed_on"], "fictional-gpu-a")

                        res = fleet.fleet_run_pool(
                            argv=["echo", "hi"],
                            requires="wsl",
                            prefer="linux-offload",
                            state_root=Path(td),
                        )
                        self.assertEqual(res["status"], "completed")
                        self.assertEqual(res["executed_on"], "fictional-gpu-a")
                        self.assertFalse(res["fallback"])
                        self.assertTrue(res["lease_released"])
                        self.assertEqual(fleet.active_lease_map(state_root=Path(td)), {})

                        secret_run = fleet.fleet_run_pool(
                            argv=[
                                "/Users/alice/.venv/bin/python",
                                "-m",
                                "pytest",
                                "--token",
                                "ghp_supersecret1234567890",
                                "--flag=sk-secret9876543210",
                            ],
                            requires="wsl",
                            cwd="/Users/alice/workspace/opl-studio",
                            state_root=Path(td),
                        )
                        self.assertEqual(secret_run["status"], "completed")

                    with patch_fleet("probe_route_reachability", return_value={"reachable": False, "channel": "offline", "ssh_alias": "fictional-gpu-a-ssh"}):
                        fb = fleet.fleet_run_pool(
                            argv=[sys.executable, "-c", "print('local-ok')"],
                            requires="wsl",
                            prefer="linux-offload",
                            fallback_local=True,
                            state_root=Path(td),
                        )
                        self.assertEqual(fb["status"], "completed")
                        self.assertEqual(fb["executed_on"], "local")
                        self.assertTrue(fb["fallback"])
                        self.assertIn("local-ok", fb["execution"]["stdout"])

                    with (
                        patch_fleet("probe_route_reachability", return_value={"reachable": False, "channel": "offline", "ssh_alias": "fictional-gpu-a-ssh"}),
                        patch_fleet("power_wake", return_value={"woken": True}) as wake_mock,
                        patch_fleet("execute_ssh_session", return_value=exec_ok),
                    ):
                        woken = fleet.fleet_run_pool(
                            argv=["echo", "hi"],
                            requires="wsl",
                            prefer="linux-offload",
                            allow_wake=True,
                            state_root=Path(td),
                        )
                        wake_mock.assert_called_once()
                        self.assertEqual(woken["executed_on"], "fictional-gpu-a")

                    unavail = fleet.fleet_run_pool(
                        argv=["echo", "nope"],
                        requires="nonexistent-feature",
                        state_root=Path(td),
                    )
                    self.assertEqual(unavail["status"], "unavailable")

                from fleet import fleet_cli
                cli_out = io.StringIO()
                with (
                    patch_fleet("controller_guard"),
                    patch_fleet("configure_instance", return_value=fleet.CONTROL_ROOT.parent),
                    contextlib.redirect_stdout(cli_out),
                ):
                    args = fleet.parse_args(["runs", "--limit", "5"])
                    code = fleet_cli.fleet_runs_command(args)
                self.assertEqual(code, 0)
                history_payload = json.loads(cli_out.getvalue())
                self.assertEqual(history_payload["schema"], "opl_fleet_run_history.v2")
                # dry_run did NOT record, so 5 actual non-dry runs recorded (res, secret_run, fb, woken, unavail)
                self.assertEqual(history_payload["count"], 5)
                newest = history_payload["runs"][0]
                self.assertEqual(newest["status"], "unavailable")
                secret_rec = history_payload["runs"][3]
                self.assertEqual(secret_rec["cwd_label"], "opl-studio")
                self.assertIn("python -m pytest --token *** --flag=***", secret_rec["command_summary"])
                self.assertNotIn("/Users/alice", json.dumps(history_payload))
                self.assertNotIn("ghp_supersecret", json.dumps(history_payload))
                self.assertNotIn("sk-secret", json.dumps(history_payload))
                self.assertNotIn("remote-ok", json.dumps(history_payload))
            finally:
                set_fleet("STATE_ROOT", previous_state)

    def test_node_registry_and_routes_validate_network_tier_and_site(self) -> None:
        reg = fictional_registry()
        reg["nodes"]["fictional-gpu-a"]["scheduling"]["network_tier"] = "lan"
        reg["nodes"]["fictional-gpu-a"]["scheduling"]["site"] = "home"
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            (root / "nodes.json").write_text(json.dumps(reg), encoding="utf-8")
            validated = fleet.node_registry(control_root=root)
            self.assertEqual(validated["nodes"]["fictional-gpu-a"]["scheduling"]["network_tier"], "lan")
            self.assertEqual(validated["nodes"]["fictional-gpu-a"]["scheduling"]["site"], "home")

            reg["nodes"]["fictional-gpu-a"]["scheduling"]["network_tier"] = "cellular"
            (root / "nodes.json").write_text(json.dumps(reg), encoding="utf-8")
            with self.assertRaisesRegex(fleet.FleetError, "scheduling policy"):
                fleet.node_registry(control_root=root)

            reg["nodes"]["fictional-gpu-a"]["scheduling"]["network_tier"] = "remote_unreliable"
            reg["nodes"]["fictional-gpu-a"]["scheduling"]["site"] = "Lab Site!"
            (root / "nodes.json").write_text(json.dumps(reg), encoding="utf-8")
            with self.assertRaisesRegex(fleet.FleetError, "scheduling policy"):
                fleet.node_registry(control_root=root)

            rp = root / "routes.json"
            payload = {
                "schema": "codex_fleet_routes.v1",
                "routes": {"fictional-gpu-a": {"ssh": "gpu-a", "network_tier": "remote_unreliable"}},
            }
            rp.write_text(json.dumps(payload), encoding="utf-8")
            rp.chmod(0o600)
            prev = fleet.ROUTES_PATH
            try:
                set_fleet("ROUTES_PATH", rp)
                self.assertEqual(fleet.read_routes()["routes"]["fictional-gpu-a"]["network_tier"], "remote_unreliable")
                payload["routes"]["fictional-gpu-a"]["network_tier"] = "satellite"
                rp.write_text(json.dumps(payload), encoding="utf-8")
                with self.assertRaisesRegex(fleet.FleetError, "invalid"):
                    fleet.read_routes()
            finally:
                set_fleet("ROUTES_PATH", prev)

    def test_select_nodes_scores_network_locality_and_exposes_site(self) -> None:
        def _mk(nid: str, *, site: str, net_tier: str):
            inv = dispatchable_inventory(nid)
            inv["scheduling"]["idle_seconds"] = 1800
            pol = {
                **fictional_node_policy(["macos"]),
                "scheduling": {
                    "requires_ac": False,
                    "min_free_gb": 50,
                    "occupancy_required": True,
                    "idle_threshold_seconds": 900,
                    "preferred_for": [],
                    "work_volume_required": False,
                    "priority": 500,
                    "site": site,
                    "network_tier": net_tier,
                },
            }
            return {"node_id": nid, "policy": pol, "receipt": receipt(nid), "inventory": inv}

        catalog = {
            "nodes": [
                _mk("node-lab", site="lab", net_tier="remote_unreliable"),
                _mk("node-wan", site="portable", net_tier="wan"),
                _mk("node-home", site="home", net_tier="lan"),
            ]
        }
        ranked = fleet.select_nodes(catalog, required=set(), min_memory_gb=16, max_age_hours=36)
        self.assertEqual([item["node_id"] for item in ranked], ["node-home", "node-wan", "node-lab"])
        self.assertEqual([item["score_breakdown"]["network_locality"] for item in ranked], [120, 40, 0])
        self.assertEqual(ranked[0]["site"], "home")
        self.assertEqual(ranked[2]["network_tier"], "remote_unreliable")

        # Private route network_tier overrides policy network_tier cleanly
        re_ranked = fleet.select_nodes(
            catalog,
            required=set(),
            min_memory_gb=16,
            max_age_hours=36,
            routes={"node-lab": {"network_tier": "lan"}, "node-home": {"network_tier": "wan"}},
        )
        self.assertEqual(re_ranked[0]["node_id"], "node-lab")
        self.assertEqual(re_ranked[0]["network_tier"], "lan")


class OplFleetFacadeTests(unittest.TestCase):
    """Characterization of the facade: re-export surface, CLI contract, entry."""

    def test_facade_reexports_key_external_surface(self) -> None:
        parts = sys.modules["fleet"]
        for name in (
            "FleetError",
            "main",
            "parse_args",
            "run",
            "manifest",
            "acquire_lease_record",
            "doctor_result",
            "fleet_dispatch_execute",
            "execute_ssh_session",
            "workspace_command",
            "STATE_ROOT",
            "REMOTE_EXECUTOR",
        ):
            self.assertTrue(hasattr(fleet, name), f"facade missing {name}")
        self.assertIs(fleet.run, parts.fleet_common.run)
        self.assertIs(fleet.manifest, parts.fleet_reconcile.manifest)
        self.assertIs(fleet.acquire_lease_record, parts.fleet_lease.acquire_lease_record)
        self.assertIs(fleet.doctor_result, parts.fleet_runner.doctor_result)
        self.assertIs(fleet.fleet_dispatch_execute, parts.fleet_dispatch.fleet_dispatch_execute)
        self.assertIs(fleet.parse_args, parts.fleet_cli.parse_args)
        self.assertIs(fleet.STATE_ROOT, parts.fleet_common.STATE_ROOT)

    def test_patch_fleet_hits_every_current_binding_and_restores(self) -> None:
        parts = sys.modules["fleet"]
        bound_modules = {
            "facade": fleet,
            "owner": parts.fleet_reconcile,
            "consumers": parts.fleet_cli,
            "dispatch": parts.fleet_dispatch,
            "runner": parts.fleet_runner,
        }
        originals = {
            label: getattr(module, "manifest")
            for label, module in bound_modules.items()
        }
        with patch_fleet("manifest", return_value={"schema": "test"}) as patched:
            for label, module in bound_modules.items():
                self.assertIs(getattr(module, "manifest"), patched, label)
            parts.fleet_reconcile.manifest()
            self.assertEqual(patched.call_count, 1)
        for label, module in bound_modules.items():
            self.assertIs(getattr(module, "manifest"), originals[label], label)

    def test_facade_cli_help_keeps_original_description(self) -> None:
        completed = subprocess.run(
            [sys.executable, str(SCRIPT), "--help"],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(completed.returncode, 0)
        self.assertIn(
            "OPL Fleet engine backed by one private OPL Instance.",
            completed.stdout,
        )

    def test_cli_help_bootstraps_venv_under_bare_base_python(self) -> None:
        base_python = Path(sys.base_prefix) / "bin" / "python3"
        if not base_python.is_file():
            self.skipTest("base python3 interpreter unavailable")
        env = {k: v for k, v in os.environ.items() if k != "PYTHONPATH"}
        completed = subprocess.run(
            [str(base_python), str(SCRIPT), "--help"],
            capture_output=True,
            text=True,
            env=env,
            check=False,
        )
        self.assertEqual(completed.returncode, 0, completed.stderr)
        self.assertIn(
            "OPL Fleet engine backed by one private OPL Instance.",
            completed.stdout,
        )

    def test_opl_fleet_entrypoint_is_executable(self) -> None:
        mode = SCRIPT.stat().st_mode
        self.assertTrue(mode & stat.S_IXUSR, f"expected user execute bit on {SCRIPT}, got {oct(mode)}")
        self.assertTrue(os.access(SCRIPT, os.X_OK), f"{SCRIPT} must remain executable")

    def test_facade_main_help_exits_zero_without_side_effects(self) -> None:
        with contextlib.redirect_stdout(io.StringIO()):
            with self.assertRaises(SystemExit) as raised:
                fleet.main(["--help"])
        self.assertEqual(raised.exception.code, 0)

    def test_format_failure_message_prefixes_utc_timestamp(self) -> None:
        rendered = fleet.format_failure_message(
            RuntimeError("boom"),
            now=dt.datetime(2026, 12, 3, 2, 35, 12, 500000, tzinfo=dt.timezone.utc),
        )
        self.assertEqual(rendered, "[2026-12-03T02:35:12+00:00] opl-fleet failed: boom")

    def test_cli_failure_writes_timestamped_stderr(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            missing_instance = Path(tmpdir) / "missing-instance"
            completed = subprocess.run(
                [sys.executable, str(SCRIPT), "--instance", str(missing_instance), "status"],
                capture_output=True,
                text=True,
                env={**os.environ, "HOME": tmpdir},
                check=False,
            )
        self.assertEqual(completed.returncode, 1)
        self.assertRegex(
            completed.stderr.strip(),
            r"^\[\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+00:00\] opl-fleet failed: OPL Instance has no Fleet configuration:",
        )

    def test_node_registry_allows_long_notes_extra_fields_and_normalizes_lists(self) -> None:
        reg = fictional_registry()
        reg["extra_top"] = {"v": 1}
        node = reg["nodes"]["fictional-gpu-a"]
        node["extra_node_field"] = True
        node["display_name"] = "A" * 120
        node["notes"] = [{"category": "ops", "summary": "长中文备注" * 100, "extra": 1}]
        node["scheduling"]["extra_sched"] = "ok"
        reg["runner_roles"]["fictional-role"] = ["fictional-gpu-b", "fictional-gpu-a", "fictional-gpu-a"]
        reg["runner_role_workloads"]["fictional-role"] = ["background", "background"]
        reg["runner_bindings"]["fictional-role"] = {
            "launch_mode": "ssh-session",
            "min_memory_gb": 16,
            "node_id": "fictional-gpu-a",
            "repository": "example/fleet-fixture",
            "required_features": ["wsl", "gpu", "gpu"],
            "runner_name": "runner-1",
            "extra_binding": "ignored",
        }
        reg["desired_unregistered"] = []
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            (root / "nodes.json").write_text(json.dumps(reg), encoding="utf-8")
            validated = fleet.node_registry(control_root=root)
        self.assertEqual(validated["runner_roles"]["fictional-role"], ["fictional-gpu-a", "fictional-gpu-b"])
        self.assertEqual(validated["runner_role_workloads"]["fictional-role"], ["background"])
        self.assertEqual(validated["runner_bindings"]["fictional-role"]["required_features"], ["gpu", "wsl"])

    def test_update_checkout_best_effort_skips_dirty_without_clobbering(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            _, _, checkout = repository_fixture(Path(td))
            expected = git(checkout, "rev-parse", "HEAD")
            (checkout / "tracked.txt").write_text("uncommitted\n", encoding="utf-8")
            revision, note = fleet.update_checkout_best_effort(checkout, label="OPL Flow")
            self.assertEqual(revision, expected)
            self.assertIsNotNone(note)
            self.assertIn("OPL Flow self-update skipped", note)
            self.assertEqual((checkout / "tracked.txt").read_text(encoding="utf-8"), "uncommitted\n")

    def test_reconcile_gracefully_degrades_when_gh_auth_update_flow_and_report_fail(self) -> None:
        def fake_run(cmd: list[str], **kwargs: object) -> object:
            raise fleet.FleetError(f"failed: {' '.join(cmd)}")

        with (
            patch_fleet("run", side_effect=fake_run),
            patch_fleet("checkout_commit", return_value="a" * 40),
            patch_fleet("update_flow", side_effect=fleet.FleetError("OPL Flow checkout is dirty")),
            patch_fleet("update_control", side_effect=fleet.FleetError("OPL Instance checkout is dirty")),
            patch_fleet(
                "manifest",
                return_value={"repository": "example/fleet", "runner": {}, "receipt_workflow": "receipt.yml"},
            ),
            patch_fleet("reconcile_workflow", return_value={"state": "CURRENT"}),
            patch_fleet("reconcile_pets"),
            patch_fleet("install_runner", return_value="b" * 40),
            patch_fleet("fetch_skill_reference", side_effect=fleet.FleetError("missing ref")),
            patch_fleet("reconcile_flow_experience_baseline", return_value={"status": "current"}),
            patch_fleet("runner_call", return_value={"ok": True, "result": {"ok": True, "drift": []}}),
            patch_fleet("build_receipt", side_effect=lambda *args, **kwargs: receipt()),
            patch_fleet("reconcile_workspace_repositories", return_value={"state": "CURRENT", "repositories": []}),
            patch_fleet("collect_inventory", return_value={}),
            patch_fleet("node_registry", return_value={}),
            patch_fleet("report_receipt", side_effect=fleet.FleetError("gh failed")) as report_mock,
            patch_fleet("atomic_json") as atomic_json,
        ):
            result = fleet.reconcile(report=True, install_required=False)
        self.assertEqual(result["state"], "CURRENT")
        report_mock.assert_not_called()
        notes = next(
            call.args[1]["notes"]
            for call in atomic_json.call_args_list
            if call.args[0] == fleet.STATE_ROOT / "reconcile-notes.json"
        )
        self.assertTrue(any("gh auth unavailable" in n for n in notes))
        self.assertTrue(any("flow self-update skipped" in n for n in notes))
        self.assertTrue(any("instance self-update skipped" in n for n in notes))
        self.assertTrue(any("skill reference skipped" in n for n in notes))

    def test_install_missing_skills_records_owner_action_on_custom_or_failing_route(self) -> None:
        reference = {
            "discovery_roots": [".codex/skills"],
            "packages": {
                "officecli": {
                    "required": True,
                    "ownership": "external",
                    "install": {"kind": "brew", "command": "brew install officecli"},
                    "skills": ["officecli"],
                },
                "failing-pack": {
                    "required": True,
                    "ownership": "external",
                    "install": {"kind": "opl-package"},
                    "skills": ["failing-pack"],
                },
            },
        }
        with (
            patch_fleet("skill_present", return_value=False),
            patch_fleet("codex_plugin_skill_roots", return_value=()),
            patch_fleet("run", side_effect=fleet.FleetError("network down")),
        ):
            actions = fleet.install_missing_owner_skills(reference)
        self.assertEqual(actions, ["failing-pack", "officecli"])

    def test_instance_pointer_allows_non_0600_mode_and_extra_fields(self) -> None:
        previous = fleet.CONTROL_ROOT
        with tempfile.TemporaryDirectory() as temp_dir:
            root = Path(temp_dir)
            instance = root / "instance"
            (instance / "fleet").mkdir(parents=True)
            for name in ("fleet.json", "nodes.json"):
                (instance / "fleet" / name).write_text("{}\n", encoding="utf-8")
            pointer = root / "instance.json"
            pointer.write_text(
                json.dumps({
                    "schema": "opl_flow_instance_pointer.v1",
                    "path": str(instance),
                    "note": "extra",
                }),
                encoding="utf-8",
            )
            pointer.chmod(0o644)
            try:
                with (
                    mock.patch.dict(fleet.os.environ, {}, clear=True),
                    patch_fleet("INSTANCE_POINTER_PATH", pointer),
                    patch_fleet("CONFIG_PATH", root / "node.json"),
                ):
                    self.assertEqual(fleet.configure_instance(None), instance.resolve())
            finally:
                set_fleet("CONTROL_ROOT", previous)

    def test_doctor_and_freshness_tolerate_bounded_future_clock_skew(self) -> None:
        now = fleet.dt.datetime(2026, 12, 4, 0, 0, 0, tzinfo=fleet.dt.timezone.utc)
        bounded_future_inv = dispatchable_inventory("fictional-skew")
        bounded_future_inv["observed_at"] = (now + fleet.dt.timedelta(seconds=155)).isoformat()
        excessive_future_inv = dispatchable_inventory("fictional-skew")
        excessive_future_inv["observed_at"] = (now + fleet.dt.timedelta(seconds=600)).isoformat()

        with patch_fleet("utc_now", return_value=now):
            self.assertTrue(fleet.inventory_is_fresh(bounded_future_inv, 36))
            self.assertFalse(fleet.inventory_is_fresh(excessive_future_inv, 36))

        catalog = {
            "schema": "codex_fleet_assets.v1",
            "nodes": [
                {
                    "node_id": "fictional-skew",
                    "policy": {**fictional_node_policy(["windows", "wsl"]), "availability_policy": "on_demand"},
                    "receipt": receipt("fictional-skew"),
                    "inventory": bounded_future_inv,
                }
            ],
        }
        routes = {"routes": {"fictional-skew": {"local": True}}}
        with tempfile.TemporaryDirectory() as temp_dir:
            with (
                patch_fleet("collect_inventory", return_value=bounded_future_inv),
                patch_fleet("utc_now", return_value=now),
                patch_fleet("manifest", return_value={"inventory": {"max_age_hours": 36}}),
                patch_fleet("node_registry", return_value={"nodes": {}}),
                patch_fleet("tailscale_online", return_value=True),
                patch_fleet("work_volume_status", return_value={"required": False, "configured": False, "ready": True}),
            ):
                result = fleet.doctor_result(
                    "fictional-skew",
                    catalog=catalog,
                    routes=routes,
                    state_root=Path(temp_dir),
                )
        self.assertEqual(result["inventory_age_seconds"], -155)
        self.assertEqual(result["clock_skew_seconds"], 155)
        self.assertTrue(result["inventory_fresh"])
        admission = fleet.build_admission_receipt(result, required={"wsl"}, min_memory_gb=0)
        self.assertEqual(admission["inventory_age_seconds"], 0)

    def test_fleet_run_pool_allow_interactive_and_rejects_busy(self) -> None:
        now = fleet.dt.datetime(2026, 8, 1, tzinfo=fleet.dt.timezone.utc)
        inv = dispatchable_inventory("fictional-gpu-b")
        inv["observed_at"] = now.isoformat()
        policy = {
            **fictional_node_policy(["windows", "wsl"]),
            "availability_policy": "on_demand",
            "scheduling": {"priority": 600, "preferred_for": ["linux-offload"]},
        }
        catalog = {"nodes": [{"node_id": "fictional-gpu-b", "policy": policy, "receipt": receipt("fictional-gpu-b"), "inventory": inv}]}
        routes = {"routes": {"fictional-gpu-b": {"ssh": "fictional-gpu-b-ssh"}}}
        interactive_doctor = {
            "approved": True,
            "availability_policy": "on_demand",
            "receipt_state": "CURRENT",
            "inventory_fresh": True,
            "codex_ready": True,
            "ssh": {"reachable": True},
            "tailscale": {"online": True},
            "scheduling": {
                "power_ok": True,
                "storage_ok": True,
                "thermal_ok": True,
                "interactive_busy": True,
                "busy": False,
            },
            "work_volume": {"ready": True},
            "features": ["windows", "wsl"],
            "memory_bytes": 64 * 1024**3,
            "gpus": [],
            "inventory_age_seconds": 0,
            "checked_at": now.isoformat(),
            "admission_ready": False,
            "ready_for_dispatch": False,
            "live_run_ready": False,
            "live_run_ready_interactive": True,
        }
        busy_doctor = {
            **interactive_doctor,
            "scheduling": {**interactive_doctor["scheduling"], "busy": True},
            "live_run_ready_interactive": False,
        }
        exec_ok = {
            "known": True,
            "result": {
                "schema": "codex_fleet_ssh_execution_result.v1",
                "started_at": now.isoformat(),
                "finished_at": now.isoformat(),
                "exit_code": 0,
                "timed_out": False,
                "stdout": "interactive-ok\n",
                "stderr": "",
                "stdout_truncated": False,
                "stderr_truncated": False,
            },
        }
        with tempfile.TemporaryDirectory() as td:
            previous_state = fleet.STATE_ROOT
            set_fleet("STATE_ROOT", Path(td))
            try:
                with (
                    patch_fleet("controller_guard"),
                    patch_fleet("remote_asset_catalog", return_value=catalog),
                    patch_fleet("read_routes", return_value=routes),
                    patch_fleet("manifest", return_value={"inventory": {"max_age_hours": 36}}),
                    patch_fleet("control_commit", return_value=TEST_CONTROL_COMMIT),
                    patch_fleet("utc_now", return_value=now),
                    patch_fleet("probe_route_reachability", return_value={"reachable": True, "channel": "default", "ssh_alias": "fictional-gpu-b-ssh"}),
                    patch_fleet("execute_ssh_session", return_value=exec_ok),
                ):
                    with patch_fleet("doctor_result", return_value=interactive_doctor):
                        blocked = fleet.fleet_run_pool(
                            argv=["echo", "hi"],
                            requires="wsl",
                            allow_interactive=False,
                            state_root=Path(td),
                        )
                        self.assertEqual(blocked["status"], "unavailable")
                        allowed = fleet.fleet_run_pool(
                            argv=["echo", "hi"],
                            requires="wsl",
                            allow_interactive=True,
                            state_root=Path(td),
                        )
                        self.assertEqual(allowed["status"], "completed")
                        self.assertEqual(allowed["executed_on"], "fictional-gpu-b")
                        self.assertTrue(allowed["lease_released"])

                    with patch_fleet("doctor_result", return_value=busy_doctor):
                        still_blocked = fleet.fleet_run_pool(
                            argv=["echo", "hi"],
                            requires="wsl",
                            allow_interactive=True,
                            state_root=Path(td),
                        )
                        self.assertEqual(still_blocked["status"], "unavailable")
            finally:
                set_fleet("STATE_ROOT", previous_state)

    def test_remote_executor_enriches_userspace_path(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            fake_home = Path(td)
            local_bin = fake_home / ".local" / "bin"
            local_bin.mkdir(parents=True)
            tool = local_bin / "opl-custom-smoke-tool"
            tool.write_text("#!/bin/sh\necho user-bin-ok\n", encoding="utf-8")
            tool.chmod(0o755)
            payload = {
                "argv": ["opl-custom-smoke-tool"],
                "cwd": None,
                "timeout_seconds": 10,
                "output_limit": 4096,
                "stdin_text": None,
            }
            env = {
                "HOME": str(fake_home),
                "PATH": "/usr/bin:/bin",
            }
            proc = fleet.subprocess.run(
                [sys.executable, "-c", fleet.REMOTE_EXECUTOR],
                input=json.dumps(payload),
                text=True,
                capture_output=True,
                env=env,
                check=False,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)
            out = json.loads(proc.stdout)
            self.assertEqual(out["exit_code"], 0)
            self.assertEqual(out["stdout"], "user-bin-ok\n")

    def test_select_nodes_admits_drifted_always_on_and_filters_busy(self) -> None:
        now = fleet.dt.datetime(2026, 8, 4, tzinfo=fleet.dt.timezone.utc)
        online_inv = dispatchable_inventory("fictional-online")
        online_inv["observed_at"] = now.isoformat()
        drifted_inv = dispatchable_inventory("fictional-drifted")
        drifted_inv["observed_at"] = now.isoformat()
        busy_inv = dispatchable_inventory("fictional-busy")
        busy_inv["observed_at"] = now.isoformat()
        busy_inv["scheduling"]["busy"] = True
        ondemand_inv = dispatchable_inventory("fictional-ondemand")
        ondemand_inv["observed_at"] = "2026-01-01T00:00:00+00:00"

        always_on_policy = {
            **fictional_node_policy(["macos", "x86_64"]),
            "availability_policy": "always_on",
            "scheduling": {"priority": 700, "preferred_for": ["background-agent"]},
        }
        ondemand_policy = {
            **fictional_node_policy(["windows", "wsl"]),
            "availability_policy": "on_demand",
            "scheduling": {"priority": 700, "preferred_for": ["background-agent"]},
        }
        drifted_receipt = {**receipt("fictional-drifted"), "state": "UPDATE_REQUIRED"}
        catalog = {
            "nodes": [
                {"node_id": "fictional-online", "policy": always_on_policy, "receipt": receipt("fictional-online"), "inventory": online_inv},
                {"node_id": "fictional-drifted", "policy": always_on_policy, "receipt": drifted_receipt, "inventory": drifted_inv},
                {"node_id": "fictional-busy", "policy": always_on_policy, "receipt": receipt("fictional-busy"), "inventory": busy_inv},
                {"node_id": "fictional-ondemand", "policy": ondemand_policy, "receipt": drifted_receipt, "inventory": ondemand_inv},
            ]
        }
        with patch_fleet("utc_now", return_value=now):
            ranked = fleet.select_nodes(
                catalog,
                required=set(),
                min_memory_gb=16,
                max_age_hours=36,
                include_on_demand_stale=True,
            )
            strict = fleet.select_nodes(
                catalog,
                required=set(),
                min_memory_gb=16,
                max_age_hours=36,
                include_drifted_always_on=False,
            )
        self.assertEqual(
            [item["node_id"] for item in ranked],
            ["fictional-online", "fictional-drifted", "fictional-ondemand"],
        )
        self.assertEqual(ranked[1]["selection_status"], "online_drifted")
        self.assertEqual([item["node_id"] for item in strict], ["fictional-online"])

    def test_fleet_run_pool_allows_always_on_live_run_ready(self) -> None:
        now = fleet.dt.datetime(2026, 8, 4, tzinfo=fleet.dt.timezone.utc)
        inv = dispatchable_inventory("fictional-always-on")
        inv["observed_at"] = now.isoformat()
        policy = {
            **fictional_node_policy(["macos", "x86_64"]),
            "availability_policy": "always_on",
            "scheduling": {"priority": 700, "preferred_for": ["background-agent"]},
        }
        drifted_receipt = {**receipt("fictional-always-on"), "state": "UPDATE_REQUIRED"}
        catalog = {"nodes": [{"node_id": "fictional-always-on", "policy": policy, "receipt": drifted_receipt, "inventory": inv}]}
        routes = {"routes": {"fictional-always-on": {"ssh": "fictional-always-on-ssh"}}}
        drifted_doctor = {
            "approved": True,
            "availability_policy": "always_on",
            "receipt_state": "UPDATE_REQUIRED",
            "inventory_fresh": True,
            "codex_ready": True,
            "ssh": {"reachable": True},
            "tailscale": {"online": True},
            "scheduling": {"power_ok": True, "storage_ok": True, "thermal_ok": True, "interactive_busy": False, "busy": False},
            "work_volume": {"ready": True},
            "features": ["macos", "x86_64"],
            "memory_bytes": 64 * 1024**3,
            "gpus": [],
            "inventory_age_seconds": 0,
            "checked_at": now.isoformat(),
            "admission_ready": False,
            "ready_for_dispatch": False,
            "live_run_ready": True,
        }
        exec_ok = {
            "known": True,
            "result": {
                "schema": "codex_fleet_ssh_execution_result.v1",
                "started_at": now.isoformat(),
                "finished_at": now.isoformat(),
                "exit_code": 0,
                "timed_out": False,
                "stdout": "x86_64\n",
                "stderr": "",
                "stdout_truncated": False,
                "stderr_truncated": False,
            },
        }
        with tempfile.TemporaryDirectory() as td:
            previous_state = fleet.STATE_ROOT
            set_fleet("STATE_ROOT", Path(td))
            try:
                with (
                    patch_fleet("controller_guard"),
                    patch_fleet("remote_asset_catalog", return_value=catalog),
                    patch_fleet("read_routes", return_value=routes),
                    patch_fleet("manifest", return_value={"inventory": {"max_age_hours": 36}}),
                    patch_fleet("control_commit", return_value=TEST_CONTROL_COMMIT),
                    patch_fleet("utc_now", return_value=now),
                    patch_fleet("doctor_result", return_value=drifted_doctor),
                    patch_fleet("probe_route_reachability", return_value={"reachable": True, "channel": "default", "ssh_alias": "fictional-always-on-ssh"}),
                    patch_fleet("execute_ssh_session", return_value=exec_ok),
                ):
                    res = fleet.fleet_run_pool(
                        argv=["uname", "-m"],
                        prefer="background-agent",
                        state_root=Path(td),
                    )
                    self.assertEqual(res["status"], "completed")
                    self.assertEqual(res["executed_on"], "fictional-always-on")
                    self.assertTrue(res["lease_released"])
            finally:
                set_fleet("STATE_ROOT", previous_state)

    def test_run_record_command_appends_sanitized_history(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            previous_state = fleet.STATE_ROOT
            set_fleet("STATE_ROOT", Path(td))
            try:
                with patch_fleet("controller_guard"), patch_fleet("configure_instance", return_value=None):
                    rc = fleet.main(
                        [
                            "run-record",
                            "--run-id",
                            "rc-test-01",
                            "--executed-on",
                            "fictional-mbp-i9",
                            "--status",
                            "completed",
                            "--source",
                            "remote-compute",
                            "--command-summary",
                            "pytest --token supersecret123 API_KEY=topsecret",
                            "--cwd-label",
                            "opl-flow",
                            "--exit-code",
                            "0",
                        ]
                    )
                self.assertEqual(rc, 0)
                import opl_state_store

                rows = opl_state_store.read_run_history_sqlite(Path(td), limit=5)
                self.assertEqual(len(rows), 1)
                self.assertEqual(rows[0]["run_id"], "rc-test-01")
                self.assertEqual(rows[0]["source"], "remote-compute")
                self.assertEqual(rows[0]["executed_on"], "fictional-mbp-i9")
                self.assertNotIn("supersecret123", rows[0]["command_summary"])
                self.assertNotIn("topsecret", rows[0]["command_summary"])
                self.assertIn("***", rows[0]["command_summary"])

                with patch_fleet("controller_guard"), patch_fleet("configure_instance", return_value=None):
                    rc2 = fleet.main(
                        [
                            "run-record",
                            "--run-id",
                            "rc-test-02",
                            "--executed-on",
                            "fictional-mbp-i9",
                            "--status",
                            "completed",
                            "--source",
                            "remote-compute",
                            "--command-summary",
                            "pytest -q",
                            "--dispatch-id",
                            "lease-abc-123",
                            "--score",
                            "1114",
                            "--requires",
                            "docker,x86_64",
                            "--prefer",
                            "general",
                        ]
                    )
                self.assertEqual(rc2, 0)
                rows2 = opl_state_store.read_run_history_sqlite(Path(td), limit=5)
                by_id = {row["run_id"]: row for row in rows2}
                self.assertEqual(by_id["rc-test-02"]["dispatch_id"], "lease-abc-123")
                self.assertEqual(by_id["rc-test-02"]["score"], 1114)
                self.assertEqual(by_id["rc-test-02"]["requires"], ["docker", "x86_64"])
                self.assertEqual(by_id["rc-test-02"]["prefer"], ["general"])
            finally:
                set_fleet("STATE_ROOT", previous_state)

    def test_underscore_labels_and_requirements_supported(self) -> None:
        registry_payload = {
            "schema": "codex_fleet_nodes.v1",
            "flagship_node_id": "fictional-controller",
            "nodes": {
                "fictional-controller": {
                    "approved": True,
                    "display_name": "Controller",
                    "availability_policy": "always_on",
                    "labels": ["controller", "macos", "arm64"],
                    "notes": [],
                    "scheduling": {
                        "requires_ac": False,
                        "min_free_gb": 50,
                        "occupancy_required": True,
                        "idle_threshold_seconds": 900,
                        "preferred_for": ["macos"],
                        "work_volume_required": False,
                    },
                },
                "fictional-x86": {
                    "approved": True,
                    "display_name": "x86 Node",
                    "availability_policy": "always_on",
                    "labels": ["linux", "x86_64"],
                    "notes": [{"category": "arch_note", "summary": "x86_64 supported"}],
                    "scheduling": {
                        "requires_ac": False,
                        "min_free_gb": 50,
                        "occupancy_required": True,
                        "idle_threshold_seconds": 900,
                        "preferred_for": ["linux-offload"],
                        "work_volume_required": False,
                    },
                },
            },
            "specialized_software": [],
            "runner_bindings": {},
            "runner_roles": {},
            "runner_role_workloads": {},
            "desired_unregistered": [],
        }
        with tempfile.TemporaryDirectory() as td:
            registry_path = Path(td) / "nodes.json"
            registry_path.write_text(json.dumps(registry_payload), encoding="utf-8")
            loaded = fleet.node_registry(control_root=Path(td))
        self.assertIn("x86_64", loaded["nodes"]["fictional-x86"]["labels"])
        self.assertEqual(fleet.parse_requirements("linux,x86_64"), {"linux", "x86_64"})
        admission = fleet.validate_admission(
            {
                "checked_at": "2026-12-04T00:00:00+00:00",
                "inventory_age_seconds": 0,
                "requirements": ["linux", "x86_64"],
                "min_memory_gb": 0,
                "power_ok": True,
                "storage_ok": True,
                "thermal_ok": True,
                "interactive_busy": False,
                "busy": False,
                "work_volume_ready": True,
            }
        )
        self.assertEqual(admission["requirements"], ["linux", "x86_64"])

    def test_lease_acquire_allow_drifted_and_interactive_flags(self) -> None:
        now = dt.datetime(2026, 12, 4, 0, 0, tzinfo=dt.timezone.utc)
        doctor = {
            "approved": True,
            "receipt_state": "UPDATE_REQUIRED",
            "control_current": False,
            "inventory_fresh": False,
            "inventory_age_seconds": None,
            "codex_ready": False,
            "local": False,
            "ssh": {"reachable": True},
            "tailscale": {"online": False},
            "scheduling": {
                "power_ok": True,
                "storage_ok": True,
                "thermal_ok": True,
                "interactive_busy": True,
                "busy": False,
            },
            "work_volume": {"ready": True},
            "features": ["wsl", "x86_64"],
            "memory_bytes": 64 * 1024**3,
            "gpus": [],
            "checked_at": now.isoformat(),
            "admission_ready": False,
        }
        with self.assertRaisesRegex(fleet.FleetError, "not-current.*inventory-stale.*interactive-busy"):
            fleet.assert_lease_admission(doctor, required={"wsl", "x86_64"}, min_memory_gb=16)

        with self.assertRaisesRegex(fleet.FleetError, "interactive-busy"):
            fleet.assert_lease_admission(
                doctor,
                required={"wsl", "x86_64"},
                min_memory_gb=16,
                allow_drifted=True,
                allow_interactive=False,
            )

        fleet.assert_lease_admission(
            doctor,
            required={"wsl", "x86_64"},
            min_memory_gb=16,
            allow_drifted=True,
            allow_interactive=True,
        )
        receipt = fleet.build_admission_receipt(doctor, required={"wsl", "x86_64"}, min_memory_gb=16)
        self.assertEqual(receipt["inventory_age_seconds"], 0)

        for field, mutator, expected in (
            ("approved", lambda d: d.__setitem__("approved", False), "not-approved"),
            ("ssh", lambda d: d.__setitem__("ssh", {"reachable": False}), "ssh-unreachable"),
            ("busy", lambda d: d["scheduling"].__setitem__("busy", True), "busy"),
            ("storage", lambda d: d["scheduling"].__setitem__("storage_ok", False), "storage-gate"),
        ):
            with self.subTest(field=field):
                broken = copy.deepcopy(doctor)
                mutator(broken)
                with self.assertRaisesRegex(fleet.FleetError, expected):
                    fleet.assert_lease_admission(
                        broken,
                        required={"wsl"},
                        min_memory_gb=16,
                        allow_drifted=True,
                        allow_interactive=True,
                    )

        with tempfile.TemporaryDirectory() as td:
            previous_state = fleet.STATE_ROOT
            set_fleet("STATE_ROOT", Path(td))
            try:
                stdout = io.StringIO()
                with (
                    patch_fleet("controller_guard", return_value="fictional-controller"),
                    patch_fleet("configure_instance", return_value=None),
                    patch_fleet("node_registry", return_value={"nodes": {}, "runner_roles": {}, "runner_role_workloads": {}}),
                    patch_fleet("doctor_result", return_value=doctor),
                    patch_fleet("control_commit", return_value=TEST_CONTROL_COMMIT),
                    patch_fleet("utc_now", return_value=now),
                    contextlib.redirect_stdout(stdout),
                ):
                    rc = fleet.main(
                        [
                            "lease",
                            "acquire",
                            "fictional-nuc",
                            "--owner-task",
                            "rc-test-task",
                            "--owner-thread",
                            "rc-test-task",
                            "--owner-run",
                            "rc-run-1",
                            "--workload-class",
                            "job",
                            "--priority",
                            "300",
                            "--requires",
                            "wsl,x86_64",
                            "--allow-drifted",
                            "--allow-interactive",
                        ]
                    )
                self.assertEqual(rc, 0)
                acquired = json.loads(stdout.getvalue())
                self.assertEqual(acquired["lease"]["node_id"], "fictional-nuc")
                # Second acquire without release fails closed because node already has active lease
                with (
                    patch_fleet("controller_guard", return_value="fictional-controller"),
                    patch_fleet("configure_instance", return_value=None),
                    patch_fleet("node_registry", return_value={"nodes": {}, "runner_roles": {}, "runner_role_workloads": {}}),
                    patch_fleet("doctor_result", return_value=doctor),
                    patch_fleet("control_commit", return_value=TEST_CONTROL_COMMIT),
                    patch_fleet("utc_now", return_value=now),
                    self.assertRaisesRegex(fleet.FleetError, "already has an active lease"),
                ):
                    fleet.main(
                        [
                            "lease",
                            "acquire",
                            "fictional-nuc",
                            "--owner-task",
                            "rc-test-task-2",
                            "--owner-thread",
                            "rc-test-task-2",
                            "--owner-run",
                            "rc-run-2",
                            "--workload-class",
                            "job",
                            "--priority",
                            "300",
                            "--allow-drifted",
                            "--allow-interactive",
                        ]
                    )
            finally:
                set_fleet("STATE_ROOT", previous_state)

    def test_v2_telemetry_classification_advisory_prefer_and_analytics(self) -> None:
        self.assertEqual(fleet.classify_task_category("pytest tests/test_opl_fleet.py"), "test")
        self.assertEqual(fleet.classify_task_category("npm run typecheck"), "lint_typecheck")
        self.assertEqual(fleet.classify_task_category("swift build -c release"), "build")
        self.assertEqual(fleet.classify_task_category("torchrun --nproc_per_node=2 train.py"), "gpu_ml")
        self.assertEqual(fleet.classify_task_category("ffmpeg -i a.mp4 b.mp4"), "media_render")
        self.assertEqual(fleet.classify_task_category("docker compose up -d"), "docker_container")
        self.assertEqual(fleet.classify_task_category("git fetch --prune"), "git_sync")
        self.assertEqual(fleet.classify_task_category("uname -m"), "probe_diag")

        self.assertEqual(fleet.infer_advisory_prefer("pytest -q"), ["general"])
        self.assertEqual(fleet.infer_advisory_prefer("xcodebuild -scheme App"), ["apple-gui"])
        self.assertEqual(fleet.infer_advisory_prefer("nvidia-smi"), ["gpu"])

        with tempfile.TemporaryDirectory() as td:
            previous_state = fleet.STATE_ROOT
            set_fleet("STATE_ROOT", Path(td))
            try:
                with patch_fleet("controller_guard", return_value="fictional-ctrl"), patch_fleet("configure_instance", return_value=None):
                    for idx in range(6):
                        rc = fleet.main([
                            "run-record",
                            "--run-id", f"ana-{idx}",
                            "--executed-on", "fictional-ctrl" if idx < 5 else "fictional-worker",
                            "--status", "completed",
                            "--source", "remote-compute",
                            "--origin-carrier", "gemini",
                            "--route-channel", "local" if idx < 5 else "lan",
                            "--command-summary", "pytest -q" if idx < 4 else "npm run build",
                            "--auto-prefer",
                            "--started-at", f"2026-12-05T10:0{idx}:00+00:00",
                            "--finished-at", f"2026-12-05T10:0{idx}:02+00:00",
                            "--setup-ms", "120",
                            "--exec-ms", "1880",
                            "--peak-rss-mb", "256.5",
                        ])
                        self.assertEqual(rc, 0)

                    out = io.StringIO()
                    with patch_fleet("node_registry", return_value={"nodes": {"fictional-ctrl": {"approved": True, "availability_policy": "always_on"}, "fictional-worker": {"approved": True, "availability_policy": "always_on"}}}), contextlib.redirect_stdout(out):
                        self.assertEqual(fleet.main(["analytics", "--json"]), 0)
                    report = json.loads(out.getvalue())
                    self.assertEqual(report["schema"], "opl_fleet_analytics.v1")
                    self.assertEqual(report["window"]["total_runs"], 6)
                    self.assertEqual(report["summary"]["prefer_coverage_pct"], 100.0)
                    rec_ids = {r["id"] for r in report["recommendations"]}
                    self.assertIn("offload_controller_compute", rec_ids)
            finally:
                set_fleet("STATE_ROOT", previous_state)

    def test_discover_topology_route_sync_and_candidate_approval(self) -> None:
        parts = sys.modules["fleet"]
        discover_mod = parts.fleet_discover
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            control = root / "fleet"
            control.mkdir()
            reg = fictional_registry()
            (control / "nodes.json").write_text(json.dumps(reg), encoding="utf-8")
            routes_path = root / "routes.json"
            routes_path.write_text(
                json.dumps({"schema": "codex_fleet_routes.v1", "routes": {"fictional-gpu-a": {"ssh": "fictional-gpu-a"}}}),
                encoding="utf-8",
            )
            routes_path.chmod(0o600)
            fake_ts = {
                "fictional-gpu-a": {"node_id": "fictional-gpu-a", "is_self": False, "tailscale_host": "fictional-gpu-a", "os": "windows", "online": True},
                "fictional-gpu-b": {"node_id": "fictional-gpu-b", "is_self": False, "tailscale_host": "fictional-gpu-b", "os": "windows", "online": True},
                "fictional-mac-new": {"node_id": "fictional-mac-new", "is_self": False, "tailscale_host": "fictional-mac-new", "os": "macos", "online": True},
            }
            prev_ctrl = fleet.CONTROL_ROOT
            prev_routes = fleet.ROUTES_PATH
            try:
                set_fleet("CONTROL_ROOT", control)
                set_fleet("ROUTES_PATH", routes_path)
                with (
                    mock.patch.object(parts.fleet_common, "DEFAULT_ROUTES_PATH", routes_path),
                    patch_fleet("effective_routes_source", return_value=(routes_path, False)),
                    patch_fleet("node_identity", return_value="fictional-ctrl"),
                    mock.patch.object(discover_mod, "_probe_tailscale_peers", return_value=fake_ts),
                    mock.patch.object(discover_mod, "_probe_mdns_services", return_value={"fictional-mac-new": {"_opl-fleet-agent._tcp"}}),
                    mock.patch.object(discover_mod, "_ssh_config_aliases", return_value={"fictional-gpu-a", "fictional-gpu-b"}),
                ):
                    topo = fleet.discover_fleet_topology()
                    self.assertEqual(topo["counts"]["enrolled_ready"], 1)
                    self.assertEqual(topo["counts"]["enrolled_route_missing"], 1)
                    self.assertEqual(topo["counts"]["candidate_unregistered"], 1)
                    self.assertTrue(topo["candidates"][0]["fleet_agent_beacon"])

                    synced = fleet.sync_discovered_routes(topology=topo)
                    self.assertEqual(synced["added_routes"], ["fictional-gpu-b"])
                    self.assertEqual(routes_path.stat().st_mode & 0o777, 0o600)

                    approved = fleet.approve_discovered_candidate(
                        "fictional-mac-new",
                        display_name="Fictional Mac Studio",
                        site="home",
                        network_tier="lan",
                        availability_policy="always_on",
                        prefer="apple-gui",
                        priority=650,
                    )
                    self.assertTrue(approved["approved"])
                    updated_reg = fleet.node_registry(control_root=control)
                    self.assertIn("fictional-mac-new", updated_reg["nodes"])
                    self.assertEqual(updated_reg["nodes"]["fictional-mac-new"]["scheduling"]["preferred_for"], ["apple-gui"])
                    updated_routes = json.loads(routes_path.read_text(encoding="utf-8"))["routes"]
                    self.assertIn("fictional-mac-new", updated_routes)
            finally:
                set_fleet("CONTROL_ROOT", prev_ctrl)
                set_fleet("ROUTES_PATH", prev_routes)


if __name__ == "__main__":
    unittest.main()
