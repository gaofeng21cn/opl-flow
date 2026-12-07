#!/usr/bin/env python3
"""Tests for OPL Flow Codex workflow audit, budgets, and weekly sidecar materialization."""

from __future__ import annotations

import datetime
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]
SCRIPTS_DIR = REPO_ROOT / "scripts"
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

import opl_codex  # noqa: E402


class OplCodexTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.codex_home = self.root / ".codex"
        self.gemini_home = self.root / ".gemini"
        self.agents_home = self.root / ".agents"
        (self.codex_home / "skills").mkdir(parents=True)
        (self.codex_home / "memories").mkdir(parents=True)
        (self.codex_home / "sessions" / "2026" / "12" / "07").mkdir(parents=True)
        (self.gemini_home / "config").mkdir(parents=True)
        (self.agents_home / "skills").mkdir(parents=True)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def _write_session_jsonl(
        self,
        name: str,
        *,
        old_iso: str,
        new_iso: str,
        originator: str = "Codex Desktop",
        source: str = "vscode",
    ) -> Path:
        p = self.codex_home / "sessions" / "2026" / "12" / "07" / name
        records = [
            {
                "timestamp": old_iso,
                "type": "session_meta",
                "payload": {"id": "sess-1", "originator": originator, "source": source},
            },
            {
                "timestamp": old_iso,
                "type": "turn_context",
                "payload": {"model": "gpt-6.2-sol"},
            },
            {
                "timestamp": old_iso,
                "type": "event_msg",
                "payload": {"type": "user_message", "message": "Inspect repo telemetry"},
            },
            {
                "timestamp": old_iso,
                "type": "token_usage_record",
                "payload": {
                    "turn_id": "t0",
                    "model": "gpt-6.2-sol",
                    "usage": {"input_tokens": 10000, "cached_input_tokens": 1000, "output_tokens": 50, "reasoning_output_tokens": 10},
                },
            },
            {
                "timestamp": new_iso,
                "type": "token_usage_record",
                "payload": {
                    "turn_id": "t1",
                    "model": "gpt-6.2-sol",
                    "usage": {"input_tokens": 50000, "cached_input_tokens": 45000, "output_tokens": 120, "reasoning_output_tokens": 40},
                },
            },
            {
                "timestamp": new_iso,
                "type": "token_usage_record",
                "payload": {
                    "turn_id": "t1",
                    "model": "gpt-6.2-sol",
                    "usage": {"input_tokens": 52000, "cached_input_tokens": 1000, "output_tokens": 100, "reasoning_output_tokens": 20},
                },
            },
            {
                "timestamp": new_iso,
                "type": "response_item",
                "payload": {
                    "type": "custom_tool_call",
                    "call_id": "c1",
                    "name": "exec",
                    "arguments": 'const r = await tools.exec_command({cmd:"git status"}); await tools.write_stdin({session_id:1,chars:""});',
                },
            },
            {
                "timestamp": new_iso,
                "type": "response_item",
                "payload": {
                    "type": "function_call",
                    "call_id": "c2",
                    "name": "exec",
                    "arguments": 'const r = await tools.exec_command({cmd:"rtk git diff"});',
                },
            },
            {
                "timestamp": new_iso,
                "type": "response_item",
                "payload": {
                    "type": "function_call",
                    "call_id": "c3",
                    "name": "wait",
                    "arguments": '{"cell_id":"g1"}',
                },
            },
            {
                "timestamp": new_iso,
                "type": "response_item",
                "payload": {
                    "type": "function_call_output",
                    "call_id": "c3",
                    "output": "Script running with cell ID g1",
                },
            },
            {
                "timestamp": new_iso,
                "type": "response_item",
                "payload": {
                    "type": "function_call",
                    "call_id": "c4",
                    "name": "sleep",
                    "arguments": '{"duration_ms":5000}',
                },
            },
            {
                "timestamp": new_iso,
                "type": "compacted",
                "payload": None,
            },
            {
                "timestamp": new_iso,
                "type": "event_msg",
                "payload": {"type": "turn_aborted", "reason": "interrupted"},
            },
        ]
        p.write_text("\n".join(json.dumps(r) for r in records) + "\n", encoding="utf-8")
        return p

    def test_doctor_flags_budgets_retired_mcps_duplicates_and_parses_telemetry(self) -> None:
        (self.codex_home / "AGENTS.md").write_text("x" * 200, encoding="utf-8")
        (self.codex_home / "memories" / "memory_summary.md").write_text("m" * 20000, encoding="utf-8")
        (self.codex_home / "config.toml").write_text(
            "\n".join(
                [
                    "[memories]",
                    "use_memories = true",
                    "generate_memories = true",
                    "[features]",
                    "multi_agent_v2 = true",
                    "[mcp_servers.opl-desktop-control]",
                    'command = "node"',
                    "[mcp_servers.playwright]",
                    'command = "npx"',
                    "enabled = false",
                    "[mcp_servers.mailx-cloud]",
                    'command = "opl-mailx-cloud-mcp"',
                ]
            )
            + "\n",
            encoding="utf-8",
        )
        broken = self.codex_home / "skills" / "broken-skill"
        broken.symlink_to(self.root / "nonexistent-target")
        (self.codex_home / "skills" / "dup-skill").mkdir()
        (self.agents_home / "skills" / "dup-skill").mkdir()

        now = datetime.datetime.now(datetime.timezone.utc)
        old_iso = (now - datetime.timedelta(hours=4)).isoformat().replace("+00:00", "Z")
        base_iso = (now - datetime.timedelta(hours=2)).isoformat().replace("+00:00", "Z")
        new_iso = (now - datetime.timedelta(hours=1)).isoformat().replace("+00:00", "Z")
        self._write_session_jsonl("rollout-test.jsonl", old_iso=old_iso, new_iso=new_iso)

        stamp = opl_codex.stamp_workflow_baseline(codex_home=self.codex_home, at=base_iso, note="test")
        self.assertEqual(stamp["schema"], "opl_flow_codex_workflow_baseline.v1")

        report = opl_codex.codex_doctor(
            codex_home=self.codex_home,
            gemini_home=self.gemini_home,
            agents_home=self.agents_home,
            days=7,
            since_last_optimization=True,
        )
        self.assertEqual(report["schema"], "opl_flow_codex_doctor.v1")
        self.assertEqual(report["status"], "degraded")
        rs = report["runtime_surface"]
        self.assertEqual(rs["active_retired_or_heavy_mcps"], ["opl-desktop-control"])
        self.assertIn("mailx-cloud", rs["enabled_mcp_servers"])
        self.assertIn("playwright", rs["disabled_mcp_servers"])
        self.assertEqual(report["skills_hygiene"]["duplicate_names"], ["dup-skill"])
        self.assertEqual(len(report["skills_hygiene"]["broken_symlinks"]), 1)
        self.assertTrue(any("memory_summary.md" in f for f in report["findings"]))

        tel = report["telemetry"]
        self.assertEqual(tel["window"]["mode"], "since_last_optimization")
        self.assertEqual(tel["totals"]["api_calls"], 2)
        self.assertEqual(tel["totals"]["compactions"], 1)
        self.assertEqual(tel["totals"]["aborts"], 1)
        role = tel["roles"]["desktop-interactive"]
        self.assertEqual(role["exec_calls"], 2)
        self.assertEqual(role["exec_1op_calls"], 1)
        wh = tel["workflow_health"]
        self.assertEqual(wh["same_turn_cache_drops_lt5m"], 1)
        self.assertEqual(wh["write_stdin_empty"], 1)
        self.assertEqual(wh["wait_still_running"], 1)
        self.assertEqual(wh["sleep_total_sec"], 5.0)
        self.assertEqual(wh["rtk_used"], 1)

    def test_apply_dry_run_and_sidecar_modes(self) -> None:
        dry = opl_codex.codex_apply(
            codex_home=self.codex_home,
            gemini_home=self.gemini_home,
            agents_home=self.agents_home,
            dry_run=True,
            with_weekly_audit=True,
        )
        self.assertTrue(dry["dry_run"])
        self.assertFalse((self.codex_home / "scripts/codex-weekly-audit.py").exists())
        self.assertFalse((self.gemini_home / "config/sidecars/weekly-codex-workflow-audit/sidecar.json").exists())

        # Default mode: strictly read-only sidecar
        ro = opl_codex.codex_apply(
            codex_home=self.codex_home,
            gemini_home=self.gemini_home,
            agents_home=self.agents_home,
            with_weekly_audit=True,
            auto_optimize=False,
        )
        script_path = self.codex_home / "scripts/codex-weekly-audit.py"
        sidecar_path = self.gemini_home / "config/sidecars/weekly-codex-workflow-audit/sidecar.json"
        self.assertTrue(script_path.is_file())
        self.assertTrue(os.access(script_path, os.X_OK))
        ro_sidecar = json.loads(sidecar_path.read_text(encoding="utf-8"))
        self.assertEqual(ro_sidecar["args"][0], "CRON_TZ=Asia/Shanghai 30 9 * * 1")
        ro_grants = ro_sidecar["agent_permissions"]["access_grants"]
        self.assertFalse(any(g.startswith("write_file(") for g in ro_grants))
        self.assertTrue(ro["doctor_readback"]["runtime_surface"]["weekly_audit_sidecar_present"])

        # Opt-in auto-optimize mode
        auto = opl_codex.codex_apply(
            codex_home=self.codex_home,
            gemini_home=self.gemini_home,
            agents_home=self.agents_home,
            with_weekly_audit=True,
            auto_optimize=True,
        )
        self.assertIsNotNone(auto["backup_dir"])
        ao_sidecar = json.loads(sidecar_path.read_text(encoding="utf-8"))
        self.assertIn("gh pr merge --merge --delete-branch", ao_sidecar["args"][-1])
        self.assertIn("command(gh pr merge --merge --delete-branch)", ao_sidecar["agent_permissions"]["access_grants"])
        self.assertIn(REPO_ROOT.resolve().as_uri(), ao_sidecar["agent_permissions"]["workspace_uris"])

        # CLI routing via opl_workflow.py
        cli = subprocess.run(
            [
                sys.executable,
                str(SCRIPTS_DIR / "opl_workflow.py"),
                "codex",
                "doctor",
                "--codex-home",
                str(self.codex_home),
                "--gemini-home",
                str(self.gemini_home),
                "--agents-home",
                str(self.agents_home),
                "--days",
                "0",
                "--json",
            ],
            cwd=str(REPO_ROOT),
            capture_output=True,
            text=True,
            check=True,
        )
        parsed = json.loads(cli.stdout)
        self.assertEqual(parsed["schema"], "opl_flow_codex_doctor.v1")


if __name__ == "__main__":
    unittest.main()
