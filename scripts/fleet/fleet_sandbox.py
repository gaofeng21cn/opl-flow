"""Tiered execution isolation (`native` / `sandbox` / `microvm`) for `opl-fleet run`.

Strictly depends only on stdlib and `.fleet_common` so `tests/test_fleet_boundaries.py`
keeps the Fleet Runner Core acyclic and free of Flow business-module imports.
"""

from __future__ import annotations

from dataclasses import dataclass
import datetime as dt
import json
import os
from pathlib import Path
import platform
import re
import shutil
import signal
import subprocess
import time
from typing import Any, Callable, Literal
import urllib.error
import urllib.request

from .fleet_common import FleetError, MAX_EXECUTION_OUTPUT_BYTES, utc_now

try:
    import resource as _resource_mod
except ImportError:
    _resource_mod = None  # type: ignore[assignment]

ISOLATION_MODES = ("native", "sandbox", "microvm")
NETWORK_MODES = ("none", "gateway-only", "full")
DEFAULT_CAP_MAX_REQUESTS = 64
MAX_CAP_MAX_REQUESTS = 10_000
DEFAULT_KILL_GRACE_SECONDS = 5.0
DEFAULT_SANDBOX_PROFILE = "opl-sci-core"
_CAP_NAME_RE = re.compile(r"^[A-Za-z0-9._:/-]{1,128}$")
_PROFILE_RE = re.compile(r"^[A-Za-z0-9._:@/-]{1,256}$")
_FORBIDDEN_CONTAINER_DESTS = {
    "/",
    "/proc",
    "/sys",
    "/dev",
    "/etc",
    "/bin",
    "/sbin",
    "/usr",
    "/var/run/docker.sock",
    "/run/podman/podman.sock",
}


@dataclass(frozen=True)
class MountSpec:
    host_path: str
    container_path: str
    readonly: bool


@dataclass(frozen=True)
class IsolationSpec:
    mode: Literal["native", "sandbox", "microvm"]
    network: Literal["none", "gateway-only", "full"]
    profile: str | None
    mounts: tuple[MountSpec, ...]
    cap_allow: tuple[str, ...]
    cap_max_requests: int
    run_id: str
    owner_pid: int
    timeout_seconds: int


@dataclass(frozen=True)
class BackendProbeResult:
    backend: str
    executable: str
    mode_supported: tuple[str, ...]


def _parse_cap_allow(raw: str | list[str] | tuple[str, ...] | None) -> tuple[str, ...]:
    if raw is None:
        return ()
    items = raw.split(",") if isinstance(raw, str) else list(raw)
    out: list[str] = []
    for item in items:
        cap = str(item).strip()
        if not cap:
            continue
        if "*" in cap or not _CAP_NAME_RE.fullmatch(cap):
            raise FleetError(
                f"invalid capability in --cap-allow: {cap!r}",
                error_code="invalid_isolation_network",
            )
        if cap not in out:
            out.append(cap)
    return tuple(out)


def forbidden_mount_roots(home: Path | None = None) -> list[str]:
    base = (home or Path.home()).expanduser()
    candidates = [
        base / ".ssh",
        base / ".config",
        base / ".config" / "opl",
        base / "Library" / "Keychains",
        base / ".aws",
        base / ".gnupg",
        base / ".kube",
        base / ".docker",
        base / ".local" / "share" / "keyrings",
        base / ".orbstack" / "run" / "docker.sock",
        Path("/var/run/docker.sock"),
        Path("/run/podman/podman.sock"),
    ]
    roots: list[str] = []
    for cand in candidates:
        resolved = os.path.realpath(str(cand))
        if resolved not in roots:
            roots.append(resolved)
    return roots


def _is_same_or_descendant(child: str, parent: str) -> bool:
    try:
        return os.path.commonpath([child, parent]) == parent
    except ValueError:
        return False


def _split_mount_spec(raw: str) -> tuple[str, str]:
    if not isinstance(raw, str) or not raw or any(ch in raw for ch in ("\x00", "\r", "\n")):
        raise FleetError("mount spec must be a non-empty <host>:<dst> string", error_code="invalid_mount_spec")
    if ":" not in raw:
        raise FleetError(f"mount spec must use <host>:<dst>: {raw!r}", error_code="invalid_mount_spec")
    # Prefer the rightmost ':/' boundary so colons inside container paths (e.g. /work/derived/sha256:<hex>)
    # and Windows drive letters like C:\dir:/dst both parse cleanly.
    if ":/" in raw:
        host_raw, dst_tail = raw.rsplit(":/", 1)
        dst_raw = "/" + dst_tail
    else:
        host_raw, dst_raw = raw.rsplit(":", 1)
    if not host_raw.strip() or not dst_raw.strip():
        raise FleetError(f"mount spec has empty path segment: {raw!r}", error_code="invalid_mount_spec")
    return host_raw.strip(), dst_raw.strip()


def parse_and_validate_mount_spec(
    raw: str,
    *,
    readonly: bool,
    home: Path | None = None,
) -> MountSpec:
    host_raw, dst_raw = _split_mount_spec(raw)
    if not dst_raw.startswith("/") or "\\" in dst_raw:
        raise FleetError(f"container mount destination must be an absolute POSIX path: {dst_raw!r}", error_code="invalid_mount_spec")
    parts = [p for p in dst_raw.split("/") if p]
    if any(p in {".", ".."} for p in parts):
        raise FleetError(f"container mount destination must not contain traversal segments: {dst_raw!r}", error_code="invalid_mount_spec")
    norm_dst = "/" + "/".join(parts) if parts else "/"
    if norm_dst in _FORBIDDEN_CONTAINER_DESTS:
        raise FleetError(f"mounting over protected container path is forbidden: {norm_dst}", error_code="mount_path_forbidden")

    expanded = os.path.expanduser(host_raw)
    if not os.path.exists(expanded):
        raise FleetError(f"host mount path does not exist: {host_raw}", error_code="invalid_mount_spec")
    host_real = os.path.realpath(expanded)
    for forbidden in forbidden_mount_roots(home):
        if _is_same_or_descendant(host_real, forbidden) or _is_same_or_descendant(forbidden, host_real):
            raise FleetError(
                f"host mount path overlaps forbidden sensitive root: {forbidden}",
                error_code="mount_path_forbidden",
            )
    return MountSpec(host_path=host_real, container_path=norm_dst, readonly=bool(readonly))


def normalize_isolation_options(
    *,
    isolation: str = "native",
    network: str | None = None,
    mount_ro: list[str] | tuple[str, ...] | None = None,
    mount_rw: list[str] | tuple[str, ...] | None = None,
    profile: str | None = None,
    cap_allow: str | list[str] | tuple[str, ...] | None = None,
    cap_max_requests: int | None = None,
    run_id: str,
    timeout_seconds: int,
    owner_pid: int | None = None,
    home: Path | None = None,
) -> IsolationSpec:
    mode = str(isolation or "native").strip().lower()
    if mode not in ISOLATION_MODES:
        raise FleetError(f"invalid --isolation mode: {isolation!r}", error_code="invalid_isolation_mode")

    caps = _parse_cap_allow(cap_allow)
    if cap_max_requests is not None and not caps:
        raise FleetError("--cap-max-requests requires --cap-allow", error_code="invalid_isolation_network")
    eff_max_req = DEFAULT_CAP_MAX_REQUESTS if cap_max_requests is None else int(cap_max_requests)
    if not 1 <= eff_max_req <= MAX_CAP_MAX_REQUESTS:
        raise FleetError(
            f"--cap-max-requests must be in 1..={MAX_CAP_MAX_REQUESTS}",
            error_code="invalid_isolation_network",
        )

    if network is None or not str(network).strip():
        if mode == "native":
            eff_net = "full"
        elif caps:
            eff_net = "gateway-only"
        else:
            eff_net = "none"
    else:
        eff_net = str(network).strip().lower()
    if eff_net not in NETWORK_MODES:
        raise FleetError(f"invalid --network mode: {network!r}", error_code="invalid_isolation_network")

    if caps and (mode == "native" or eff_net != "gateway-only"):
        raise FleetError(
            "--cap-allow is only valid with --isolation sandbox|microvm and --network gateway-only",
            error_code="invalid_isolation_network",
        )

    clean_profile: str | None = None
    if profile is not None and str(profile).strip():
        cand = str(profile).strip()
        if not _PROFILE_RE.fullmatch(cand) or any(ch.isspace() for ch in cand):
            raise FleetError(f"invalid --profile reference: {profile!r}", error_code="invalid_isolation_mode")
        clean_profile = cand

    mounts: list[MountSpec] = []
    seen_dsts: set[str] = set()
    for raw in mount_ro or ():
        spec = parse_and_validate_mount_spec(raw, readonly=True, home=home)
        if spec.container_path in seen_dsts:
            raise FleetError(f"duplicate mount destination: {spec.container_path}", error_code="invalid_mount_spec")
        seen_dsts.add(spec.container_path)
        mounts.append(spec)
    for raw in mount_rw or ():
        spec = parse_and_validate_mount_spec(raw, readonly=False, home=home)
        if spec.container_path in seen_dsts:
            raise FleetError(f"duplicate mount destination: {spec.container_path}", error_code="invalid_mount_spec")
        seen_dsts.add(spec.container_path)
        mounts.append(spec)

    if mode == "native" and mounts:
        raise FleetError("--mount-ro/--mount-rw require --isolation sandbox or microvm", error_code="invalid_mount_spec")

    return IsolationSpec(
        mode=mode,  # type: ignore[arg-type]
        network=eff_net,  # type: ignore[arg-type]
        profile=clean_profile,
        mounts=tuple(mounts),
        cap_allow=caps,
        cap_max_requests=eff_max_req,
        run_id=run_id,
        owner_pid=os.getpid() if owner_pid is None else int(owner_pid),
        timeout_seconds=int(timeout_seconds),
    )


def _probe_cmd_ok(
    argv: list[str],
    *,
    run_fn: Callable[..., subprocess.CompletedProcess[str]] = subprocess.run,
    timeout: float = 3.0,
) -> tuple[bool, str]:
    try:
        cp = run_fn(
            argv,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            timeout=timeout,
            check=False,
        )
        return cp.returncode == 0, (cp.stdout or "") + "\n" + (cp.stderr or "")
    except (OSError, subprocess.TimeoutExpired):
        return False, ""


def detect_isolation_backend(
    mode: str,
    *,
    system: str | None = None,
    which_fn: Callable[[str], str | None] = shutil.which,
    run_fn: Callable[..., subprocess.CompletedProcess[str]] = subprocess.run,
    env: dict[str, str] | None = None,
) -> BackendProbeResult:
    if mode not in ("sandbox", "microvm"):
        raise FleetError(f"backend probe requires sandbox|microvm, got {mode!r}", error_code="invalid_isolation_mode")
    eff_os = (system or platform.system()).lower()
    eff_env = os.environ if env is None else env

    if eff_os == "darwin":
        if container_bin := which_fn("container"):
            ok, _ = _probe_cmd_ok([container_bin, "--version"], run_fn=run_fn, timeout=2.0)
            if ok:
                return BackendProbeResult(
                    backend="apple-container",
                    executable=container_bin,
                    mode_supported=("sandbox", "microvm"),
                )
        if mode == "sandbox":
            if docker_bin := which_fn("docker"):
                ok, info_txt = _probe_cmd_ok(
                    [docker_bin, "info", "--format", "{{.OperatingSystem}} {{.Name}} {{.ServerVersion}}"],
                    run_fn=run_fn,
                    timeout=3.0,
                )
                if ok:
                    is_orb = "orbstack" in info_txt.lower() or (Path.home() / ".orbstack").is_dir()
                    return BackendProbeResult(
                        backend="orbstack-docker" if is_orb else "docker",
                        executable=docker_bin,
                        mode_supported=("sandbox",),
                    )
    else:
        if os_url := eff_env.get("OPL_OPENSANDBOX_URL", "").strip():
            try:
                with urllib.request.urlopen(f"{os_url.rstrip('/')}/healthz", timeout=2.0) as resp:
                    if 200 <= int(resp.status) < 300:
                        return BackendProbeResult(
                            backend="opensandbox",
                            executable=os_url.rstrip("/"),
                            mode_supported=("sandbox", "microvm"),
                        )
            except (urllib.error.URLError, OSError, TimeoutError):
                pass
        if os_bin := which_fn("opensandbox"):
            ok, _ = _probe_cmd_ok([os_bin, "--version"], run_fn=run_fn, timeout=2.0)
            if ok:
                return BackendProbeResult(
                    backend="opensandbox",
                    executable=os_bin,
                    mode_supported=("sandbox", "microvm"),
                )
        if mode == "microvm":
            for cand_name in ("podman", "docker"):
                if bin_path := which_fn(cand_name):
                    ok, info_txt = _probe_cmd_ok(
                        [bin_path, "info", "--format", "{{json .}}"],
                        run_fn=run_fn,
                        timeout=3.0,
                    )
                    if ok and ("kata" in info_txt.lower() or "firecracker" in info_txt.lower()):
                        return BackendProbeResult(
                            backend=f"{cand_name}-microvm",
                            executable=bin_path,
                            mode_supported=("microvm",),
                        )
        else:
            for cand_name, label in (
                ("podman", "podman-rootless"),
                ("docker", "docker"),
                ("nerdctl", "nerdctl-rootless"),
            ):
                if bin_path := which_fn(cand_name):
                    ok, _ = _probe_cmd_ok(
                        [bin_path, "info", "--format", "{{.Version}}"],
                        run_fn=run_fn,
                        timeout=3.0,
                    )
                    if ok:
                        return BackendProbeResult(
                            backend=label,
                            executable=bin_path,
                            mode_supported=("sandbox",),
                        )

    raise FleetError(
        f"no compatible isolation backend available for --isolation {mode} on {eff_os}; refusing native fallback",
        error_code="sandbox_backend_unavailable",
    )


def resolve_profile_image(profile: str | None, *, env: dict[str, str] | None = None) -> str:
    eff_env = os.environ if env is None else env
    raw = (profile or eff_env.get("OPL_FLEET_DEFAULT_SANDBOX_IMAGE", "") or DEFAULT_SANDBOX_PROFILE).strip()
    if not _PROFILE_RE.fullmatch(raw):
        raise FleetError(f"invalid sandbox profile or image: {raw!r}", error_code="invalid_isolation_mode")
    if "/" in raw or ":" in raw or "@" in raw:
        return raw
    if mapping_raw := eff_env.get("OPL_FLEET_PROFILE_IMAGES", "").strip():
        try:
            mapping = json.loads(mapping_raw)
            if isinstance(mapping, dict) and isinstance(mapping.get(raw), str) and mapping[raw].strip():
                return mapping[raw].strip()
        except ValueError:
            pass
    return f"{raw}:latest"


def resolve_bridge_gateway_url(explicit: str | None = None, *, env: dict[str, str] | None = None) -> str:
    eff_env = os.environ if env is None else env
    url = (explicit or eff_env.get("OPL_FLEET_GATEWAY_BRIDGE_URL", "")).strip().rstrip("/")
    if not url:
        raise FleetError(
            "--network gateway-only requires OPL_FLEET_GATEWAY_BRIDGE_URL pointing to the gateway --gateway-bridge-listen listener",
            error_code="gateway_bridge_not_configured",
        )
    return url


def _load_admin_token(home: Path | None = None) -> str | None:
    path = (home or Path.home()) / ".config/opl/gateway-admin.token"
    try:
        if path.is_file():
            tok = path.read_text(encoding="utf-8").strip()
            return tok or None
    except OSError:
        return None
    return None


def issue_cap_token_loopback(
    gateway_url: str,
    *,
    allowed_capabilities: list[str] | tuple[str, ...],
    max_requests: int,
    ttl_seconds: int,
    owner_run_id: str,
    home: Path | None = None,
    timeout_sec: float = 5.0,
) -> dict[str, Any]:
    headers = {"Content-Type": "application/json", "Accept": "application/json"}
    if adm_tok := _load_admin_token(home):
        headers["Authorization"] = f"Bearer {adm_tok}"
    payload = json.dumps(
        {
            "allowed_capabilities": list(allowed_capabilities),
            "max_requests": int(max_requests),
            "ttl_seconds": int(ttl_seconds),
            "owner_run_id": owner_run_id,
        }
    ).encode("utf-8")
    req = urllib.request.Request(
        f"{gateway_url.rstrip('/')}/v1/tokens/issue",
        data=payload,
        headers=headers,
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout_sec) as resp:
            doc = json.loads(resp.read().decode("utf-8", errors="replace"))
            if isinstance(doc, dict) and doc.get("ok") and isinstance(doc.get("token"), str):
                return doc
            raise FleetError("gateway returned invalid token issue response", error_code="cap_token_issue_failed")
    except urllib.error.HTTPError as exc:
        raw = exc.read().decode("utf-8", errors="replace")
        try:
            doc = json.loads(raw)
        except ValueError:
            doc = {}
        raise FleetError(
            str(doc.get("message") or f"token issue failed with HTTP {exc.code}"),
            error_code=str(doc.get("error_code") or "cap_token_issue_failed"),
        ) from exc
    except (urllib.error.URLError, OSError, TimeoutError) as exc:
        raise FleetError(f"gateway unreachable for token issue: {exc}", error_code="gateway_unreachable") from exc


def revoke_cap_token_loopback(
    gateway_url: str,
    *,
    token_id: str | None = None,
    owner_run_id: str | None = None,
    home: Path | None = None,
    timeout_sec: float = 5.0,
) -> bool:
    body: dict[str, Any] = {}
    if token_id:
        body["token_id"] = token_id
    if owner_run_id:
        body["owner_run_id"] = owner_run_id
    if not body:
        return False
    headers = {"Content-Type": "application/json", "Accept": "application/json"}
    if adm_tok := _load_admin_token(home):
        headers["Authorization"] = f"Bearer {adm_tok}"
    req = urllib.request.Request(
        f"{gateway_url.rstrip('/')}/v1/tokens/revoke",
        data=json.dumps(body).encode("utf-8"),
        headers=headers,
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout_sec) as resp:
            return 200 <= int(resp.status) < 300
    except (urllib.error.URLError, urllib.error.HTTPError, OSError, TimeoutError):
        return False


def build_container_command(
    spec: IsolationSpec,
    backend: BackendProbeResult,
    argv: list[str],
    *,
    cap_token: str | None = None,
    bridge_gateway_url: str | None = None,
    env: dict[str, str] | None = None,
) -> tuple[list[str], str]:
    container_name = f"opl-run-{spec.run_id}"
    expires_at = (
        utc_now() + dt.timedelta(seconds=max(60, spec.timeout_seconds + 60))
    ).astimezone(dt.timezone.utc).isoformat()
    image = resolve_profile_image(spec.profile, env=env)
    labels = [
        "--label", f"org.opl.run_id={spec.run_id}",
        "--label", f"org.opl.owner_pid={spec.owner_pid}",
        "--label", f"org.opl.isolation={spec.mode}",
        "--label", f"org.opl.expires_at={expires_at}",
    ]
    env_pairs = [
        ("PATH", "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"),
        ("LANG", "C.UTF-8"),
        ("HOME", "/tmp"),
        ("TMPDIR", "/tmp"),
        ("OPL_RUN_ID", spec.run_id),
        ("OPL_ISOLATION", spec.mode),
        ("OPL_NETWORK", spec.network),
    ]
    if spec.network == "gateway-only" and cap_token and bridge_gateway_url:
        env_pairs.append(("OPL_FLEET_GATEWAY_URL", bridge_gateway_url))
        env_pairs.append(("OPL_CAP_TOKEN", cap_token))

    cmd: list[str]
    if backend.backend == "apple-container":
        cmd = [backend.executable, "run", "--rm", "--name", container_name, *labels]
        if spec.network == "none":
            cmd.extend(["--network", "none"])
    else:
        cmd = [
            backend.executable,
            "run",
            "--rm",
            "--name", container_name,
            "--read-only",
            "--cap-drop=ALL",
            "--pids-limit", "256",
            "--security-opt", "no-new-privileges",
            "--tmpfs", "/tmp:rw,noexec,nosuid,size=512m",
            *labels,
        ]
        if spec.network == "none":
            cmd.extend(["--network", "none"])
        elif spec.network == "gateway-only":
            bridge_net = (os.environ if env is None else env).get("OPL_FLEET_GATEWAY_NETWORK", "").strip()
            if bridge_net:
                cmd.extend(["--network", bridge_net])

    for k, v in env_pairs:
        cmd.extend(["-e", f"{k}={v}"])
    for mount in spec.mounts:
        if backend.backend != "apple-container" or ":" in mount.host_path or ":" in mount.container_path:
            if "," in mount.host_path or "," in mount.container_path:
                raise FleetError(
                    f"mount path contains ',' which breaks --mount syntax: {mount.host_path} -> {mount.container_path}",
                    error_code="invalid_mount_spec",
                )
            ro_suffix = ",readonly" if mount.readonly else ""
            cmd.extend(["--mount", f"type=bind,source={mount.host_path},target={mount.container_path}{ro_suffix}"])
        else:
            mode_flag = "ro" if mount.readonly else "rw"
            cmd.extend(["-v", f"{mount.host_path}:{mount.container_path}:{mode_flag}"])
    cmd.append(image)
    cmd.extend(argv)
    return cmd, container_name


def cleanup_labeled_containers(
    backend: BackendProbeResult,
    container_name: str,
    run_id: str,
    *,
    run_fn: Callable[..., subprocess.CompletedProcess[str]] = subprocess.run,
) -> bool:
    if backend.backend == "opensandbox":
        return True
    ok = True
    try:
        if backend.backend == "apple-container":
            run_fn([backend.executable, "stop", container_name], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=5.0, check=False)
            run_fn([backend.executable, "rm", "-f", container_name], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=5.0, check=False)
        else:
            run_fn([backend.executable, "rm", "-f", container_name], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=5.0, check=False)
            cp = run_fn(
                [backend.executable, "ps", "-aq", "--filter", f"label=org.opl.run_id={run_id}"],
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                text=True,
                timeout=5.0,
                check=False,
            )
            extra_ids = [ln.strip() for ln in (cp.stdout or "").splitlines() if ln.strip()]
            if extra_ids:
                run_fn([backend.executable, "rm", "-f", *extra_ids], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=5.0, check=False)
    except (OSError, subprocess.TimeoutExpired):
        ok = False
    return ok


def _child_rusage() -> tuple[float, float, int] | None:
    if _resource_mod is None:
        return None
    try:
        ru = _resource_mod.getrusage(_resource_mod.RUSAGE_CHILDREN)
        return (float(ru.ru_utime), float(ru.ru_stime), int(ru.ru_maxrss))
    except Exception:
        return None


def _bounded_text(value: str | bytes | None, limit: int) -> tuple[str, bool]:
    if value is None:
        return "", False
    text = value.decode("utf-8", errors="replace") if isinstance(value, bytes) else str(value)
    return text[:limit], len(text.encode("utf-8")) > limit


def run_with_process_group(
    argv: list[str],
    *,
    cwd: str | None = None,
    env: dict[str, str] | None = None,
    timeout_seconds: int = 900,
    output_limit: int = MAX_EXECUTION_OUTPUT_BYTES,
    grace_seconds: float = DEFAULT_KILL_GRACE_SECONDS,
) -> dict[str, Any]:
    started_at = utc_now().astimezone(dt.timezone.utc).isoformat()
    resolved_cwd = os.path.expanduser(cwd) if cwd else None
    t0 = time.monotonic()
    ru_before = _child_rusage()
    proc = subprocess.Popen(
        argv,
        cwd=resolved_cwd,
        env=env,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        start_new_session=True,
    )
    timed_out = False
    exit_code: int | None = None
    out_bytes: bytes | None = b""
    err_bytes: bytes | None = b""
    try:
        out_bytes, err_bytes = proc.communicate(timeout=timeout_seconds)
        exit_code = proc.returncode
    except subprocess.TimeoutExpired:
        timed_out = True
        try:
            os.killpg(proc.pid, signal.SIGTERM)
        except OSError:
            pass
        try:
            proc.wait(timeout=max(0.1, float(grace_seconds)))
        except subprocess.TimeoutExpired:
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except OSError:
                pass
        try:
            out_bytes, err_bytes = proc.communicate(timeout=2.0)
        except subprocess.TimeoutExpired:
            if proc.stdout:
                proc.stdout.close()
            if proc.stderr:
                proc.stderr.close()
            try:
                proc.wait(timeout=1.0)
            except subprocess.TimeoutExpired:
                pass
    exec_ms = max(0, int(round((time.monotonic() - t0) * 1000)))
    ru_after = _child_rusage()
    peak_rss_mb: float | None = None
    cpu_user_ms: int | None = None
    cpu_sys_ms: int | None = None
    if ru_before is not None and ru_after is not None:
        cpu_user_ms = max(0, int(round((ru_after[0] - ru_before[0]) * 1000)))
        cpu_sys_ms = max(0, int(round((ru_after[1] - ru_before[1]) * 1000)))
        if ru_after[2] > 0:
            div = (1024.0 * 1024.0) if platform.system().lower() == "darwin" else 1024.0
            peak_rss_mb = round(ru_after[2] / div, 2)
    load_1m: float | None = None
    if hasattr(os, "getloadavg"):
        try:
            load_1m = round(float(os.getloadavg()[0]), 2)
        except OSError:
            load_1m = None
    stdout, stdout_trunc = _bounded_text(out_bytes, output_limit)
    stderr, stderr_trunc = _bounded_text(err_bytes, output_limit)
    return {
        "schema": "codex_fleet_ssh_execution_result.v1",
        "started_at": started_at,
        "finished_at": utc_now().astimezone(dt.timezone.utc).isoformat(),
        "exit_code": exit_code,
        "timed_out": timed_out,
        "stdout": stdout,
        "stderr": stderr,
        "stdout_truncated": stdout_trunc,
        "stderr_truncated": stderr_trunc,
        "exec_ms": exec_ms,
        "peak_rss_mb": peak_rss_mb,
        "cpu_user_ms": cpu_user_ms,
        "cpu_sys_ms": cpu_sys_ms,
        "load_1m": load_1m,
    }


def execute_sandboxed(
    spec: IsolationSpec,
    argv: list[str],
    *,
    gateway_url: str | None = None,
    bridge_gateway_url: str | None = None,
    backend_override: BackendProbeResult | None = None,
    home: Path | None = None,
    run_fn: Callable[..., subprocess.CompletedProcess[str]] = subprocess.run,
) -> tuple[dict[str, Any], dict[str, Any]]:
    backend = backend_override or detect_isolation_backend(spec.mode, run_fn=run_fn)
    issued_token: str | None = None
    issued_token_id: str | None = None
    eff_bridge_url: str | None = None
    eff_gw_url = (gateway_url or os.environ.get("OPL_FLEET_GATEWAY_URL", "") or "http://127.0.0.1:18945").rstrip("/")
    container_name = f"opl-run-{spec.run_id}"
    container_cleaned = False
    try:
        if spec.network == "gateway-only" and spec.cap_allow:
            eff_bridge_url = resolve_bridge_gateway_url(bridge_gateway_url)
            ttl = min(3600, max(60, spec.timeout_seconds + 60))
            issued = issue_cap_token_loopback(
                eff_gw_url,
                allowed_capabilities=spec.cap_allow,
                max_requests=spec.cap_max_requests,
                ttl_seconds=ttl,
                owner_run_id=spec.run_id,
                home=home,
            )
            issued_token = str(issued["token"])
            issued_token_id = str(issued.get("token_id") or "")
        cmd, container_name = build_container_command(
            spec,
            backend,
            argv,
            cap_token=issued_token,
            bridge_gateway_url=eff_bridge_url,
        )
        exec_res = run_with_process_group(cmd, timeout_seconds=spec.timeout_seconds)
    finally:
        container_cleaned = cleanup_labeled_containers(backend, container_name, spec.run_id, run_fn=run_fn)
        if issued_token_id:
            revoke_cap_token_loopback(eff_gw_url, token_id=issued_token_id, home=home)

    isolation_meta = {
        "requested_mode": spec.mode,
        "backend": backend.backend,
        "network": spec.network,
        "profile": spec.profile,
        "mounts_ro_count": sum(1 for m in spec.mounts if m.readonly),
        "mounts_rw_count": sum(1 for m in spec.mounts if not m.readonly),
        "cap_token_id": issued_token_id or None,
        "cap_allow": list(spec.cap_allow),
        "container_cleaned": container_cleaned,
        "degraded": False,
    }
    return exec_res, isolation_meta
