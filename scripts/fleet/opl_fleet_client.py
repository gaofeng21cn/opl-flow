"""Zero-dependency single-file Python SDK for OPL Fleet GPU capability orchestration."""

from __future__ import annotations

import atexit
import datetime as dt
import json
import os
from pathlib import Path
import shutil
import subprocess
import threading
from typing import Any

_DEMAND_CACHE_LOCK = threading.Lock()
_DEMAND_CACHE: dict[str, tuple[int, int, dict[str, Any]]] = {}


class FleetLeaseError(RuntimeError):
    """Raised when `opl-fleet-core` rejects capability acquisition or is unavailable."""

    def __init__(self, message: str, *, error_code: str = "fleet_lease_error", status_code: int = 500, payload: dict[str, Any] | None = None) -> None:
        super().__init__(message)
        self.error_code = error_code
        self.status_code = status_code
        self.payload = payload or {}


def resolve_fleet_core_binary(explicit_bin: str | Path | None = None) -> Path:
    if explicit_bin is not None or os.environ.get("OPL_FLEET_CORE_BIN", "").strip():
        cand = Path(explicit_bin or os.environ["OPL_FLEET_CORE_BIN"].strip()).expanduser()
        if cand.is_file() and os.access(cand, os.X_OK):
            return cand
        raise FleetLeaseError(f"opl-fleet-core not executable at {cand}", error_code="native_binary_missing", status_code=503)
    here = Path(__file__).resolve()
    repo_root = here.parents[2] if len(here.parents) >= 3 else here.parent
    candidates = [
        repo_root / "native/opl-fleet-core/target/release/opl-fleet-core",
        Path.home() / ".local/bin/opl-fleet-core",
        repo_root / "native/opl-fleet-core/target/debug/opl-fleet-core",
    ]
    if which_hit := shutil.which("opl-fleet-core"):
        candidates.append(Path(which_hit))
    for cand in candidates:
        if cand.is_file() and os.access(cand, os.X_OK):
            return cand
    raise FleetLeaseError(
        "opl-fleet-core binary not found; build with `cargo build --release --manifest-path native/opl-fleet-core/Cargo.toml`",
        error_code="native_binary_missing",
        status_code=503,
    )


def _effective_state_root(state_root: str | Path | None = None) -> Path:
    if state_root is not None:
        return Path(state_root).expanduser()
    env_sr = os.environ.get("OPL_FLEET_STATE_ROOT", "").strip()
    return Path(env_sr).expanduser() if env_sr else (Path.home() / ".local/state/opl-flow/fleet")


def _run_core(argv: list[str], *, state_root: str | Path | None = None, core_bin: str | Path | None = None, timeout_sec: float = 30.0) -> tuple[int, dict[str, Any]]:
    binary = resolve_fleet_core_binary(core_bin)
    root_args = ["--state-root", str(Path(state_root).expanduser())] if state_root is not None else []
    cp = subprocess.run([str(binary), *root_args, *argv], text=True, capture_output=True, timeout=timeout_sec, check=False)
    raw = (cp.stdout or "").strip() or (cp.stderr or "").strip()
    try:
        doc = json.loads(raw) if raw else {}
        if isinstance(doc, dict):
            return cp.returncode, doc
    except ValueError:
        pass
    return (cp.returncode or 1), {"ok": False, "error_code": "invalid_core_json", "message": raw or f"exit {cp.returncode}"}


def query_gpu_status(*, fresh: bool = False, node: str | None = None, state_root: str | Path | None = None, core_bin: str | Path | None = None, timeout_sec: float = 10.0) -> dict[str, Any]:
    argv = ["gpu", "status", *(["--node", node] if node else []), *(["--fresh"] if fresh else [])]
    rc, doc = _run_core(argv, state_root=state_root, core_bin=core_bin, timeout_sec=timeout_sec)
    if rc != 0:
        raise FleetLeaseError(str(doc.get("message") or "gpu status failed"), error_code=str(doc.get("error_code") or "gpu_status_failed"), payload=doc)
    return doc


def resolve_gateway_url(explicit_url: str | None = None) -> str:
    raw = str(explicit_url or os.environ.get("OPL_FLEET_GATEWAY_URL") or "").strip().rstrip("/")
    return raw or "http://127.0.0.1:18945"


def route_capability(capability: str, *, require_coretext: bool = False, seed: str = "", gateway_url: str | None = None, timeout_sec: float = 2.0) -> dict[str, Any]:
    """Query the loopback L2 OPL Fleet Inference & Media Gateway (`POST /v1/route`)."""
    import urllib.request

    url = f"{resolve_gateway_url(gateway_url)}/v1/route"
    body = json.dumps({"capability": capability, "require_coretext": bool(require_coretext), "seed": seed}).encode("utf-8")
    req = urllib.request.Request(url, data=body, headers={"Content-Type": "application/json"}, method="POST")
    with urllib.request.urlopen(req, timeout=timeout_sec) as resp:
        return json.loads(resp.read().decode("utf-8"))


def _empty_yield(service_id: str) -> dict[str, Any]:
    return {"service_id": service_id, "yield_requested": False, "yield_mode": None, "target_max_cards": None, "yield_nodes": [], "directive": None}


def check_yield_directive(service_id: str, *, state_root: str | Path | None = None) -> dict[str, Any]:
    """Sub-millisecond stat-cached yield check reading `<state_root>/controller/gpu_demand.json` directly."""
    demand_path = _effective_state_root(state_root) / "controller/gpu_demand.json"
    key = str(demand_path)
    try:
        st = demand_path.stat()
    except OSError:
        return _empty_yield(service_id)
    with _DEMAND_CACHE_LOCK:
        cached = _DEMAND_CACHE.get(key)
        if cached is not None and cached[0] == st.st_mtime_ns and cached[1] == st.st_size:
            doc = cached[2]
        else:
            try:
                parsed = json.loads(demand_path.read_text(encoding="utf-8"))
                doc = parsed if isinstance(parsed, dict) else {}
            except (OSError, ValueError):
                return _empty_yield(service_id)
            _DEMAND_CACHE[key] = (st.st_mtime_ns, st.st_size, doc)
    now = dt.datetime.now(dt.timezone.utc)
    has_active = any(
        isinstance(tk, dict) and tk.get("expires_at") and dt.datetime.fromisoformat(str(tk["expires_at"]).replace("Z", "+00:00")) > now
        for tk in (doc.get("tickets") or [])
        if isinstance(tk, dict) and isinstance(tk.get("expires_at"), str)
    )
    if not has_active:
        return _empty_yield(service_id)
    directives = doc.get("directives") if isinstance(doc.get("directives"), dict) else {}
    svc_dir = directives.get(service_id) if isinstance(directives.get(service_id), dict) else None
    if svc_dir is None:
        return _empty_yield(service_id)
    return {
        "service_id": service_id,
        "yield_requested": bool(svc_dir.get("yield_requested", True)),
        "yield_mode": svc_dir.get("yield_mode"),
        "target_max_cards": svc_dir.get("target_max_cards"),
        "yield_nodes": list(svc_dir.get("yield_nodes") or []),
        "directive": svc_dir,
    }


class FleetCapabilityLease:
    """Context manager for `opl-fleet-core cap acquire` with `--owner-pid`, daemon auto-renew, and `atexit` safety."""

    def __init__(
        self, capability: str, *, node: str = "auto", on_busy: str = "failover", wait_timeout_sec: int = 60,
        priority: int = 800, ttl_seconds: int = 180, owner_task: str | None = None, owner_pid: int | None = None,
        include_on_demand: bool = True, allow_wake: bool = False, force_occupied: bool = False,
        unload_on_exit: bool = False, auto_renew: bool = True, renew_interval_sec: float | None = None,
        state_root: str | Path | None = None, core_bin: str | Path | None = None,
    ) -> None:
        self.capability, self.requested_node, self.on_busy = capability, node, on_busy
        self.wait_timeout_sec, self.priority, self.ttl_seconds = max(1, min(180, int(wait_timeout_sec))), int(priority), max(5, int(ttl_seconds))
        self.owner_task, self.owner_pid = owner_task, (os.getpid() if owner_pid is None else int(owner_pid))
        self.include_on_demand, self.allow_wake, self.force_occupied = bool(include_on_demand), bool(allow_wake), bool(force_occupied)
        self.unload_on_exit, self.auto_renew = bool(unload_on_exit), bool(auto_renew)
        self.renew_interval_sec = float(renew_interval_sec) if renew_interval_sec is not None else max(2.0, min(60.0, self.ttl_seconds * 0.45))
        self.state_root, self.core_bin = state_root, core_bin
        self.raw: dict[str, Any] = {}
        self.endpoint = self.node_id = self.logical_node_id = self.tier = self.service_id = ""
        self.yield_requested = False
        self._lock, self._stop_evt = threading.Lock(), threading.Event()
        self._lease: dict[str, Any] | None = None
        self._released = False
        self._renew_thread: threading.Thread | None = None

    @property
    def lease_id(self) -> str | None:
        with self._lock:
            return str(self._lease["lease_id"]) if self._lease and self._lease.get("lease_id") else None

    def check_yield(self) -> dict[str, Any]:
        info = check_yield_directive(self.service_id or self.capability, state_root=self.state_root)
        if info.get("yield_requested"):
            self.yield_requested = True
        return info

    def acquire(self) -> "FleetCapabilityLease":
        argv = [
            "cap", "acquire", self.capability, "--node", self.requested_node, "--on-busy", self.on_busy,
            "--wait-timeout", str(self.wait_timeout_sec), "--priority", str(self.priority), "--ttl", str(self.ttl_seconds),
            "--owner-pid", str(self.owner_pid), "--include-on-demand" if self.include_on_demand else "--no-include-on-demand",
            *(["--owner-task", self.owner_task] if self.owner_task else []),
            *(["--allow-wake"] if self.allow_wake else []),
            *(["--force-occupied"] if self.force_occupied else []),
        ]
        rc, doc = _run_core(argv, state_root=self.state_root, core_bin=self.core_bin, timeout_sec=max(30.0, float(self.wait_timeout_sec) + 25.0))
        if rc != 0 or not doc.get("ok"):
            raise FleetLeaseError(str(doc.get("message") or f"failed to acquire {self.capability}"), error_code=str(doc.get("error_code") or "acquire_failed"), status_code=int(doc.get("code") or 503), payload=doc)
        self.raw = doc
        self.endpoint, self.node_id = str(doc.get("endpoint") or ""), str(doc.get("node_id") or "")
        self.logical_node_id, self.tier, self.service_id = str(doc.get("logical_node_id") or self.node_id), str(doc.get("tier") or "lan"), str(doc.get("service_id") or "")
        lease_obj = doc.get("lease")
        if isinstance(lease_obj, dict) and lease_obj.get("lease_id"):
            self._lease, self._released = dict(lease_obj), False
            atexit.register(self._atexit_release)
            if self.auto_renew:
                self._stop_evt.clear()
                self._renew_thread = threading.Thread(target=self._renew_loop, name=f"opl-lease-renew-{self.capability}", daemon=True)
                self._renew_thread.start()
        return self

    def _renew_loop(self) -> None:
        while not self._stop_evt.wait(self.renew_interval_sec):
            with self._lock:
                if self._released or not self._lease:
                    return
                cur = dict(self._lease)
            rc, doc = _run_core(
                ["cap", "renew", "--node", self.node_id, "--lease-id", str(cur["lease_id"]), "--generation", str(cur["generation"]), "--nonce", str(cur["nonce"]), "--owner-task", str(cur["owner_task"]), "--ttl-seconds", str(self.ttl_seconds)],
                state_root=self.state_root, core_bin=self.core_bin, timeout_sec=10.0,
            )
            if rc == 0 and isinstance(doc.get("lease"), dict):
                with self._lock:
                    if not self._released:
                        self._lease = dict(doc["lease"])
                if doc.get("yield_requested") or doc.get("this_node_yield_recommended"):
                    self.yield_requested = True
            else:
                return

    def release(self, *, unload_self: bool | None = None) -> dict[str, Any] | None:
        self._stop_evt.set()
        if self._renew_thread is not None and self._renew_thread.is_alive() and threading.current_thread() is not self._renew_thread:
            self._renew_thread.join(timeout=1.5)
        with self._lock:
            if self._released or not self._lease:
                self._released = True
                return None
            cur, self._released, self._lease = dict(self._lease), True, None
        try:
            atexit.unregister(self._atexit_release)
        except Exception:
            pass
        do_unload = self.unload_on_exit if unload_self is None else bool(unload_self)
        argv = ["cap", "release", "--node", self.node_id, "--lease-id", str(cur["lease_id"]), "--generation", str(cur["generation"]), "--nonce", str(cur["nonce"]), "--owner-task", str(cur["owner_task"]), *(["--unload-self"] if do_unload else [])]
        return _run_core(argv, state_root=self.state_root, core_bin=self.core_bin, timeout_sec=15.0)[1]

    def _atexit_release(self) -> None:
        try:
            self.release()
        except Exception:
            pass

    def __enter__(self) -> "FleetCapabilityLease":
        return self.acquire()

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        self.release()
