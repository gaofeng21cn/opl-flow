from __future__ import annotations

import json
from pathlib import Path
import re
import tempfile
import unittest

from scripts.verify import (
    CORE_TEST_MODULES,
    ROUTER_SKILL_IDS,
    check_required_files,
    check_plugin_json,
    check_workflow_policy,
    contract_test_modules,
)


REPO_ROOT = Path(__file__).resolve().parents[1]


class VerifyLaneTests(unittest.TestCase):
    def test_required_files_check_entrypoints_and_manifest_discovery(self) -> None:
        self.assertEqual(check_required_files(REPO_ROOT), [])
        with tempfile.TemporaryDirectory() as temp_dir:
            root = Path(temp_dir)
            (root / "contracts").mkdir()
            errors = check_required_files(root)
        missing = {error.removeprefix("missing ") for error in errors}
        for rel in (
            "opl-package.json",
            "contracts/workflow-policy.json",
            "profile/manifest.json",
            "templates/antigravity/baseline-manifest.json",
            "skills/opl-flow/SKILL.md",
            "scripts/opl_workflow.py",
            "scripts/fleet/__init__.py",
        ):
            self.assertIn(rel, missing, f"check_required_files must flag missing {rel}")

    def test_required_files_discovers_missing_manifest_target_and_bad_schema(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            root = Path(temp_dir)
            (root / "contracts").mkdir()
            (root / "contracts" / "bad.schema.json").write_text("{not json", encoding="utf-8")
            (root / "profile").mkdir()
            (root / "profile" / "manifest.json").write_text(
                json.dumps(
                    {
                        "runtime_profile": {"path": "templates/AGENTS.md"},
                        "authoring_source": {"path": "templates/TASTE.md"},
                        "modules": [{"path": "profile/modules/missing.md"}],
                    }
                ),
                encoding="utf-8",
            )
            errors = check_required_files(root)
        joined = "\n".join(errors)
        self.assertIn("invalid contract schema contracts/bad.schema.json", joined)
        self.assertIn("missing profile/modules/missing.md", joined)

    def test_plugin_exposes_only_three_router_skills(self) -> None:
        self.assertEqual(check_plugin_json(REPO_ROOT), [])

        discoverable = {
            path.relative_to(REPO_ROOT).as_posix()
            for path in (REPO_ROOT / "skills").rglob("SKILL.md")
        }
        expected = {
            f"skills/{skill_id}/SKILL.md" for skill_id in ROUTER_SKILL_IDS
        }
        self.assertEqual(discoverable, expected)

    def test_deepseek_adaptation_preserves_mit_provenance(self) -> None:
        notice = (REPO_ROOT / "THIRD_PARTY_NOTICES.md").read_text(encoding="utf-8")

        self.assertIn("https://github.com/deepseek-ai/deepseek-harness", notice)
        self.assertIn("141eb6fef83422698aef7a981029e843e8161534", notice)
        self.assertIn("Copyright (c) 2026 DeepSeek", notice)
        self.assertIn("MIT License", notice)

    def test_package_declares_apache_2_license_consistently(self) -> None:
        plugin = json.loads(
            (REPO_ROOT / ".codex-plugin" / "plugin.json").read_text(encoding="utf-8")
        )
        license_text = (REPO_ROOT / "LICENSE").read_text(encoding="utf-8")

        self.assertEqual(plugin["license"], "Apache-2.0")
        self.assertIn("Apache License", license_text)
        self.assertIn("Version 2.0, January 2004", license_text)
        self.assertIn("Licensed under the Apache License, Version 2.0", license_text)

    def test_full_lane_runs_the_complete_current_suite(self) -> None:
        core = contract_test_modules("core")

        self.assertEqual(core, CORE_TEST_MODULES)
        self.assertEqual(contract_test_modules("full"), core)
        with self.assertRaisesRegex(ValueError, "unknown verification lane: ops-kit"):
            contract_test_modules("ops-kit")

    def test_workflow_policy_validates_schema_and_rejects_unexpected_keys(self) -> None:
        errors = self.workflow_policy_errors_after(
            lambda policy: policy.update(installation_convergence={"carrier": "local"})
        )
        joined = "\n".join(errors)
        self.assertIn("unexpected property installation_convergence", joined)
        self.assertIn("workflow policy must not bind composition to a delivery carrier", errors)

    def test_workflow_policy_keeps_stop_guard_out_of_default_bundles(self) -> None:
        policy = json.loads(
            (REPO_ROOT / "contracts" / "workflow-policy.json").read_text(encoding="utf-8")
        )
        guard = next(item for item in policy["compatible_optional"] if item["id"] == "stop-that-shit")
        self.assertFalse(guard["online_install_default"])
        bundle = next(item for item in policy["capability_bundles"] if item["id"] == "task-boundary-guard")
        self.assertEqual(bundle["online_materialization"], "observe_only")
        self.assertEqual(bundle["readiness"]["absence_effect"], "optional_absent")

    def test_workflow_policy_fixes_task_boundary_modes_and_handoff(self) -> None:
        policy = json.loads(
            (REPO_ROOT / "contracts" / "workflow-policy.json").read_text(encoding="utf-8")
        )
        boundary = policy["task_boundary_policy"]
        self.assertEqual(
            boundary["stop_ladder"],
            ["user_request", "necessity", "reachable_evidence", "acceptance_dependency"],
        )
        self.assertEqual(
            [mode["id"] for mode in boundary["task_modes"]],
            ["answer", "review", "change", "monitor"],
        )
        self.assertEqual(
            boundary["production_change_handoff"],
            {
                "router_skill_id": "software-development",
                "reference": "references/delivery/production-change.md",
                "precondition": "stop_ladder_supported_reason_and_high_risk_mutation",
                "relationship": "stop_ladder_then_reference",
            },
        )
        self.assertEqual(
            boundary["repair_progress_policy"],
            {
                "known_breakpoint_next_action": "owner_side_repair_or_delivery_bridge",
                "proof_role": "tests_verify_after_repair",
                "green_without_breakpoint_movement": "not_progress",
                "post_event_transition": {
                    "breakpoint_unchanged": ["direct_fix", "delivery_bridge", "stop"],
                    "breakpoint_moved": ["proof", "acceptance", "complete"],
                    "proof_failed": ["direct_fix", "delivery_bridge", "stop"],
                    "external_blocker": ["stop"],
                },
                "wait_only_active": False,
                "stale_test_contract": "preserve_product_fix_update_test_contract",
            },
        )

    def test_workflow_policy_fixes_external_artifact_language_boundary(self) -> None:
        policy = json.loads(
            (REPO_ROOT / "contracts" / "workflow-policy.json").read_text(encoding="utf-8")
        )
        language = policy["external_artifact_language_policy"]

        self.assertEqual(
            language["consistency_scope"],
            [
                "agent_created_or_user_authorized_title",
                "agent_created_or_user_authorized_body",
                "agent_created_or_user_authorized_reply",
            ],
        )
        self.assertEqual(language["pre_write_gate"], "resolve_and_check_artifact_language")
        self.assertEqual(language["post_write_gate"], "fresh_readback_language_consistency")
        self.assertEqual(
            language["third_party_content"],
            "preserve_without_explicit_authority",
        )

    def test_workflow_policy_preserves_explicit_ponytail_skills(self) -> None:
        self.assertEqual(check_workflow_policy(REPO_ROOT), [])

        with tempfile.TemporaryDirectory() as temp_dir:
            repo_root = Path(temp_dir)
            contracts = repo_root / "contracts"
            contracts.mkdir()
            policy = json.loads(
                (REPO_ROOT / "contracts" / "workflow-policy.json").read_text(encoding="utf-8")
            )
            ponytail = next(item for item in policy["conflicts"] if item["id"] == "ponytail")
            ponytail["discovery_ids"].append("ponytail-audit")
            (contracts / "workflow-policy.json").write_text(
                f"{json.dumps(policy, indent=2)}\n",
                encoding="utf-8",
            )
            (contracts / "workflow-policy.schema.json").write_text(
                (REPO_ROOT / "contracts" / "workflow-policy.schema.json").read_text(encoding="utf-8"),
                encoding="utf-8",
            )

            errors = check_workflow_policy(repo_root)

        self.assertIn(
            "explicit Ponytail audit and review skills must remain outside workflow retirement",
            errors,
        )

        with tempfile.TemporaryDirectory() as temp_dir:
            repo_root = Path(temp_dir)
            contracts = repo_root / "contracts"
            contracts.mkdir()
            policy = json.loads(
                (REPO_ROOT / "contracts" / "workflow-policy.json").read_text(encoding="utf-8")
            )
            ponytail = next(item for item in policy["conflicts"] if item["id"] == "ponytail")
            ponytail["surface_kinds"].append("unknown_surface")
            (contracts / "workflow-policy.json").write_text(
                f"{json.dumps(policy, indent=2)}\n",
                encoding="utf-8",
            )
            (contracts / "workflow-policy.schema.json").write_text(
                (REPO_ROOT / "contracts" / "workflow-policy.schema.json").read_text(encoding="utf-8"),
                encoding="utf-8",
            )

            errors = check_workflow_policy(repo_root)

        self.assertTrue(any("surface_kinds" in err for err in errors))

    def test_workflow_policy_requires_canonical_github_authority(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            repo_root = Path(temp_dir)
            contracts = repo_root / "contracts"
            contracts.mkdir()
            policy = json.loads(
                (REPO_ROOT / "contracts" / "workflow-policy.json").read_text(encoding="utf-8")
            )
            mineru = next(
                item for item in policy["experience_baseline"]
                if item["id"] == "mineru-document-extractor"
            )
            mineru["source"] = "skills-manager:mineru"
            (contracts / "workflow-policy.json").write_text(
                f"{json.dumps(policy, indent=2)}\n",
                encoding="utf-8",
            )
            (contracts / "workflow-policy.schema.json").write_text(
                (REPO_ROOT / "contracts" / "workflow-policy.schema.json").read_text(encoding="utf-8"),
                encoding="utf-8",
            )

            errors = check_workflow_policy(repo_root)

        self.assertTrue(any("experience_baseline" in err and "source" in err for err in errors))

    def workflow_policy_errors_after(self, mutate) -> list[str]:
        with tempfile.TemporaryDirectory() as temp_dir:
            repo_root = Path(temp_dir)
            contracts = repo_root / "contracts"
            contracts.mkdir()
            policy = json.loads(
                (REPO_ROOT / "contracts" / "workflow-policy.json").read_text(encoding="utf-8")
            )
            mutate(policy)
            (contracts / "workflow-policy.json").write_text(
                f"{json.dumps(policy, indent=2)}\n",
                encoding="utf-8",
            )
            (contracts / "workflow-policy.schema.json").write_text(
                (REPO_ROOT / "contracts" / "workflow-policy.schema.json").read_text(encoding="utf-8"),
                encoding="utf-8",
            )

            return check_workflow_policy(repo_root)

    def test_workflow_policy_rejects_weakened_owner_migration_gate(self) -> None:
        errors = self.workflow_policy_errors_after(
            lambda policy: policy["task_owner_migration_policy"].update(
                native_handoff="authoritative"
            )
        )
        self.assertTrue(any("task_owner_migration_policy.native_handoff" in err for err in errors))

    def test_every_skill_requires_original_github_source(self) -> None:
        errors = self.workflow_policy_errors_after(
            lambda policy: next(
                item
                for item in policy["provides"]
                if item["kind"] == "codex_skill" and item["id"] == "opl-flow"
            ).update(source="package:opl-flow/skills/opl-flow")
        )
        self.assertTrue(any("provides" in err and "source" in err for err in errors))

    def test_ledger_supervisor_contract_rejects_delivery_and_provenance_regressions(self) -> None:
        mutations = (
            (
                "product_controller",
                lambda policy: policy["ledger_supervisor_policy"]
                ["event_driven_control_plane"].pop("product_controller"),
            ),
            (
                "resident_polling",
                lambda policy: policy["ledger_supervisor_policy"]
                ["event_driven_control_plane"]["product_controller"].update(
                    resident_polling=True,
                ),
            ),
            (
                "product_progress_polling",
                lambda policy: policy["ledger_supervisor_policy"]
                ["event_driven_control_plane"]["global_supervisor"].update(
                    product_progress_polling=True,
                ),
            ),
            (
                "periodic_schedule",
                lambda policy: policy["ledger_supervisor_policy"]["incremental_fast_path"]
                ["full_audit"].update(periodic_schedule=True),
            ),
            (
                "callback_events",
                lambda policy: policy["ledger_supervisor_policy"]
                ["event_driven_control_plane"]["executor"].update(
                    callback_events=["checkpoint", "terminal"],
                ),
            ),
            (
                "fallback.triggers",
                lambda policy: policy["ledger_supervisor_policy"]
                ["event_driven_control_plane"]["fallback"]["triggers"].append(
                    "scheduled_progress_scan"
                ),
            ),
            (
                "read_thread_calls",
                lambda policy: policy["ledger_supervisor_policy"]["incremental_fast_path"]
                ["no_change_budget"].update(read_thread_calls=1),
            ),
            (
                "wait_threads_calls",
                lambda policy: policy["ledger_supervisor_policy"]["incremental_fast_path"]
                ["no_change_budget"].update(wait_threads_calls=1),
            ),
            (
                "observation_fields",
                lambda policy: policy["ledger_supervisor_policy"]["incremental_fast_path"]
                ["thread_detection"]["observation_fields"].append("title"),
            ),
            (
                "backoff_field",
                lambda policy: policy["ledger_supervisor_policy"]["incremental_fast_path"]
                ["external_review"].update(backoff_field="next_authority_check_at"),
            ),
            (
                "newest_comment_order_assumption",
                lambda policy: policy["ledger_supervisor_policy"]["incremental_fast_path"]
                ["linear_detection"].update(newest_comment_order_assumption="newest_first"),
            ),
            (
                "repair_selection",
                lambda policy: policy["ledger_supervisor_policy"]
                ["linear_assignee_projection"].update(
                    repair_selection="all_issues_every_heartbeat",
                ),
            ),
            (
                "archived_history_policy",
                lambda policy: policy["ledger_supervisor_policy"]["bounded_executor_policy"].update(
                    archived_history_policy="resume_when_triggered",
                ),
            ),
            (
                "execution_modes",
                lambda policy: policy["ledger_supervisor_policy"]["execution_modes"].pop(
                    "backlog"
                ),
            ),
            (
                "eligible_classes",
                lambda policy: policy["ledger_supervisor_policy"]["execution_modes"]
                ["on_demand"].update(eligible_classes=["managed_objective"]),
            ),
            (
                "list_threads_max_limit",
                lambda policy: policy["ledger_supervisor_policy"]["native_owner_tools"].update(
                    list_threads_max_limit=100,
                ),
            ),
            (
                "cursor_advance_gate",
                lambda policy: policy["ledger_supervisor_policy"]["comment_delivery"].update(
                    cursor_advance_gate="destination_delivery_confirmed",
                ),
            ),
            (
                "automated_reply.first_line",
                lambda policy: policy["ledger_supervisor_policy"]["comment_delivery"]["automated_reply"].update(
                    first_line="Codex owner",
                ),
            ),
            (
                "empty_episode_result",
                lambda policy: policy["ledger_supervisor_policy"]["execution_integrity"].update(
                    empty_episode_result="completed",
                ),
            ),
            (
                "phase_a_order",
                lambda policy: policy["ledger_supervisor_policy"]["execution_integrity"].update(
                    phase_a_order="after_terminal_decision",
                ),
            ),
        )
        for expected_field, mutate in mutations:
            with self.subTest(field=expected_field):
                errors = self.workflow_policy_errors_after(mutate)
                self.assertTrue(
                    any(expected_field in err for err in errors),
                    f"expected schema error mentioning {expected_field}, got {errors}",
                )

    def test_every_skill_requires_safe_repository_relative_source_path(self) -> None:
        for invalid_path in ("../skills/opl-flow", "/skills/opl-flow", r"skills\opl-flow"):
            with self.subTest(source_path=invalid_path):
                errors = self.workflow_policy_errors_after(
                    lambda policy, value=invalid_path: next(
                        item
                        for item in policy["provides"]
                        if item["kind"] == "codex_skill" and item["id"] == "opl-flow"
                    ).update(source_path=value)
                )
                self.assertTrue(any("source_path" in err for err in errors))

    def test_agent_reach_accepts_optional_open_composition_metadata(self) -> None:
        errors = self.workflow_policy_errors_after(
            lambda policy: next(
                item
                for item in policy["experience_baseline"]
                if item["kind"] == "codex_skill" and item["id"] == "agent-reach"
            ).update(
                version_requirement=">=0.0.0",
            )
        )

        self.assertEqual(errors, [])

    def test_agent_reach_is_baseline_not_operational_dependency(self) -> None:
        errors = self.workflow_policy_errors_after(
            lambda policy: policy["requires"].append(
                next(
                    item
                    for item in policy["experience_baseline"]
                    if item["kind"] == "codex_skill" and item["id"] == "agent-reach"
                ).copy()
            )
        )

        self.assertIn(
            "agent-reach must not make the OPL Flow package operational dependency set",
            errors,
        )

    def test_software_development_router_stays_in_the_plugin_payload(self) -> None:
        errors = self.workflow_policy_errors_after(
            lambda policy: policy["provides"].remove(
                next(
                    item
                    for item in policy["provides"]
                    if item["kind"] == "codex_skill" and item["id"] == "software-development"
                )
            )
        )

        self.assertIn(
            "workflow policy provided Plugin and Skills must match the package payload",
            errors,
        )

    def test_capability_bundles_cover_each_member_once(self) -> None:
        errors = self.workflow_policy_errors_after(
            lambda policy: next(
                bundle
                for bundle in policy["capability_bundles"]
                if bundle["id"] == "office-authoring"
            )["member_refs"].remove("cli:officecli")
        )

        self.assertIn(
            "workflow policy capability bundles must cover every baseline and optional capability exactly once",
            errors,
        )

    def test_optional_capabilities_cannot_opt_into_default_or_full_offline_bundle(self) -> None:
        errors = self.workflow_policy_errors_after(
            lambda policy: next(
                item
                for item in policy["compatible_optional"]
                if item["id"] == "stop-that-shit"
            ).update(offline_bundle="full")
        )
        self.assertIn(
            "compatible optional capabilities must remain non-default and outside offline Full bundles",
            errors,
        )

    def test_experience_baseline_requires_lifecycle_metadata(self) -> None:
        errors = self.workflow_policy_errors_after(
            lambda policy: next(
                item
                for item in policy["experience_baseline"]
                if item["kind"] == "cli" and item["id"] == "gh-stack"
            ).pop("lifecycle_owner")
        )
        self.assertIn(
            "experience baseline items must be default-enabled and declare lifecycle metadata",
            errors,
        )

    def test_skill_source_schema_patterns_reject_non_github_and_unsafe_paths(self) -> None:
        schema = json.loads(
            (REPO_ROOT / "contracts" / "workflow-policy.schema.json").read_text(encoding="utf-8")
        )
        properties = (
            schema["$defs"]["capability"]["allOf"][0]["then"]["properties"]
        )
        source_pattern = properties["source"]["pattern"]
        path_pattern = properties["source_path"]["pattern"]

        self.assertIsNotNone(
            re.fullmatch(source_pattern, "https://github.com/Panniantong/Agent-Reach")
        )
        self.assertIsNone(re.fullmatch(source_pattern, "skills-manager:agent-reach"))
        self.assertIsNotNone(re.fullmatch(path_pattern, "agent_reach/skill"))
        self.assertIsNotNone(re.fullmatch(path_pattern, "."))
        for invalid_path in ("../skill", "/skill", r"skills\agent-reach"):
            with self.subTest(schema_source_path=invalid_path):
                self.assertIsNone(re.fullmatch(path_pattern, invalid_path))

    def test_responsibility_registry_schema_matches_incremental_fast_path_policy(self) -> None:
        schema = json.loads(
            (REPO_ROOT / "contracts" / "workflow-policy.schema.json").read_text(encoding="utf-8")
        )
        fast_path = schema["$defs"]["ledgerSupervisorPolicy"]["properties"]["incremental_fast_path"]

        self.assertIn("responsibility_registry", fast_path["required"])
        self.assertIn("responsibility_registry", fast_path["properties"])
        self.assertNotIn("responsibility_registry", fast_path["properties"]["thread_detection"])

if __name__ == "__main__":
    unittest.main()
