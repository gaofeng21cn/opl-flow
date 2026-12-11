from __future__ import annotations

import json
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from scripts import opl_app_contribution as adapter
from scripts import opl_events
from scripts import opl_workflow

REPO_ROOT = Path(__file__).resolve().parents[1]


def _sample_snapshot() -> dict:
    return {
        "schema": "opl_ledger_supervisor_snapshot.v1",
        "issues": [
            {
                "id": "opl-1",
                "title": "NEEDS_ACTION｜确认发布窗口",
                "status": "open",
                "metadata": {
                    "classification": "managed_objective",
                    "execution_mode": "waiting_user",
                    "first_blocker": "等待确认是否包含实验开关",
                    "next_action": "给出是/否结论",
                    "remaining": ["确认发布窗口"],
                },
            },
            {
                "id": "opl-2",
                "title": "SAFE_TO_ARCHIVE｜补齐单元测试",
                "status": "closed",
                "metadata": {
                    "classification": "managed_objective",
                    "execution_mode": "active",
                    "remaining": [],
                    "archive_approved": False,
                },
            },
            {
                "id": "opl-3",
                "title": "进行中的重构任务",
                "status": "in_progress",
                "metadata": {
                    "classification": "managed_objective",
                    "execution_mode": "active",
                    "next_action": "完成 API 适配",
                    "remaining": ["API 适配", "回归测试"],
                },
            },
        ],
        "validation_errors": [],
    }


class OplAppContributionTests(unittest.TestCase):
    def test_framework_cli_routes_app_and_sdk_requests_to_the_same_owner(self) -> None:
        package = json.loads((REPO_ROOT / "opl-package.json").read_text(encoding="utf-8"))
        command = [sys.executable if x == "python3" else x for x in package["provides"]["contribution_handler"]["argv"]]
        dashboard = next(
            view for view in package["ui"]["declarative"]["views"]
            if view["id"] == "opl-flow.decision.dashboard"
        )
        action_refs = {action["id"]: action["action_ref"] for action in dashboard["actions"]}

        def invoke(request: dict) -> dict:
            run = subprocess.run(
                command, cwd=REPO_ROOT,
                input=json.dumps({
                    "schema_version": "opl-package-app-contribution-request.v1",
                    "package_id": package["identity"]["id"], **request,
                }), text=True, capture_output=True, check=True,
            )
            return json.loads(run.stdout)

        with tempfile.TemporaryDirectory() as tmp:
            unavailable = invoke({
                "operation": "read", "ref": dashboard["data_ref"],
                "input": {"instance_path": str(Path(tmp) / "missing")},
            })
            self.assertEqual((unavailable["ref"], unavailable["state"]), (adapter.DASHBOARD_REF, "unavailable"))
            action_ref = action_refs["opl-flow.objective.approve"]
            unconfirmed = {"instance_path": tmp, "bead_id": "demo-1", "confirmed": False}
            for action in ({"ref": action_ref, "input": unconfirmed}, {"action_id": action_ref, "payload": unconfirmed}):
                response = invoke({"operation": "execute", **action})
                self.assertEqual(response["schema_version"], "opl-package-app-contribution-response.v1")
                self.assertEqual(response["ref"], action_ref)
                self.assertEqual(response["error"]["code"], "confirmation_required")
            service_unconfirmed = {"instance_path": tmp, "action": "up", "confirmed": False}
            svc_denied = invoke({"operation": "execute", "ref": action_refs["opl-flow.router.service"], "input": service_unconfirmed})
            self.assertEqual(svc_denied["error"]["code"], "confirmation_required")
            for blocked in (
                {"operation": "read", "ref": action_ref, "input": unconfirmed},
                {"operation": "execute", "ref": "opl-flow.decision.v1#unknown", "input": {}},
                {"operation": "execute", "package_id": "other", "ref": action_ref, "input": {}},
                {"operation": "execute", "dry_run": True, "ref": action_ref, "input": {}},
            ):
                response = invoke(blocked)
                self.assertFalse(response["ok"])
                self.assertEqual(response["error"]["code"], "invalid_request")
            self.assertEqual(list(Path(tmp).iterdir()), [])

    def test_dashboard_sanitizes_service_paths_and_projects_categories(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            instance = Path(tmp) / "opl-instance-demo"
            instance.mkdir()
            ev_dir = opl_events.default_event_state_dir(instance)
            opl_events.emit_event(
                ev_dir,
                event_type="human_comment",
                objective_id="opl-1",
                source="test:suite",
                idempotency_key="demo-ev-1",
                payload={"signal": "demo", "summary": "测试事件摘要"},
            )
            fake_svc = {
                "schema": "opl_router_service_status.v1",
                "platform": "Darwin",
                "label": "com.opl.flow.router.demo",
                "installed": True,
                "running": True,
                "bridge": "auto",
                "service_path": "/Users/secret/Library/LaunchAgents/demo.plist",
                "log_dir": "/Users/secret/logs",
            }
            fake_sessions = {
                "schema": "opl_local_sessions_snapshot.v1",
                "observed_at": "2026-11-27T06:00:00Z",
                "counts": {"total": 1, "active": 1, "bound": 0, "by_carrier": {"codex": 0, "antigravity": 0, "dsh": 1}},
                "sessions": [
                    {
                        "session_id": "raw-secret-id",
                        "session_ref": "dsh:raw-secret",
                        "carrier": "dsh",
                        "surface": "dsh-harness",
                        "harness": "agy",
                        "model_label": "AntiGravity · Gemini 3 Pro",
                        "cwd": "/Users/secret/private-repo",
                        "workspace_label": "private-repo",
                        "status": "active",
                        "updated_at": "2026-11-27T06:00:00Z",
                        "bound_bead_id": None,
                    }
                ],
                "active_workspace_occupants": [],
            }
            with (
                mock.patch.object(opl_workflow, "executable", return_value="bd"),
                mock.patch.object(opl_workflow, "supervisor_snapshot", return_value=_sample_snapshot()),
                mock.patch.object(adapter.opl_service, "router_service_status", return_value=fake_svc),
                mock.patch.object(adapter.opl_session_discovery, "discover_local_sessions", return_value=fake_sessions),
            ):
                resp = adapter.build_dashboard({"instance_path": str(instance)})

            self.assertTrue(resp["ok"])
            self.assertEqual(resp["state"], "ready")
            data = resp["data"]
            self.assertEqual(data["instance_name"], "opl-instance-demo")
            self.assertEqual(data["service"]["bridge"], "auto")
            self.assertEqual(data["counts"]["needs_action"], 1)
            self.assertEqual(data["counts"]["safe_to_archive"], 1)
            self.assertEqual(data["counts"]["active_objectives"], 1)
            self.assertEqual(data["counts"]["active_sessions"], 1)
            self.assertEqual(data["inbox"]["active_sessions"][0]["model_label"], "AntiGravity · Gemini 3 Pro")
            self.assertEqual(data["counts"]["pending_events"], 1)
            self.assertNotIn("service_path", data["service"])
            self.assertNotIn("log_dir", data["service"])
            self.assertNotIn("workspace_path", data["inbox"]["active_sessions"][0])
            self.assertNotIn("session_id", data["inbox"]["active_sessions"][0])
            self.assertNotIn("/Users/secret", json.dumps(resp, ensure_ascii=False))
            self.assertEqual(len(data["items"]), 3)

    def test_dashboard_local_navigation_and_jump_mode_projection(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            instance = Path(tmp) / "opl-instance-demo"
            instance.mkdir()
            fake_svc = {"schema": "opl_router_service_status.v1", "platform": "Darwin", "label": "com.opl.demo", "installed": True, "running": True, "bridge": "auto"}
            snap = _sample_snapshot()
            snap["issues"][2]["metadata"]["execution_carrier"] = "codex"
            snap["issues"][2]["metadata"]["workspace_path"] = "/Users/local/ws-three"
            fake_sessions = {
                "schema": "opl_local_sessions_snapshot.v1",
                "observed_at": "2026-11-27T06:00:00Z",
                "counts": {"total": 2, "active": 2, "bound": 1, "by_carrier": {"codex": 1, "antigravity": 0, "dsh": 1}},
                "sessions": [
                    {
                        "session_id": "codex-thread-3",
                        "session_ref": "codex:codex-thread-3",
                        "carrier": "codex",
                        "surface": "codex-cli",
                        "harness": "codex",
                        "model_label": "Codex",
                        "cwd": "/Users/local/ws-three",
                        "workspace_label": "ws-three",
                        "status": "active",
                        "updated_at": "2026-11-27T06:00:00Z",
                        "bound_bead_id": "opl-3",
                    },
                    {
                        "session_id": "dsh-sess-9",
                        "session_ref": "dsh:dsh-sess-9",
                        "carrier": "dsh",
                        "surface": "dsh-desktop",
                        "harness": "minimax-code",
                        "model_label": "MiniMax-M3.1-Flash",
                        "cwd": "/Users/local/ws-nine",
                        "workspace_label": "ws-nine",
                        "status": "active",
                        "updated_at": "2026-11-27T06:00:00Z",
                        "bound_bead_id": None,
                    },
                ],
                "active_workspace_occupants": [],
            }
            with (
                mock.patch.object(opl_workflow, "executable", return_value="bd"),
                mock.patch.object(opl_workflow, "supervisor_snapshot", return_value=snap),
                mock.patch.object(adapter.opl_service, "router_service_status", return_value=fake_svc),
                mock.patch.object(adapter.opl_session_discovery, "discover_local_sessions", return_value=fake_sessions),
            ):
                codex_view = adapter.build_dashboard({
                    "instance_path": str(instance),
                    "include_local_navigation": True,
                    "host_carrier": "codex",
                })
                dsh_view = adapter.build_dashboard({
                    "instance_path": str(instance),
                    "include_local_navigation": True,
                    "host_carrier": "dsh",
                })

            codex_sess = {s["session_ref"]: s for s in codex_view["data"]["active_sessions"]["sessions"]}
            self.assertEqual(codex_sess["codex:codex-thread-3"]["jump_mode"], "native_switch")
            self.assertEqual(codex_sess["codex:codex-thread-3"]["thread_id"], "codex-thread-3")
            self.assertEqual(codex_sess["codex:codex-thread-3"]["workspace_path"], "/Users/local/ws-three")
            self.assertEqual(codex_sess["codex:codex-thread-3"]["title"], "进行中的重构任务")
            self.assertEqual(codex_sess["dsh:dsh-sess-9"]["jump_mode"], "external_focus_only")
            self.assertIsNone(codex_sess["dsh:dsh-sess-9"]["thread_id"])

            codex_items = {row["bead_id"]: row for row in codex_view["data"]["items"]}
            self.assertEqual(codex_items["opl-3"]["jump_mode"], "native_switch")
            self.assertEqual(codex_items["opl-1"]["jump_mode"], "launch_new")

            dsh_sess = {s["session_ref"]: s for s in dsh_view["data"]["active_sessions"]["sessions"]}
            self.assertEqual(dsh_sess["dsh:dsh-sess-9"]["jump_mode"], "native_switch")
            self.assertEqual(dsh_sess["codex:codex-thread-3"]["jump_mode"], "external_focus_only")

    def test_send_reply_and_create_and_confirmation_gates(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            instance = Path(tmp) / "opl-instance-demo"
            instance.mkdir()
            with mock.patch.object(opl_workflow, "executable", return_value="bd"):
                reply = adapter.action_send(
                    {
                        "instance_path": str(instance),
                        "objective_id": "opl-1",
                        "message": "按方案 A 继续推进",
                        "request_id": "req-001",
                    }
                )
            self.assertTrue(reply["ok"])
            self.assertEqual(reply["result"]["action"], "reply")
            self.assertEqual(reply["result"]["bead_id"], "opl-1")
            self.assertEqual(reply["readback"]["data_ref"], "opl-flow.decision.v1#dashboard")

            # Archive approval MUST reject missing/false confirmation
            denied_approve = adapter.action_approve(
                {"instance_path": str(instance), "bead_id": "opl-2", "approved_by": "owner", "confirmed": False}
            )
            self.assertFalse(denied_approve["ok"])
            self.assertEqual(denied_approve["error"]["code"], "confirmation_required")

            # Service start/stop MUST reject missing/false confirmation
            denied_svc = adapter.action_service(
                {"instance_path": str(instance), "action": "up", "confirmed": False}
            )
            self.assertFalse(denied_svc["ok"])
            self.assertEqual(denied_svc["error"]["code"], "confirmation_required")

            # Confirmed archive delegates to opl_events.approve_archive
            fake_receipt = {
                "schema": "opl_archive_approval_receipt.v1",
                "bead_id": "opl-2",
                "archive_approved": True,
                "approved_by": "gaofeng",
                "approved_at": "2026-11-24T12:00:00Z",
                "bead": {"id": "opl-2"},
            }
            with (
                mock.patch.object(opl_workflow, "executable", return_value="bd"),
                mock.patch.object(opl_events, "approve_archive", return_value=fake_receipt) as mocked_approve,
            ):
                approved = adapter.action_approve(
                    {"instance_path": str(instance), "bead_id": "opl-2", "approved_by": "gaofeng", "confirmed": True}
                )
            self.assertTrue(approved["ok"])
            self.assertTrue(approved["result"]["archive_approved"])
            mocked_approve.assert_called_once()

            # Send with executor=antigravity injects local-antigravity execution requirements
            with (
                mock.patch.object(opl_workflow, "executable", return_value="bd"),
                mock.patch.object(
                    opl_events,
                    "intake_objective",
                    return_value={"bead": {"id": "opl-9"}, "event": {"event": {"event_id": "ev-9"}}},
                ) as mocked_intake,
            ):
                created = adapter.action_send(
                    {"instance_path": str(instance), "message": "Update UI", "executor": "antigravity"}
                )
            self.assertTrue(created["ok"])
            self.assertEqual(
                mocked_intake.call_args.kwargs["requirements"],
                {"schema": "opl_execution_requirements.v1", "adapter": "local-antigravity"},
            )

            # Send with executor=dsh + session_ref binds execution_thread and execution_carrier
            with (
                mock.patch.object(opl_workflow, "executable", return_value="bd"),
                mock.patch.object(
                    opl_events,
                    "intake_objective",
                    return_value={"bead": {"id": "opl-10"}, "event": {"event": {"event_id": "ev-10"}}},
                ) as mocked_intake_dsh,
            ):
                created_dsh = adapter.action_send(
                    {"instance_path": str(instance), "message": "Verify DSH", "executor": "dsh", "session_ref": "dsh:hs-1"}
                )
            self.assertTrue(created_dsh["ok"])
            self.assertEqual(
                mocked_intake_dsh.call_args.kwargs["requirements"],
                {"schema": "opl_execution_requirements.v1", "adapter": "local-dsh"},
            )
            self.assertEqual(mocked_intake_dsh.call_args.kwargs["execution_thread"], "dsh:hs-1")
            self.assertEqual(mocked_intake_dsh.call_args.kwargs["execution_carrier"], "dsh")

            # Service action=up without bridge defaults to auto
            with (
                mock.patch.object(adapter.opl_service, "install_router_service", return_value={"installed": True, "running": True}) as mocked_auto_inst,
                mock.patch.object(adapter.opl_service, "router_service_status", return_value={"installed": True, "running": True, "bridge": "auto"}),
            ):
                svc_auto = adapter.action_service(
                    {"instance_path": str(instance), "action": "up", "confirmed": True}
                )
            self.assertTrue(svc_auto["ok"])
            self.assertEqual(svc_auto["result"]["service"]["bridge"], "auto")
            self.assertEqual(mocked_auto_inst.call_args.kwargs["bridge"], "auto")
            self.assertFalse(mocked_auto_inst.call_args.kwargs["use_codex_bridge"])

            # Service action=up with bridge=antigravity forwards bridge to install_router_service
            with (
                mock.patch.object(adapter.opl_service, "install_router_service", return_value={"installed": True, "running": True}) as mocked_inst,
                mock.patch.object(adapter.opl_service, "router_service_status", return_value={"installed": True, "running": True, "bridge": "antigravity"}),
            ):
                svc_up = adapter.action_service(
                    {"instance_path": str(instance), "action": "up", "bridge": "antigravity", "confirmed": True}
                )
            self.assertTrue(svc_up["ok"])
            self.assertEqual(svc_up["result"]["service"]["bridge"], "antigravity")
            self.assertEqual(mocked_inst.call_args.kwargs["bridge"], "antigravity")
            self.assertFalse(mocked_inst.call_args.kwargs["use_codex_bridge"])

    def test_action_tick_and_send_now_attach_auto_control_hook_resolver(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            instance = Path(tmp) / "opl-instance-demo"
            instance.mkdir()
            fake_resolver = object()
            fake_tick = {
                "schema": "opl_router_tick.v1",
                "status": "dispatched",
                "wake_agent": True,
                "hook_invoked": True,
                "emitted_events": 1,
                "turns": [{"root_objective_id": "opl-1"}],
                "hook_results": [{"root_objective_id": "opl-1", "status": "acked", "bridge": "codex"}],
            }

            # Default action_tick wires build_auto_control_hook_resolver (bridge="auto")
            with (
                mock.patch.object(opl_workflow, "executable", return_value="bd"),
                mock.patch.object(opl_events, "build_auto_control_hook_resolver", return_value=fake_resolver) as mocked_resolver,
                mock.patch.object(opl_events, "router_tick", return_value=fake_tick) as mocked_tick,
            ):
                resp = adapter.action_tick({"instance_path": str(instance)})
            self.assertTrue(resp["ok"])
            self.assertEqual(resp["result"]["bridge"], "auto")
            self.assertTrue(resp["result"]["hook_invoked"])
            self.assertEqual(resp["result"]["hook_results"][0]["bridge"], "codex")
            mocked_resolver.assert_called_once()
            self.assertIsNone(mocked_tick.call_args.kwargs["control_hook_argv"])
            self.assertIs(mocked_tick.call_args.kwargs["control_hook_resolver"], fake_resolver)

            # Deterministic opt-out (bridge="none" or run_control_hook=False) disables hooks
            with (
                mock.patch.object(opl_workflow, "executable", return_value="bd"),
                mock.patch.object(opl_events, "router_tick", return_value={**fake_tick, "hook_invoked": False, "status": "events_pending"}) as mocked_det,
            ):
                det_resp = adapter.action_tick({"instance_path": str(instance), "bridge": "none"})
            self.assertTrue(det_resp["ok"])
            self.assertEqual(det_resp["result"]["bridge"], "none")
            self.assertFalse(det_resp["result"]["hook_invoked"])
            self.assertIsNone(mocked_det.call_args.kwargs["control_hook_argv"])
            self.assertIsNone(mocked_det.call_args.kwargs["control_hook_resolver"])

            # Explicit bridge forwards default_control_hook argv
            with (
                mock.patch.object(opl_workflow, "executable", return_value="bd"),
                mock.patch.object(opl_events, "default_control_hook", return_value=["python3", "codex_hook.py"]) as mocked_hook,
                mock.patch.object(opl_events, "router_tick", return_value=fake_tick) as mocked_codex_tick,
            ):
                codex_resp = adapter.action_tick({"instance_path": str(instance), "bridge": "codex"})
            self.assertTrue(codex_resp["ok"])
            self.assertEqual(codex_resp["result"]["bridge"], "codex")
            mocked_hook.assert_called_once()
            self.assertEqual(mocked_codex_tick.call_args.kwargs["control_hook_argv"], ["python3", "codex_hook.py"])
            self.assertIsNone(mocked_codex_tick.call_args.kwargs["control_hook_resolver"])

            # Invalid bridge fails cleanly
            with mock.patch.object(opl_workflow, "executable", return_value="bd"):
                bad_resp = adapter.action_tick({"instance_path": str(instance), "bridge": "invalid-bridge"})
            self.assertFalse(bad_resp["ok"])
            self.assertEqual(bad_resp["error"]["code"], "tick_failed")

            # action_send(now=True) also wires auto control hook resolver
            with (
                mock.patch.object(opl_workflow, "executable", return_value="bd"),
                mock.patch.object(opl_events, "build_auto_control_hook_resolver", return_value=fake_resolver),
                mock.patch.object(opl_events, "router_tick", return_value=fake_tick) as mocked_send_tick,
            ):
                sent = adapter.action_send({
                    "instance_path": str(instance),
                    "objective_id": "opl-1",
                    "message": "立即触发自动路由",
                    "now": True,
                    "request_id": "req-now-1",
                })
            self.assertTrue(sent["ok"])
            self.assertEqual(sent["result"]["router_tick"]["bridge"], "auto")
            self.assertTrue(sent["result"]["router_tick"]["hook_invoked"])
            self.assertIs(mocked_send_tick.call_args.kwargs["control_hook_resolver"], fake_resolver)

    def test_instance_pointer_resolution_allows_non_0600_and_extra_fields(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            inst = root / "inst"
            inst.mkdir()
            pointer = root / "instance.json"
            pointer.write_text(
                json.dumps({
                    "schema": "opl_flow_instance_pointer.v1",
                    "path": str(inst),
                    "extra_note": "ignored",
                }),
                encoding="utf-8",
            )
            pointer.chmod(0o644)
            self.assertEqual(opl_workflow.instance_pointer(pointer), inst.resolve())
            pointer.write_text(
                json.dumps({"schema": "wrong", "path": str(inst)}),
                encoding="utf-8",
            )
            with self.assertRaisesRegex(opl_workflow.WorkflowError, "invalid"):
                opl_workflow.instance_pointer(pointer)

    def test_manifests_declarative_contribution_and_html_visual_contract(self) -> None:
        pkg = json.loads((REPO_ROOT / "opl-package.json").read_text(encoding="utf-8"))
        codex_plugin = json.loads((REPO_ROOT / ".codex-plugin/plugin.json").read_text(encoding="utf-8"))
        mcp = json.loads((REPO_ROOT / "mcp.json").read_text(encoding="utf-8"))
        self.assertEqual(codex_plugin.get("mcpServers"), "./mcp.json")
        self.assertEqual(
            mcp["mcpServers"]["decision-dashboard"]["args"],
            ["${PLUGIN_ROOT}/decision-dashboard/server.bundle.mjs"],
        )
        app = pkg["ui"]["mcp_apps"][0]
        self.assertEqual(app["resource_uri"], "ui://opl-flow/decision-dashboard.html")
        self.assertEqual(app["mcp_server_id"], pkg["provides"]["mcp_servers"][0]["id"])
        dashboard = next(
            view for view in pkg["ui"]["declarative"]["views"]
            if view["id"] == "opl-flow.decision.dashboard"
        )
        self.assertEqual(dashboard["data_ref"], adapter.DASHBOARD_REF)
        self.assertEqual(
            {action["id"]: action["action_ref"] for action in dashboard["actions"]},
            {
                "opl-flow.objective.send": "opl-flow.decision.v1#send",
                "opl-flow.objective.approve": "opl-flow.decision.v1#approve",
                "opl-flow.router.tick": "opl-flow.decision.v1#tick",
                "opl-flow.router.service": "opl-flow.decision.v1#service",
            },
        )
        self.assertTrue(all(action["confirm"] for action in dashboard["actions"]))

        html = (REPO_ROOT / "decision-dashboard/index.html").read_text(encoding="utf-8")
        self.assertLess(len(html.encode("utf-8")), 8 * 1024 * 1024)
        self.assertIn('data-opl-family="opl-apps"', html)
        self.assertTrue(
            "OPL Apps · OPL Flow" in html
            or ('<span class="opl-wb-parent">OPL</span>' in html and '<span class="opl-wb-product">Flow</span>' in html)
        )
        self.assertIn('<meta name="color-scheme" content="light dark">', html)
        self.assertIn("overscroll-behavior: contain", html)
        self.assertIn("MIT License", html)
        self.assertIn('role="tablist"', html)
        self.assertIn("summary-strip", html)
        self.assertIn("算力池", html)

    def test_mcp_server_requests_local_navigation_titles_for_antigravity(self) -> None:
        server_src = (REPO_ROOT / "decision-dashboard/server.mjs").read_text(encoding="utf-8")
        self.assertIn("include_local_navigation: true", server_src)
        self.assertIn("host_carrier: focus.host_carrier || 'antigravity'", server_src)
        self.assertIn("'fleet'", server_src)
        app_src = (REPO_ROOT / "decision-dashboard/app.js").read_text(encoding="utf-8")
        self.assertIn("opl_flow_host_navigation_intent.v1", app_src)
        self.assertIn('value="dsh"', app_src)
        self.assertIn("renderFleetPanel", app_src)

    def test_bundled_mcp_server_stdio_jsonrpc_handshake_and_tools(self) -> None:
        node = shutil.which("node")
        if not node:
            self.skipTest("node is not available")
        bundle = REPO_ROOT / "decision-dashboard/server.bundle.mjs"
        self.assertTrue(bundle.is_file())

        proc = subprocess.Popen(
            [node, str(bundle)],
            cwd=REPO_ROOT,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        assert proc.stdin is not None and proc.stdout is not None
        try:
            def rpc(payload: dict) -> dict:
                proc.stdin.write(json.dumps(payload) + "\n")
                proc.stdin.flush()
                line = proc.stdout.readline()
                if not line:
                    err = proc.stderr.read() if proc.stderr else ""
                    self.fail(f"MCP server exited prematurely: {err}")
                return json.loads(line)

            init = rpc(
                {
                    "jsonrpc": "2.0",
                    "id": 1,
                    "method": "initialize",
                    "params": {
                        "protocolVersion": "2025-03-26",
                        "capabilities": {
                            "extensions": {
                                "io.modelcontextprotocol/ui": {
                                    "mimeTypes": ["text/html;profile=mcp-app"],
                                }
                            }
                        },
                        "clientInfo": {"name": "opl-flow-test", "version": "1.0.0"},
                    },
                }
            )
            pkg_version = json.loads((REPO_ROOT / "opl-package.json").read_text(encoding="utf-8"))["identity"]["version"]
            self.assertEqual(init["result"]["serverInfo"]["name"], "opl-flow-decision-dashboard")
            self.assertEqual(init["result"]["serverInfo"]["version"], pkg_version)
            proc.stdin.write(json.dumps({"jsonrpc": "2.0", "method": "notifications/initialized"}) + "\n")
            proc.stdin.flush()

            tools = rpc({"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}})
            by_name = {tool["name"]: tool for tool in tools["result"]["tools"]}
            self.assertIn("open_opl_flow_dashboard", by_name)
            launcher = by_name["open_opl_flow_dashboard"]
            self.assertEqual(launcher["_meta"]["ui"]["resourceUri"], "ui://opl-flow/decision-dashboard.html")
            self.assertTrue(launcher["annotations"]["readOnlyHint"])
            self.assertIn("com.google.antigravity/ui", launcher["_meta"])
            for app_tool in ("opl_flow_send", "opl_flow_approve_archive", "opl_flow_router_tick", "opl_flow_router_service"):
                self.assertIn(app_tool, by_name)
                self.assertEqual(by_name[app_tool]["_meta"]["ui"]["visibility"], ["app"])

            resource = rpc(
                {
                    "jsonrpc": "2.0",
                    "id": 3,
                    "method": "resources/read",
                    "params": {"uri": "ui://opl-flow/decision-dashboard.html"},
                }
            )
            content = resource["result"]["contents"][0]
            self.assertEqual(content["mimeType"], "text/html;profile=mcp-app")
            self.assertNotIn("__OPL_FLOW_INSTALLED_VERSION__", content["text"])
            self.assertIn(f'version:"{pkg_version}"', content["text"])
            self.assertIn('data-opl-family="opl-apps"', content["text"])
            self.assertEqual(content["_meta"]["ui"]["csp"], {"connectDomains": [], "resourceDomains": []})

            # Missing/nonexistent instance path should gracefully return unavailable state (not crash)
            call_missing = rpc(
                {
                    "jsonrpc": "2.0",
                    "id": 4,
                    "method": "tools/call",
                    "params": {
                        "name": "open_opl_flow_dashboard",
                        "arguments": {"tab": "fleet", "instance_path": "/nonexistent-opl-flow-test-instance"},
                    },
                }
            )
            self.assertFalse(call_missing["result"].get("isError", False))
            self.assertEqual(call_missing["result"]["structuredContent"]["data"]["state"], "unavailable")
            self.assertEqual(call_missing["result"]["structuredContent"]["presentation"]["mode"], "mcp-app")

            # Unconfirmed archive call must be rejected at schema boundary
            bad_approve = rpc(
                {
                    "jsonrpc": "2.0",
                    "id": 5,
                    "method": "tools/call",
                    "params": {
                        "name": "opl_flow_approve_archive",
                        "arguments": {"bead_id": "opl-2", "approved_by": "owner", "confirmed": False},
                    },
                }
            )
            self.assertTrue("error" in bad_approve or bad_approve["result"].get("isError"))
        finally:
            if proc.stdin:
                proc.stdin.close()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()
            if proc.stdout:
                proc.stdout.close()
            if proc.stderr:
                proc.stderr.close()

    def test_session_discovery_reads_codex_and_antigravity_indexes_and_filters_subagents(self) -> None:
        import sqlite3
        from scripts import opl_session_discovery

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            codex_home = root / "codex_home"
            gemini_home = root / "gemini_home"
            dsh_home = root / "dsh_home"

            # Codex session_index.jsonl + rollout turn_context.model + subagent rollout
            (codex_home / "sessions").mkdir(parents=True)
            (codex_home / "session_index.jsonl").write_text(
                json.dumps({"id": "c-main-1", "thread_name": "Control Tower UX Redesign"}) + "\n",
                encoding="utf-8",
            )
            (codex_home / "sessions" / "rollout-main.jsonl").write_text(
                "\n".join(
                    [
                        json.dumps({
                            "type": "session_meta",
                            "payload": {
                                "id": "c-main-1",
                                "cwd": "/Users/demo/workspace/opl-studio",
                                "originator": "codex_cli_rs",
                                "model_provider": "gflab",
                            },
                        }),
                        json.dumps({
                            "type": "turn_context",
                            "payload": {"model": "gpt-6.2-sol"},
                        }),
                    ]
                )
                + "\n",
                encoding="utf-8",
            )
            (codex_home / "sessions" / "rollout-sub.jsonl").write_text(
                json.dumps({
                    "type": "session_meta",
                    "payload": {
                        "id": "c-sub-1",
                        "cwd": "/Users/demo/workspace/opl-studio",
                        "source": {"subagent": {"thread_spawn": {"depth": 1}}},
                        "model_provider": "gflab",
                    },
                })
                + "\n",
                encoding="utf-8",
            )

            # AntiGravity conversation_summaries.db + transcript.jsonl
            agy_root = gemini_home / "antigravity"
            agy_brain = agy_root / "brain"
            for cid, tail_obj in [
                ("a-main-1", {"type": "PLANNER_RESPONSE", "status": "DONE", "model": "gemini-4-neon-xhigh"}),
                ("a-sub-1", {"type": "PLANNER_RESPONSE", "status": "DONE", "model": "gemini-4-flash"}),
            ]:
                p = agy_brain / cid / ".system_generated" / "logs" / "transcript.jsonl"
                p.parent.mkdir(parents=True)
                p.write_text(json.dumps(tail_obj) + "\n", encoding="utf-8")

            conn = sqlite3.connect(str(agy_root / "conversation_summaries.db"))
            conn.execute(
                "CREATE TABLE conversation_summaries (conversation_id text PRIMARY KEY, title text, workspace_uris text, status text, parent_conversation_id text, nesting_depth integer, not_fully_idle numeric, killed numeric)"
            )
            conn.execute(
                "INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                ("a-main-1", "AntiGravity Control Tower", json.dumps(["file:///Users/demo/workspace/opl-flow"]), "CASCADE_RUN_STATUS_RUNNING", "", 0, 1, 0),
            )
            conn.execute(
                "INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                ("a-sub-1", "Helper worker", json.dumps(["file:///Users/demo/workspace/opl-flow"]), "CASCADE_RUN_STATUS_IDLE", "a-main-1", 1, 0, 0),
            )
            conn.commit()
            conn.close()

            discovery = opl_session_discovery.discover_local_sessions(
                codex_home=codex_home,
                gemini_home=gemini_home,
                dsh_home=dsh_home,
            )
            self.assertEqual(discovery["counts"]["total"], 4)
            self.assertEqual(discovery["counts"]["primary_total"], 2)
            self.assertEqual(discovery["counts"]["subagent_total"], 2)
            self.assertEqual(discovery["counts"]["unique_occupied_workspaces"], 2)
            self.assertEqual(len(discovery["active_workspace_occupants"]), 2)

            sanitized = opl_session_discovery.sanitize_sessions_for_projection(discovery, include_local_navigation=False)
            for row in sanitized["sessions"]:
                self.assertNotIn("title", row)
                self.assertNotIn("workspace_path", row)
                self.assertNotIn("session_id", row)
                self.assertIn("is_subagent", row)

            nav = opl_session_discovery.sanitize_sessions_for_projection(
                discovery, include_local_navigation=True, host_carrier="codex"
            )
            by_sid = {row["session_id"]: row for row in nav["sessions"]}
            self.assertEqual(by_sid["c-main-1"]["title"], "Control Tower UX Redesign")
            self.assertEqual(by_sid["c-main-1"]["model_label"], "gpt-6.2-sol")
            self.assertFalse(by_sid["c-main-1"]["is_subagent"])
            self.assertTrue(by_sid["c-sub-1"]["is_subagent"])
            self.assertEqual(by_sid["a-main-1"]["title"], "AntiGravity Control Tower")
            self.assertEqual(by_sid["a-main-1"]["workspace_label"], "opl-flow")
            self.assertEqual(by_sid["a-main-1"]["workspace_path"], "/Users/demo/workspace/opl-flow")
            self.assertEqual(by_sid["a-main-1"]["model_label"], "gemini-4-neon-xhigh")
            self.assertEqual(by_sid["a-main-1"]["status"], "active")
            self.assertFalse(by_sid["a-main-1"]["is_subagent"])
            self.assertTrue(by_sid["a-sub-1"]["is_subagent"])

    def test_ui_resource_serves_canonical_mcp_app_html_via_framework_and_cli(self) -> None:
        direct = adapter.read_ui_resource({})
        self.assertTrue(direct["ok"])
        self.assertEqual(direct["state"], "ready")
        data = direct["data"]
        self.assertEqual(data["uri"], adapter.UI_RESOURCE_URI)
        self.assertEqual(data["mimeType"], adapter.UI_RESOURCE_MIME_TYPE)
        self.assertNotIn('"__OPL_FLOW_INSTALLED_VERSION__"', data["text"])
        self.assertIn("opl-flow", data["text"].lower())

        via_framework = adapter.framework_contribution(
            {
                "schema_version": "opl-package-app-contribution-request.v1",
                "package_id": "opl-flow",
                "operation": "read",
                "ref": adapter.UI_RESOURCE_REF,
                "input": {},
            }
        )
        self.assertTrue(via_framework["ok"])
        self.assertEqual(via_framework["ref"], adapter.UI_RESOURCE_REF)
        self.assertEqual(via_framework["data"]["text"], data["text"])

        cli_run = subprocess.run(
            [sys.executable, str(REPO_ROOT / "scripts" / "opl_app_contribution.py"), "ui-resource"],
            cwd=REPO_ROOT,
            input="{}",
            text=True,
            capture_output=True,
            check=True,
        )
        cli_payload = json.loads(cli_run.stdout)
        self.assertTrue(cli_payload["ok"])
        self.assertEqual(cli_payload["data"]["uri"], adapter.UI_RESOURCE_URI)

    def test_dashboard_projects_sanitized_fleet_pool_leases_and_recent_runs(self) -> None:
        import datetime as dt
        from scripts import opl_state_store

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            instance = root / "opl-instance-demo"
            (instance / "fleet").mkdir(parents=True)
            (instance / "fleet/fleet.json").write_text(
                json.dumps({"schema": "codex_fleet_control.v1", "inventory": {"max_age_hours": 36}}),
                encoding="utf-8",
            )
            (instance / "fleet/nodes.json").write_text(
                json.dumps(
                    {
                        "schema": "codex_fleet_nodes.v1",
                        "flagship_node_id": "node-home",
                        "nodes": {
                            "node-home": {
                                "approved": True,
                                "display_name": "家用主力机",
                                "availability_policy": "always_on",
                                "labels": ["controller", "development", "macos"],
                                "notes": [],
                                "scheduling": {
                                    "requires_ac": False,
                                    "min_free_gb": 100,
                                    "occupancy_required": True,
                                    "idle_threshold_seconds": 900,
                                    "work_volume_required": False,
                                    "priority": 400,
                                    "site": "home",
                                    "network_tier": "lan",
                                    "preferred_for": ["mac-gui", "tart"],
                                },
                            },
                            "node-ws": {
                                "approved": True,
                                "display_name": "4090 工作站",
                                "availability_policy": "on_demand",
                                "labels": ["development", "windows", "wsl", "gpu"],
                                "notes": [],
                                "scheduling": {
                                    "requires_ac": False,
                                    "min_free_gb": 150,
                                    "occupancy_required": True,
                                    "idle_threshold_seconds": 900,
                                    "work_volume_required": False,
                                    "priority": 850,
                                    "site": "home",
                                    "network_tier": "lan",
                                    "preferred_for": ["gpu-compute", "linux-offload"],
                                },
                            },
                        },
                        "runner_roles": {"opl-windows-gpu": ["node-ws"]},
                    }
                ),
                encoding="utf-8",
            )
            now_dt = dt.datetime.now(dt.timezone.utc).replace(microsecond=0)
            now_iso = now_dt.isoformat()
            expires_iso = (now_dt + dt.timedelta(minutes=20)).isoformat()

            # Initialize git repo with local state branch holding snapshots
            subprocess.run(["git", "-C", str(instance), "init", "-b", "main"], check=True, capture_output=True)
            subprocess.run(["git", "-C", str(instance), "config", "user.email", "test@example.com"], check=True, capture_output=True)
            subprocess.run(["git", "-C", str(instance), "config", "user.name", "Test"], check=True, capture_output=True)
            subprocess.run(["git", "-C", str(instance), "add", "."], check=True, capture_output=True)
            subprocess.run(["git", "-C", str(instance), "commit", "-m", "main"], check=True, capture_output=True)
            subprocess.run(["git", "-C", str(instance), "checkout", "--orphan", "state"], check=True, capture_output=True)
            subprocess.run(["git", "-C", str(instance), "rm", "-rf", "."], check=True, capture_output=True)
            for nid, plat, gpu_name in (("node-home", "darwin", "Apple M5 Pro"), ("node-ws", "wsl", "NVIDIA GeForce RTX 4090")):
                ndir = instance / "nodes" / nid
                ndir.mkdir(parents=True)
                (ndir / "receipt.json").write_text(
                    json.dumps(
                        {
                            "schema": "codex_fleet_receipt.v1",
                            "node_id": nid,
                            "hostname_s": nid,
                            "platform": plat,
                            "architecture": "arm64" if plat == "darwin" else "x86_64",
                            "state": "CURRENT",
                            "drift": [],
                            "owner_actions": [],
                            "control_commit": "a" * 40,
                            "runner_commit": "b" * 40,
                            "updated_at": now_iso,
                        }
                    ),
                    encoding="utf-8",
                )
                (ndir / "inventory.json").write_text(
                    json.dumps(
                        {
                            "schema": "codex_fleet_inventory.v1",
                            "node_id": nid,
                            "observed_at": now_iso,
                            "host": {"system": "darwin" if plat == "darwin" else "linux"},
                            "execution": {"kind": "native" if plat == "darwin" else "wsl", "architecture": "arm64" if plat == "darwin" else "x86_64"},
                            "hardware": {"cpu_model": "Apple M5 Pro" if plat == "darwin" else "Intel(R) Core(TM) i9-13900K", "memory_bytes": 64 * 1024**3, "gpus": [{"name": gpu_name}]},
                            "capabilities": {"android_emulator": {"present": plat == "wsl"}, "virtualization": {"tart": {"present": plat == "darwin"}, "wsl": {"present": plat == "wsl"}}},
                            "baseline": {"codex": {"ready": True}, "tailscale": {"online": True}},
                            "software": {"docker": {"present": True}},
                        }
                    ),
                    encoding="utf-8",
                )
            subprocess.run(["git", "-C", str(instance), "add", "."], check=True, capture_output=True)
            subprocess.run(["git", "-C", str(instance), "commit", "-m", "state"], check=True, capture_output=True)
            subprocess.run(["git", "-C", str(instance), "checkout", "main"], check=True, capture_output=True)

            # Controller SQLite stores (lease + run history) and private routes with sensitive values
            state_root = root / "fleet-state"
            opl_state_store.write_lease_sqlite_store(
                state_root,
                {
                    "schema": "codex_fleet_leases.v2",
                    "generation": 1,
                    "leases": {
                        "node-ws": {
                            "lease_id": "11111111-1111-1111-1111-111111111111",
                            "generation": 1,
                            "nonce": "deadbeef" * 4,
                            "node_id": "node-ws",
                            "owner_task": "fleet-run-abcd1234",
                            "owner_thread": "fleet-run-abcd1234",
                            "owner_run": "run-abcd1234",
                            "role": None,
                            "workload_class": "job",
                            "priority": 300,
                            "preemptible": False,
                            "phase": "interruptible",
                            "acquired_at": now_iso,
                            "expires_at": expires_iso,
                            "control_commit": "a" * 40,
                            "dispatch_adapter": "ssh-session",
                            "admission": {
                                "checked_at": now_iso,
                                "inventory_age_seconds": 0,
                                "requirements": ["wsl"],
                                "min_memory_gb": 0,
                                "power_ok": True,
                                "storage_ok": True,
                                "thermal_ok": True,
                                "interactive_busy": False,
                                "busy": False,
                                "work_volume_ready": True,
                            },
                        }
                    },
                    "audit": [],
                },
                validator=lambda p: p,
                error_cls=RuntimeError,
            )
            opl_state_store.append_run_history_sqlite(
                state_root,
                {
                    "schema": opl_state_store.RUN_HISTORY_SCHEMA,
                    "run_id": "run-abcd1234",
                    "dispatch_id": "11111111-1111-1111-1111-111111111111",
                    "status": "completed",
                    "executed_on": "node-ws",
                    "fallback": False,
                    "command_summary": "python3 -m unittest discover",
                    "cwd_label": "opl-flow",
                    "requires": ["wsl"],
                    "prefer": ["linux-offload"],
                    "score": 867,
                    "started_at": now_iso,
                    "finished_at": now_iso,
                    "duration_ms": 650,
                    "exit_code": 0,
                    "timed_out": False,
                    "skipped": [],
                },
            )
            routes_path = root / "routes.json"
            routes_path.write_text(
                json.dumps(
                    {
                        "schema": "codex_fleet_routes.v1",
                        "routes": {
                            "node-home": {"local": True, "tailscale_host": "home.secret.ts.net"},
                            "node-ws": {
                                "ssh": "secret-ssh-alias",
                                "lan_host": "192.0.2.99",
                                "lan_ssh": "secret-lan-alias",
                                "power_control": {
                                    "kind": "wol",
                                    "mac": "00:11:22:33:44:55",
                                    "broadcast": "192.0.2.255",
                                    "port": 9,
                                },
                            },
                        },
                    }
                ),
                encoding="utf-8",
            )

            with (
                mock.patch.object(opl_workflow, "executable", return_value="bd"),
                mock.patch.object(opl_workflow, "supervisor_snapshot", return_value=_sample_snapshot()),
                mock.patch.object(adapter.opl_service, "router_service_status", return_value={"installed": False, "running": False}),
                mock.patch.object(adapter.opl_session_discovery, "discover_local_sessions", return_value={"sessions": [], "counts": {}}),
            ):
                resp = adapter.build_dashboard(
                    {
                        "instance_path": str(instance),
                        "fleet_state_root": str(state_root),
                        "fleet_routes_path": str(routes_path),
                    }
                )

            fleet_data = resp["data"]["fleet"]
            self.assertTrue(fleet_data["available"])
            self.assertEqual(fleet_data["counts"]["total_nodes"], 2)
            self.assertEqual(fleet_data["counts"]["active_leases"], 1)
            self.assertEqual(fleet_data["counts"]["recent_runs"], 1)
            self.assertEqual(fleet_data["counts"]["wakeable"], 1)
            self.assertEqual([n["node_id"] for n in fleet_data["nodes"]], ["node-ws", "node-home"])
            ws = fleet_data["nodes"][0]
            self.assertEqual(ws["runner_status"], "running")
            self.assertTrue(ws["wake_capable"])
            self.assertTrue(ws["has_lan_route"])
            self.assertEqual(ws["network_tier"], "lan")
            self.assertEqual(ws["site"], "home")
            self.assertIn("cuda", ws["capabilities"])
            self.assertIn("android-emulator", ws["capabilities"])
            self.assertEqual(fleet_data["recent_runs"][0]["run_id"], "run-abcd1234")

            serialized = json.dumps(resp, ensure_ascii=False)
            for forbidden in ("192.0.2.99", "00:11:22:33:44:55", "secret-ssh-alias", "secret-lan-alias", "home.secret.ts.net", "deadbeef"):
                self.assertNotIn(forbidden, serialized)


if __name__ == "__main__":
    unittest.main()
