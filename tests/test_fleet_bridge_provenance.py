import datetime as dt
import json
import sys
import unittest
from pathlib import Path
import tempfile
from unittest import mock

SCRIPT_DIR = Path(__file__).resolve().parents[1] / "scripts"
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

import opl_app_contribution as contrib
from fleet import fleet_common, fleet_dispatch


class FleetBridgeProvenanceAndLiveProbeTests(unittest.TestCase):
    def test_external_run_record_preserves_provenance_and_live_probes(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "instance"
            state_root = Path(tmp) / "state"
            routes_path = Path(tmp) / "routes.json"
            pointer_path = Path(tmp) / "instance-pointer.json"
            (root / "fleet").mkdir(parents=True)
            state_root.mkdir(parents=True)
            pointer_path.write_text(
                json.dumps({"schema": "opl_flow_instance_pointer.v1", "path": str(root)}),
                encoding="utf-8",
            )

            (root / "fleet" / "fleet.json").write_text(
                json.dumps({"schema": "codex_fleet_manifest.v1", "repository": "gaofeng21cn/test", "inventory": {"max_age_hours": 36}}),
                encoding="utf-8",
            )
            (root / "fleet" / "nodes.json").write_text(
                json.dumps(
                    {
                        "schema": "codex_fleet_nodes.v1",
                        "flagship_node_id": "mac-mini",
                        "nodes": {
                            "mac-mini": {
                                "approved": True,
                                "display_name": "Mac mini",
                                "labels": ["controller"],
                                "availability_policy": "always_on",
                                "scheduling": {"site": "home", "network_tier": "lan", "priority": 900},
                            },
                            "workstation": {
                                "approved": True,
                                "display_name": "Workstation",
                                "labels": ["gpu"],
                                "availability_policy": "always_on",
                                "scheduling": {"site": "home", "network_tier": "lan", "priority": 850},
                            },
                        },
                    }
                ),
                encoding="utf-8",
            )
            routes_path.write_text(
                json.dumps(
                    {
                        "routes": {
                            "mac-mini": {"local": True},
                            "workstation": {
                                "lan_host": "192.168.50.10",
                                "ssh": "workstation",
                                "power_control": {"kind": "wol", "mac": "aa:bb:cc:dd:ee:ff"},
                            },
                        }
                    }
                ),
                encoding="utf-8",
            )

            now_iso = dt.datetime.now(dt.timezone.utc).replace(microsecond=0).isoformat()
            (state_root / "live_probes.json").write_text(
                json.dumps(
                    {
                        "schema": "opl_fleet_live_probes.v1",
                        "nodes": {
                            "mac-mini": {"online": True, "channel": "local", "tailscale_online": True, "probed_at": now_iso},
                            "workstation": {"online": False, "channel": None, "tailscale_online": False, "probed_at": now_iso},
                        },
                    }
                ),
                encoding="utf-8",
            )

            with fleet_common.runtime_path_overrides(
                instance_pointer_path=pointer_path,
                routes_path=routes_path,
                state_root=state_root,
            ), mock.patch.object(fleet_common, "CONFIG_PATH", Path(tmp) / "node.json"), mock.patch.object(
                fleet_common, "CONTROL_ROOT", fleet_common.CONTROL_ROOT
            ):
                fleet_common.configure_instance(str(root))
                orig_guard = fleet_dispatch.controller_guard
                fleet_dispatch.controller_guard = lambda: "mac-mini"
                try:
                    rec = fleet_dispatch.record_external_run_history(
                        executed_on="workstation",
                        status="completed",
                        command_summary="pytest -q",
                        source="remote-compute",
                        cwd_label="med-autocast",
                        exit_code=0,
                        started_at="2026-12-05T00:00:00Z",
                        finished_at="2026-12-05T00:00:12Z",
                        origin_node="mac-mini",
                        origin_carrier="antigravity",
                        origin_context="med-autocast",
                        route_channel="lan",
                        woken=True,
                        state_root=state_root,
                    )
                finally:
                    fleet_dispatch.controller_guard = orig_guard

            self.assertEqual(rec["origin_carrier"], "antigravity")
            self.assertEqual(rec["route_channel"], "lan")
            self.assertTrue(rec["woken"])

            overview = contrib._build_fleet_overview(
                root,
                fleet_state_root=state_root,
                fleet_routes_path=routes_path,
            )
            self.assertTrue(overview["available"])
            nodes_by_id = {n["node_id"]: n for n in overview["nodes"]}
            self.assertEqual(nodes_by_id["mac-mini"]["runner_status"], "ready")
            # Workstation has wake_capable=True and live_probe.online=False -> accurately shown as on_demand (wakeable)!
            self.assertEqual(nodes_by_id["workstation"]["runner_status"], "on_demand")
            self.assertFalse(nodes_by_id["workstation"]["live_probe"]["online"])

            run0 = overview["recent_runs"][0]
            self.assertEqual(run0["source"], "remote-compute")
            self.assertEqual(run0["origin_node"], "mac-mini")
            self.assertEqual(run0["origin_carrier"], "antigravity")
            self.assertEqual(run0["origin_context"], "med-autocast")
            self.assertEqual(run0["route_channel"], "lan")
            self.assertTrue(run0["woken"])


if __name__ == "__main__":
    unittest.main()
