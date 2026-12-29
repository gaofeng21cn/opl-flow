from __future__ import annotations

import argparse
import hashlib
import json
import shutil
import subprocess
from pathlib import Path
import tempfile
import unittest
from unittest import mock

from tests.test_opl_fleet import fictional_registry, fleet, git
from fleet import fleet_common as common
from fleet import fleet_workflow as workflow


class ProfileWriterTests(unittest.TestCase):
    def run_writer(self, version, *, fail=False):
        target = Path("/temporary/fleet-codex")
        previous = "a" * 64
        content = "Reviewed Profile.\n"
        replies = [subprocess.CompletedProcess([], 0, stdout=version),
                   subprocess.TimeoutExpired("opl", 120) if fail else subprocess.CompletedProcess([], 0)]
        with (mock.patch.object(workflow.shutil, "which", return_value="/bin/opl"),
              mock.patch.object(common, "effective_codex_home", return_value=target),
              mock.patch.object(workflow.subprocess, "run", side_effect=replies) as run):
            success = workflow.apply_profile(content, previous)
        return success, run.call_args_list, content, previous, target

    def test_v2_uses_stdin_and_binds_reviewed_target(self):
        success, calls, content, previous, target = self.run_writer('{"api_version":"2.0"}')
        self.assertTrue(success)
        self.assertEqual(calls[0].args[0], ["/bin/opl", "--version", "--json"])
        self.assertEqual(calls[1].args[0], ["/bin/opl", "daemon", "apply-codex-profile", "--json"])
        self.assertEqual(calls[1].kwargs["env"]["CODEX_HOME"], str(target))
        self.assertEqual(json.loads(calls[1].kwargs["input"]), {
            "content": content, "expected_path": str(target / "AGENTS.md"), "expected_sha256": previous,
        })

    def test_v2_preserves_utf8_chinese_without_ascii_escaping(self):
        target = Path("/temporary/fleet-codex")
        content = "# 中文全局指令\n保留 UTF-8 原文。\n"
        replies = [subprocess.CompletedProcess([], 0, stdout='{"api_version":"2.0"}'),
                   subprocess.CompletedProcess([], 0)]
        with (mock.patch.object(workflow.shutil, "which", return_value="/bin/opl"),
              mock.patch.object(common, "effective_codex_home", return_value=target),
              mock.patch.object(workflow.subprocess, "run", side_effect=replies) as run):
            self.assertTrue(workflow.apply_profile(content, None))
        raw_input = run.call_args_list[1].kwargs["input"]
        self.assertIn("中文全局指令", raw_input)
        self.assertNotIn("\\u", raw_input)

    def test_unrecognized_version_and_lost_write_never_fall_back(self):
        for version in ("0.3.27", "broken", '{"api_version":"3.0"}'):
            success, calls, *_ = self.run_writer(version)
            self.assertFalse(success)
            self.assertEqual(len(calls), 1)
        success, calls, *_ = self.run_writer('{"api_version":"2.0"}', fail=True)
        self.assertFalse(success)
        self.assertEqual(len(calls), 2)


class FleetWorkflowTests(unittest.TestCase):
    _template_dir: tempfile.TemporaryDirectory | None = None
    _template_revision: str = ""

    @classmethod
    def setUpClass(cls):
        super().setUpClass()
        cls._template_dir = tempfile.TemporaryDirectory()
        troot = Path(cls._template_dir.name).resolve()
        for name in ("flow", "instance"):
            p = troot / name
            p.mkdir()
            git(p, "init", "-b", "main")
            git(p, "config", "user.name", "Fleet Fixture")
            git(p, "config", "user.email", "fleet@example.invalid")
            git(p, "remote", "add", "origin", str(p))
        flow, instance = troot / "flow", troot / "instance"
        (flow / "templates").mkdir()
        (flow / workflow.PROFILE_PATH).write_text("Validated previous workflow.\n")
        git(flow, "add", "."); git(flow, "commit", "--allow-empty", "-m", "fixture"); git(flow, "fetch", "origin", "main")
        (flow / workflow.PROFILE_PATH).write_text("Validated new workflow.\n")
        git(flow, "add", "."); git(flow, "commit", "--allow-empty", "-m", "fixture"); git(flow, "fetch", "origin", "main")
        cls._template_revision = git(flow, "rev-parse", "HEAD")
        control = instance / "fleet"
        control.mkdir()
        reg = fictional_registry()
        reg["flagship_node_id"] = "fictional-gpu-a"
        spec = {
            "schema": "codex_fleet_control.v1", "repository": "example/instance",
            "repository_owner": "example", "runner": {},
            "schedule": {"service_id": "example.fleet"},
            "workflow_projection": {
                "flagship_node_id": "fictional-gpu-a",
                "source_agents_sha256": hashlib.sha256(b"Validated new workflow.\n").hexdigest(),
                "flow_commit": cls._template_revision,
            },
        }
        (control / "nodes.json").write_text(json.dumps(reg))
        (control / "fleet.json").write_text(json.dumps(spec))
        git(instance, "add", "."); git(instance, "commit", "--allow-empty", "-m", "fixture"); git(instance, "fetch", "origin", "main")

    @classmethod
    def tearDownClass(cls):
        if cls._template_dir is not None:
            cls._template_dir.cleanup()
            cls._template_dir = None
        super().tearDownClass()

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        root = Path(self.temp.name).resolve()
        troot = Path(self._template_dir.name).resolve()
        for name in ("flow", "instance"):
            shutil.copytree(troot / name, root / name)
            cfg = root / name / ".git" / "config"
            cfg.write_text(cfg.read_text().replace(str(troot), str(root)))
        self.flow = root / "flow"
        self.instance = root / "instance"
        self.control = self.instance / "fleet"
        self.codex = root / "codex"
        self.codex.mkdir()
        self.agents = self.codex / "AGENTS.md"
        self.old = "Validated previous workflow.\n"
        self.current = "Validated new workflow.\n"
        self.revision = self._template_revision
        self.registry = json.loads((self.control / "nodes.json").read_text())
        self.spec = json.loads((self.control / "fleet.json").read_text())
        self.agents.write_text(self.old)
        for name, value in (("FLOW_ROOT", self.flow), ("CONTROL_ROOT", self.control)):
            patch = mock.patch.object(common, name, value)
            patch.start()
            self.addCleanup(patch.stop)
        patch = mock.patch.object(common, "effective_codex_home", return_value=self.codex)
        patch.start()
        self.addCleanup(patch.stop)
        patch = mock.patch.object(common, "node_identity", return_value="fictional-gpu-b")
        self.identity = patch.start()
        self.addCleanup(patch.stop)
        patch = mock.patch.object(workflow, "apply_profile", side_effect=self.apply)
        self.writer = patch.start()
        self.addCleanup(patch.stop)

    def repository(self, path):
        path.mkdir()
        git(path, "init", "-b", "main")
        git(path, "config", "user.name", "Fleet Fixture")
        git(path, "config", "user.email", "fleet@example.invalid")
        # Fetch resolves locally; no real remotes or machine state in tests.
        git(path, "remote", "add", "origin", str(path))
        return path

    def commit(self, path):
        git(path, "add", ".")
        git(path, "commit", "--allow-empty", "-m", "fixture")
        git(path, "fetch", "origin", "main")
        return git(path, "rev-parse", "HEAD")

    def publish_control(self):
        (self.control / "nodes.json").write_text(json.dumps(self.registry))
        (self.control / "fleet.json").write_text(json.dumps(self.spec))
        self.commit(self.instance)

    def apply(self, content, expected_sha256):
        actual = common.sha256_file(self.agents) if self.agents.exists() else None
        self.assertEqual(actual, expected_sha256)
        self.agents.write_text(content)
        return True

    def test_sync_command_applies_and_records_the_receiver_state(self):
        state = self.codex / "state"
        args = argparse.Namespace(workflow_action="sync")
        with (mock.patch.object(common, "STATE_ROOT", state),
              mock.patch.object(workflow.control, "update_checkout", return_value=self.revision),
              mock.patch.object(workflow.control, "update_control")):
            first = workflow.workflow_command(args)
            self.assertTrue(first["changed"])
            second = workflow.workflow_command(args)
        self.assertEqual(second["state"], "CURRENT")
        self.assertFalse(second["changed"])
        self.assertEqual(self.agents.read_text(), self.current)
        self.assertEqual(json.loads((state / "workflow.json").read_text()), second)
        self.writer.assert_called_once()

    def test_receiver_updates_old_template_once_through_framework(self):
        result = workflow.reconcile_workflow()
        self.assertEqual(result["state"], "CURRENT")
        self.assertTrue(result["changed"])
        self.assertEqual(self.agents.read_text(), self.current)
        second = workflow.reconcile_workflow()
        self.assertFalse(second["changed"])
        self.writer.assert_called_once_with(self.current, hashlib.sha256(self.old.encode()).hexdigest())

    def test_new_receiver_creates_one_global_file(self):
        self.agents.unlink()
        self.assertTrue(workflow.reconcile_workflow()["changed"])
        self.writer.assert_called_once_with(self.current, None)
        self.assertEqual(list(self.codex.iterdir()), [self.agents])

    def test_flagship_preserves_unprojected_edits_and_reports_them(self):
        self.identity.return_value = "fictional-gpu-a"
        self.agents.write_text(self.current + "Local improvement.\n")
        before = self.agents.read_bytes()
        self.assertEqual(workflow.reconcile_workflow()["state"], "PROJECTION_REQUIRED")
        self.assertEqual(self.agents.read_bytes(), before)
        self.writer.assert_not_called()

    def test_flagship_does_not_bootstrap_missing_instructions(self):
        self.identity.return_value = "fictional-gpu-a"
        self.agents.unlink()
        self.assertEqual(workflow.reconcile_workflow()["state"], "PROJECTION_REQUIRED")
        self.assertFalse(self.agents.exists())

    def test_custom_receiver_is_preserved_across_repeated_sync(self):
        self.agents.write_text(self.old + "Private authorization.\n")
        before = self.agents.read_bytes()
        for _ in range(2):
            self.assertEqual(workflow.reconcile_workflow()["state"], "LOCAL_CHANGES")
        self.assertEqual(self.agents.read_bytes(), before)
        self.writer.assert_not_called()

    def test_receiver_matching_reviewed_flagship_source_is_current(self):
        flagship_private = self.current + "Private authorization stays local.\n"
        self.spec["workflow_projection"]["source_agents_sha256"] = hashlib.sha256(
            flagship_private.encode()
        ).hexdigest()
        self.publish_control()
        self.agents.write_text(flagship_private)
        before = self.agents.read_bytes()

        status = workflow.workflow_status()
        self.assertEqual(status["state"], "CURRENT")
        self.assertEqual(status["role"], "receiver")
        result = workflow.reconcile_workflow()
        self.assertEqual(result["state"], "CURRENT")
        self.assertFalse(result["changed"])
        self.assertEqual(self.agents.read_bytes(), before)
        self.writer.assert_not_called()

        # Once flagship records a newer reviewed source fingerprint, an older private
        # copy on the receiver must report LOCAL_CHANGES instead of silently passing.
        next_private = flagship_private + "Next local rule.\n"
        self.spec["workflow_projection"]["source_agents_sha256"] = hashlib.sha256(
            next_private.encode()
        ).hexdigest()
        self.publish_control()
        self.assertEqual(workflow.reconcile_workflow()["state"], "LOCAL_CHANGES")
        self.assertEqual(self.agents.read_bytes(), before)
        self.writer.assert_not_called()

    def test_unpublished_template_is_not_an_automatic_merge_baseline(self):
        (self.flow / workflow.PROFILE_PATH).write_text("Unpublished edit.\n")
        git(self.flow, "add", ".")
        git(self.flow, "commit", "-m", "unpublished")
        self.agents.write_text("Unpublished edit.\n")
        self.assertEqual(workflow.reconcile_workflow()["state"], "LOCAL_CHANGES")
        self.writer.assert_not_called()

    def test_invalid_projection_never_writes(self):
        self.spec["workflow_projection"]["flow_commit"] = "f" * 40
        self.publish_control()
        with self.assertRaisesRegex(fleet.FleetError, "not published"):
            workflow.reconcile_workflow()
        self.writer.assert_not_called()

    def test_symlink_is_not_replaced_or_followed(self):
        other = self.codex / "private.md"
        self.agents.rename(other)
        self.agents.symlink_to(other)
        self.assertEqual(workflow.reconcile_workflow()["state"], "LOCAL_CHANGES")
        self.assertEqual(other.read_text(), self.old)
        self.writer.assert_not_called()

    def test_switch_moves_only_authoring_role_and_preserves_old_flagship(self):
        before = self.registry.copy()
        result = workflow.set_flagship("fictional-gpu-b", expected_current="fictional-gpu-a")
        self.assertEqual(result["state"], "PUBLISH_REQUIRED")
        changed = common.read_json(self.control / "nodes.json")
        self.assertEqual(changed["nodes"], before["nodes"])
        self.assertEqual(changed["runner_roles"], before["runner_roles"])
        self.registry = changed
        self.publish_control()
        self.assertEqual(workflow.workflow_status()["role"], "flagship")
        self.identity.return_value = "fictional-gpu-a"
        self.agents.write_text(self.old + "Old flagship private content.\n")
        self.assertEqual(workflow.reconcile_workflow()["state"], "LOCAL_CHANGES")
        with self.assertRaisesRegex(fleet.FleetError, "only the selected flagship"):
            workflow.record_projection(self.revision, source_sha256=common.sha256_file(self.agents))

    def test_switch_rejects_stale_selection_and_unapproved_node(self):
        with self.assertRaisesRegex(fleet.FleetError, "flagship changed"):
            workflow.set_flagship("fictional-gpu-b", expected_current="none")
        with self.assertRaisesRegex(fleet.FleetError, "approved"):
            workflow.set_flagship("unknown-node", expected_current="fictional-gpu-a")
        self.registry["nodes"]["fictional-gpu-b"]["approved"] = False
        self.publish_control()
        with self.assertRaisesRegex(fleet.FleetError, "approved"):
            workflow.set_flagship("fictional-gpu-b", expected_current="fictional-gpu-a")

    def test_review_accepts_private_difference_but_binds_exact_source(self):
        self.identity.return_value = "fictional-gpu-a"
        self.agents.write_text(self.current + "Private authorization stays local.\n")
        digest = common.sha256_file(self.agents)
        result = workflow.record_projection(self.revision, source_sha256=digest)
        self.assertEqual(result["state"], "PUBLISH_REQUIRED")
        self.spec = common.read_json(self.control / "fleet.json")
        self.assertNotIn("Private authorization", json.dumps(self.spec))
        with self.assertRaisesRegex(fleet.FleetError, "publish the Instance"):
            workflow.reconcile_workflow()
        self.publish_control()
        self.assertEqual(workflow.reconcile_workflow()["state"], "CURRENT")
        self.agents.write_text(self.agents.read_text() + "Next optimization.\n")
        with self.assertRaisesRegex(fleet.FleetError, "changed since semantic review"):
            workflow.record_projection(self.revision, source_sha256=digest)
        self.assertEqual(workflow.workflow_status()["state"], "PROJECTION_REQUIRED")

    def test_review_rejects_old_flagship_with_stale_local_registry(self):
        self.identity.return_value = "fictional-gpu-a"
        self.registry["flagship_node_id"] = "fictional-gpu-b"
        self.publish_control()
        self.registry["flagship_node_id"] = "fictional-gpu-a"
        (self.control / "nodes.json").write_text(json.dumps(self.registry))
        with self.assertRaisesRegex(fleet.FleetError, "not current on Instance main"):
            workflow.record_projection(self.revision, source_sha256=common.sha256_file(self.agents))

    def test_completed_write_with_lost_response_is_confirmed_from_reviewed_file(self):
        def write_without_ack(content, expected):
            self.apply(content, expected)
            return False
        self.writer.side_effect = write_without_ack
        result = workflow.reconcile_workflow()
        self.assertEqual(result["state"], "CURRENT")
        self.assertEqual(result["reason"], "reviewed_profile_confirmed_after_writer_error")
        self.assertNotIn("writer", result)
        self.assertFalse(workflow.reconcile_workflow()["changed"])
        self.writer.assert_called_once()

    def test_writer_failure_cannot_claim_delivery(self):
        self.writer.side_effect = lambda *_: False
        self.assertEqual(workflow.reconcile_workflow()["state"], "APPLY_FAILED")
        self.assertEqual(self.agents.read_text(), self.old)

    def test_workflow_projection_allows_extra_fields_and_rejects_invalid_commit(self):
        self.spec["workflow_projection"]["future_projection_note"] = "ignored"
        self.publish_control()
        projection = workflow.workflow_projection()
        self.assertIsNotNone(projection)
        self.assertEqual(projection["flow_commit"], self.revision)

        self.spec["workflow_projection"]["flow_commit"] = "not-a-commit"
        self.publish_control()
        with self.assertRaises(fleet.FleetError):
            workflow.workflow_projection()

    def test_unconfigured_legacy_instance_does_not_resume_overwrite(self):
        self.registry.pop("flagship_node_id")
        self.spec.pop("workflow_projection")
        self.publish_control()
        self.assertEqual(workflow.reconcile_workflow()["state"], "UNCONFIGURED")
        self.writer.assert_not_called()

    def test_cli_exposes_switch_and_review_without_implicit_sync(self):
        args = fleet.parse_args(["flagship", "set", "fictional-gpu-b", "--expected-current", "fictional-gpu-a"])
        self.assertEqual(args.flagship_action, "set")
        args = fleet.parse_args(["workflow", "record-projection", "--flow-commit", self.revision, "--source-sha256", "a" * 64])
        self.assertEqual(args.workflow_action, "record-projection")

    def test_reconcile_treats_flagship_projection_required_as_advisory(self):
        from fleet import fleet_reconcile as rec

        state_root = self.codex / "state"
        state_root.mkdir(parents=True, exist_ok=True)
        cases = [
            (
                {"schema": "opl_fleet_workflow.v1", "role": "flagship", "state": "PROJECTION_REQUIRED"},
                "CURRENT",
                [],
                True,
            ),
            (
                {"schema": "opl_fleet_workflow.v1", "role": "receiver", "state": "APPLY_FAILED"},
                "UPDATE_REQUIRED",
                ["workflow.apply_failed"],
                False,
            ),
            (
                {"schema": "opl_fleet_workflow.v1", "role": "receiver", "state": "PROJECTION_REQUIRED"},
                "UPDATE_REQUIRED",
                ["workflow.projection_required"],
                False,
            ),
        ]
        for wf_payload, expected_state, expected_drift, expect_advisory in cases:
            with (
                mock.patch.object(rec, "STATE_ROOT", state_root),
                mock.patch.object(rec, "checkout_commit", return_value=self.revision),
                mock.patch.object(rec, "update_flow", return_value=self.revision),
                mock.patch.object(rec, "update_control", return_value=self.revision),
                mock.patch.object(rec, "manifest", return_value=self.spec),
                mock.patch.object(workflow, "reconcile_workflow", return_value=wf_payload),
                mock.patch.object(rec, "reconcile_pets"),
                mock.patch.object(rec, "install_runner", return_value=self.revision),
                mock.patch.object(rec, "fetch_skill_reference", return_value={}),
                mock.patch.object(rec, "reconcile_flow_experience_baseline", return_value={"status": "current"}),
                mock.patch.object(rec, "is_native_runner_mode", return_value=True),
                mock.patch.object(rec, "node_identity", return_value="fictional-gpu-a"),
                mock.patch.object(rec, "node_registry", return_value=self.registry),
                mock.patch.object(
                    rec,
                    "reconcile_workspace_repositories",
                    return_value={"schema": "opl_fleet_repository_readback.v1", "state": "CURRENT", "attention_count": 0, "repositories": []},
                ),
                mock.patch.object(rec, "collect_inventory", return_value={"schema": "codex_fleet_inventory.v1"}),
            ):
                receipt = rec.reconcile(report=False, install_required=False)
            self.assertEqual(receipt["state"], expected_state)
            self.assertEqual(receipt["drift"], expected_drift)
            notes_doc = json.loads((state_root / "reconcile-notes.json").read_text())
            has_advisory = any("workflow projection advisory" in n for n in notes_doc["notes"])
            self.assertEqual(has_advisory, expect_advisory)


if __name__ == "__main__":
    unittest.main()
