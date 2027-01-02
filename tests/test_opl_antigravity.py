from __future__ import annotations

import datetime
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch


REPO_ROOT = Path(__file__).resolve().parents[1]
SCRIPTS_DIR = REPO_ROOT / "scripts"
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

import opl_antigravity  # noqa: E402


class OplAntigravityTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory(prefix="opl-flow-agy-test-")
        self.root = Path(self._tmp.name)
        self.gemini_home = self.root / ".gemini"
        self.agents_home = self.root / ".agents"
        self.gemini_home.mkdir(parents=True, exist_ok=True)
        self.agents_home.mkdir(parents=True, exist_ok=True)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _seed_agy_fast_plugin(self, *, enabled: bool = True) -> Path:
        plugin_dir = self.gemini_home / "config" / "plugins" / "agy-fast"
        (plugin_dir / "rules").mkdir(parents=True, exist_ok=True)
        (plugin_dir / "plugin.json").write_text(json.dumps({"name": "agy-fast", "version": "0.3.0"}), encoding="utf-8")
        (plugin_dir / "rules" / "AGENTS.md").write_text("# agy-fast rules\n", encoding="utf-8")
        cfg_path = self.gemini_home / "config" / "config.json"
        cfg = json.loads(cfg_path.read_text(encoding="utf-8")) if cfg_path.is_file() else {}
        cfg.setdefault("plugins", {})["agy-fast"] = {"enabled": enabled}
        cfg_path.parent.mkdir(parents=True, exist_ok=True)
        cfg_path.write_text(json.dumps(cfg, indent=2), encoding="utf-8")
        return plugin_dir

    def _seed_codex_supervisor_plugin(self, *, version: str = "1.5.4") -> Path:
        sup_dir = self.gemini_home / "config" / "plugins" / "codex-supervisor"
        ctl_path = sup_dir / "skills" / "codex-supervisor" / "scripts" / "codex-ctl.mjs"
        ctl_path.parent.mkdir(parents=True, exist_ok=True)
        ctl_path.write_text("// stub ctl\n", encoding="utf-8")
        (sup_dir / "plugin.json").write_text(
            json.dumps({"name": "codex-supervisor", "version": version}),
            encoding="utf-8",
        )
        return sup_dir

    def _make_bundled_fixture_manifest(
        self,
        plugin_id: str,
        version: str,
        extra_files: dict[str, str],
    ) -> tuple[Path, dict]:
        fixture_root = self.root / f"fixture-{plugin_id}"
        bundle_dir = fixture_root / "assets" / "antigravity-plugins" / plugin_id
        bundle_dir.mkdir(parents=True, exist_ok=True)
        (bundle_dir / "plugin.json").write_text(
            json.dumps({"name": plugin_id, "version": version}, indent=2) + "\n",
            encoding="utf-8",
        )
        for rel, content in extra_files.items():
            path = bundle_dir / rel
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(content, encoding="utf-8")
        # Copy minimal template files referenced by baseline-manifest.json
        manifest = json.loads(json.dumps(opl_antigravity.load_baseline_manifest(REPO_ROOT)))
        for entry in manifest["plugins"]:
            if entry["id"] == plugin_id:
                entry["bundled_path"] = f"assets/antigravity-plugins/{plugin_id}"
            elif entry.get("bundled_path"):
                entry.pop("bundled_path", None)
        manifest_path = fixture_root / "templates" / "antigravity" / "baseline-manifest.json"
        manifest_path.parent.mkdir(parents=True, exist_ok=True)
        manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
        for rel in (
            *(r["template_path"] for r in manifest["rules"]),
            *(s["template_path"] for s in manifest["skills"] if s.get("source") == "bundled_template"),
        ):
            dst = fixture_root / rel
            dst.parent.mkdir(parents=True, exist_ok=True)
            dst.write_text((REPO_ROOT / rel).read_text(encoding="utf-8"), encoding="utf-8")
        return fixture_root, manifest

    def test_baseline_manifest_and_templates_are_valid(self) -> None:
        manifest = opl_antigravity.load_baseline_manifest(REPO_ROOT)
        self.assertEqual(manifest["schema"], "opl_flow_antigravity_baseline.v1")
        plugins_by_id = {p["id"]: p for p in manifest["plugins"]}
        self.assertIn("agy-fast", plugins_by_id)
        self.assertNotIn("bundled_path", plugins_by_id["agy-fast"])
        self.assertTrue(plugins_by_id["agy-fast"].get("install_command"))
        self.assertIn("codex-supervisor", plugins_by_id)
        self.assertFalse(plugins_by_id["codex-supervisor"]["required"])
        self.assertNotIn("bundled_path", plugins_by_id["codex-supervisor"])
        self.assertTrue(plugins_by_id["codex-supervisor"].get("install_command"))
        self.assertIn("gemini-supervisor", plugins_by_id)
        self.assertFalse(plugins_by_id["gemini-supervisor"]["required"])
        self.assertTrue(plugins_by_id["gemini-supervisor"].get("requires_gemini_app"))
        for rule in manifest["rules"]:
            tpl = REPO_ROOT / rule["template_path"]
            self.assertTrue(tpl.is_file(), f"missing template {tpl}")
            self.assertLess(tpl.stat().st_size, manifest["rule_budgets"]["warn_bytes"])
        gemini_tpl = (REPO_ROOT / "templates/antigravity/GEMINI.md").read_text(encoding="utf-8")
        self.assertIn("Antigravity 与执行代理自适应派活与分工原则", gemini_tpl)
        self.assertIn("按本机环境与效率优势自适应分包", gemini_tpl)
        self.assertIn("前端 UI 页面与样式代码", gemini_tpl)
        self.assertIn("长文文档/报告/README", gemini_tpl)
        self.assertIn("电脑/GUI 与浏览器操作", gemini_tpl)
        self.assertIn("高频交互式 debug", gemini_tpl)
        self.assertIn("直接主动委派 `codex-supervisor`", gemini_tpl)
        self.assertIn("前端页面代码落地", gemini_tpl)
        self.assertIn("主动监督进度、低轮询与超时止损拉回", gemini_tpl)
        dual = next(skill for skill in manifest["skills"] if skill["id"] == "opl-flow-dual-carrier")
        dual_tpl = (REPO_ROOT / dual["template_path"]).read_text(encoding="utf-8")
        self.assertIn("Host-adaptive & efficiency-based delegation", dual_tpl)
        self.assertIn("frontend UI pages & styling", dual_tpl)
        self.assertIn("interactive debugging", dual_tpl)
        self.assertIn("non-UI-only GPT/Codex split", dual_tpl)
        self.assertIn("frontend UI implementation/polish", dual_tpl)
        for skill in manifest["skills"]:
            if skill["source"] == "bundled_template":
                self.assertTrue((REPO_ROOT / skill["template_path"]).is_file())
        self.assertFalse((REPO_ROOT / "assets" / "antigravity-plugins" / "agy-fast").exists())
        self.assertFalse((REPO_ROOT / "assets" / "antigravity-plugins" / "codex-supervisor").exists())
        gem_bundled = REPO_ROOT / "assets" / "antigravity-plugins" / "gemini-supervisor"
        self.assertTrue((gem_bundled / "plugin.json").is_file())
        self.assertTrue((gem_bundled / "rules" / "AGENTS.md").is_file())
        gem_rules = (gem_bundled / "rules" / "AGENTS.md").read_text(encoding="utf-8")
        self.assertIn("frontend UI pages & styling", gem_rules)
        self.assertIn("long-form docs/reports/READMEs", gem_rules)
        self.assertIn("computer/GUI & browser automation", gem_rules)
        self.assertIn("interactive debugging", gem_rules)
        self.assertTrue((gem_bundled / "hooks" / "gemini-hook.mjs").is_file())
        self.assertTrue((gem_bundled / "skills" / "gemini-supervisor" / "scripts" / "gemini-ctl.mjs").is_file())

    def test_dry_run_makes_zero_mutations(self) -> None:
        self._seed_agy_fast_plugin()
        receipt = opl_antigravity.antigravity_apply(
            gemini_home=self.gemini_home,
            agents_home=self.agents_home,
            root=REPO_ROOT,
            dry_run=True,
            with_pretool_guard=True,
            with_weekly_audit=True,
            run_plugin_doctor=False,
        )
        self.assertTrue(receipt["dry_run"])
        self.assertIsNone(receipt["backup_dir"])
        self.assertFalse((self.gemini_home / "GEMINI.md").exists())
        self.assertFalse((self.gemini_home / "config/plugins/agy-fast/rules/AGENTS.local.md").exists())
        self.assertFalse((self.gemini_home / "config/skills/swarm-code-worker-brief/SKILL.md").exists())
        self.assertFalse((self.gemini_home / "config/skills/third-party-audit-triage/SKILL.md").exists())
        self.assertFalse((self.gemini_home / "config/skills/project-vision-and-gap-review/SKILL.md").exists())
        self.assertFalse((self.gemini_home / "config/skills/opl-flow-dual-carrier/SKILL.md").exists())
        self.assertFalse((self.gemini_home / "config/scripts/agy-pretool-guard.mjs").exists())
        self.assertFalse((self.gemini_home / "config/hooks.json").exists())
        self.assertFalse((self.gemini_home / "config/sidecars/weekly-agy-env-audit/sidecar.json").exists())

    def test_apply_fresh_home_is_idempotent_and_reaches_ready(self) -> None:
        cfg_path = self.gemini_home / "config/config.json"
        cfg_path.parent.mkdir()
        preferences = {"userSetting": {"keep": True}, "plugins": {"personal": {"enabled": False}}}
        cfg_path.write_text(json.dumps(preferences), encoding="utf-8")
        impeccable_src = self.agents_home / "skills" / "impeccable"
        impeccable_src.mkdir(parents=True, exist_ok=True)
        (impeccable_src / "SKILL.md").write_text("---\nname: impeccable\ndescription: ui\n---\n", encoding="utf-8")

        with patch.object(opl_antigravity, "_clone_plugin_repo", side_effect=AssertionError("unexpected network access")):
            fresh = opl_antigravity.antigravity_apply(
                gemini_home=self.gemini_home,
                agents_home=self.agents_home,
                root=REPO_ROOT,
                run_plugin_doctor=False,
            )
        # Unbundled agy-fast is not cloned offline; doctor reports degraded + install_command.
        self.assertEqual(fresh["doctor_readback"]["status"], "degraded")
        manifest = opl_antigravity.load_baseline_manifest(REPO_ROOT)
        agy_install_cmd = next(p["install_command"] for p in manifest["plugins"] if p["id"] == "agy-fast")
        self.assertTrue(any(agy_install_cmd in rec for rec in fresh["doctor_readback"]["recommended_actions"]))

        self._seed_agy_fast_plugin()
        with patch.object(opl_antigravity, "_clone_plugin_repo", side_effect=AssertionError("unexpected network access")):
            first = opl_antigravity.antigravity_apply(
                gemini_home=self.gemini_home,
                agents_home=self.agents_home,
                root=REPO_ROOT,
                run_plugin_doctor=False,
            )
        self.assertEqual(first["doctor_readback"]["status"], "ready")
        cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
        self.assertEqual(cfg["userSetting"], preferences["userSetting"])
        self.assertEqual(cfg["plugins"]["personal"], preferences["plugins"]["personal"])
        self.assertTrue(cfg["plugins"]["agy-fast"]["enabled"])
        gemini_md = (self.gemini_home / "GEMINI.md").read_text(encoding="utf-8")
        self.assertIn("<!-- OPL_FLOW_AGY_BASELINE_START -->", gemini_md)
        self.assertIn("高频终端与批量编辑微基线", gemini_md)
        self.assertFalse((self.gemini_home / "config/plugins/agy-fast/rules/AGENTS.local.md").exists())
        self.assertTrue((self.gemini_home / "config/skills/swarm-code-worker-brief/SKILL.md").is_file())
        self.assertTrue((self.gemini_home / "config/skills/third-party-audit-triage/SKILL.md").is_file())
        self.assertTrue((self.gemini_home / "config/skills/project-vision-and-gap-review/SKILL.md").is_file())
        self.assertTrue((self.gemini_home / "config/skills/opl-flow-dual-carrier/SKILL.md").is_file())
        impeccable_link = self.gemini_home / "config/skills/impeccable"
        self.assertTrue(impeccable_link.is_symlink())
        self.assertEqual(impeccable_link.resolve(), impeccable_src.resolve())

        second = opl_antigravity.antigravity_apply(
            gemini_home=self.gemini_home,
            agents_home=self.agents_home,
            root=REPO_ROOT,
            dry_run=False,
            run_plugin_doctor=False,
        )
        self.assertTrue(all(a["action"] == "unchanged" for a in second["actions"]))
        self.assertIsNone(second["backup_dir"])

    def test_missing_bundle_only_falls_back_when_network_install_is_allowed(self) -> None:
        manifest = opl_antigravity.load_baseline_manifest(REPO_ROOT)
        supervisor = next(plugin for plugin in manifest["plugins"] if plugin["id"] == "codex-supervisor")
        supervisor["bundled_path"] = "missing-payload"
        with (
            patch.object(opl_antigravity, "load_baseline_manifest", return_value=manifest),
            patch.object(opl_antigravity, "_install_codex_supervisor_plugin", return_value={"status": "failed"}) as install,
        ):
            for install_plugins in (False, True):
                opl_antigravity.antigravity_apply(
                    gemini_home=self.gemini_home,
                    root=REPO_ROOT,
                    install_plugins=install_plugins,
                    run_plugin_doctor=False,
                )
                if not install_plugins:
                    install.assert_not_called()
            install.assert_called_once_with(self.gemini_home.resolve(), supervisor["source"])

    def test_apply_preserves_custom_user_rules_and_refuses_overlapping_duplication(self) -> None:
        self._seed_agy_fast_plugin()
        # Case 1: Existing distinct user GEMINI.md -> preserved + backed up + managed block appended
        custom_intro = "Always respond in 中文.\n\n## My Private Rule\n- Keep my custom preference intact.\n"
        gemini_path = self.gemini_home / "GEMINI.md"
        gemini_path.write_text(custom_intro, encoding="utf-8")

        # Case 2: Unmarked user AGENTS.local.md stays untouched, while retired managed AGENTS.local.md is removed
        local_path = self.gemini_home / "config/plugins/agy-fast/rules/AGENTS.local.md"
        unmarked_user = "---\ntrigger: always_on\n---\n# My Personal agy-fast Notes\nCustom text.\n"
        local_path.write_text(unmarked_user, encoding="utf-8")

        receipt = opl_antigravity.antigravity_apply(
            gemini_home=self.gemini_home,
            agents_home=self.agents_home,
            root=REPO_ROOT,
            dry_run=False,
            run_plugin_doctor=False,
        )
        actions = {a["target"]: a for a in receipt["actions"]}
        self.assertEqual(actions["rule:global_gemini_rules"]["action"], "append_managed_block")
        self.assertNotIn("rule:agy_fast_local_overrides", actions)
        self.assertTrue(receipt["backups"])
        self.assertTrue(Path(receipt["backups"][0]).is_file())

        updated_gemini = gemini_path.read_text(encoding="utf-8")
        self.assertIn("Keep my custom preference intact.", updated_gemini)
        self.assertIn("<!-- OPL_FLOW_AGY_BASELINE_START -->", updated_gemini)
        self.assertEqual(local_path.read_text(encoding="utf-8"), unmarked_user)

        # Case 3: Legacy managed-only AGENTS.local.md is cleanly retired and backed up
        local_path.write_text(
            "---\ntrigger: always_on\n---\n<!-- OPL_FLOW_AGY_BASELINE_START -->\nOld overrides\n<!-- OPL_FLOW_AGY_BASELINE_END -->\n",
            encoding="utf-8",
        )
        retire_receipt = opl_antigravity.antigravity_apply(
            gemini_home=self.gemini_home,
            agents_home=self.agents_home,
            root=REPO_ROOT,
            dry_run=False,
            run_plugin_doctor=False,
        )
        retire_actions = {a["target"]: a for a in retire_receipt["actions"]}
        self.assertEqual(retire_actions["rule:agy_fast_local_overrides"]["action"], "removed_retired")
        self.assertFalse(local_path.exists())

        # Case 4: Existing unmarked GEMINI.md with overlapping section -> merge_required, untouched!
        overlap_gemini = "## AntiGravity 执行进度与工具摘要规范 (Custom)\nMy custom rule.\n"
        gemini_path.write_text(overlap_gemini, encoding="utf-8")
        overlap_receipt = opl_antigravity.antigravity_apply(
            gemini_home=self.gemini_home,
            agents_home=self.agents_home,
            root=REPO_ROOT,
            dry_run=False,
            run_plugin_doctor=False,
        )
        overlap_actions = {a["target"]: a for a in overlap_receipt["actions"]}
        self.assertEqual(overlap_actions["rule:global_gemini_rules"]["action"], "merge_required")
        self.assertEqual(gemini_path.read_text(encoding="utf-8"), overlap_gemini)

    def test_weekly_audit_sidecar_is_readonly_no_wildcards_and_never_auto_enabled(self) -> None:
        self._seed_agy_fast_plugin()
        cfg_path = self.gemini_home / "config" / "config.json"
        cfg_before = json.loads(cfg_path.read_text(encoding="utf-8"))

        with patch.object(opl_antigravity, "_is_gemini_app_installed", return_value=False):
            receipt = opl_antigravity.antigravity_apply(
                gemini_home=self.gemini_home,
                agents_home=self.agents_home,
                root=REPO_ROOT,
                dry_run=False,
                with_weekly_audit=True,
                cron_tz="Asia/Shanghai",
                schedule="0 9 * * 1",
                run_plugin_doctor=False,
            )
        cfg_after = json.loads(cfg_path.read_text(encoding="utf-8"))
        self.assertEqual(cfg_after, cfg_before)
        sidecar_path = self.gemini_home / "config/sidecars/weekly-agy-env-audit/sidecar.json"
        self.assertTrue(sidecar_path.is_file())
        sidecar = json.loads(sidecar_path.read_text(encoding="utf-8"))
        self.assertEqual(sidecar["builtin"], "schedule")
        self.assertEqual(sidecar["restart_policy"], "always")
        self.assertEqual(sidecar["args"][0], "CRON_TZ=Asia/Shanghai 0 9 * * 1")
        self.assertIn("--", sidecar["args"])
        prompt = sidecar["args"][-1]
        self.assertIn("agent-session-vault", prompt)
        self.assertIn("back to opl-flow", prompt)
        grants = sidecar["agent_permissions"]["access_grants"]
        for bad in ("command(*)", "read_file(*)", "read_file(/)", "write_file(*)", "mcp(*)"):
            self.assertNotIn(bad, grants)
        self.assertFalse(any(g.startswith("write_file(") for g in grants))
        self.assertTrue(receipt["doctor_readback"]["planes"]["optional_enhancements"]["weekly_audit_sidecar_present"])

    def test_doctor_flags_duplicate_web_skill_and_parses_telemetry(self) -> None:
        self._seed_agy_fast_plugin()
        cfg_path = self.gemini_home / "config" / "config.json"
        cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
        cfg["plugins"]["modern-web-guidance-plugin"] = {"enabled": True}
        cfg_path.write_text(json.dumps(cfg), encoding="utf-8")

        dup_dir = self.gemini_home / "config/skills/modern-web-guidance"
        dup_dir.mkdir(parents=True, exist_ok=True)

        # Synthetic recent main session + swarm worker transcripts
        now_iso = datetime.datetime.now(datetime.timezone.utc).isoformat().replace("+00:00", "Z")
        main_log = self.gemini_home / "antigravity/brain/conv-main/.system_generated/logs/transcript_full.jsonl"
        main_log.parent.mkdir(parents=True, exist_ok=True)
        main_log.write_text(
            "\n".join(
                [
                    json.dumps({"type": "SYSTEM_MESSAGE", "created_at": now_iso, "content": "[agy-fast] snapshot"}),
                    json.dumps({"type": "USER_INPUT", "created_at": now_iso, "content": "hi"}),
                    json.dumps(
                        {
                            "type": "PLANNER_RESPONSE",
                            "created_at": now_iso,
                            "input_tokens": 100,
                            "cache_read_tokens": 900,
                            "tool_calls": [
                                {
                                    "name": "mcp_agy-fast_fast_run_checks",
                                    "args": {"commands": [{"command": "echo ok"}], "outputMode": "full"},
                                },
                                {
                                    "name": "run_command",
                                    "args": {"CommandLine": "python3 - <<'PY'\nprint('big')\nPY"},
                                },
                            ],
                        }
                    ),
                    json.dumps({"type": "GENERIC", "created_at": now_iso, "content": "Checks: 1/1 passed [truncated: 100B]"}),
                    json.dumps({"type": "GENERIC", "created_at": now_iso, "content": "output was truncated to output.txt"}),
                ]
            )
            + "\n",
            encoding="utf-8",
        )

        report = opl_antigravity.antigravity_doctor(
            gemini_home=self.gemini_home,
            agents_home=self.agents_home,
            root=REPO_ROOT,
            days=7,
            run_plugin_doctor=False,
        )
        self.assertEqual(report["status"], "degraded")
        self.assertEqual(len(report["planes"]["experience_baseline"]["duplicates"]), 1)
        self.assertEqual(report["telemetry"]["roles"]["main"]["cache_hit_rate"], 90.0)
        self.assertEqual(report["telemetry"]["top_spills"].get("cmd:python3"), 1)
        rc = report["telemetry"]["agy_fast"]["run_checks"]
        self.assertEqual(rc["calls"], 1)
        self.assertEqual(rc["single_command_calls"], 1)
        self.assertEqual(rc["full_mode_calls"], 1)
        self.assertEqual(rc["budget_truncated_calls"], 1)
        self.assertEqual(report["telemetry"]["agy_fast"]["session_start_new_main_hit"], 1)

    def test_with_pretool_guard_merges_safely_and_is_idempotent(self) -> None:
        self._seed_agy_fast_plugin()
        hooks_path = self.gemini_home / "config" / "hooks.json"
        hooks_path.parent.mkdir(parents=True, exist_ok=True)
        existing_hooks = {"custom-user-hook": {"Stop": [{"command": "echo done"}]}}
        hooks_path.write_text(json.dumps(existing_hooks, indent=2) + "\n", encoding="utf-8")

        first = opl_antigravity.antigravity_apply(
            gemini_home=self.gemini_home,
            agents_home=self.agents_home,
            root=REPO_ROOT,
            dry_run=False,
            with_pretool_guard=True,
            run_plugin_doctor=False,
        )
        actions = {a["target"]: a["action"] for a in first["actions"]}
        self.assertEqual(actions["pretool_guard:script"], "create")
        self.assertEqual(actions["pretool_guard:hooks"], "merge_update")
        guard_script = self.gemini_home / "config/scripts/agy-pretool-guard.mjs"
        self.assertTrue(guard_script.is_file())
        self.assertTrue(os.access(guard_script, os.X_OK))
        merged = json.loads(hooks_path.read_text(encoding="utf-8"))
        self.assertEqual(merged["custom-user-hook"], existing_hooks["custom-user-hook"])
        self.assertIn("agy-env-pretool-guard", merged)
        self.assertTrue(first["doctor_readback"]["planes"]["optional_enhancements"]["pretool_guard_present"])

        second = opl_antigravity.antigravity_apply(
            gemini_home=self.gemini_home,
            agents_home=self.agents_home,
            root=REPO_ROOT,
            dry_run=False,
            with_pretool_guard=True,
            run_plugin_doctor=False,
        )
        second_actions = {a["target"]: a["action"] for a in second["actions"]}
        self.assertEqual(second_actions["pretool_guard:script"], "unchanged")
        self.assertEqual(second_actions["pretool_guard:hooks"], "unchanged")
        self.assertTrue(all(a["action"] in ("unchanged", "absent_optional") for a in second["actions"]))
        self.assertIsNone(second["backup_dir"])

    def test_opl_workflow_cli_routes_antigravity_without_instance(self) -> None:
        self._seed_agy_fast_plugin()
        proc = subprocess.run(
            [
                sys.executable,
                str(REPO_ROOT / "scripts" / "opl_workflow.py"),
                "antigravity",
                "doctor",
                "--gemini-home",
                str(self.gemini_home),
                "--agents-home",
                str(self.agents_home),
                "--days",
                "0",
                "--skip-plugin-doctor",
                "--json",
            ],
            cwd=REPO_ROOT,
            check=False,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        payload = json.loads(proc.stdout)
        self.assertEqual(payload["schema"], "opl_flow_antigravity_doctor.v1")

    def test_doctor_and_dry_run_cover_codex_supervisor_plugin(self) -> None:
        self._seed_agy_fast_plugin()
        before = opl_antigravity.antigravity_doctor(
            gemini_home=self.gemini_home,
            agents_home=self.agents_home,
            root=REPO_ROOT,
            days=0,
            run_plugin_doctor=False,
        )
        opt_before = before["planes"]["optional_enhancements"]
        self.assertFalse(opt_before["codex_supervisor_installed"])
        self.assertFalse(opt_before["codex_supervisor_enabled"])
        self.assertIsNone(opt_before["codex_supervisor_version"])
        self.assertFalse(opt_before["codex_supervisor_ctl_present"])

        dry = opl_antigravity.antigravity_apply(
            gemini_home=self.gemini_home,
            agents_home=self.agents_home,
            root=REPO_ROOT,
            dry_run=True,
            install_plugins=True,
            run_plugin_doctor=False,
        )
        dry_actions = {a["target"]: a["action"] for a in dry["actions"]}
        self.assertEqual(dry_actions["plugin:codex-supervisor"], "would_install")

        self._seed_codex_supervisor_plugin(version="1.5.4")
        bundled_sup_ver = "1.5.4"

        applied = opl_antigravity.antigravity_apply(
            gemini_home=self.gemini_home,
            agents_home=self.agents_home,
            root=REPO_ROOT,
            dry_run=False,
            install_plugins=True,
            run_plugin_doctor=False,
        )
        applied_actions = {a["target"]: a["action"] for a in applied["actions"]}
        self.assertEqual(applied_actions["plugin:codex-supervisor"], "unchanged")
        opt_after = applied["doctor_readback"]["planes"]["optional_enhancements"]
        self.assertTrue(opt_after["codex_supervisor_installed"])
        self.assertTrue(opt_after["codex_supervisor_enabled"])
        self.assertEqual(opt_after["codex_supervisor_version"], bundled_sup_ver)
        self.assertIsNone(opt_after["codex_supervisor_bundled_version"])
        self.assertFalse(opt_after["codex_supervisor_outdated"])
        self.assertTrue(opt_after["codex_supervisor_ctl_present"])
        self.assertIn("codex-supervisor", applied["doctor_readback"]["planes"]["runtime_surface"]["enabled_plugins"])
        self.assertEqual(applied["doctor_readback"]["status"], "ready")

        cfg_path = self.gemini_home / "config" / "config.json"
        cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
        cfg["plugins"]["codex-supervisor"] = {"enabled": False}
        cfg_path.write_text(json.dumps(cfg, indent=2), encoding="utf-8")

        disabled_report = opl_antigravity.antigravity_doctor(
            gemini_home=self.gemini_home,
            agents_home=self.agents_home,
            root=REPO_ROOT,
            days=0,
            run_plugin_doctor=False,
        )
        self.assertEqual(disabled_report["status"], "ready")
        self.assertFalse(disabled_report["planes"]["optional_enhancements"]["codex_supervisor_enabled"])
        self.assertNotIn("codex-supervisor", disabled_report["planes"]["runtime_surface"]["enabled_plugins"])
        self.assertTrue(any("codex-supervisor" in f for f in disabled_report["findings"]))

    def test_doctor_ignores_shared_agents_web_skill_and_parses_codex_compaction_telemetry(self) -> None:
        self._seed_agy_fast_plugin()
        cfg_path = self.gemini_home / "config" / "config.json"
        cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
        cfg["plugins"]["modern-web-guidance-plugin"] = {"enabled": True}
        cfg_path.write_text(json.dumps(cfg), encoding="utf-8")

        agents_shared = self.agents_home / "skills" / "modern-web-guidance"
        agents_shared.mkdir(parents=True, exist_ok=True)
        (agents_shared / "SKILL.md").write_text("---\nname: modern-web-guidance\ndescription: web\n---\n", encoding="utf-8")

        now_iso = datetime.datetime.now(datetime.timezone.utc).isoformat().replace("+00:00", "Z")
        main_log = self.gemini_home / "antigravity/brain/conv-codex/.system_generated/logs/transcript_full.jsonl"
        main_log.parent.mkdir(parents=True, exist_ok=True)
        main_log.write_text(
            "\n".join(
                [
                    json.dumps({"type": "USER_INPUT", "created_at": now_iso, "content": "run codex"}),
                    json.dumps(
                        {
                            "type": "PLANNER_RESPONSE",
                            "created_at": now_iso,
                            "input_tokens": 50000,
                            "cache_read_tokens": 350000,
                            "tool_calls": [
                                {"name": "run_command", "args": {"CommandLine": "node $CTL status thr-1"}},
                                {"name": "run_command", "args": {"CommandLine": "node $CTL status thr-1"}},
                                {"name": "run_command", "args": {"CommandLine": "node $CTL status thr-1"}},
                            ],
                        }
                    ),
                    json.dumps(
                        {
                            "type": "PLANNER_RESPONSE",
                            "created_at": now_iso,
                            "input_tokens": 10000,
                            "cache_read_tokens": 90000,
                            "tool_calls": [],
                        }
                    ),
                    json.dumps({"type": "SYSTEM_MESSAGE", "created_at": now_iso, "content": '{"wakeup":"turn_completed"}'}),
                ]
            )
            + "\n",
            encoding="utf-8",
        )

        report = opl_antigravity.antigravity_doctor(
            gemini_home=self.gemini_home,
            agents_home=self.agents_home,
            root=REPO_ROOT,
            days=7,
            run_plugin_doctor=False,
        )
        dups = report["planes"]["experience_baseline"]["duplicates"]
        self.assertEqual(dups, [])
        self.assertFalse(any(str(agents_shared.resolve()) in a for a in report["recommended_actions"]))
        main_role = report["telemetry"]["roles"]["main"]
        self.assertEqual(main_role["turns_ge_300k"], 1)
        self.assertEqual(main_role["compactions"], 1)
        codex_tel = report["telemetry"]["codex_supervisor"]
        self.assertEqual(codex_tel["calls"], 3)
        self.assertEqual(codex_tel["poll_bursts"], 1)
        self.assertEqual(codex_tel["wakeups"].get("turn_completed"), 1)

    def test_pretool_guard_rewrites_validate_and_tailed_checks_but_preserves_inspect(self) -> None:
        guard = REPO_ROOT / "templates/antigravity/agy-pretool-guard.mjs"

        def run_guard(payload: dict) -> dict:
            proc = subprocess.run(
                ["node", str(guard)],
                input=json.dumps(payload),
                text=True,
                capture_output=True,
                check=True,
            )
            return json.loads(proc.stdout.strip())

        r1 = run_guard(
            {
                "toolCall": {
                    "name": "mcp_agy-fast_fast_run_checks",
                    "args": {
                        "outputMode": "full",
                        "commands": [
                            {"command": "npm run validate:product-boundary"},
                            {"command": "npm run test:source 2>&1 | tail -n 80"},
                        ],
                    },
                }
            }
        )
        self.assertEqual(r1["decision"], "allow")
        self.assertEqual(r1["overwrite"]["outputMode"], "compact")

        r2 = run_guard(
            {
                "toolCall": {
                    "name": "mcp_agy-fast_fast_run_checks",
                    "args": {"outputMode": "full", "commands": [{"command": "bash scripts/verify.sh core"}]},
                }
            }
        )
        self.assertEqual(r2["decision"], "allow")
        self.assertEqual(r2["overwrite"]["outputMode"], "compact")

        r3 = run_guard(
            {
                "toolCall": {
                    "name": "mcp_agy-fast_fast_run_checks",
                    "args": {
                        "outputMode": "full",
                        "commands": [
                            {"command": "git status --short"},
                            {"command": "cat foo.txt | head -n 20"},
                        ],
                    },
                }
            }
        )
        self.assertEqual(r3["decision"], "allow")
        self.assertNotIn("overwrite", r3)

        r4 = run_guard({"toolCall": {"name": "run_command", "args": {"CommandLine": "brew update"}}})
        self.assertEqual(r4["decision"], "deny")

        r5 = run_guard(
            {
                "toolCall": {
                    "name": "mcp_agy-fast_fast_run_checks",
                    "args": {
                        "outputMode": "full",
                        "commands": [
                            {"command": "node tools/validate-instance-profile.mjs"},
                            {"command": "python3 scripts/validate_boundaries.py"},
                        ],
                    },
                }
            }
        )
        self.assertEqual(r5["decision"], "allow")
        self.assertEqual(r5["overwrite"]["outputMode"], "compact")

        r6 = run_guard(
            {
                "toolCall": {
                    "name": "mcp_agy-fast_fast_run_checks",
                    "args": {
                        "outputMode": "full",
                        "commands": [
                            {"command": "export CARGO_TARGET_DIR=/tmp/target && cargo test --workspace"},
                            {"command": "set -euo pipefail && .venv/bin/python -m pytest -q"},
                            {"command": "uv run ruff check ."},
                            {"command": "make test"},
                        ],
                    },
                }
            }
        )
        self.assertEqual(r6["decision"], "allow")
        self.assertEqual(r6["overwrite"]["outputMode"], "compact")

        # Read-only diagnostic probes must NOT be falsely rewritten
        for diag_cmd in (
            "python3 - <<'PY'\nprint('ok')\nPY",
            "gh pr view 327 --json mergeStateStatus",
            "ssh -o BatchMode=yes host 'uname -a'",
        ):
            r_diag = run_guard(
                {
                    "toolCall": {
                        "name": "mcp_agy-fast_fast_run_checks",
                        "args": {"outputMode": "full", "commands": [{"command": diag_cmd}]},
                    }
                }
            )
            self.assertEqual(r_diag["decision"], "allow")
            self.assertNotIn("overwrite", r_diag)

    def test_stamp_baseline_since_window_dual_model_and_mcp_drift(self) -> None:
        self._seed_agy_fast_plugin()
        cfg_dir = self.gemini_home / "config"
        (cfg_dir / "mcp_config.json").write_text(
            json.dumps({"mcpServers": {"mailx": {"command": "mailx-mcp"}}}),
            encoding="utf-8",
        )
        legacy_mcp = self.gemini_home / "antigravity" / "mcp_config.json"
        legacy_mcp.parent.mkdir(parents=True, exist_ok=True)
        legacy_mcp.write_text(
            json.dumps(
                {
                    "mcpServers": {
                        "mailx": {"command": "mailx-mcp"},
                        "opl-remote-compute": {"command": "remote-compute-mcp.sh"},
                    }
                }
            ),
            encoding="utf-8",
        )

        # Fallback to rolling days when baseline file is absent
        fallback_rep = opl_antigravity.antigravity_doctor(
            gemini_home=self.gemini_home,
            agents_home=self.agents_home,
            root=REPO_ROOT,
            days=7,
            since_last_optimization=True,
            run_plugin_doctor=False,
        )
        self.assertEqual(fallback_rep["telemetry"]["window"]["mode"], "rolling_days")
        self.assertIn("opl-remote-compute", fallback_rep["planes"]["optional_enhancements"]["mcp_config_drift"])
        self.assertTrue(any("MCP config drift" in f for f in fallback_rep["findings"]))

        # Stamp baseline between old and new steps
        now = datetime.datetime.now(datetime.timezone.utc)
        old_iso = (now - datetime.timedelta(hours=4)).isoformat().replace("+00:00", "Z")
        base_iso = (now - datetime.timedelta(hours=2)).isoformat().replace("+00:00", "Z")
        new_iso = (now - datetime.timedelta(hours=1)).isoformat().replace("+00:00", "Z")
        stamp = opl_antigravity.stamp_workflow_baseline(
            gemini_home=self.gemini_home,
            at=base_iso,
            note="unit-test",
        )
        self.assertEqual(stamp["status"], "stamped")

        conv_log = self.gemini_home / "antigravity/brain/conv-dm/.system_generated/logs/transcript_full.jsonl"
        conv_log.parent.mkdir(parents=True, exist_ok=True)
        conv_log.write_text(
            "\n".join(
                [
                    json.dumps({"type": "USER_INPUT", "created_at": old_iso, "content": "old"}),
                    json.dumps({"type": "PLANNER_RESPONSE", "created_at": old_iso, "model": "gemini-4-neon-xhigh", "input_tokens": 9000, "cache_read_tokens": 1000, "tool_calls": []}),
                    json.dumps({"type": "PLANNER_RESPONSE", "created_at": new_iso, "model": "gemini-4-neon-xhigh", "input_tokens": 2000, "cache_read_tokens": 18000, "tool_calls": [{"name": "exit_plan_mode", "args": {}}]}),
                    json.dumps({"type": "PLANNER_RESPONSE", "created_at": new_iso, "model": "gemini-4-hydrogen-xhigh", "input_tokens": 25000, "cache_read_tokens": 5000, "tool_calls": []}),
                    json.dumps({"type": "SYSTEM_MESSAGE", "created_at": new_iso, "content": "[plan review] due"}),
                ]
            )
            + "\n",
            encoding="utf-8",
        )

        rep = opl_antigravity.antigravity_doctor(
            gemini_home=self.gemini_home,
            agents_home=self.agents_home,
            root=REPO_ROOT,
            days=7,
            since_last_optimization=True,
            run_plugin_doctor=False,
        )
        self.assertEqual(rep["telemetry"]["window"]["mode"], "since_last_optimization")
        self.assertEqual(rep["telemetry"]["roles"]["main"]["turns"], 2)
        dm = rep["telemetry"]["dual_model"]
        self.assertEqual(dm["model_switches"], 1)
        self.assertEqual(dm["cold_switches"], 1)
        self.assertEqual(dm["exit_plan_mode_calls"], 1)
        self.assertEqual(dm["plan_review_handbacks"], 1)

    def test_weekly_audit_sidecar_auto_optimize_mode(self) -> None:
        self._seed_agy_fast_plugin()
        receipt = opl_antigravity.antigravity_apply(
            gemini_home=self.gemini_home,
            agents_home=self.agents_home,
            root=REPO_ROOT,
            dry_run=False,
            with_weekly_audit=True,
            auto_optimize=True,
            run_plugin_doctor=False,
        )
        sidecar_path = self.gemini_home / "config/sidecars/weekly-agy-env-audit/sidecar.json"
        sidecar = json.loads(sidecar_path.read_text(encoding="utf-8"))
        self.assertIn("gh pr merge --merge --delete-branch", sidecar["args"][-1])
        self.assertIn("command(gh pr merge --merge --delete-branch)", sidecar["agent_permissions"]["access_grants"])
        self.assertIn(REPO_ROOT.resolve().as_uri(), sidecar["agent_permissions"]["workspace_uris"])
        self.assertTrue(receipt["doctor_readback"]["planes"]["optional_enhancements"]["weekly_audit_sidecar_present"])

    def test_bundled_plugin_upgrade_preserves_local_overrides_and_never_downgrades(self) -> None:
        fixture_root, _ = self._make_bundled_fixture_manifest(
            "agy-fast",
            "0.4.1",
            {
                "dist/benchmark.mjs": "// bench\n",
                "dist/updater.mjs": "// updater\n",
                "rules/AGENTS.md": "# agy-fast\n",
            },
        )
        opl_antigravity.antigravity_apply(
            gemini_home=self.gemini_home,
            agents_home=self.agents_home,
            root=fixture_root,
            dry_run=False,
            run_plugin_doctor=False,
        )
        agy_dir = self.gemini_home / "config" / "plugins" / "agy-fast"
        bundled_ver = "0.4.1"

        (agy_dir / "plugin.json").write_text(
            json.dumps({"name": "agy-fast", "version": "0.3.4"}, indent=2) + "\n",
            encoding="utf-8",
        )
        for rel in ("dist/benchmark.mjs", "dist/updater.mjs"):
            (agy_dir / rel).unlink(missing_ok=True)
        custom_mcp = json.dumps({"mcpServers": {"fast": {"custom": True}}}, indent=2) + "\n"
        custom_local = "# My Personal Override\nKeep intact.\n"
        update_state = json.dumps({"knownTagCommits": {"v0.3.4": "abc"}}, indent=2) + "\n"
        (agy_dir / "mcp_config.json").write_text(custom_mcp, encoding="utf-8")
        (agy_dir / "rules" / "AGENTS.local.md").write_text(custom_local, encoding="utf-8")
        (agy_dir / "update-state.json").write_text(update_state, encoding="utf-8")

        doc = opl_antigravity.antigravity_doctor(
            gemini_home=self.gemini_home,
            agents_home=self.agents_home,
            root=fixture_root,
            days=0,
            run_plugin_doctor=False,
        )
        self.assertEqual(doc["status"], "ready")
        eb = doc["planes"]["experience_baseline"]
        self.assertEqual(eb["agy_fast_version"], "0.3.4")
        self.assertEqual(eb["agy_fast_bundled_version"], bundled_ver)
        self.assertTrue(eb["agy_fast_outdated"])
        self.assertTrue(any("0.3.4" in f and str(bundled_ver) in f for f in doc["findings"]))
        self.assertTrue(any("apply" in a for a in doc["recommended_actions"]))

        dry = opl_antigravity.antigravity_apply(
            gemini_home=self.gemini_home,
            agents_home=self.agents_home,
            root=fixture_root,
            dry_run=True,
            run_plugin_doctor=False,
        )
        dry_agy = next(a for a in dry["actions"] if a["target"] == "plugin:agy-fast")
        self.assertEqual(dry_agy["action"], "would_upgrade")
        self.assertEqual(dry_agy["from_version"], "0.3.4")
        self.assertEqual(dry_agy["to_version"], bundled_ver)
        self.assertFalse((agy_dir / "dist" / "benchmark.mjs").exists())

        upg = opl_antigravity.antigravity_apply(
            gemini_home=self.gemini_home,
            agents_home=self.agents_home,
            root=fixture_root,
            dry_run=False,
            run_plugin_doctor=False,
        )
        upg_agy = next(a for a in upg["actions"] if a["target"] == "plugin:agy-fast")
        self.assertEqual(upg_agy["action"], "upgraded")
        self.assertEqual(upg_agy["detail"]["from_version"], "0.3.4")
        self.assertEqual(upg_agy["detail"]["to_version"], bundled_ver)
        self.assertEqual(opl_antigravity._read_plugin_version(agy_dir), bundled_ver)
        self.assertTrue((agy_dir / "dist" / "benchmark.mjs").is_file())
        self.assertTrue((agy_dir / "dist" / "updater.mjs").is_file())
        self.assertTrue(upg["backups"])
        self.assertEqual((agy_dir / "mcp_config.json").read_text(encoding="utf-8"), custom_mcp)
        self.assertEqual((agy_dir / "rules" / "AGENTS.local.md").read_text(encoding="utf-8"), custom_local)
        self.assertEqual((agy_dir / "update-state.json").read_text(encoding="utf-8"), update_state)
        self.assertFalse(upg["doctor_readback"]["planes"]["experience_baseline"]["agy_fast_outdated"])

        idem = opl_antigravity.antigravity_apply(
            gemini_home=self.gemini_home,
            agents_home=self.agents_home,
            root=fixture_root,
            dry_run=False,
            run_plugin_doctor=False,
        )
        idem_agy = next(a for a in idem["actions"] if a["target"] == "plugin:agy-fast")
        self.assertEqual(idem_agy["action"], "unchanged")
        self.assertIsNone(idem["backup_dir"])

        (agy_dir / "plugin.json").write_text(
            json.dumps({"name": "agy-fast", "version": "9.9.9"}, indent=2) + "\n",
            encoding="utf-8",
        )
        newer = opl_antigravity.antigravity_apply(
            gemini_home=self.gemini_home,
            agents_home=self.agents_home,
            root=fixture_root,
            dry_run=False,
            run_plugin_doctor=False,
        )
        newer_agy = next(a for a in newer["actions"] if a["target"] == "plugin:agy-fast")
        self.assertEqual(newer_agy["action"], "unchanged")
        self.assertEqual(opl_antigravity._read_plugin_version(agy_dir), "9.9.9")

    def test_codex_supervisor_outdated_detection_and_upgrade_to_bundled_latest(self) -> None:
        fixture_root, _ = self._make_bundled_fixture_manifest(
            "codex-supervisor",
            "1.5.4",
            {
                "lib/toml.mjs": "// toml\n",
                "lib/draft-selection.mjs": "// draft\n",
                "assets/mascot.png": "png",
                "sidecars/codex_panel/index.html": "<html></html>\n",
            },
        )
        opl_antigravity.antigravity_apply(
            gemini_home=self.gemini_home,
            agents_home=self.agents_home,
            root=fixture_root,
            dry_run=False,
            run_plugin_doctor=False,
        )
        sup_dir = self.gemini_home / "config" / "plugins" / "codex-supervisor"
        bundled_ver = "1.5.4"

        (sup_dir / "plugin.json").write_text(
            json.dumps({"name": "codex-supervisor", "version": "1.5.2"}, indent=2) + "\n",
            encoding="utf-8",
        )
        (sup_dir / "lib" / "toml.mjs").unlink(missing_ok=True)
        (sup_dir / "lib" / "draft-selection.mjs").unlink(missing_ok=True)
        (sup_dir / "assets" / "mascot.png").unlink(missing_ok=True)
        (sup_dir / "sidecars" / "codex_panel" / "index.html").unlink(missing_ok=True)

        doc = opl_antigravity.antigravity_doctor(
            gemini_home=self.gemini_home,
            agents_home=self.agents_home,
            root=fixture_root,
            days=0,
            run_plugin_doctor=False,
        )
        opt = doc["planes"]["optional_enhancements"]
        self.assertEqual(opt["codex_supervisor_version"], "1.5.2")
        self.assertEqual(opt["codex_supervisor_bundled_version"], bundled_ver)
        self.assertTrue(opt["codex_supervisor_outdated"])
        self.assertTrue(any("codex-supervisor" in f and "1.5.2" in f and str(bundled_ver) in f for f in doc["findings"]))
        self.assertTrue(any("codex-supervisor" in a and "apply" in a for a in doc["recommended_actions"]))

        upg = opl_antigravity.antigravity_apply(
            gemini_home=self.gemini_home,
            agents_home=self.agents_home,
            root=fixture_root,
            dry_run=False,
            run_plugin_doctor=False,
        )
        upg_sup = next(a for a in upg["actions"] if a["target"] == "plugin:codex-supervisor")
        self.assertEqual(upg_sup["action"], "upgraded")
        self.assertEqual(upg_sup["detail"]["from_version"], "1.5.2")
        self.assertEqual(upg_sup["detail"]["to_version"], bundled_ver)
        self.assertEqual(opl_antigravity._read_plugin_version(sup_dir), bundled_ver)
        self.assertTrue((sup_dir / "lib" / "toml.mjs").is_file())
        self.assertTrue((sup_dir / "lib" / "draft-selection.mjs").is_file())
        self.assertTrue((sup_dir / "assets" / "mascot.png").is_file())
        self.assertTrue((sup_dir / "sidecars" / "codex_panel" / "index.html").is_file())
        self.assertTrue(upg["backups"])
        self.assertFalse(upg["doctor_readback"]["planes"]["optional_enhancements"]["codex_supervisor_outdated"])

    def test_adaptive_routing_prefers_gemini_supervisor_when_gemini_app_and_dispatcher_ready(self) -> None:
        host_state = self.root / ".local" / "state" / "opl-fleet" / "host"
        sup_state = self.root / ".local" / "state" / "opl-fleet" / "gemini-supervisor"
        host_state.mkdir(parents=True, exist_ok=True)
        sup_state.mkdir(parents=True, exist_ok=True)
        (host_state / "gemini-dispatcher-state.json").write_text(
            json.dumps({"is_running": True, "accessibility_trusted": True}),
            encoding="utf-8",
        )
        (sup_state / "config.json").write_text(
            json.dumps({"default_model": "neon", "require_task_mode": True}),
            encoding="utf-8",
        )
        with patch.object(opl_antigravity, "_is_gemini_app_installed", return_value=True):
            applied = opl_antigravity.antigravity_apply(
                gemini_home=self.gemini_home,
                agents_home=self.agents_home,
                root=REPO_ROOT,
                dry_run=False,
                run_plugin_doctor=False,
            )
            doc = applied["doctor_readback"]
        gem_action = next(a for a in applied["actions"] if a["target"] == "plugin:gemini-supervisor")
        self.assertEqual(gem_action["detail"]["source"], "bundled_payload")
        opt = doc["planes"]["optional_enhancements"]
        self.assertTrue(opt["gemini_app_installed"])
        self.assertTrue(opt["gemini_supervisor_installed"])
        self.assertTrue(opt["gemini_supervisor_enabled"])
        self.assertTrue(opt["gemini_ax_dispatcher_ready"])
        self.assertEqual(opt["gemini_supervisor_default_model"], "neon")
        self.assertEqual(opt["effective_backend_executor"], "gemini-supervisor")
        self.assertEqual(opt["codex_supervisor_mode"], "explicit_or_fallback")

    def test_adaptive_routing_falls_back_to_proactive_codex_when_gemini_app_absent(self) -> None:
        self._seed_codex_supervisor_plugin(version="1.5.4")
        with patch.object(opl_antigravity, "_is_gemini_app_installed", return_value=False):
            applied = opl_antigravity.antigravity_apply(
                gemini_home=self.gemini_home,
                agents_home=self.agents_home,
                root=REPO_ROOT,
                dry_run=False,
                run_plugin_doctor=False,
            )
            doc = applied["doctor_readback"]
        targets = {a["target"] for a in applied["actions"]}
        self.assertNotIn("plugin:gemini-supervisor", targets)
        self.assertFalse((self.gemini_home / "config" / "plugins" / "gemini-supervisor").exists())
        opt = doc["planes"]["optional_enhancements"]
        self.assertFalse(opt["gemini_app_installed"])
        self.assertEqual(opt["effective_backend_executor"], "codex-supervisor")
        self.assertEqual(opt["codex_supervisor_mode"], "proactive_default")
        self.assertFalse(any("gemini-supervisor" in f for f in doc["findings"]))


if __name__ == "__main__":
    unittest.main()
