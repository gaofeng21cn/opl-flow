"""Stage NAS model directories locally and evict idle, unleased weights."""

from contextlib import nullcontext, suppress
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import signal
import subprocess
import tempfile

from .fleet_common import FleetError, atomic_json, runtime, utc_now
from .fleet_lease import active_node_leases

_READY = ".opl-model-ready.json"
_GB = 1024**3


def default_cache_root() -> Path:
    return Path(os.environ.get("OPL_FLEET_MODEL_CACHE_DIR") or "~/.cache/opl-models").expanduser()


def _root(cache_root):
    return Path(cache_root).expanduser() if cache_root is not None else default_cache_root()


def validate_model_id(model_id: str) -> str:
    if (
        not isinstance(model_id, str) or not model_id.strip()
        or model_id.casefold() in {".", "..", ".staging", ".locks"}
        or any(c in model_id for c in ("/", "\\", "\x00")) or Path(model_id).drive
    ):
        raise FleetError(f"invalid model id: {model_id!r}")
    return model_id


def _lock(target, timeout=1800):
    return runtime.file_lock(target.parent / ".locks" / f"{target.name}.lock", timeout=timeout)


def _files(directory):
    files = []
    for path in directory.rglob("*"):
        if path != directory / _READY and path.is_file():
            stat = path.stat()
            files.append((path.relative_to(directory).as_posix(), stat.st_size, stat.st_mtime_ns))
    return sorted(files)


def _read(target):
    try:
        data = json.loads((target / _READY).read_text(encoding="utf-8"))
        if isinstance(data, dict) and data.get("model_id") == target.name:
            return data
    except (OSError, ValueError):
        pass
    return {}


def _active():
    try:
        return {lease["lease_id"] for leases in active_node_leases().values() for lease in leases}
    except (FleetError, FileNotFoundError):
        return set()


def _remove(tree):
    try:
        shutil.rmtree(tree)
    except PermissionError:
        # rsync -a and copytree can preserve read-only NAS directory permissions.
        for directory, _, _ in os.walk(tree):
            runtime.chmod_best_effort(Path(directory), 0o700)
        shutil.rmtree(tree)


def model_status(*, cache_root=None) -> dict:
    root = _root(cache_root)
    models = []
    for target in sorted(root.iterdir()) if root.is_dir() else ():
        if target.name in {".staging", ".locks"} or target.is_symlink() or not target.is_dir():
            continue
        if data := _read(target):
            models.append(data)
    active = _active() if any(m.get("pinned_leases") for m in models) else set()
    for data in models:
        data["active_pins"] = sorted(active.intersection(data.get("pinned_leases", [])))
    total = sum(item["size_bytes"] for item in models)
    return {"cache_root": str(root), "total_bytes": total, "total_gb": total / _GB, "models": models}


def _evict(root, limit, *, only=None, exclude=None):
    evicted, skipped = [], []
    if only is not None:
        candidates = [{"model_id": only}]
    else:
        candidates = [m for m in model_status(cache_root=root)["models"] if m["model_id"] != exclude]
        candidates.sort(key=lambda m: m["last_used_at"])
        total = sum(m["size_bytes"] for m in candidates)
    for item in candidates:
        if only is None and total <= limit:
            break
        name = item["model_id"]
        target = root / name
        with _lock(target):
            current = _read(target)
            if current.get("pinned_leases") and _active().intersection(current["pinned_leases"]):
                if only is not None:
                    raise FleetError(f"model is pinned by an active lease: {name}")
                skipped.append(name)
                continue
            if target.is_dir():
                _remove(target)
                evicted.append(name)
            if only is None:
                total -= item["size_bytes"]
    return {"evicted": evicted, "skipped_pinned": skipped}


def evict_models(*, cache_root=None, max_gb=None, model_id=None) -> dict:
    root = _root(cache_root)
    if model_id is not None:
        return _evict(root, None, only=validate_model_id(model_id))
    if max_gb is None or max_gb < 0:
        raise FleetError("specify --model or a non-negative --max-gb")
    with runtime.file_lock(root / ".locks" / "capacity", timeout=1800):
        return _evict(root, int(max_gb * _GB))


def _copy(source, staging, timeout):
    rsync = shutil.which("rsync")
    if rsync is None:
        shutil.copytree(source, staging, dirs_exist_ok=True)
        return
    cmd = [rsync, "-a", "--partial", f"{source}/", f"{staging}/"]
    with subprocess.Popen(cmd, start_new_session=True, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE) as proc:
        try:
            _, error = proc.communicate(timeout=timeout)
        except subprocess.TimeoutExpired as exc:
            with suppress(ProcessLookupError):
                os.killpg(proc.pid, signal.SIGTERM)
            with suppress(subprocess.TimeoutExpired):
                proc.communicate(timeout=2)
            with suppress(ProcessLookupError):
                os.killpg(proc.pid, signal.SIGKILL)
            raise FleetError(f"rsync timed out after {timeout}s") from exc
        if proc.returncode:
            raise FleetError(f"rsync failed ({proc.returncode}): {error.decode(errors='replace').strip()}")


def _clean_staging(parent, target):
    parent.mkdir(parents=True, exist_ok=True)
    pattern = re.compile(re.escape(target.name) + r"\.(?:old\.\d+\.|[^.]+\.)?[^.]+")
    for path in parent.iterdir():
        if path.is_dir() and pattern.fullmatch(path.name):
            if path.name.startswith(f"{target.name}.old.") and not target.exists():
                os.replace(path, target)
            else:
                _remove(path)


def ensure_model(model_id, source, *, cache_root=None, max_gb=None, lease_id=None,
                 verify=False, timeout_seconds=1800) -> dict:
    root = _root(cache_root)
    target = root / validate_model_id(model_id)
    source = Path(source).expanduser()
    if (source / model_id).is_dir():
        source /= model_id
    source = source.resolve()
    if not source.is_dir():
        raise FleetError(f"model source not found: {source}")
    if target.is_symlink() or root.resolve().is_relative_to(source) or source.is_relative_to(target.resolve()):
        raise FleetError(f"model source and cache must be separate directories: {source}, {target}")
    if max_gb is not None and max_gb < 0:
        raise FleetError("--max-gb must be non-negative")
    files = _files(source)
    fingerprint = hashlib.sha256(json.dumps(files).encode()).hexdigest()
    size = sum(row[1] for row in files)
    info = dict(model_id=model_id, source_path=str(source), fingerprint=fingerprint,
                file_count=len(files), size_bytes=size)

    def publish(directory, previous, status):
        pins = set(previous.get("pinned_leases", []))
        if lease_id:
            pins.add(lease_id)
        data = {**info, "last_used_at": utc_now().isoformat(), "pinned_leases": sorted(pins)}
        atomic_json(directory / _READY, data)
        return {"status": status, "path": str(target), **data}

    def cached():
        previous = _read(target)
        if previous.get("fingerprint") != fingerprint:
            return None
        if verify and (previous.get("file_count") != len(files) or previous.get("size_bytes") != size
                       or [r[:2] for r in _files(target)] != [r[:2] for r in files]):
            return None
        return publish(target, previous, "cached")

    if (target / _READY).is_file():
        with _lock(target, timeout_seconds):
            if hit := cached():
                return hit

    # Take the capacity lock first so two fills cannot each wait for the other's model lock.
    capacity = nullcontext()
    if max_gb is not None:
        capacity = runtime.file_lock(root / ".locks" / "capacity", timeout=timeout_seconds)
    with capacity, _lock(target, timeout_seconds):
        if hit := cached():
            return hit
        parent = root / ".staging"
        _clean_staging(parent, target)
        if max_gb is not None:
            _evict(root, max(0, int(max_gb * _GB) - size), exclude=model_id)
        staging = Path(tempfile.mkdtemp(prefix=f"{model_id}.{os.getpid()}.", dir=parent))
        backup = parent / staging.name.replace(f"{model_id}.", f"{model_id}.old.", 1)
        try:
            _copy(source, staging, timeout_seconds)
            runtime.chmod_best_effort(staging, 0o700)
            result = publish(staging, _read(target), "staged")
            if target.exists():
                os.replace(target, backup)
            try:
                os.replace(staging, target)
            except BaseException:
                if backup.exists():
                    os.replace(backup, target)
                raise
            if backup.exists():
                _remove(backup)
            return result
        finally:
            if staging.exists():
                _remove(staging)
