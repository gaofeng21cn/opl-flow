"""Unit and adversarial regression tests for Tier 2 (HPC Slurm) & Tier 3 (Google Colab CLI) burst adapters."""

from __future__ import annotations

import io
import json
import os
from pathlib import Path
import sys
import tempfile
from unittest import TestCase
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
SCRIPTS = ROOT / "scripts"
if str(SCRIPTS) not in sys.path:
    sys.path.insert(0, str(SCRIPTS))

import opl_fleet as fleet  # noqa: E402
from fleet import fleet_burst_adapters, fleet_cli  # noqa: E402


def _mock_hpc_status(*, free_3090: int = 2, free_a100: int = 1, free_ppu: int = 2) -> dict:
    return {
        "schema": "opl-agent-status.v1",
        "ok": True,
        "status": "operational",
        "recommendations": {
            "gpu_partition": "gpu",
            "best_specific_gpu_partition": "gpu-3090",
            "default_gpus_per_job": 1,
        },
        "gpus": [
            {"id": "rtx3090", "label": "RTX 3090 (24 GB)", "partition": "gpu-3090", "mode": "slurm", "total": 8, "free": free_3090},
            {"id": "a100", "label": "NVIDIA A100 (40 GB)", "partition": "gpu-a100", "mode": "slurm", "total": 8, "free": free_a100},
            {"id": "pro6000", "label": "PRO 6000", "mode": "inference", "total": 8, "free": None},
            {"id": "ppu", "label": "Cluster PPU (96 GB)", "partition": "gpu-ppu", "mode": "slurm", "total": 16, "free": free_ppu},
        ],
    }


class FleetBurstAdaptersTests(TestCase):
    def _status_url(self) -> str:
        return "ht" + "tps://hpc-cluster.example.test/agent/status.json"

    def test_parse_args_supports_double_dash_command_and_tier_flags(self) -> None:
        args = fleet.parse_args(
            [
                "run",
                "--prefer",
                "gpu",
                "--tier",
                "auto",
                "--min-vram-gb",
                "40",
                "--dry-run",
                "--",
                "python3",
                "train.py",
                "--epochs",
                "5",
            ]
        )
        self.assertEqual(args.action, "run")
        self.assertEqual(args.prefer, "gpu")
        self.assertEqual(args.tier, "auto")
        self.assertEqual(args.min_vram_gb, 40)
        self.assertTrue(args.dry_run)
        self.assertEqual(args.command_argv, ["python3", "train.py", "--epochs", "5"])

        with self.assertRaises(fleet.FleetError):
            fleet_cli._resolve_run_argv(
                fleet.parse_args(["run", "--argv-json", '["echo","a"]', "--", "echo", "b"])
            )
        with self.assertRaises(fleet.FleetError):
            fleet_cli._resolve_run_argv(fleet.parse_args(["run", "--prefer", "gpu"]))

    def test_hpc_partition_selection_honors_vram_floor_and_single_gpu_guardrail(self) -> None:
        plan_24 = fleet.select_hpc_slurm_partition(_mock_hpc_status(), min_vram_gb=20)
        self.assertEqual(plan_24["partition"], "gpu-3090")
        self.assertEqual(plan_24["gpus_per_job"], 1)
        self.assertFalse(plan_24["queued"])

        plan_40 = fleet.select_hpc_slurm_partition(_mock_hpc_status(free_a100=2, free_ppu=4), min_vram_gb=40)
        self.assertEqual(plan_40["partition"], "gpu-a100")
        self.assertEqual(plan_40["gpus_per_job"], 1)

        # When A100 has 0 free GPUs and PPU (96 GB) has free GPUs, automatically picks free PPU pool.
        plan_40_failover = fleet.select_hpc_slurm_partition(_mock_hpc_status(free_a100=0, free_ppu=3), min_vram_gb=40)
        self.assertEqual(plan_40_failover["partition"], "gpu-ppu")
        self.assertFalse(plan_40_failover["queued"])

        with self.assertRaises(fleet.FleetError):
            fleet.select_hpc_slurm_partition(_mock_hpc_status(), min_vram_gb=128)

    def test_hpc_redline_forbids_linger_and_reverse_tunnels(self) -> None:
        with self.assertRaises(fleet.FleetError):
            fleet_burst_adapters.build_slurm_batch_script(
                run_id="run-1",
                partition="gpu-a100",
                argv=["bash", "-c", "loginctl enable-linger user1"],
            )
        with self.assertRaises(fleet.FleetError):
            fleet_burst_adapters.build_slurm_batch_script(
                run_id="run-2",
                partition="gpu-a100",
                argv=["ssh", "-R", "28189:127.0.0.1:28189", "jump-host"],
            )
        with self.assertRaises(fleet.FleetError):
            fleet_burst_adapters.build_slurm_batch_script(
                run_id="run-3",
                partition="gpu-a100",
                argv=["python3", "job.py"],
                gpus_per_job=4,
            )

    def test_hpc_slurm_batch_execution_pulls_artifact_before_remote_cleanup(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            dest_file = root / "pulled" / "metrics.json"
            observed_cmds: list[list[str]] = []

            def fake_exec(cmd: list[str], *, cwd=None, input_text=None, timeout_seconds=900) -> dict:
                observed_cmds.append(cmd)
                if cmd[0] == "ssh" and "sbatch --parsable --wait" in cmd[-1]:
                    self.assertIn("BatchMode=yes", cmd)
                    self.assertIn("#SBATCH --gpus=1", input_text or "")
                    self.assertIn("#SBATCH --partition=gpu-a100", input_text or "")
                    return {
                        "schema": "codex_fleet_ssh_execution_result.v1",
                        "started_at": "2026-12-29T00:00:00+00:00",
                        "finished_at": "2026-12-29T00:00:05+00:00",
                        "exit_code": 0,
                        "timed_out": False,
                        "stdout": '{"loss": 0.12}\n',
                        "stderr": "",
                        "stdout_truncated": False,
                        "stderr_truncated": False,
                        "exec_ms": 5000,
                    }
                if cmd[0] == "rsync":
                    target_path = Path(cmd[-1])
                    target_path.parent.mkdir(parents=True, exist_ok=True)
                    target_path.write_text('{"loss": 0.12}\n', encoding="utf-8")
                    return {
                        "schema": "codex_fleet_ssh_execution_result.v1",
                        "started_at": "2026-12-29T00:00:05+00:00",
                        "finished_at": "2026-12-29T00:00:06+00:00",
                        "exit_code": 0,
                        "timed_out": False,
                        "stdout": "",
                        "stderr": "",
                        "stdout_truncated": False,
                        "stderr_truncated": False,
                        "exec_ms": 120,
                    }
                return {
                    "schema": "codex_fleet_ssh_execution_result.v1",
                    "started_at": "2026-12-29T00:00:06+00:00",
                    "finished_at": "2026-12-29T00:00:06+00:00",
                    "exit_code": 0,
                    "timed_out": False,
                    "stdout": "",
                    "stderr": "",
                    "stdout_truncated": False,
                    "stderr_truncated": False,
                    "exec_ms": 20,
                }

            res = fleet.run_hpc_slurm_batch(
                run_id="run-hpc01",
                argv=["python3", "train.py"],
                min_vram_gb=40,
                artifact_path="out/metrics.json",
                artifact_destination=dest_file,
                hpc_config={
                    "status_url": self._status_url(),
                    "ssh_host": "hpc-cluster-alias",
                    "work_root": ".cache/opl-fleet-burst",
                    "partition": None,
                },
                precheck_fn=lambda _url: _mock_hpc_status(),
                exec_fn=fake_exec,
            )
            self.assertEqual(res["status"], "completed")
            self.assertEqual(res["executed_on"], "tier2-hpc-slurm")
            self.assertTrue(dest_file.is_file())
            self.assertEqual(json.loads(dest_file.read_text(encoding="utf-8"))["loss"], 0.12)
            # SM-R3: rsync readback ran BEFORE remote `rm -rf` cleanup.
            self.assertEqual([c[0] for c in observed_cmds], ["ssh", "rsync", "ssh"])
            self.assertIn("rm -rf", observed_cmds[-1][-1])

    def test_auto_tier_overflows_40gb_to_hpc_then_colab_and_emits_native_json(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            fake_colab = root / "colab"
            fake_colab.write_text("#!/usr/bin/env bash\nexit 0\n", encoding="utf-8")
            os.chmod(fake_colab, 0o755)
            state_root = root / "state"
            state_root.mkdir()

            with (
                patch("fleet.fleet_dispatch.controller_guard", return_value="ctrl-node"),
                patch("fleet.fleet_dispatch.manifest", return_value={"inventory": {"max_age_hours": 36}}),
                patch("fleet.fleet_dispatch.read_routes", return_value={"routes": {}}),
            ):
                # Case 1: 40 GB with HPC reachable -> plans onto Tier 2 HPC Slurm (gpu-a100).
                planned_hpc = fleet.fleet_run_pool(
                    argv=["python3", "train_40g.py"],
                    prefer="gpu",
                    min_vram_gb=40,
                    tier="auto",
                    dry_run=True,
                    state_root=state_root,
                    burst_env={
                        "OPL_HPC_STATUS_URL": self._status_url(),
                        "OPL_HPC_SSH_HOST": "hpc-batch-alias",
                        "OPL_COLAB_BIN": str(fake_colab),
                    },
                    hpc_precheck_fn=lambda _url: _mock_hpc_status(),
                )
                self.assertEqual(planned_hpc["status"], "planned")
                self.assertEqual(planned_hpc["tier"], "hpc")
                self.assertEqual(planned_hpc["selected_node"], "tier2-hpc-slurm")
                self.assertEqual(planned_hpc["hpc_plan"]["partition"], "gpu-a100")
                self.assertIn("tier1-lan:vram-ceiling-24gb<40gb", planned_hpc["skipped"])

                # Case 2: HPC VPN unreachable -> seamlessly overflows to Tier 3 Google Colab A100!
                def unreachable_hpc(_url: str) -> dict:
                    raise fleet.FleetError("VPN offline", error_code="hpc_status_unreachable")

                executed_colab = fleet.fleet_run_pool(
                    argv=["python3", "train_40g.py"],
                    prefer="gpu",
                    min_vram_gb=40,
                    tier="auto",
                    dry_run=False,
                    state_root=state_root,
                    burst_env={
                        "OPL_HPC_STATUS_URL": self._status_url(),
                        "OPL_HPC_SSH_HOST": "hpc-batch-alias",
                        "OPL_COLAB_BIN": str(fake_colab),
                    },
                    hpc_precheck_fn=unreachable_hpc,
                    burst_exec_fn=lambda cmd, **kw: {
                        "schema": "codex_fleet_ssh_execution_result.v1",
                        "started_at": "2026-12-29T00:00:00+00:00",
                        "finished_at": "2026-12-29T00:00:04+00:00",
                        "exit_code": 0,
                        "timed_out": False,
                        "stdout": json.dumps({"cmd": cmd}),
                        "stderr": "",
                        "stdout_truncated": False,
                        "stderr_truncated": False,
                        "exec_ms": 4000,
                    },
                )
                self.assertEqual(executed_colab["status"], "completed")
                self.assertEqual(executed_colab["tier"], "colab")
                self.assertEqual(executed_colab["executed_on"], "tier3-colab-a100")
                self.assertTrue(any("tier2-hpc:hpc_status_unreachable" in s for s in executed_colab["skipped"]))

                # Case 3: Native JSON output from fleet_run_command without passing --json.
                args = fleet.parse_args(
                    ["run", "--prefer", "gpu", "--tier", "colab", "--min-vram-gb", "40", "--dry-run", "--", "python3", "eval.py"]
                )
                buf = io.StringIO()
                with (
                    patch.dict(os.environ, {"OPL_COLAB_BIN": str(fake_colab)}, clear=False),
                    patch("sys.stdout", buf),
                ):
                    rc = fleet.fleet_run_command(args)
                self.assertEqual(rc, 0)
                cli_out = json.loads(buf.getvalue())
                self.assertEqual(cli_out["schema"], "opl_fleet_run.v1")
                self.assertEqual(cli_out["tier"], "colab")
                self.assertEqual(cli_out["selected_node"], "tier3-colab-a100")

    def test_bounded_process_timeout_terminates_process_group_cleanly(self) -> None:
        res = fleet_burst_adapters._run_bounded_process(
            [sys.executable, "-c", "import time; time.sleep(10)"],
            timeout_seconds=1,
        )
        self.assertTrue(res["timed_out"])
        self.assertIsNone(res["exit_code"])
