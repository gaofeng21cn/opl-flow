"""Common configuration, I/O helpers, time parsing, identity, and requirement parsing shared by OPL Fleet modules."""

from __future__ import annotations

from typing import Any, Iterator
from pathlib import Path
import contextlib
import datetime as dt
import hashlib
import json
import os
import platform
import re
import shlex
import shutil
import socket
import subprocess

try:
    from .. import opl_runtime as runtime
except (ImportError, ValueError):  # Direct script execution.
    import opl_runtime as runtime

# Layout: scripts/fleet/fleet_common.py -> scripts/ -> repo root.
SCRIPTS_DIR = Path(__file__).resolve().parent.parent
FLOW_ROOT = SCRIPTS_DIR.parent
FLEET_ENTRY_SCRIPT = SCRIPTS_DIR / "opl_fleet.py"

CONTROL_ROOT = FLOW_ROOT

DEFAULT_CONFIG_PATH = Path.home() / ".config/opl-flow/fleet/node.json"

DEFAULT_ROUTES_PATH = Path.home() / ".config/opl-flow/fleet/routes.json"

DEFAULT_STATE_ROOT = Path.home() / ".local/state/opl-flow/fleet"

DEFAULT_INSTANCE_POINTER_PATH = Path.home() / ".config/opl-flow/instance.json"

LEGACY_CONFIG_PATH = Path.home() / ".config/codex-fleet/node.json"

LEGACY_ROUTES_PATH = Path.home() / ".config/codex-fleet/routes.json"

LEGACY_STATE_ROOT = Path.home() / ".local/state/codex-fleet"

CONFIG_PATH = DEFAULT_CONFIG_PATH

ROUTES_PATH = DEFAULT_ROUTES_PATH

STATE_ROOT = DEFAULT_STATE_ROOT

INSTANCE_POINTER_PATH = DEFAULT_INSTANCE_POINTER_PATH

_EXTERNAL_POINTER_OVERRIDE = False
_EXTERNAL_ROUTES_OVERRIDE = False

DEFAULT_RUNNER_PATH = DEFAULT_STATE_ROOT / "runner/scripts/codex_machine_sync.py"

LEGACY_CODEX_SKILL_RUNNER_PATH = (
    Path.home() / ".codex/skills/codex-machine-sync/scripts/codex_machine_sync.py"
)

RUNNER_PATH = DEFAULT_RUNNER_PATH

NODE_ID_PATTERN = re.compile(r"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$")

OWNER_ID_PATTERN = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$")

ROLE_PATTERN = re.compile(r"^[a-z0-9][a-z0-9-]{0,62}$")

EXCLUSIVE_TAG_PATTERN = re.compile(r"^[a-z0-9_-]{1,40}$")

COMMIT_PATTERN = re.compile(r"^[0-9a-f]{40}$")

LEASE_SCHEMA_V2 = "codex_fleet_leases.v2"

LEASE_SCHEMA_V3 = "codex_fleet_leases.v3"

MAX_NODE_SLOTS = 64

LEASE_WORKLOAD_CLASSES = {
    "p0-release",
    "foreground",
    "background",
    "experiment",
    "guest",
    "job",
    "vm",
}

LIVE_ONLY_POLICY_FEATURES = {"hyperv", "windows-clean-guest-reserve"}

PREEMPTIBLE_WORKLOAD_CLASSES = {"background", "experiment"}

PROTECTED_WORKLOAD_CLASSES = {"p0-release", "guest", "job", "vm"}

LEASE_PHASES = {"interruptible", "non-interruptible"}

AVAILABILITY_POLICIES = {"always_on", "on_demand", "maintenance"}

DISPATCH_ADAPTERS = {
    "local-codex": {
        "status": "supported",
        "requires_fleet": False,
        "execution": "current-codex-session",
    },
    "local-antigravity": {
        "status": "supported",
        "requires_fleet": False,
        "execution": "current-antigravity-session",
    },
    "local-dsh": {
        "status": "supported",
        "requires_fleet": False,
        "execution": "local-opl-dsh-session",
    },
    "lease-only": {
        "status": "supported",
        "requires_fleet": True,
        "execution": "caller-controlled-after-lease",
    },
    "github-runner": {
        "status": "supported-via-runner-transaction",
        "requires_fleet": True,
        "execution": "existing-runner-transaction",
    },
    "ssh-session": {
        "status": "supported",
        "requires_fleet": True,
        "execution": "controlled-ssh-session",
    },
    "remote-codex": {
        "status": "supported-via-native-codex",
        "requires_fleet": True,
        "execution": "native-codex-thread-after-lease",
    },
}

LOCAL_DISPATCH_ADAPTERS = frozenset({"local-codex", "local-antigravity", "local-dsh"})

ADMISSION_FIELDS = {
    "checked_at",
    "inventory_age_seconds",
    "requirements",
    "min_memory_gb",
    "power_ok",
    "storage_ok",
    "thermal_ok",
    "interactive_busy",
    "busy",
    "work_volume_ready",
}

ADMISSION_OPTIONAL_FIELDS = {
    "gpu_api",
    "min_gpu_memory_gb",
    "gpu_model",
}

GPU_APIS = {"any", "cuda", "metal"}

EXECUTION_REQUIREMENTS_SCHEMA = "opl_execution_requirements.v1"

SKILL_REFERENCE_SCHEMA = "codex_skill_reference.v2"

MAX_EXECUTION_REQUIREMENTS_BYTES = 16_384

MAX_EXECUTION_OUTPUT_BYTES = 64 * 1024

REMOTE_EXECUTION_TIMEOUT_SECONDS = 3_600

REMOTE_EXECUTOR = r'''
import datetime, json, os, platform, signal, subprocess, sys, time
try:
    import resource
except ImportError:
    resource = None

def now():
    return datetime.datetime.now(datetime.timezone.utc).isoformat()

def bounded(value, limit):
    text = value.decode("utf-8", "replace") if isinstance(value, bytes) else str(value)
    return text[:limit], len(text) > limit

def executor_env():
    env = os.environ.copy()
    preferred = [
        os.path.expanduser("~/.local/bin"),
        "/opt/homebrew/bin",
        "/usr/local/bin",
    ]
    existing = [item for item in env.get("PATH", "").split(os.pathsep) if item]
    merged = []
    for item in [*preferred, *existing]:
        if item not in merged and (item in existing or os.path.isdir(item)):
            merged.append(item)
    env["PATH"] = os.pathsep.join(merged)
    return env

def child_rusage_snapshot():
    if resource is None:
        return None
    try:
        ru = resource.getrusage(resource.RUSAGE_CHILDREN)
        return (float(ru.ru_utime), float(ru.ru_stime), int(ru.ru_maxrss))
    except Exception:
        return None

payload = json.load(sys.stdin)
isolation_spec = payload.get("isolation")
if isinstance(isolation_spec, dict) and str(isolation_spec.get("mode") or "native") != "native":
    ts = now()
    print(json.dumps({
        "schema": "codex_fleet_ssh_execution_result.v1",
        "started_at": ts,
        "finished_at": ts,
        "exit_code": 2,
        "timed_out": False,
        "stdout": "",
        "stderr": "isolation_not_supported_on_node: remote executor only supports native mode",
        "stdout_truncated": False,
        "stderr_truncated": False,
        "exec_ms": 0,
        "peak_rss_mb": None,
        "cpu_user_ms": None,
        "cpu_sys_ms": None,
        "load_1m": None,
    }, ensure_ascii=False))
    raise SystemExit(0)
argv = payload["argv"]
stdin_text = payload.get("stdin_text")
started = now()
t0 = time.monotonic()
ru_before = child_rusage_snapshot()
timed_out = False
try:
    proc = subprocess.Popen(
        argv,
        cwd=payload.get("cwd") or None,
        env=executor_env(),
        stdin=subprocess.PIPE if isinstance(stdin_text, str) else subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        start_new_session=True,
    )
    try:
        raw_out, raw_err = proc.communicate(
            input=stdin_text.encode("utf-8") if isinstance(stdin_text, str) else None,
            timeout=payload["timeout_seconds"],
        )
        exit_code = proc.returncode
    except subprocess.TimeoutExpired:
        timed_out = True
        exit_code = None
        try:
            os.killpg(proc.pid, signal.SIGTERM)
        except OSError:
            pass
        try:
            proc.wait(timeout=5.0)
        except subprocess.TimeoutExpired:
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except OSError:
                pass
        try:
            raw_out, raw_err = proc.communicate(timeout=2.0)
        except subprocess.TimeoutExpired:
            if proc.stdout:
                proc.stdout.close()
            if proc.stderr:
                proc.stderr.close()
            raw_out, raw_err = b"", b""
    stdout, stdout_truncated = bounded(raw_out or b"", payload["output_limit"])
    stderr, stderr_truncated = bounded(raw_err or b"", payload["output_limit"])
except OSError as error:
    exit_code = 127
    stdout, stdout_truncated = "", False
    stderr, stderr_truncated = bounded(str(error), payload["output_limit"])
exec_ms = max(0, int(round((time.monotonic() - t0) * 1000)))
ru_after = child_rusage_snapshot()
peak_rss_mb = None
cpu_user_ms = None
cpu_sys_ms = None
if ru_before is not None and ru_after is not None:
    cpu_user_ms = max(0, int(round((ru_after[0] - ru_before[0]) * 1000)))
    cpu_sys_ms = max(0, int(round((ru_after[1] - ru_before[1]) * 1000)))
    raw_rss = max(0, ru_after[2])
    if raw_rss > 0:
        divisor = (1024.0 * 1024.0) if platform.system().lower() == "darwin" else 1024.0
        peak_rss_mb = round(raw_rss / divisor, 2)
load_1m = None
if hasattr(os, "getloadavg"):
    try:
        load_1m = round(float(os.getloadavg()[0]), 2)
    except OSError:
        load_1m = None
print(json.dumps({
    "schema": "codex_fleet_ssh_execution_result.v1",
    "started_at": started,
    "finished_at": now(),
    "exit_code": exit_code,
    "timed_out": timed_out,
    "stdout": stdout,
    "stderr": stderr,
    "stdout_truncated": stdout_truncated,
    "stderr_truncated": stderr_truncated,
    "exec_ms": exec_ms,
    "peak_rss_mb": peak_rss_mb,
    "cpu_user_ms": cpu_user_ms,
    "cpu_sys_ms": cpu_sys_ms,
    "load_1m": load_1m,
}, ensure_ascii=False))
'''

LEASE_FIELDS = {
    "lease_id",
    "generation",
    "nonce",
    "node_id",
    "owner_task",
    "owner_thread",
    "owner_run",
    "role",
    "workload_class",
    "priority",
    "preemptible",
    "phase",
    "acquired_at",
    "expires_at",
    "control_commit",
    "admission",
}

LEASE_REQUIRED_FIELDS = LEASE_FIELDS

LEASE_OPTIONAL_FIELDS = {
    "dispatch_adapter",
    "worker_binding",
    "slots",
    "exclusive_node",
    "exclusive_tags",
    "capability",
    "service_id",
    "owner_pid",
    "owner_host",
}

RECEIPT_FIELDS = {
    "schema",
    "node_id",
    "hostname_s",
    "platform",
    "architecture",
    "state",
    "drift",
    "owner_actions",
    "control_commit",
    "runner_commit",
    "updated_at",
}

PET_FILES = {"pet.json", "spritesheet.webp"}

REPORT_FIELDS = {"schema", "receipt", "inventory"}

REPOSITORY_FETCH_TIMEOUT_SECONDS = 30

_INSTANCE_OWNER = object()

class FleetError(RuntimeError):
    def __init__(self, message: str, *, error_code: str | None = None) -> None:
        super().__init__(message)
        self.error_code = error_code


def effective_instance_pointer_path(explicit: str | Path | None = None) -> tuple[Path, bool]:
    """Resolve instance pointer path and whether it came from an explicit external override."""
    if explicit is not None:
        return Path(explicit).expanduser(), True
    if _EXTERNAL_POINTER_OVERRIDE:
        return INSTANCE_POINTER_PATH, True
    if INSTANCE_POINTER_PATH != DEFAULT_INSTANCE_POINTER_PATH:
        return INSTANCE_POINTER_PATH, False
    env_override = os.environ.get("OPL_FLEET_INSTANCE_POINTER") or os.environ.get("OPL_FLOW_INSTANCE_POINTER")
    if env_override:
        return Path(env_override).expanduser(), True
    return INSTANCE_POINTER_PATH, False


def effective_routes_source(explicit: str | Path | None = None) -> tuple[Path, bool]:
    """Resolve Fleet routes path and whether it is a read-only external override."""
    if explicit is not None:
        return Path(explicit).expanduser(), True
    if _EXTERNAL_ROUTES_OVERRIDE:
        return ROUTES_PATH, True
    if ROUTES_PATH != DEFAULT_ROUTES_PATH:
        return ROUTES_PATH, False
    env_override = os.environ.get("OPL_FLEET_ROUTES_PATH") or os.environ.get("OPL_FLEET_ROUTES")
    if env_override:
        return Path(env_override).expanduser(), True
    if ROUTES_PATH.is_file():
        return ROUTES_PATH, False
    if LEGACY_ROUTES_PATH.is_file():
        return LEGACY_ROUTES_PATH, False
    return ROUTES_PATH, False


def effective_state_root(explicit: str | Path | None = None) -> Path:
    """Resolve Fleet state directory with CLI/env override awareness."""
    if explicit is not None:
        return Path(explicit).expanduser()
    if STATE_ROOT != DEFAULT_STATE_ROOT:
        return STATE_ROOT
    env_override = os.environ.get("OPL_FLEET_STATE_ROOT")
    if env_override:
        return Path(env_override).expanduser()
    return STATE_ROOT


@contextlib.contextmanager
def runtime_path_overrides(
    *,
    instance_pointer_path: str | Path | None = None,
    routes_path: str | Path | None = None,
    state_root: str | Path | None = None,
) -> Iterator[None]:
    """Temporarily bind explicit CLI path overrides without leaking globals across calls."""
    global INSTANCE_POINTER_PATH, ROUTES_PATH, STATE_ROOT, _EXTERNAL_POINTER_OVERRIDE, _EXTERNAL_ROUTES_OVERRIDE
    prev_pointer = INSTANCE_POINTER_PATH
    prev_routes = ROUTES_PATH
    prev_state = STATE_ROOT
    prev_ext_pointer = _EXTERNAL_POINTER_OVERRIDE
    prev_ext_routes = _EXTERNAL_ROUTES_OVERRIDE
    try:
        if instance_pointer_path is not None:
            INSTANCE_POINTER_PATH = Path(instance_pointer_path).expanduser()
            _EXTERNAL_POINTER_OVERRIDE = True
        if routes_path is not None:
            ROUTES_PATH = Path(routes_path).expanduser()
            _EXTERNAL_ROUTES_OVERRIDE = True
        if state_root is not None:
            STATE_ROOT = Path(state_root).expanduser()
        yield
    finally:
        INSTANCE_POINTER_PATH = prev_pointer
        ROUTES_PATH = prev_routes
        STATE_ROOT = prev_state
        _EXTERNAL_POINTER_OVERRIDE = prev_ext_pointer
        _EXTERNAL_ROUTES_OVERRIDE = prev_ext_routes


def instance_pointer(explicit_path: str | Path | None = None) -> Path | None:
    """Read the node's single Instance binding without mutating local state."""
    pointer_path, is_external = effective_instance_pointer_path(explicit_path)
    if not pointer_path.exists() and not pointer_path.is_symlink():
        if explicit_path is not None or _EXTERNAL_POINTER_OVERRIDE:
            raise FleetError(f"OPL Instance pointer does not exist: {pointer_path}")
        return None
    if pointer_path.is_symlink() or not pointer_path.is_file():
        raise FleetError("OPL Instance pointer must be a regular file")
    pointer = read_json(pointer_path)
    schema = pointer.get("schema")
    valid_schema = (
        schema in (None, "opl_flow_instance_pointer.v1")
        if is_external
        else schema == "opl_flow_instance_pointer.v1"
    )
    if (
        not valid_schema
        or not isinstance(pointer.get("path"), str)
        or not Path(pointer["path"]).expanduser().is_absolute()
    ):
        raise FleetError("OPL Instance pointer is invalid")
    return Path(pointer["path"]).expanduser().resolve()


def active_config_path() -> Path:
    """Resolve canonical Fleet node config with read-only fallback to legacy codex-fleet path."""
    if CONFIG_PATH.is_file():
        return CONFIG_PATH
    if CONFIG_PATH == DEFAULT_CONFIG_PATH and LEGACY_CONFIG_PATH.is_file():
        return LEGACY_CONFIG_PATH
    return CONFIG_PATH


def active_routes_path() -> Path:
    """Resolve canonical Fleet routes config with read-only fallback to legacy codex-fleet path."""
    routes_path, _ = effective_routes_source()
    return routes_path


def assert_instance_binding(instance: Path, bound: Path | None) -> None:
    """The existing node config, routes and state directory form one namespace."""
    if bound is not None and instance != bound:
        raise FleetError(
            "Fleet node state is bound to another OPL Instance; "
            "use a separate OS user or explicitly migrate the existing node binding"
        )
    config_file = active_config_path()
    if config_file.is_file():
        enrolled = read_json(config_file).get("repository")
        requested = read_json(instance / "fleet/fleet.json").get("repository")
        if enrolled and enrolled != requested:
            raise FleetError("Fleet node enrollment belongs to another Instance repository")


def configure_instance(
    value: str | Path | None,
    *,
    instance_pointer_path: str | Path | None = None,
) -> Path:
    bound = instance_pointer(instance_pointer_path)
    configured = value or os.environ.get("OPL_INSTANCE") or bound
    if not configured:
        raise FleetError("pass --instance or set OPL_INSTANCE")
    instance = Path(configured).expanduser().resolve()
    fleet_root = instance / "fleet"
    if not (fleet_root / "fleet.json").is_file() or not (
        fleet_root / "nodes.json"
    ).is_file():
        raise FleetError(f"OPL Instance has no Fleet configuration: {instance}")
    assert_instance_binding(instance, bound)
    global CONTROL_ROOT
    CONTROL_ROOT = fleet_root
    return instance

def install_fleet_command() -> Path:
    source = FLEET_ENTRY_SCRIPT
    bin_dir = Path.home() / ".local/bin"
    destination = bin_dir / "opl-fleet"
    bin_dir.mkdir(parents=True, exist_ok=True)
    staged = destination.with_name(f".{destination.name}.stage-{os.getpid()}")
    if staged.exists() or staged.is_symlink():
        staged.unlink()
    staged.symlink_to(source)
    staged.replace(destination)

    native_source = FLOW_ROOT / "native/opl-fleet-core/target/release/opl-fleet-core"
    if native_source.is_file() and os.access(native_source, os.X_OK):
        native_dest = bin_dir / "opl-fleet-core"
        native_staged = native_dest.with_name(f".{native_dest.name}.stage-{os.getpid()}")
        if native_staged.exists() or native_staged.is_symlink():
            native_staged.unlink()
        native_staged.symlink_to(native_source)
        native_staged.replace(native_dest)
    return destination

def write_instance_pointer(instance: Path) -> Path:
    """Bind once; concurrent enrollment cannot silently replace another Instance."""
    instance = instance.expanduser().resolve()
    assert_instance_binding(instance, instance_pointer())
    INSTANCE_POINTER_PATH.parent.mkdir(parents=True, exist_ok=True)
    # Serialize through a private sibling lock because atomic replace alone
    # would still permit two first-time join operations to overwrite each other.
    lock_path = INSTANCE_POINTER_PATH.with_suffix(".lock")
    with runtime.file_lock(lock_path, mode=0o600):
        assert_instance_binding(instance, instance_pointer())
        atomic_json(
            INSTANCE_POINTER_PATH,
            {"schema": "opl_flow_instance_pointer.v1", "path": str(instance)},
            mode=0o600,
        )
    return INSTANCE_POINTER_PATH

def run(
    command: list[str],
    *,
    check: bool = True,
    input_text: str | None = None,
    timeout: float | None = None,
) -> subprocess.CompletedProcess[str]:
    result = subprocess.run(
        command,
        input=input_text,
        text=True,
        encoding="utf-8",
        errors="replace",
        capture_output=True,
        check=False,
        timeout=timeout,
    )
    if check and result.returncode:
        detail = (result.stderr or result.stdout).strip()
        raise FleetError(f"{shlex.join(command)} failed: {detail}")
    return result

def read_json(path: Path) -> dict[str, Any]:
    payload = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(payload, dict):
        raise FleetError(f"expected JSON object: {path}")
    return payload

def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()

def atomic_json(
    path: Path, payload: dict[str, Any], mode: int = 0o600,
    *, sort_keys: bool = True, ensure_ascii: bool = True,
) -> None:
    runtime.atomic_write_json(
        path,
        payload,
        mode=mode,
        sort_keys=sort_keys,
        ensure_ascii=ensure_ascii,
        fsync=True,
        fsync_dir=True,
    )

def effective_codex_home() -> Path:
    configured = os.environ.get("CODEX_HOME")
    if configured:
        path = Path(configured).expanduser()
        if not path.is_absolute():
            raise FleetError("CODEX_HOME must be absolute")
        return path
    if "microsoft" in platform.release().lower():
        cmd = Path("/mnt/c/Windows/System32/cmd.exe")
        if cmd.is_file() and shutil.which("wslpath"):
            profile = run(
                [str(cmd), "/d", "/c", "echo %USERPROFILE%"],
                check=False,
            )
            lines = [line.strip().rstrip("\r") for line in profile.stdout.splitlines()]
            windows_profile = next((line for line in reversed(lines) if line), "")
            if profile.returncode == 0 and windows_profile:
                converted = run(["wslpath", "-u", windows_profile], check=False)
                candidate = converted.stdout.strip()
                if converted.returncode == 0 and candidate:
                    return Path(candidate) / ".codex"
    return Path.home() / ".codex"

def normalize_node_id(value: str) -> str:
    if "/" in value or "\\" in value or ".." in value:
        raise FleetError(f"invalid node id: {value!r}")
    normalized = re.sub(r"[^a-z0-9]+", "-", value.strip().lower()).strip("-")
    normalized = normalized[:63].rstrip("-")
    if not NODE_ID_PATTERN.fullmatch(normalized):
        raise FleetError(f"invalid node id: {value!r}")
    return normalized

def node_identity(explicit: str | None = None) -> str:
    if explicit:
        return normalize_node_id(explicit)
    config_file = active_config_path()
    if config_file.is_file():
        configured = str(read_json(config_file).get("node_id", ""))
        if configured:
            return normalize_node_id(configured)
    return normalize_node_id(socket.gethostname().split(".")[0])

def utc_now() -> dt.datetime:
    return runtime.utc_now()

def parse_utc(value: Any) -> dt.datetime:
    parsed = runtime.parse_utc(
        str(value),
        error_cls=FleetError,
        require_timezone=True,
        error_message="lease timestamp must include a timezone",
    )
    assert parsed is not None
    return parsed

def dispatch_adapter(adapter: str) -> dict[str, Any]:
    try:
        return DISPATCH_ADAPTERS[adapter]
    except KeyError as exc:
        raise FleetError(f"unknown dispatch adapter: {adapter}") from exc

def parse_requirements(value: str) -> set[str]:
    required = {item.strip() for item in value.split(",") if item.strip()}
    if any(not re.fullmatch(r"[a-z0-9_-]{1,40}", item) for item in required):
        raise FleetError("lease requirements are invalid")
    return required
