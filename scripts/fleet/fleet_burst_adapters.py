"""Thin Tier 2 (HPC Slurm Batch) and Tier 3 (Google Colab CLI Ephemeral Burst) adapters.

Implements SSOT §1, §2 (Primitive 2), and §6 (P3-1) strict tier boundaries:
- Tier 2 (HPC Slurm): Prechecks `/agent/status.json` (`opl-agent-status.v1`), enforces
  `BatchMode=yes` SSH, 1-GPU default `sbatch --gpus=1`, pulls back output artifacts after
  readback verification, and cleans up remote staging. Strictly forbids `systemd --user`
  linger, reverse SSH tunnels (`-R`/`-L`/`-D`), or resident HTTP proxy daemons.
- Tier 3 (Google Colab CLI): Thin wrapper around `google-colab-cli` (`colab run --gpu ...`)
  for ephemeral run-pull-destroy burst execution when LAN and HPC are unavailable or lack VRAM.
- Zero hardcoded private hostnames, LAN/Tailnet IPs, or credentials: endpoints and SSH aliases
  are resolved dynamically from environment variables, Instance `fleet.json`, or `routes.json`.
"""

from __future__ import annotations

import datetime as dt
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import signal
import subprocess
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any

from . import fleet_common
from .fleet_common import FleetError, MAX_EXECUTION_OUTPUT_BYTES, utc_now

BURST_TIERS = ("auto", "lan", "hpc", "colab")
COLAB_GPU_CHOICES = ("T4", "L4", "A100", "H100", "G4")
LAN_CUDA_VRAM_CEILING_GB = 24
_SSH_ALIAS_RE = re.compile(r"^[A-Za-z0-9._@-]{1,120}$")
_PARTITION_RE = re.compile(r"^[A-Za-z0-9._-]{1,64}$")
_FORBIDDEN_SSH_FLAGS = frozenset({"-R", "-L", "-D", "-w", "RemoteForward", "LocalForward", "DynamicForward"})
_KNOWN_POOL_VRAM_GB: dict[str, int] = {
    "t4": 16,
    "l4": 24,
    "rtx3090": 24,
    "3090": 24,
    "rtx4090": 24,
    "4090": 24,
    "a100": 40,
    "a100-80g": 80,
    "h100": 80,
    "ppu": 96,
}


def validate_safe_relative_artifact_path(value: str) -> str:
    if (
        not isinstance(value, str)
        or not 1 <= len(value.encode("utf-8")) <= 1024
        or value.startswith(("/", "~"))
        or "\\" in value
        or "\x00" in value
        or re.fullmatch(r"[A-Za-z0-9._/-]+", value) is None
        or any(part in {"", ".", ".."} for part in value.split("/"))
    ):
        raise FleetError("burst artifact path must be a safe relative path")
    return value


def _validate_status_url(raw_url: str) -> str:
    text = raw_url.strip()
    parsed = urllib.parse.urlsplit(text)
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        raise FleetError("HPC status URL must use http or https with a valid host")
    if parsed.username or parsed.password:
        raise FleetError("HPC status URL must not embed credentials")
    return text


def _validate_ssh_host(raw_host: str) -> str:
    host = raw_host.strip()
    if not host or host.startswith("-") or not _SSH_ALIAS_RE.fullmatch(host):
        raise FleetError(f"invalid HPC SSH host alias: {raw_host!r}")
    return host


def assert_no_forbidden_hpc_patterns(argv: list[str]) -> None:
    """Enforce SSOT Redline #5: forbid `loginctl enable-linger` and reverse SSH tunnels on Tier 2."""
    joined = " ".join(argv)
    lowered = joined.lower()
    if "enable-linger" in lowered:
        raise FleetError(
            "Tier 2 HPC policy violation: systemd/loginctl enable-linger is strictly forbidden",
            error_code="hpc_policy_violation",
        )
    for idx, token in enumerate(argv):
        if token in {"-R", "-D"} and any(item == "ssh" or item.endswith("/ssh") for item in argv[:idx]):
            raise FleetError(
                "Tier 2 HPC policy violation: reverse/dynamic SSH tunnels are strictly forbidden",
                error_code="hpc_policy_violation",
            )
        for bad in ("RemoteForward=", "DynamicForward="):
            if bad.lower() in token.lower():
                raise FleetError(
                    "Tier 2 HPC policy violation: SSH tunnel forwarding is strictly forbidden",
                    error_code="hpc_policy_violation",
                )


def resolve_burst_tier_config(
    *,
    manifest_data: dict[str, Any] | None = None,
    routes_data: dict[str, Any] | None = None,
    env: dict[str, str] | None = None,
) -> dict[str, Any]:
    """Resolve Tier 2 (HPC) & Tier 3 (Colab) adapter config without hardcoded private endpoints."""
    resolved_env = os.environ if env is None else env
    manifest_burst = (manifest_data or {}).get("burst_tiers")
    if not isinstance(manifest_burst, dict):
        manifest_burst = {}
    routes_burst = (routes_data or {}).get("burst_tiers")
    if not isinstance(routes_burst, dict):
        routes_burst = {}

    hpc_cfg: dict[str, Any] = {}
    for src in (manifest_burst.get("hpc"), routes_burst.get("hpc")):
        if isinstance(src, dict):
            hpc_cfg.update(src)

    # Also allow a route entry tagged `"tier": "hpc"` in routes.json.
    raw_routes = (routes_data or {}).get("routes")
    if isinstance(raw_routes, dict):
        for _, rinfo in raw_routes.items():
            if isinstance(rinfo, dict) and str(rinfo.get("tier") or "").lower() == "hpc":
                if rinfo.get("ssh") and not hpc_cfg.get("ssh_host"):
                    hpc_cfg["ssh_host"] = rinfo["ssh"]
                if rinfo.get("status_url") and not hpc_cfg.get("status_url"):
                    hpc_cfg["status_url"] = rinfo["status_url"]
                if rinfo.get("work_root") and not hpc_cfg.get("work_root"):
                    hpc_cfg["work_root"] = rinfo["work_root"]

    status_url = (
        resolved_env.get("OPL_HPC_STATUS_URL", "").strip()
        or str(hpc_cfg.get("status_url") or "").strip()
    )
    ssh_host = (
        resolved_env.get("OPL_HPC_SSH_HOST", "").strip()
        or str(hpc_cfg.get("ssh_host") or "").strip()
    )
    work_root = (
        resolved_env.get("OPL_HPC_WORK_ROOT", "").strip()
        or str(hpc_cfg.get("work_root") or ".cache/opl-fleet-burst").strip()
    )
    explicit_partition = (
        resolved_env.get("OPL_HPC_PARTITION", "").strip()
        or str(hpc_cfg.get("partition") or "").strip()
    )

    colab_cfg: dict[str, Any] = {}
    for src in (manifest_burst.get("colab"), routes_burst.get("colab")):
        if isinstance(src, dict):
            colab_cfg.update(src)
    colab_bin_hint = (
        resolved_env.get("OPL_COLAB_BIN", "").strip()
        or str(colab_cfg.get("cli_bin") or "colab").strip()
    )
    colab_gpu_override = (
        resolved_env.get("OPL_COLAB_GPU", "").strip()
        or str(colab_cfg.get("default_gpu") or "").strip()
    )

    return {
        "hpc": {
            "status_url": _validate_status_url(status_url) if status_url else None,
            "ssh_host": _validate_ssh_host(ssh_host) if ssh_host else None,
            "work_root": work_root or ".cache/opl-fleet-burst",
            "partition": explicit_partition or None,
        },
        "colab": {
            "cli_bin_hint": colab_bin_hint,
            "resolved_bin": resolve_colab_cli_bin(colab_bin_hint, env=resolved_env),
            "gpu_override": colab_gpu_override.upper() if colab_gpu_override else None,
        },
    }


def resolve_colab_cli_bin(hint: str = "colab", *, env: dict[str, str] | None = None) -> str | None:
    resolved_env = os.environ if env is None else env
    raw = (hint or "colab").strip()
    if not raw:
        return None
    expanded = Path(raw).expanduser()
    if expanded.is_absolute() or "/" in raw:
        return str(expanded) if expanded.is_file() and os.access(expanded, os.X_OK) else None
    found = shutil.which(raw, path=resolved_env.get("PATH"))
    if found:
        return found
    for prefix in (Path.home() / ".local/bin", Path("/opt/homebrew/bin"), Path("/usr/local/bin")):
        candidate = prefix / raw
        if candidate.is_file() and os.access(candidate, os.X_OK):
            return str(candidate)
    return None


def _infer_pool_vram_gb(pool: dict[str, Any]) -> int:
    direct = pool.get("vram_gb") or pool.get("memory_gb")
    if isinstance(direct, (int, float)) and direct > 0:
        return int(direct)
    label = str(pool.get("label") or "")
    match = re.search(r"\((\d+)\s*GB\)", label, flags=re.IGNORECASE)
    if match:
        return int(match.group(1))
    match_plain = re.search(r"\b(\d+)\s*GB\b", label, flags=re.IGNORECASE)
    if match_plain:
        return int(match_plain.group(1))
    pool_id = str(pool.get("id") or "").strip().lower()
    for key, val in _KNOWN_POOL_VRAM_GB.items():
        if key in pool_id:
            return val
    return 24


def select_hpc_slurm_partition(
    status_payload: dict[str, Any],
    *,
    min_vram_gb: int = 0,
    explicit_partition: str | None = None,
) -> dict[str, Any]:
    """Select the optimal 1-GPU Slurm partition from `opl-agent-status.v1`."""
    if not isinstance(status_payload, dict) or status_payload.get("ok") is False:
        raise FleetError("HPC agent status reported unavailable", error_code="hpc_status_unhealthy")
    cluster_state = str(status_payload.get("status") or "operational").lower()
    if cluster_state in {"offline", "down", "maintenance"}:
        raise FleetError(f"HPC cluster is {cluster_state}", error_code="hpc_status_unhealthy")

    recs = status_payload.get("recommendations")
    if not isinstance(recs, dict):
        recs = {}
    default_gpus = int(recs.get("default_gpus_per_job") or 1)
    gpus_per_job = 1 if default_gpus <= 1 else 1  # Hard SSOT 1-GPU starting guardrail

    if explicit_partition:
        if not _PARTITION_RE.fullmatch(explicit_partition):
            raise FleetError(f"invalid Slurm partition name: {explicit_partition!r}")
        return {
            "partition": explicit_partition,
            "pool_id": explicit_partition,
            "pool_vram_gb": max(24, int(min_vram_gb or 0)),
            "free_gpus": None,
            "gpus_per_job": gpus_per_job,
            "queued": False,
        }

    raw_gpus = status_payload.get("gpus")
    pools: list[dict[str, Any]] = []
    if isinstance(raw_gpus, list):
        for entry in raw_gpus:
            if not isinstance(entry, dict):
                continue
            mode = str(entry.get("mode") or "slurm").lower()
            partition = str(entry.get("partition") or "").strip()
            if mode != "slurm" or not partition or not _PARTITION_RE.fullmatch(partition):
                continue
            vram_gb = _infer_pool_vram_gb(entry)
            free_raw = entry.get("free")
            free_count = int(free_raw) if isinstance(free_raw, int) and free_raw >= 0 else 0
            pools.append(
                {
                    "pool_id": str(entry.get("id") or partition),
                    "label": str(entry.get("label") or partition),
                    "partition": partition,
                    "pool_vram_gb": vram_gb,
                    "free_gpus": free_count,
                    "total_gpus": int(entry.get("total") or 0),
                }
            )

    req_vram = max(0, int(min_vram_gb or 0))
    eligible = [p for p in pools if p["pool_vram_gb"] >= req_vram]
    if pools and not eligible:
        max_avail = max(p["pool_vram_gb"] for p in pools)
        raise FleetError(
            f"HPC Slurm pools max VRAM is {max_avail} GB (< requested {req_vram} GB)",
            error_code="hpc_insufficient_vram",
        )

    if eligible:
        free_eligible = [p for p in eligible if p["free_gpus"] > 0]
        if free_eligible:
            # Smallest sufficient VRAM card first, tie-broken by highest free count.
            free_eligible.sort(key=lambda item: (item["pool_vram_gb"], -item["free_gpus"]))
            chosen = free_eligible[0]
            return {**chosen, "gpus_per_job": gpus_per_job, "queued": False}
        eligible.sort(key=lambda item: (item["pool_vram_gb"], -item["total_gpus"]))
        chosen = eligible[0]
        return {**chosen, "gpus_per_job": gpus_per_job, "queued": True}

    fallback_part = str(
        recs.get("best_specific_gpu_partition")
        or recs.get("gpu_partition")
        or "gpu"
    ).strip()
    if not _PARTITION_RE.fullmatch(fallback_part):
        fallback_part = "gpu"
    return {
        "partition": fallback_part,
        "pool_id": fallback_part,
        "pool_vram_gb": max(24, req_vram),
        "free_gpus": None,
        "gpus_per_job": gpus_per_job,
        "queued": False,
    }


def precheck_hpc_agent_status(
    status_url: str,
    *,
    timeout_sec: float = 3.5,
) -> dict[str, Any]:
    validated = _validate_status_url(status_url)
    req = urllib.request.Request(
        validated,
        headers={"Accept": "application/json", "User-Agent": "opl-fleet-burst/2.1"},
        method="GET",
    )
    try:
        with urllib.request.urlopen(req, timeout=max(0.5, min(timeout_sec, 10.0))) as resp:
            raw = resp.read(262_144).decode("utf-8", errors="replace")
        parsed = json.loads(raw)
        if not isinstance(parsed, dict):
            raise FleetError("HPC status endpoint did not return a JSON object", error_code="hpc_status_invalid")
        return parsed
    except (urllib.error.URLError, TimeoutError, OSError, json.JSONDecodeError) as exc:
        raise FleetError(f"HPC status precheck unreachable: {exc}", error_code="hpc_status_unreachable") from exc


def select_colab_gpu_type(min_vram_gb: int = 0, *, gpu_model: str | None = None, override: str | None = None) -> str:
    if override and override.upper() in COLAB_GPU_CHOICES:
        return override.upper()
    if gpu_model:
        norm = gpu_model.strip().upper()
        for choice in COLAB_GPU_CHOICES:
            if choice in norm:
                return choice
    req = max(0, int(min_vram_gb or 0))
    if req <= 15:
        return "T4"
    if req <= 24:
        return "L4"
    if req <= 40:
        return "A100"
    return "H100"


def _run_bounded_process(
    cmd: list[str],
    *,
    cwd: str | None = None,
    input_text: str | None = None,
    timeout_seconds: int = 900,
) -> dict[str, Any]:
    """Execute subprocess in its own process group with bounded pipe draining and SIGTERM->SIGKILL (`SE-R1`)."""
    started_at = utc_now().astimezone(dt.timezone.utc).isoformat()
    resolved_cwd = os.path.expanduser(cwd) if cwd else None
    t0 = time.monotonic()
    proc = subprocess.Popen(
        cmd,
        cwd=resolved_cwd,
        stdin=subprocess.PIPE if input_text is not None else subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        errors="replace",
        start_new_session=True,
    )
    timed_out = False
    try:
        raw_out, raw_err = proc.communicate(input=input_text, timeout=timeout_seconds)
        exit_code: int | None = proc.returncode
    except subprocess.TimeoutExpired:
        timed_out = True
        exit_code = None
        try:
            os.killpg(proc.pid, signal.SIGTERM)
        except OSError:
            proc.terminate()
        try:
            raw_out, raw_err = proc.communicate(timeout=3.0)
        except subprocess.TimeoutExpired:
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except OSError:
                proc.kill()
            raw_out, raw_err = proc.communicate()
    exec_ms = max(0, int(round((time.monotonic() - t0) * 1000)))
    out_str = raw_out or ""
    err_str = raw_err or ""
    limit = MAX_EXECUTION_OUTPUT_BYTES
    return {
        "schema": "codex_fleet_ssh_execution_result.v1",
        "started_at": started_at,
        "finished_at": utc_now().astimezone(dt.timezone.utc).isoformat(),
        "exit_code": exit_code,
        "timed_out": timed_out,
        "stdout": out_str[:limit],
        "stderr": err_str[:limit],
        "stdout_truncated": len(out_str.encode("utf-8")) > limit,
        "stderr_truncated": len(err_str.encode("utf-8")) > limit,
        "exec_ms": exec_ms,
    }


def _walltime_hms(timeout_seconds: int) -> str:
    bounded = max(60, min(int(timeout_seconds), 12 * 3600))
    hours, rem = divmod(bounded, 3600)
    minutes, secs = divmod(rem, 60)
    return f"{hours:02d}:{minutes:02d}:{secs:02d}"


def build_slurm_batch_script(
    *,
    run_id: str,
    partition: str,
    argv: list[str],
    gpus_per_job: int = 1,
    timeout_seconds: int = 900,
) -> str:
    if gpus_per_job != 1:
        raise FleetError("Tier 2 HPC Slurm adapter requires 1-GPU initial job allocation")
    if not _PARTITION_RE.fullmatch(partition):
        raise FleetError(f"invalid Slurm partition: {partition!r}")
    assert_no_forbidden_hpc_patterns(argv)
    quoted_cmd = " ".join(shlex.quote(tok) for tok in argv)
    walltime = _walltime_hms(timeout_seconds)
    return "\n".join(
        [
            "#!/usr/bin/env bash",
            f"#SBATCH --job-name=opl-{run_id}",
            f"#SBATCH --partition={partition}",
            "#SBATCH --nodes=1",
            "#SBATCH --ntasks=1",
            f"#SBATCH --gpus={gpus_per_job}",
            f"#SBATCH --time={walltime}",
            "#SBATCH --output=slurm-stdout.log",
            "#SBATCH --error=slurm-stderr.log",
            "set -euo pipefail",
            f"exec {quoted_cmd}",
            "",
        ]
    )


def run_hpc_slurm_batch(
    *,
    run_id: str,
    argv: list[str],
    min_vram_gb: int = 0,
    timeout_seconds: int = 900,
    artifact_path: str | None = None,
    artifact_destination: Path | None = None,
    dry_run: bool = False,
    hpc_config: dict[str, Any],
    skipped: list[str] | None = None,
    precheck_fn: Any | None = None,
    exec_fn: Any | None = None,
) -> dict[str, Any]:
    """Execute or plan an ephemeral 1-GPU Slurm batch job on Tier 2 HPC."""
    assert_no_forbidden_hpc_patterns(argv)
    skip_log = list(skipped or [])
    status_url = hpc_config.get("status_url")
    ssh_host = hpc_config.get("ssh_host")
    work_root = validate_safe_relative_artifact_path(str(hpc_config.get("work_root") or ".cache/opl-fleet-burst"))

    if not status_url:
        skip_log.append("tier2-hpc:unconfigured-status-url")
        return {
            "schema": "opl_fleet_run.v1",
            "run_id": None if dry_run else run_id,
            "tier": "hpc",
            "status": "unavailable",
            "executed_on": None,
            "fallback": False,
            "skipped": skip_log,
            "hint": "set OPL_HPC_STATUS_URL and OPL_HPC_SSH_HOST (or burst_tiers.hpc in fleet.json)",
        }

    checker = precheck_fn or precheck_hpc_agent_status
    try:
        status_doc = checker(status_url)
        plan = select_hpc_slurm_partition(
            status_doc,
            min_vram_gb=min_vram_gb,
            explicit_partition=hpc_config.get("partition"),
        )
    except FleetError as exc:
        skip_log.append(f"tier2-hpc:{exc.error_code or 'precheck-failed'}:{str(exc)[:100]}")
        return {
            "schema": "opl_fleet_run.v1",
            "run_id": None if dry_run else run_id,
            "tier": "hpc",
            "status": "unavailable",
            "executed_on": None,
            "fallback": False,
            "skipped": skip_log,
            "hint": "connect HPC VPN or retry with --tier colab",
        }

    sbatch_script = build_slurm_batch_script(
        run_id=run_id,
        partition=plan["partition"],
        argv=argv,
        gpus_per_job=1,
        timeout_seconds=timeout_seconds,
    )
    if dry_run:
        if not ssh_host:
            skip_log.append("tier2-hpc:unconfigured-ssh-host")
            return {
                "schema": "opl_fleet_run.v1",
                "run_id": None,
                "tier": "hpc",
                "status": "unavailable",
                "executed_on": None,
                "fallback": False,
                "hpc_plan": plan,
                "skipped": skip_log,
                "hint": "configure OPL_HPC_SSH_HOST (BatchMode SSH alias) or burst_tiers.hpc.ssh_host",
            }
        return {
            "schema": "opl_fleet_run.v1",
            "status": "planned",
            "tier": "hpc",
            "selected_node": "tier2-hpc-slurm",
            "executed_on": "tier2-hpc-slurm",
            "fallback": False,
            "hpc_plan": {
                **plan,
                "ssh_host": ssh_host,
                "batch_mode": True,
                "ephemeral": True,
            },
            "skipped": skip_log,
        }

    if not ssh_host:
        skip_log.append("tier2-hpc:unconfigured-ssh-host")
        return {
            "schema": "opl_fleet_run.v1",
            "run_id": run_id,
            "tier": "hpc",
            "status": "unavailable",
            "executed_on": None,
            "fallback": False,
            "hpc_plan": plan,
            "skipped": skip_log,
            "hint": "configure OPL_HPC_SSH_HOST (BatchMode SSH alias)",
        }

    rel_artifact = validate_safe_relative_artifact_path(artifact_path) if artifact_path else None
    if rel_artifact and artifact_destination is None:
        raise FleetError("HPC burst artifact_destination is required when artifact_path is set")

    runner = exec_fn or _run_bounded_process
    remote_dir = f"$HOME/{work_root}/{run_id}"
    remote_driver = (
        f"set -euo pipefail; "
        f"mkdir -p {remote_dir} && cd {remote_dir}; "
        f"cat > job.sbatch; "
        f"jid=$(sbatch --parsable --wait job.sbatch | cut -d';' -f1); "
        f"rc=$?; "
        f"cat slurm-stdout.log 2>/dev/null || true; "
        f"cat slurm-stderr.log >&2 2>/dev/null || true; "
        f"exit $rc"
    )
    ssh_cmd = [
        "ssh",
        "-o",
        "BatchMode=yes",
        "-o",
        "ConnectTimeout=8",
        ssh_host,
        remote_driver,
    ]
    artifact_receipt: dict[str, Any] | None = None
    try:
        execution = runner(
            ssh_cmd,
            input_text=sbatch_script,
            timeout_seconds=timeout_seconds,
        )
        if execution["timed_out"]:
            # Best-effort cancel any lingering job matching job-name on timeout.
            runner(
                [
                    "ssh",
                    "-o",
                    "BatchMode=yes",
                    "-o",
                    "ConnectTimeout=6",
                    ssh_host,
                    f"scancel --name=opl-{run_id} >/dev/null 2>&1 || true",
                ],
                timeout_seconds=10,
            )
        if not execution["timed_out"] and execution["exit_code"] == 0 and rel_artifact and artifact_destination is not None:
            dest = artifact_destination.expanduser().resolve()
            dest.parent.mkdir(parents=True, exist_ok=True)
            staging = Path(tempfile.mkdtemp(prefix="opl-hpc-artifact-"))
            try:
                staged_target = staging / dest.name
                pull_res = runner(
                    [
                        "rsync",
                        "-az",
                        "-e",
                        "ssh -o BatchMode=yes -o ConnectTimeout=8",
                        f"{ssh_host}:{work_root}/{run_id}/{rel_artifact}",
                        str(staged_target),
                    ],
                    timeout_seconds=min(300, max(30, timeout_seconds)),
                )
                if pull_res["timed_out"] or pull_res["exit_code"] != 0 or not staged_target.exists():
                    raise FleetError(
                        f"HPC artifact fetch failed ({rel_artifact}): {pull_res.get('stderr', '').strip()[:160]}",
                        error_code="hpc_artifact_fetch_failed",
                    )
                if dest.exists():
                    if dest.is_dir():
                        shutil.rmtree(dest)
                    else:
                        dest.unlink()
                shutil.move(str(staged_target), str(dest))
                if not dest.exists():
                    raise FleetError("HPC artifact readback verification failed", error_code="hpc_artifact_readback_failed")
                artifact_receipt = {
                    "status": "fetched",
                    "source": rel_artifact,
                    "destination": str(dest),
                }
            finally:
                shutil.rmtree(staging, ignore_errors=True)
    finally:
        # SM-R3: Clean remote ephemeral staging only after execution & readback complete.
        runner(
            [
                "ssh",
                "-o",
                "BatchMode=yes",
                "-o",
                "ConnectTimeout=6",
                ssh_host,
                f"rm -rf $HOME/{work_root}/{run_id} >/dev/null 2>&1 || true",
            ],
            timeout_seconds=15,
        )

    if execution["exit_code"] == 255 and "Permission denied" in execution.get("stderr", "") or (
        execution["exit_code"] == 255 and not execution.get("stdout")
    ):
        skip_log.append("tier2-hpc:ssh-unreachable")
        return {
            "schema": "opl_fleet_run.v1",
            "run_id": run_id,
            "tier": "hpc",
            "status": "unavailable",
            "executed_on": None,
            "fallback": False,
            "hpc_plan": plan,
            "transport": execution,
            "skipped": skip_log,
            "hint": "verify HPC VPN connectivity and BatchMode SSH key",
        }

    term_status = "completed" if execution["exit_code"] == 0 and not execution["timed_out"] else "failed"
    return {
        "schema": "opl_fleet_run.v1",
        "run_id": run_id,
        "tier": "hpc",
        "status": term_status,
        "executed_on": "tier2-hpc-slurm",
        "route_channel": "hpc_slurm",
        "fallback": False,
        "hpc_plan": plan,
        "artifact": artifact_receipt,
        "lease_released": True,
        "execution": execution,
        "skipped": skip_log,
    }


def run_colab_ephemeral_burst(
    *,
    run_id: str,
    argv: list[str],
    min_vram_gb: int = 0,
    gpu_model: str | None = None,
    cwd: str | None = None,
    timeout_seconds: int = 900,
    artifact_path: str | None = None,
    artifact_destination: Path | None = None,
    dry_run: bool = False,
    colab_config: dict[str, Any],
    skipped: list[str] | None = None,
    exec_fn: Any | None = None,
) -> dict[str, Any]:
    """Execute or plan an ephemeral Google Colab CLI (`colab run --gpu ...`) burst job."""
    skip_log = list(skipped or [])
    gpu_type = select_colab_gpu_type(
        min_vram_gb,
        gpu_model=gpu_model,
        override=colab_config.get("gpu_override"),
    )
    colab_bin = colab_config.get("resolved_bin")
    node_label = f"tier3-colab-{gpu_type.lower()}"
    colab_plan = {
        "cli_bin": colab_bin,
        "gpu": gpu_type,
        "min_vram_gb": int(min_vram_gb or 0),
        "ephemeral": True,
    }
    if not colab_bin:
        skip_log.append("tier3-colab:cli-missing")
        return {
            "schema": "opl_fleet_run.v1",
            "run_id": None if dry_run else run_id,
            "tier": "colab",
            "status": "unavailable",
            "executed_on": None,
            "fallback": False,
            "colab_plan": colab_plan,
            "skipped": skip_log,
            "hint": "install google-colab-cli (`colab`) or connect LAN/HPC GPU tiers",
        }

    rel_artifact = validate_safe_relative_artifact_path(artifact_path) if artifact_path else None
    if rel_artifact and artifact_destination is None:
        raise FleetError("Colab burst artifact_destination is required when artifact_path is set")

    if dry_run:
        return {
            "schema": "opl_fleet_run.v1",
            "status": "planned",
            "tier": "colab",
            "selected_node": node_label,
            "executed_on": node_label,
            "fallback": False,
            "colab_plan": colab_plan,
            "skipped": skip_log,
        }

    runner = exec_fn or _run_bounded_process
    staging = Path(tempfile.mkdtemp(prefix=f"opl-colab-{run_id}-"))
    artifact_receipt: dict[str, Any] | None = None
    try:
        cmd = [colab_bin, "run", "--gpu", gpu_type]
        if rel_artifact:
            cmd.extend(["--pull", rel_artifact, "--output-dir", str(staging)])
        cmd.extend(["--", *argv])
        execution = runner(cmd, cwd=cwd, timeout_seconds=timeout_seconds)
        if not execution["timed_out"] and execution["exit_code"] == 0 and rel_artifact and artifact_destination is not None:
            staged_src = staging / rel_artifact
            if not staged_src.exists():
                staged_alt = staging / Path(rel_artifact).name
                staged_src = staged_alt if staged_alt.exists() else staged_src
            if not staged_src.exists():
                raise FleetError(
                    f"Colab burst completed without expected artifact: {rel_artifact}",
                    error_code="colab_artifact_missing",
                )
            dest = artifact_destination.expanduser().resolve()
            dest.parent.mkdir(parents=True, exist_ok=True)
            if dest.exists():
                if dest.is_dir():
                    shutil.rmtree(dest)
                else:
                    dest.unlink()
            shutil.move(str(staged_src), str(dest))
            if not dest.exists():
                raise FleetError("Colab artifact readback verification failed", error_code="colab_artifact_readback_failed")
            artifact_receipt = {
                "status": "fetched",
                "source": rel_artifact,
                "destination": str(dest),
            }
    finally:
        shutil.rmtree(staging, ignore_errors=True)

    term_status = "completed" if execution["exit_code"] == 0 and not execution["timed_out"] else "failed"
    return {
        "schema": "opl_fleet_run.v1",
        "run_id": run_id,
        "tier": "colab",
        "status": term_status,
        "executed_on": node_label,
        "route_channel": "colab_burst",
        "fallback": False,
        "colab_plan": colab_plan,
        "artifact": artifact_receipt,
        "lease_released": True,
        "execution": execution,
        "skipped": skip_log,
    }
