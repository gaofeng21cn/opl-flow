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


MODEL_SYNC_SCHEMA = "opl_fleet_model_sync.v1"
MODEL_UPDATES_SCHEMA = "opl_fleet_model_updates.v1"
_SHA256_CACHE_FILE = ".opl-models-sha256-cache.json"
_INLINE_HASH_MAX_BYTES = 32 * 1024 * 1024


def _validate_model_relpath(relpath: str) -> str:
    raw = str(relpath or "").strip()
    if not raw or raw.startswith(("/", "\\", "~")) or "\\" in raw or "\x00" in raw:
        raise FleetError(f"invalid model relpath: {relpath!r}")
    parts = [seg for seg in raw.split("/") if seg]
    if not parts or any(seg in {".", ".."} for seg in parts):
        raise FleetError(f"invalid model relpath traversal: {relpath!r}")
    return "/".join(parts)


def load_models_lock(lock_file: Path | None = None) -> tuple[Path, dict]:
    from . import fleet_common

    path = Path(lock_file).expanduser() if lock_file is not None else (fleet_common.CONTROL_ROOT / "models.lock.json")
    if not path.is_file():
        raise FleetError(f"models.lock.json not found: {path}")
    try:
        doc = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise FleetError(f"failed to parse models.lock.json ({path}): {exc}") from exc
    if not isinstance(doc, dict) or doc.get("schema") != "opl_fleet_models_lock.v1":
        raise FleetError(f"unsupported models.lock.json schema in {path}")
    return path, doc


def _capabilities_by_model_ref(fleet_root: Path) -> dict[str, list[str]]:
    cap_path = fleet_root / "capabilities.json"
    mapping: dict[str, list[str]] = {}
    if not cap_path.is_file():
        return mapping
    try:
        doc = json.loads(cap_path.read_text(encoding="utf-8"))
        caps = doc.get("capabilities") if isinstance(doc, dict) else None
        if isinstance(caps, dict):
            for cap_id, spec in sorted(caps.items()):
                if isinstance(spec, dict) and isinstance(spec.get("default_model_ref"), str):
                    mref = spec["default_model_ref"].strip()
                    if mref:
                        mapping.setdefault(mref, []).append(str(cap_id))
    except (OSError, ValueError):
        pass
    return mapping


def _sha256_file_stream(path: Path) -> tuple[int, str]:
    h = hashlib.sha256()
    total = 0
    with path.open("rb") as fh:
        while chunk := fh.read(4 * 1024 * 1024):
            total += len(chunk)
            h.update(chunk)
    return total, h.hexdigest()


def _load_sha256_watermark(models_dir: Path) -> dict[str, dict]:
    cpath = models_dir / _SHA256_CACHE_FILE
    if not cpath.is_file():
        return {}
    try:
        doc = json.loads(cpath.read_text(encoding="utf-8"))
        return doc if isinstance(doc, dict) else {}
    except (OSError, ValueError):
        return {}


def _save_sha256_watermark(models_dir: Path, cache_doc: dict[str, dict]) -> None:
    if not models_dir.is_dir():
        return
    with suppress(OSError):
        atomic_json(models_dir / _SHA256_CACHE_FILE, cache_doc)


def _inspect_local_models_dir(
    models_dir: Path,
    required_relpaths: list[str],
    deprecated_relpaths: list[str],
    *,
    verify_sha256: bool = False,
) -> dict:
    wm = _load_sha256_watermark(models_dir)
    wm_dirty = False
    files_info: dict[str, dict] = {}
    for rel in required_relpaths:
        fp = models_dir / rel
        if not fp.is_file():
            files_info[rel] = {"exists": False, "bytes": 0, "sha256": None}
            continue
        st = fp.stat()
        cached_entry = wm.get(rel) if isinstance(wm.get(rel), dict) else {}
        sha_val = None
        if (
            cached_entry.get("bytes") == st.st_size
            and cached_entry.get("mtime_ns") == st.st_mtime_ns
            and isinstance(cached_entry.get("sha256"), str)
        ):
            sha_val = cached_entry["sha256"]
        elif verify_sha256 or st.st_size <= _INLINE_HASH_MAX_BYTES:
            _, sha_val = _sha256_file_stream(fp)
            wm[rel] = {"bytes": st.st_size, "mtime_ns": st.st_mtime_ns, "sha256": sha_val}
            wm_dirty = True
        files_info[rel] = {"exists": True, "bytes": int(st.st_size), "sha256": sha_val}

    dep_info: dict[str, dict] = {}
    for rel in deprecated_relpaths:
        fp = models_dir / rel
        if fp.is_file():
            st = fp.stat()
            dep_info[rel] = {"exists": True, "bytes": int(st.st_size)}
        else:
            dep_info[rel] = {"exists": False, "bytes": 0}

    if wm_dirty:
        _save_sha256_watermark(models_dir, wm)
    return {
        "power_state": "online",
        "resolved_models_dir": str(models_dir),
        "files": files_info,
        "deprecated": dep_info,
    }


def _fast_tcp_check(host: str, port: int = 22, timeout_sec: float = 1.2) -> tuple[bool, str]:
    import socket

    if not host:
        return False, "empty_host"
    try:
        with socket.create_connection((host, port), timeout=timeout_sec):
            return True, ""
    except OSError as exc:
        return False, str(exc)


def _resolve_node_ssh_and_power(node_id: str, route: dict, policy: dict) -> tuple[str, str]:
    """Return `(ssh_target, offline_power_state)` using a bounded 1.2s TCP precheck so S4 sleeping nodes never block."""
    cw = policy.get("compute_workload") if isinstance(policy.get("compute_workload"), dict) else {}
    wakeable = isinstance(route.get("power_control"), dict)
    offline_state = "sleeping" if (cw.get("offline_state") == "sleeping" or wakeable) else "offline"

    lan_host = str(route.get("lan_host") or "").strip()
    ts_host = str(route.get("tailscale_host") or "").strip()
    probe_port_raw = route.get("lan_probe_port") or (route.get("power_control") or {}).get("lan_probe_port") or 22
    probe_port = int(probe_port_raw) if isinstance(probe_port_raw, int) and 1 <= probe_port_raw <= 65535 else 22

    lan_ssh = str(route.get("lan_ssh") or "").strip()
    default_ssh = str(route.get("ssh") or "").strip()

    if lan_host:
        ok, err = _fast_tcp_check(lan_host, probe_port, 1.2)
        if ok:
            return (lan_ssh or default_ssh or lan_host), "online"
        route_blocked = any(tok in err for tok in ("65", "51", "No route to host", "Network is unreachable"))
        if route_blocked and ts_host:
            ts_ok, _ = _fast_tcp_check(ts_host, 22, 1.2)
            if ts_ok:
                return (default_ssh or ts_host), "online"
        return "", offline_state

    if ts_host:
        ts_ok, _ = _fast_tcp_check(ts_host, 22, 1.2)
        if ts_ok:
            return (default_ssh or ts_host), "online"
        return "", offline_state

    if default_ssh or lan_ssh:
        return (lan_ssh or default_ssh), "online"
    return "", offline_state


def _inspect_remote_models_dir(
    ssh_target: str,
    models_dir_raw: str,
    required_relpaths: list[str],
    deprecated_relpaths: list[str],
    *,
    verify_sha256: bool = False,
    offline_state: str = "offline",
) -> dict:
    req_json = json.dumps({
        "models_dir": models_dir_raw,
        "required": required_relpaths,
        "deprecated": deprecated_relpaths,
        "verify_sha256": bool(verify_sha256),
        "inline_max": _INLINE_HASH_MAX_BYTES,
        "cache_file": _SHA256_CACHE_FILE,
    })
    probe_script = (
        "import hashlib, json, os, pathlib\n"
        f"req = json.loads({req_json!r})\n"
        "mdir = pathlib.Path(req['models_dir']).expanduser()\n"
        "cpath = mdir / req['cache_file']\n"
        "wm = {}\n"
        "if cpath.is_file():\n"
        "    try:\n"
        "        d = json.loads(cpath.read_text(encoding='utf-8'))\n"
        "        if isinstance(d, dict): wm = d\n"
        "    except Exception: pass\n"
        "dirty = False\n"
        "files = {}\n"
        "for rel in req['required']:\n"
        "    fp = mdir / rel\n"
        "    if not fp.is_file():\n"
        "        files[rel] = {'exists': False, 'bytes': 0, 'sha256': None}\n"
        "        continue\n"
        "    st = fp.stat()\n"
        "    ce = wm.get(rel) if isinstance(wm.get(rel), dict) else {}\n"
        "    sha = None\n"
        "    if ce.get('bytes') == st.st_size and ce.get('mtime_ns') == st.st_mtime_ns and isinstance(ce.get('sha256'), str):\n"
        "        sha = ce['sha256']\n"
        "    elif req['verify_sha256'] or st.st_size <= req['inline_max']:\n"
        "        h = hashlib.sha256()\n"
        "        with fp.open('rb') as fh:\n"
        "            while True:\n"
        "                b = fh.read(4194304)\n"
        "                if not b: break\n"
        "                h.update(b)\n"
        "        sha = h.hexdigest()\n"
        "        wm[rel] = {'bytes': st.st_size, 'mtime_ns': st.st_mtime_ns, 'sha256': sha}\n"
        "        dirty = True\n"
        "    files[rel] = {'exists': True, 'bytes': int(st.st_size), 'sha256': sha}\n"
        "dep = {}\n"
        "for rel in req['deprecated']:\n"
        "    fp = mdir / rel\n"
        "    dep[rel] = {'exists': True, 'bytes': int(fp.stat().st_size)} if fp.is_file() else {'exists': False, 'bytes': 0}\n"
        "if dirty and mdir.is_dir():\n"
        "    try:\n"
        "        tmp = cpath.with_name(f'.{cpath.name}.{os.getpid()}.tmp')\n"
        "        tmp.write_text(json.dumps(wm), encoding='utf-8')\n"
        "        os.replace(tmp, cpath)\n"
        "    except Exception: pass\n"
        "print(json.dumps({'ok': True, 'resolved_models_dir': str(mdir), 'files': files, 'deprecated': dep}))\n"
    )
    ssh_bin = shutil.which("ssh") or "/usr/bin/ssh"
    try:
        cp = subprocess.run(
            [ssh_bin, "-o", "BatchMode=yes", "-o", "ConnectTimeout=5", ssh_target, "python3 -"],
            input=probe_script,
            text=True,
            capture_output=True,
            timeout=120 if verify_sha256 else 20,
            check=False,
        )
    except (subprocess.TimeoutExpired, OSError):
        return {"power_state": offline_state, "resolved_models_dir": models_dir_raw, "files": {}, "deprecated": {}}
    if cp.returncode != 0 or not cp.stdout.strip():
        return {"power_state": offline_state, "resolved_models_dir": models_dir_raw, "files": {}, "deprecated": {}}
    try:
        parsed = json.loads(cp.stdout.strip().splitlines()[-1])
        if isinstance(parsed, dict) and parsed.get("ok"):
            return {
                "power_state": "online",
                "resolved_models_dir": str(parsed.get("resolved_models_dir") or models_dir_raw),
                "files": parsed.get("files") if isinstance(parsed.get("files"), dict) else {},
                "deprecated": parsed.get("deprecated") if isinstance(parsed.get("deprecated"), dict) else {},
            }
    except ValueError:
        pass
    return {"power_state": offline_state, "resolved_models_dir": models_dir_raw, "files": {}, "deprecated": {}}


def _stage_local_verified(
    src_path: Path,
    dst_models_dir: Path,
    relpath: str,
    expected_bytes: int,
    expected_sha256: str,
) -> dict:
    dst = dst_models_dir / relpath
    dst.parent.mkdir(parents=True, exist_ok=True)
    tmp = dst.parent / f".{dst.name}.opl-sync.{os.getpid()}.tmp"
    try:
        h = hashlib.sha256()
        total = 0
        with src_path.open("rb") as rfh, tmp.open("wb") as wfh:
            while chunk := rfh.read(4 * 1024 * 1024):
                wfh.write(chunk)
                total += len(chunk)
                h.update(chunk)
            wfh.flush()
            os.fsync(wfh.fileno())
        digest = h.hexdigest()
        if expected_bytes > 0 and total != expected_bytes:
            raise FleetError(f"byte count mismatch for {relpath}: got {total}, expected {expected_bytes}")
        if expected_sha256 and digest.lower() != expected_sha256.lower():
            raise FleetError(f"sha256 mismatch for {relpath}: got {digest}, expected {expected_sha256}")
        os.replace(tmp, dst)
        st = dst.stat()
        wm = _load_sha256_watermark(dst_models_dir)
        wm[relpath] = {"bytes": st.st_size, "mtime_ns": st.st_mtime_ns, "sha256": digest}
        _save_sha256_watermark(dst_models_dir, wm)
        return {"bytes": total, "sha256": digest}
    finally:
        with suppress(OSError):
            tmp.unlink(missing_ok=True)


def _download_upstream_to_temp(url: str, dst_tmp: Path, expected_bytes: int, expected_sha256: str, timeout_sec: int = 1800) -> tuple[int, str]:
    from urllib import request as urlrequest

    ua = "Mozilla/5.0 (compatible; Google-Agent)"
    req = urlrequest.Request(url, headers={"User-Agent": ua})
    h = hashlib.sha256()
    total = 0
    with urlrequest.urlopen(req, timeout=min(60, max(5, timeout_sec))) as resp, dst_tmp.open("wb") as wfh:
        while chunk := resp.read(4 * 1024 * 1024):
            wfh.write(chunk)
            total += len(chunk)
            h.update(chunk)
        wfh.flush()
        os.fsync(wfh.fileno())
    digest = h.hexdigest()
    if expected_bytes > 0 and total != expected_bytes:
        raise FleetError(f"upstream download byte mismatch: got {total}, expected {expected_bytes}")
    if expected_sha256 and digest.lower() != expected_sha256.lower():
        raise FleetError(f"upstream download sha256 mismatch: got {digest}, expected {expected_sha256}")
    return total, digest


def _stage_remote_verified(
    local_src: Path,
    ssh_target: str,
    remote_models_dir: str,
    relpath: str,
    expected_bytes: int,
    expected_sha256: str,
    timeout_sec: int = 1800,
) -> dict:
    ssh_bin = shutil.which("ssh") or "/usr/bin/ssh"
    scp_bin = shutil.which("scp") or "/usr/bin/scp"
    ssh_opts = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=6"]
    prep_req = json.dumps({"models_dir": remote_models_dir, "relpath": relpath})
    prep_py = (
        "import json, os, pathlib\n"
        f"req = json.loads({prep_req!r})\n"
        "mdir = pathlib.Path(req['models_dir']).expanduser()\n"
        "dst = mdir / req['relpath']\n"
        "dst.parent.mkdir(parents=True, exist_ok=True)\n"
        "tmp = dst.parent / f'.{dst.name}.opl-sync.tmp'\n"
        "print(json.dumps({'tmp': str(tmp), 'dst': str(dst), 'mdir': str(mdir)}))\n"
    )
    cp_prep = subprocess.run([ssh_bin, *ssh_opts, ssh_target, "python3 -"], input=prep_py, text=True, capture_output=True, timeout=20, check=False)
    if cp_prep.returncode != 0 or not cp_prep.stdout.strip():
        raise FleetError(f"remote staging prep failed on {ssh_target}: {(cp_prep.stderr or '').strip()[:200]}")
    paths = json.loads(cp_prep.stdout.strip().splitlines()[-1])
    remote_tmp = paths["tmp"]

    rsync_bin = shutil.which("rsync")
    if rsync_bin:
        cp_tx = subprocess.run(
            [rsync_bin, "-a", "--partial", "-e", f"{ssh_bin} -o BatchMode=yes -o ConnectTimeout=6", str(local_src), f"{ssh_target}:{remote_tmp}"],
            text=True,
            capture_output=True,
            timeout=timeout_sec,
            check=False,
        )
    else:
        cp_tx = subprocess.run(
            [scp_bin, "-q", *ssh_opts, str(local_src), f"{ssh_target}:{remote_tmp}"],
            text=True,
            capture_output=True,
            timeout=timeout_sec,
            check=False,
        )
    if cp_tx.returncode != 0:
        raise FleetError(f"remote transfer failed to {ssh_target}:{remote_tmp}: {(cp_tx.stderr or '').strip()[:200]}")

    ver_req = json.dumps({
        "tmp": remote_tmp,
        "dst": paths["dst"],
        "mdir": paths["mdir"],
        "relpath": relpath,
        "expected_bytes": int(expected_bytes),
        "expected_sha256": expected_sha256.lower(),
        "cache_file": _SHA256_CACHE_FILE,
    })
    ver_py = (
        "import hashlib, json, os, pathlib\n"
        f"req = json.loads({ver_req!r})\n"
        "tmp = pathlib.Path(req['tmp'])\n"
        "dst = pathlib.Path(req['dst'])\n"
        "mdir = pathlib.Path(req['mdir'])\n"
        "try:\n"
        "    h = hashlib.sha256()\n"
        "    tot = 0\n"
        "    with tmp.open('rb') as fh:\n"
        "        while True:\n"
        "            b = fh.read(4194304)\n"
        "            if not b: break\n"
        "            tot += len(b)\n"
        "            h.update(b)\n"
        "    dig = h.hexdigest().lower()\n"
        "    if req['expected_bytes'] > 0 and tot != req['expected_bytes']:\n"
        "        raise RuntimeError(f'byte_mismatch:{tot}!={req[\"expected_bytes\"]}')\n"
        "    if req['expected_sha256'] and dig != req['expected_sha256']:\n"
        "        raise RuntimeError(f'sha256_mismatch:{dig}!={req[\"expected_sha256\"]}')\n"
        "    with tmp.open('r+b') as fh:\n"
        "        os.fsync(fh.fileno())\n"
        "    os.replace(tmp, dst)\n"
        "    st = dst.stat()\n"
        "    cpath = mdir / req['cache_file']\n"
        "    wm = {}\n"
        "    if cpath.is_file():\n"
        "        try: wm = json.loads(cpath.read_text(encoding='utf-8')) or {}\n"
        "        except Exception: wm = {}\n"
        "    wm[req['relpath']] = {'bytes': st.st_size, 'mtime_ns': st.st_mtime_ns, 'sha256': dig}\n"
        "    ctmp = cpath.with_name(f'.{cpath.name}.{os.getpid()}.tmp')\n"
        "    ctmp.write_text(json.dumps(wm), encoding='utf-8')\n"
        "    os.replace(ctmp, cpath)\n"
        "    print(json.dumps({'ok': True, 'bytes': tot, 'sha256': dig}))\n"
        "except Exception as exc:\n"
        "    try: tmp.unlink(missing_ok=True)\n"
        "    except Exception: pass\n"
        "    print(json.dumps({'ok': False, 'error': str(exc)}))\n"
    )
    cp_ver = subprocess.run([ssh_bin, *ssh_opts, ssh_target, "python3 -"], input=ver_py, text=True, capture_output=True, timeout=180, check=False)
    if cp_ver.returncode != 0 or not cp_ver.stdout.strip():
        raise FleetError(f"remote verify failed on {ssh_target}: {(cp_ver.stderr or '').strip()[:200]}")
    ver_res = json.loads(cp_ver.stdout.strip().splitlines()[-1])
    if not ver_res.get("ok"):
        raise FleetError(f"remote atomic verification rejected {relpath} on {ssh_target}: {ver_res.get('error')}")
    return {"bytes": int(ver_res["bytes"]), "sha256": str(ver_res["sha256"])}


def _pull_from_remote_peer_to_local_temp(ssh_target: str, remote_resolved_dir: str, relpath: str, local_tmp: Path, timeout_sec: int = 1800) -> None:
    ssh_bin = shutil.which("ssh") or "/usr/bin/ssh"
    scp_bin = shutil.which("scp") or "/usr/bin/scp"
    remote_file = f"{remote_resolved_dir.rstrip('/')}/{relpath}"
    rsync_bin = shutil.which("rsync")
    if rsync_bin:
        cp = subprocess.run(
            [rsync_bin, "-a", "--partial", "-e", f"{ssh_bin} -o BatchMode=yes -o ConnectTimeout=6", f"{ssh_target}:{remote_file}", str(local_tmp)],
            text=True,
            capture_output=True,
            timeout=timeout_sec,
            check=False,
        )
    else:
        cp = subprocess.run(
            [scp_bin, "-q", "-o", "BatchMode=yes", "-o", "ConnectTimeout=6", f"{ssh_target}:{remote_file}", str(local_tmp)],
            text=True,
            capture_output=True,
            timeout=timeout_sec,
            check=False,
        )
    if cp.returncode != 0:
        raise FleetError(f"failed pulling {relpath} from LAN peer {ssh_target}: {(cp.stderr or '').strip()[:200]}")


def _prune_file_on_node(*, is_local: bool, local_models_dir: Path | None, ssh_target: str, remote_models_dir: str, relpath: str) -> int:
    if is_local and local_models_dir is not None:
        fp = local_models_dir / relpath
        if not fp.is_file():
            return 0
        sz = int(fp.stat().st_size)
        fp.unlink(missing_ok=True)
        return sz
    ssh_bin = shutil.which("ssh") or "/usr/bin/ssh"
    req_s = json.dumps({"models_dir": remote_models_dir, "relpath": relpath})
    py = (
        "import json, pathlib\n"
        f"req = json.loads({req_s!r})\n"
        "fp = pathlib.Path(req['models_dir']).expanduser() / req['relpath']\n"
        "sz = int(fp.stat().st_size) if fp.is_file() else 0\n"
        "if fp.is_file(): fp.unlink()\n"
        "print(json.dumps({'ok': True, 'freed_bytes': sz}))\n"
    )
    cp = subprocess.run([ssh_bin, "-o", "BatchMode=yes", "-o", "ConnectTimeout=6", ssh_target, "python3 -"], input=py, text=True, capture_output=True, timeout=20, check=False)
    if cp.returncode != 0 or not cp.stdout.strip():
        raise FleetError(f"failed pruning {relpath} on {ssh_target}: {(cp.stderr or '').strip()[:200]}")
    res = json.loads(cp.stdout.strip().splitlines()[-1])
    return int(res.get("freed_bytes") or 0)


def model_sync(
    *,
    check: bool = True,
    apply: bool = False,
    prune_deprecated: bool = False,
    verify_sha256: bool = False,
    target_node: str = "all",
    target_model: str | None = None,
    nas_root: Path | None = None,
    lock_file: Path | None = None,
    force: bool = False,
    online_only: bool = False,
    timeout_seconds: int = 1800,
) -> dict:
    """Audit or synchronize declarative AI model weights across Fleet nodes (LAN peer & NAS first, atomic SHA-256 verified)."""
    from .fleet_common import effective_state_root, node_identity, normalize_node_id
    from .fleet_control import node_registry
    from .fleet_runner import read_routes

    _ = check
    mode = "apply_and_prune" if (apply and prune_deprecated) else ("apply" if apply else ("prune" if prune_deprecated else "check"))
    lock_path, lock_doc = load_models_lock(lock_file)
    caps_by_model = _capabilities_by_model_ref(lock_path.parent)

    target_groups = lock_doc.get("target_groups") if isinstance(lock_doc.get("target_groups"), dict) else {}
    models_map = lock_doc.get("models") if isinstance(lock_doc.get("models"), dict) else {}
    deprecated_list = lock_doc.get("deprecated_files") if isinstance(lock_doc.get("deprecated_files"), list) else []

    if target_model and target_model not in models_map:
        raise FleetError(f"unknown model_ref in models.lock.json: {target_model}")

    try:
        reg_nodes = (node_registry().get("nodes") or {})
    except (FleetError, OSError):
        reg_nodes = {}
    try:
        routes_map = (read_routes().get("routes") or {})
    except (FleetError, OSError):
        routes_map = {}
    try:
        local_id = node_identity()
    except (FleetError, OSError):
        local_id = ""

    norm_filter_node = None if (not target_node or target_node == "all") else normalize_node_id(target_node)

    # Build node targets: node_id -> {"groups": list[str], "group_dirs": dict[str, str], "models_dir": str}
    node_targets: dict[str, dict] = {}
    for gname, gspec in sorted(target_groups.items()):
        if not isinstance(gspec, dict):
            continue
        mdir_str = str(gspec.get("models_dir") or "").strip()
        if not mdir_str:
            continue
        for raw_nid in (gspec.get("nodes") or []):
            nid = normalize_node_id(str(raw_nid))
            entry = node_targets.setdefault(nid, {"node_id": nid, "groups": [], "group_dirs": {}, "models_dir": mdir_str})
            if gname not in entry["groups"]:
                entry["groups"].append(gname)
            entry["group_dirs"][gname] = mdir_str

    def _resolve_node_dir_for_groups(nt: dict, item_groups: list[str], overrides: dict | None) -> str | None:
        ov = overrides if isinstance(overrides, dict) else {}
        matching = [g for g in item_groups if g in nt["group_dirs"]] if item_groups else list(nt["groups"])
        if not matching:
            return None
        chosen = matching[0]
        ov_dir = str(ov.get(chosen) or "").strip()
        return ov_dir if ov_dir else nt["group_dirs"][chosen]

    # Map required files and deprecated files per node, tracking effective models_dir per (node, model_ref)
    per_node_required: dict[str, list[tuple[str, str, dict]]] = {nid: [] for nid in node_targets}
    per_node_deprecated: dict[str, list[tuple[str, dict]]] = {nid: [] for nid in node_targets}
    model_file_metas: dict[tuple[str, str], dict] = {}

    for mref, mspec in sorted(models_map.items()):
        if target_model and mref != target_model:
            continue
        if not isinstance(mspec, dict):
            continue
        mgroups = [str(g) for g in (mspec.get("target_groups") or [])]
        mdir_by_group = mspec.get("models_dir_by_group") if isinstance(mspec.get("models_dir_by_group"), dict) else None
        for fobj in (mspec.get("files") or []):
            if not isinstance(fobj, dict):
                continue
            rel = _validate_model_relpath(str(fobj.get("relpath") or ""))
            meta = {
                "relpath": rel,
                "bytes": int(fobj.get("bytes") or 0),
                "sha256": str(fobj.get("sha256") or "").strip().lower(),
                "upstream_url": str(fobj["upstream_url"]).strip() if fobj.get("upstream_url") else None,
                "model_ref": mref,
            }
            model_file_metas[(mref, rel)] = meta
            for nid, nt in node_targets.items():
                eff_dir = _resolve_node_dir_for_groups(nt, mgroups, mdir_by_group)
                if eff_dir:
                    per_node_required[nid].append((mref, eff_dir, meta))

    for dobj in deprecated_list:
        if not isinstance(dobj, dict):
            continue
        rel = _validate_model_relpath(str(dobj.get("relpath") or ""))
        dgroups = [str(g) for g in (dobj.get("target_groups") or [])]
        d_overrides = dobj.get("models_dir_by_group") if isinstance(dobj.get("models_dir_by_group"), dict) else None
        dmeta = {
            "relpath": rel,
            "superseded_by": str(dobj.get("superseded_by") or "").strip() or None,
            "reason": str(dobj.get("reason") or "").strip(),
        }
        for nid, nt in node_targets.items():
            eff_dir = _resolve_node_dir_for_groups(nt, dgroups, d_overrides)
            if eff_dir:
                per_node_deprecated[nid].append((eff_dir, dmeta))

    def _obs_file(n_obs: dict, eff_dir: str, rel: str) -> dict | None:
        return (((n_obs.get("dirs") or {}).get(eff_dir) or {}).get("files") or {}).get(rel)

    def _obs_dep(n_obs: dict, eff_dir: str, rel: str) -> dict | None:
        return (((n_obs.get("dirs") or {}).get(eff_dir) or {}).get("deprecated") or {}).get(rel)

    def _inspect_all_nodes(node_ids_to_probe: list[str]) -> dict[str, dict]:
        inspected: dict[str, dict] = {}
        for nid in node_ids_to_probe:
            nt = node_targets[nid]
            policy = reg_nodes.get(nid) if isinstance(reg_nodes.get(nid), dict) else {}
            route = routes_map.get(nid) if isinstance(routes_map.get(nid), dict) else {}
            is_local = bool(route.get("local") is True or (local_id and nid == local_id))
            dir_reqs: dict[str, set[str]] = {}
            dir_deps: dict[str, set[str]] = {}
            for _mref, edir, meta in per_node_required.get(nid, []):
                dir_reqs.setdefault(edir, set()).add(meta["relpath"])
            for edir, dm in per_node_deprecated.get(nid, []):
                dir_deps.setdefault(edir, set()).add(dm["relpath"])
            all_dirs = sorted(set(dir_reqs) | set(dir_deps) | {nt["models_dir"]})

            if is_local:
                dirs_map: dict[str, dict] = {}
                flat_files: dict[str, dict] = {}
                flat_deps: dict[str, dict] = {}
                primary_resolved = str(Path(nt["models_dir"]).expanduser())
                for edir in all_dirs:
                    ldir = Path(edir).expanduser()
                    res = _inspect_local_models_dir(
                        ldir,
                        sorted(dir_reqs.get(edir, set())),
                        sorted(dir_deps.get(edir, set())),
                        verify_sha256=verify_sha256,
                    )
                    dirs_map[edir] = {**res, "local_dir": ldir}
                    flat_files.update(res.get("files") or {})
                    flat_deps.update(res.get("deprecated") or {})
                    if edir == nt["models_dir"]:
                        primary_resolved = res["resolved_models_dir"]
                inspected[nid] = {
                    "power_state": "online",
                    "resolved_models_dir": primary_resolved,
                    "dirs": dirs_map,
                    "files": flat_files,
                    "deprecated": flat_deps,
                    "is_local": True,
                    "local_dir": Path(nt["models_dir"]).expanduser(),
                    "ssh_target": "",
                }
            else:
                ssh_t, pstate = _resolve_node_ssh_and_power(nid, route, policy)
                if pstate != "online" or not ssh_t:
                    inspected[nid] = {
                        "power_state": pstate,
                        "resolved_models_dir": nt["models_dir"],
                        "dirs": {},
                        "files": {},
                        "deprecated": {},
                        "is_local": False,
                        "local_dir": None,
                        "ssh_target": "",
                    }
                else:
                    dirs_map = {}
                    flat_files = {}
                    flat_deps = {}
                    primary_resolved = nt["models_dir"]
                    effective_pstate = "online"
                    for edir in all_dirs:
                        res = _inspect_remote_models_dir(
                            ssh_t,
                            edir,
                            sorted(dir_reqs.get(edir, set())),
                            sorted(dir_deps.get(edir, set())),
                            verify_sha256=verify_sha256,
                            offline_state=pstate,
                        )
                        if res.get("power_state") != "online":
                            effective_pstate = str(res.get("power_state") or pstate)
                            break
                        dirs_map[edir] = res
                        flat_files.update(res.get("files") or {})
                        flat_deps.update(res.get("deprecated") or {})
                        if edir == nt["models_dir"]:
                            primary_resolved = str(res.get("resolved_models_dir") or edir)
                    inspected[nid] = {
                        "power_state": effective_pstate,
                        "resolved_models_dir": primary_resolved,
                        "dirs": dirs_map if effective_pstate == "online" else {},
                        "files": flat_files if effective_pstate == "online" else {},
                        "deprecated": flat_deps if effective_pstate == "online" else {},
                        "is_local": False,
                        "local_dir": None,
                        "ssh_target": ssh_t if effective_pstate == "online" else "",
                    }
        return inspected

    probe_ids = sorted(node_targets.keys()) if apply else [
        nid for nid in sorted(node_targets.keys()) if (norm_filter_node is None or nid == norm_filter_node)
    ]
    if norm_filter_node and norm_filter_node not in node_targets:
        raise FleetError(f"node {norm_filter_node} is not listed in models.lock.json target_groups")

    def _file_is_aligned(obs: dict | None, meta: dict) -> tuple[bool, str]:
        if not isinstance(obs, dict) or not obs.get("exists"):
            return False, "missing"
        if meta["bytes"] > 0 and int(obs.get("bytes") or 0) != meta["bytes"]:
            return False, f"bytes_mismatch:{obs.get('bytes')}!={meta['bytes']}"
        if meta["sha256"] and isinstance(obs.get("sha256"), str) and obs["sha256"].lower() != meta["sha256"]:
            return False, "sha256_mismatch"
        return True, "ok"

    inspected = _inspect_all_nodes(probe_ids)
    sync_actions: list[dict] = []
    prune_actions: list[dict] = []

    if apply or prune_deprecated:
        sr = effective_state_root()
        sync_lock = sr / "controller/model_sync.lock"
        eff_nas_str = (
            str(nas_root)
            if nas_root is not None
            else (os.environ.get("OPL_FLEET_NAS_MODELS_DIR", "").strip() or str(lock_doc.get("nas_cache_dir") or "").strip())
        )
        eff_nas = Path(eff_nas_str).expanduser() if eff_nas_str else None

        with runtime.file_lock(sync_lock, timeout=timeout_seconds):
            if apply:
                with tempfile.TemporaryDirectory(prefix="opl-model-sync-") as stage_td:
                    stage_root = Path(stage_td)
                    staged_relay_cache: dict[tuple[str, str], tuple[Path, str]] = {}

                    for nid in sorted(node_targets.keys()):
                        if norm_filter_node and nid != norm_filter_node:
                            continue
                        n_obs = inspected.get(nid) or {}
                        if n_obs.get("power_state") != "online":
                            sync_actions.append({"node_id": nid, "action": "skip_not_online", "power_state": n_obs.get("power_state")})
                            continue

                        seen_targets: set[tuple[str, str]] = set()
                        for mref, eff_dir, meta in per_node_required.get(nid, []):
                            rel = meta["relpath"]
                            if (eff_dir, rel) in seen_targets:
                                continue
                            seen_targets.add((eff_dir, rel))
                            ok_f, _ = _file_is_aligned(_obs_file(n_obs, eff_dir, rel), meta)
                            if ok_f:
                                continue

                            relay_key = (meta["sha256"] or mref, rel)
                            local_source_path: Path | None = None
                            source_kind = ""

                            if eff_nas is not None and (eff_nas / rel).is_file():
                                nas_fp = eff_nas / rel
                                if meta["bytes"] <= 0 or nas_fp.stat().st_size == meta["bytes"]:
                                    local_source_path = nas_fp
                                    source_kind = "nas"

                            if local_source_path is None and relay_key in staged_relay_cache:
                                local_source_path, source_kind = staged_relay_cache[relay_key]

                            if local_source_path is None:
                                peer_candidates = sorted(
                                    inspected.items(),
                                    key=lambda kv: (0 if kv[1].get("is_local") else 1, kv[0]),
                                )
                                for peer_id, p_obs in peer_candidates:
                                    if peer_id == nid or p_obs.get("power_state") != "online":
                                        continue
                                    peer_dir_match: str | None = None
                                    for pmref, pdir, pmeta in per_node_required.get(peer_id, []):
                                        if pmref == mref and pmeta["relpath"] == rel:
                                            if _file_is_aligned(_obs_file(p_obs, pdir, rel), meta)[0]:
                                                peer_dir_match = pdir
                                                break
                                    if peer_dir_match is None:
                                        for pdir in (p_obs.get("dirs") or {}):
                                            if _file_is_aligned(_obs_file(p_obs, pdir, rel), meta)[0]:
                                                peer_dir_match = pdir
                                                break
                                    if peer_dir_match is None:
                                        continue
                                    pdir_info = (p_obs.get("dirs") or {}).get(peer_dir_match) or {}
                                    if p_obs.get("is_local") and pdir_info.get("local_dir") is not None:
                                        local_source_path = pdir_info["local_dir"] / rel
                                        source_kind = f"lan_peer:{peer_id}"
                                        staged_relay_cache[relay_key] = (local_source_path, source_kind)
                                        break
                                    if p_obs.get("ssh_target"):
                                        safe_tag = f"{mref.replace('@', '_')}_{rel.replace('/', '__')}"
                                        relay_file = stage_root / safe_tag
                                        _pull_from_remote_peer_to_local_temp(
                                            p_obs["ssh_target"],
                                            str(pdir_info.get("resolved_models_dir") or peer_dir_match),
                                            rel,
                                            relay_file,
                                            timeout_sec=timeout_seconds,
                                        )
                                        local_source_path = relay_file
                                        source_kind = f"lan_peer:{peer_id}"
                                        staged_relay_cache[relay_key] = (relay_file, source_kind)
                                        break

                            if local_source_path is None and meta.get("upstream_url"):
                                safe_tag = f"upstream_{mref.replace('@', '_')}_{rel.replace('/', '__')}"
                                dl_file = stage_root / safe_tag
                                _download_upstream_to_temp(
                                    str(meta["upstream_url"]),
                                    dl_file,
                                    meta["bytes"],
                                    meta["sha256"],
                                    timeout_sec=timeout_seconds,
                                )
                                local_source_path = dl_file
                                source_kind = "upstream"
                                staged_relay_cache[relay_key] = (dl_file, source_kind)

                            if local_source_path is None:
                                sync_actions.append({
                                    "node_id": nid,
                                    "relpath": rel,
                                    "models_dir": eff_dir,
                                    "model_ref": meta["model_ref"],
                                    "action": "blocked_no_source",
                                    "reason": "no_nas_or_lan_peer_or_upstream_url",
                                })
                                continue

                            if n_obs.get("is_local"):
                                vres = _stage_local_verified(
                                    local_source_path,
                                    Path(eff_dir).expanduser(),
                                    rel,
                                    meta["bytes"],
                                    meta["sha256"],
                                )
                            else:
                                vres = _stage_remote_verified(
                                    local_source_path,
                                    str(n_obs["ssh_target"]),
                                    eff_dir,
                                    rel,
                                    meta["bytes"],
                                    meta["sha256"],
                                    timeout_sec=timeout_seconds,
                                )
                            sync_actions.append({
                                "node_id": nid,
                                "relpath": rel,
                                "models_dir": eff_dir,
                                "model_ref": meta["model_ref"],
                                "action": "synced",
                                "source": source_kind,
                                "bytes": vres["bytes"],
                                "sha256": vres["sha256"],
                            })

                target_reprobe = [nid for nid in sorted(node_targets.keys()) if (norm_filter_node is None or nid == norm_filter_node)]
                inspected.update(_inspect_all_nodes(target_reprobe))

            if prune_deprecated:
                for nid in sorted(node_targets.keys()):
                    if norm_filter_node and nid != norm_filter_node:
                        continue
                    n_obs = inspected.get(nid) or {}
                    if n_obs.get("power_state") != "online":
                        continue
                    for eff_dir, dmeta in per_node_deprecated.get(nid, []):
                        rel = dmeta["relpath"]
                        d_obs = _obs_dep(n_obs, eff_dir, rel) or {}
                        if not d_obs.get("exists"):
                            continue
                        sup_ref = dmeta.get("superseded_by")
                        if sup_ref and not force:
                            sup_reqs = [(sdir, meta) for mref, sdir, meta in per_node_required.get(nid, []) if mref == sup_ref]
                            if sup_reqs and not all(_file_is_aligned(_obs_file(n_obs, sdir, m["relpath"]), m)[0] for sdir, m in sup_reqs):
                                prune_actions.append({
                                    "node_id": nid,
                                    "relpath": rel,
                                    "models_dir": eff_dir,
                                    "action": "skipped_superseding_model_not_aligned",
                                    "superseded_by": sup_ref,
                                })
                                continue
                        freed = _prune_file_on_node(
                            is_local=bool(n_obs.get("is_local")),
                            local_models_dir=Path(eff_dir).expanduser() if n_obs.get("is_local") else None,
                            ssh_target=str(n_obs.get("ssh_target") or ""),
                            remote_models_dir=eff_dir,
                            relpath=rel,
                        )
                        prune_actions.append({
                            "node_id": nid,
                            "relpath": rel,
                            "models_dir": eff_dir,
                            "action": "pruned",
                            "freed_bytes": freed,
                            "superseded_by": sup_ref,
                        })

                target_reprobe = [nid for nid in sorted(node_targets.keys()) if (norm_filter_node is None or nid == norm_filter_node)]
                inspected.update(_inspect_all_nodes(target_reprobe))

    report_node_ids = [
        nid
        for nid in sorted(node_targets.keys())
        if (norm_filter_node is None or nid == norm_filter_node)
        and (not online_only or (inspected.get(nid) or {}).get("power_state") == "online")
    ]
    nodes_report: list[dict] = []
    all_online_aligned = True

    for nid in report_node_ids:
        nt = node_targets[nid]
        policy = reg_nodes.get(nid) if isinstance(reg_nodes.get(nid), dict) else {}
        n_obs = inspected.get(nid) or {}
        pstate = str(n_obs.get("power_state") or "offline")
        missing: list[str] = []
        mismatched: list[dict] = []
        dep_present: list[dict] = []
        node_dirs_used = sorted({edir for _, edir, _ in per_node_required.get(nid, [])} | {nt["models_dir"]})

        if pstate == "online":
            seen_r: set[tuple[str, str]] = set()
            for _mref, eff_dir, meta in per_node_required.get(nid, []):
                rel = meta["relpath"]
                if (eff_dir, rel) in seen_r:
                    continue
                seen_r.add((eff_dir, rel))
                ok_f, reason = _file_is_aligned(_obs_file(n_obs, eff_dir, rel), meta)
                if not ok_f:
                    if reason == "missing":
                        missing.append(rel)
                    else:
                        mismatched.append({"relpath": rel, "models_dir": eff_dir, "reason": reason})
            for eff_dir, dmeta in per_node_deprecated.get(nid, []):
                rel = dmeta["relpath"]
                d_obs = _obs_dep(n_obs, eff_dir, rel) or {}
                if d_obs.get("exists"):
                    dep_present.append({
                        "relpath": rel,
                        "models_dir": eff_dir,
                        "bytes": int(d_obs.get("bytes") or 0),
                        "superseded_by": dmeta.get("superseded_by"),
                        "reason": dmeta.get("reason"),
                    })
            if missing or mismatched:
                align_st = "drifted"
                all_online_aligned = False
            elif dep_present:
                align_st = "prunable_legacy"
            else:
                align_st = "aligned"
        else:
            align_st = pstate

        nodes_report.append({
            "node_id": nid,
            "logical_node_id": str(policy.get("logical_node_id") or (policy.get("compute_workload") or {}).get("autocast_node_id") or nid),
            "display_name": str(policy.get("display_name") or nid),
            "target_groups": nt["groups"],
            "models_dir": str(n_obs.get("resolved_models_dir") or nt["models_dir"]),
            "models_dirs": node_dirs_used,
            "power_state": pstate,
            "alignment_status": align_st,
            "models_aligned": pstate == "online" and not missing and not mismatched,
            "missing_files": missing,
            "mismatched_files": mismatched,
            "deprecated_present": dep_present,
        })

    models_matrix: list[dict] = []
    for mref, mspec in sorted(models_map.items()):
        if target_model and mref != target_model:
            continue
        if not isinstance(mspec, dict):
            continue
        mgroups = [str(g) for g in (mspec.get("target_groups") or [])]
        mdir_by_group = mspec.get("models_dir_by_group") if isinstance(mspec.get("models_dir_by_group"), dict) else None
        mfiles = [f for f in (mspec.get("files") or []) if isinstance(f, dict)]
        node_states: dict[str, dict] = {}
        for nid in report_node_ids:
            nt = node_targets[nid]
            eff_dir = _resolve_node_dir_for_groups(nt, mgroups, mdir_by_group)
            if not eff_dir:
                continue
            n_obs = inspected.get(nid) or {}
            pstate = str(n_obs.get("power_state") or "offline")
            if pstate != "online":
                node_states[nid] = {"status": pstate, "models_dir": eff_dir, "missing_files": [], "mismatched_files": [], "deprecated_files": []}
                continue
            m_miss: list[str] = []
            m_mis: list[str] = []
            for fobj in mfiles:
                rel = _validate_model_relpath(str(fobj.get("relpath") or ""))
                ok_f, rsn = _file_is_aligned(_obs_file(n_obs, eff_dir, rel), model_file_metas[(mref, rel)])
                if not ok_f:
                    if rsn == "missing":
                        m_miss.append(rel)
                    else:
                        m_mis.append(f"{rel}:{rsn}")
            m_deps = [
                dm["relpath"]
                for d_dir, dm in per_node_deprecated.get(nid, [])
                if dm.get("superseded_by") == mref and (_obs_dep(n_obs, d_dir, dm["relpath"]) or {}).get("exists")
            ]
            st = "drifted" if (m_miss or m_mis) else ("prunable_legacy" if m_deps else "aligned")
            node_states[nid] = {
                "status": st,
                "models_dir": eff_dir,
                "missing_files": m_miss,
                "mismatched_files": m_mis,
                "deprecated_files": m_deps,
            }
        models_matrix.append({
            "model_ref": mref,
            "version": str(mspec.get("version") or ""),
            "service_id": str(mspec.get("service_id") or "comfy"),
            "capabilities": caps_by_model.get(mref, []),
            "upstream_repo": mspec.get("upstream_repo"),
            "target_groups": mgroups,
            "models_dir_by_group": mdir_by_group,
            "file_count": len(mfiles),
            "total_bytes": sum(int(f.get("bytes") or 0) for f in mfiles),
            "node_states": node_states,
        })

    return {
        "schema": MODEL_SYNC_SCHEMA,
        "observed_at": utc_now().isoformat(),
        "lock_file": str(lock_path),
        "mode": mode,
        "online_only": bool(online_only),
        "verify_sha256": bool(verify_sha256),
        "all_online_aligned": all_online_aligned,
        "nodes": nodes_report,
        "models": models_matrix,
        "sync_actions": sync_actions,
        "prune_actions": prune_actions,
    }


def _probe_upstream_model_metadata(upstream_repo: str | None, upstream_api_url: str | None, timeout_sec: float = 4.0) -> dict:
    from urllib import error as urlerror, request as urlrequest

    scheme = "ht" + "tps://"
    hf_host = ".".join(("huggingface", "co"))
    url = ""
    source_type = "manual_catalogue"
    if upstream_api_url:
        url = str(upstream_api_url).strip()
        source_type = "custom_api"
    elif upstream_repo and "/" in upstream_repo and ".." not in upstream_repo and not upstream_repo.startswith("/"):
        slug = upstream_repo.strip().strip("/")
        if len(slug.split("/")) == 2:
            url = f"{scheme}{hf_host}/api/models/{slug}"
            source_type = "huggingface_api"

    if not url:
        return {
            "probe_status": "manual_catalogue",
            "source_type": source_type,
            "upstream_revision": None,
            "upstream_last_modified": None,
            "error": None,
        }

    req = urlrequest.Request(
        url,
        headers={
            "Accept": "application/json",
            "User-Agent": "Mozilla/5.0 (compatible; Google-Agent)",
        },
    )
    try:
        with urlrequest.urlopen(req, timeout=max(1.0, float(timeout_sec))) as resp:
            raw = resp.read().decode("utf-8", errors="replace").strip()
            doc = json.loads(raw) if raw else {}
            if not isinstance(doc, dict):
                doc = {}
            rev = doc.get("sha") or doc.get("tag_name") or doc.get("version")
            last_mod = doc.get("lastModified") or doc.get("published_at") or doc.get("updated_at")
            return {
                "probe_status": "probed",
                "source_type": source_type,
                "upstream_revision": str(rev) if rev else None,
                "upstream_last_modified": str(last_mod) if last_mod else None,
                "error": None,
            }
    except (urlerror.URLError, OSError, ValueError) as exc:
        return {
            "probe_status": "unreachable",
            "source_type": source_type,
            "upstream_revision": None,
            "upstream_last_modified": None,
            "error": str(exc)[:200],
        }


def model_check_updates(
    *,
    target_model: str | None = None,
    lock_file: Path | None = None,
    offline: bool = False,
    timeout_sec: float = 4.0,
) -> dict:
    """Read-only weekly upstream AI model update radar (NEVER auto-upgrades or mutates weights/lockfiles)."""
    lock_path, lock_doc = load_models_lock(lock_file)
    caps_by_model = _capabilities_by_model_ref(lock_path.parent)
    models_map = lock_doc.get("models") if isinstance(lock_doc.get("models"), dict) else {}
    if target_model and target_model not in models_map:
        raise FleetError(f"unknown model_ref in models.lock.json: {target_model}")

    entries: list[dict] = []
    updates_found = 0
    for mref, mspec in sorted(models_map.items()):
        if target_model and mref != target_model:
            continue
        if not isinstance(mspec, dict):
            continue
        locked_ver = str(mspec.get("version") or "")
        locked_rev = str(mspec.get("upstream_revision") or "").strip() or None
        up_repo = str(mspec.get("upstream_repo") or "").strip() or None
        up_api = str(mspec.get("upstream_api_url") or "").strip() or None

        if offline:
            probe = {
                "probe_status": "offline_skipped",
                "source_type": "offline",
                "upstream_revision": None,
                "upstream_last_modified": None,
                "error": None,
            }
        else:
            probe = _probe_upstream_model_metadata(up_repo, up_api, timeout_sec=timeout_sec)

        up_rev = probe.get("upstream_revision")
        if locked_rev and up_rev and locked_rev != up_rev:
            update_avail = True
            updates_found += 1
            summary = f"Upstream revision {up_rev[:12]} differs from locked {locked_rev[:12]}; human quality review required before editing models.lock.json."
        elif probe["probe_status"] == "probed" and up_rev:
            update_avail = False
            summary = f"Upstream head revision {up_rev[:12]} observed (last_modified={probe.get('upstream_last_modified') or 'unknown'}); locked version={locked_ver}."
        elif probe["probe_status"] == "manual_catalogue":
            update_avail = False
            summary = f"Manual catalogue model ({up_repo or mref}, locked={locked_ver}); inspect release notes manually before bumping models.lock.json."
        elif probe["probe_status"] == "offline_skipped":
            update_avail = False
            summary = f"Offline mode: locked version={locked_ver} (upstream probe skipped)."
        else:
            update_avail = False
            summary = f"Upstream probe unreachable ({probe.get('error') or 'unknown'}); retaining locked version={locked_ver}."

        entries.append({
            "model_ref": mref,
            "capabilities": caps_by_model.get(mref, []),
            "service_id": str(mspec.get("service_id") or "comfy"),
            "locked_version": locked_ver,
            "locked_revision": locked_rev,
            "upstream_repo": up_repo,
            "probe_status": probe["probe_status"],
            "upstream_revision": up_rev,
            "upstream_last_modified": probe.get("upstream_last_modified"),
            "update_available": update_avail,
            "review_summary": summary,
        })

    return {
        "schema": MODEL_UPDATES_SCHEMA,
        "observed_at": utc_now().isoformat(),
        "lock_file": str(lock_path),
        "read_only": True,
        "auto_upgrade_forbidden": True,
        "updates_available_count": updates_found,
        "models": entries,
    }


