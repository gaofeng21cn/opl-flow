"""Zero-dependency single-file Python SDK for OPL Fleet v3.1 Gateway & GPU orchestration."""

from __future__ import annotations

import atexit
import datetime as dt
import http.client
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import threading
from typing import Any
import urllib.parse

_DEMAND_CACHE_LOCK = threading.Lock()
_DEMAND_CACHE: dict[str, tuple[int, int, dict[str, Any]]] = {}
_NODE_TOML_GW_RE = re.compile(r'^\s*fleet_gateway_url\s*=\s*["\']([^"\']+)["\']', re.MULTILINE)
_HTTP_POOL_LOCAL = threading.local()
_HTTP_MAX_KEEPALIVE_RETRIES = 1


def _get_http_pool() -> dict[tuple[str, str, int], http.client.HTTPConnection]:
    pool = getattr(_HTTP_POOL_LOCAL, "conns", None)
    if pool is None:
        pool = {}
        _HTTP_POOL_LOCAL.conns = pool
    return pool


def _close_cached_conn(key: tuple[str, str, int]) -> None:
    conn = _get_http_pool().pop(key, None)
    if conn is not None:
        try:
            conn.close()
        except OSError:
            pass


def _http_keepalive_request(
    method: str,
    url: str,
    *,
    body: bytes | None = None,
    headers: dict[str, str] | None = None,
    timeout_sec: float = 5.0,
) -> tuple[int, dict[str, str], bytes]:
    parsed = urllib.parse.urlsplit(url)
    scheme = parsed.scheme.lower()
    if scheme not in {"http", "https"} or not parsed.hostname:
        raise FleetLeaseError(f"unsupported gateway URL: {url}", error_code="invalid_gateway_url", status_code=400)
    host = parsed.hostname
    port = parsed.port or (443 if scheme == "https" else 80)
    target = parsed.path or "/"
    if parsed.query:
        target = f"{target}?{parsed.query}"
    key = (scheme, host, port)
    req_headers = {"Connection": "keep-alive", **(headers or {})}
    timeout = max(0.2, float(timeout_sec))
    pool = _get_http_pool()

    for attempt in range(_HTTP_MAX_KEEPALIVE_RETRIES + 1):
        reused = key in pool
        conn = pool.get(key)
        if conn is None:
            cls = http.client.HTTPSConnection if scheme == "https" else http.client.HTTPConnection
            conn = cls(host, port, timeout=timeout)
            pool[key] = conn
        else:
            conn.timeout = timeout
            if conn.sock is not None:
                try:
                    conn.sock.settimeout(timeout)
                except OSError:
                    _close_cached_conn(key)
                    cls = http.client.HTTPSConnection if scheme == "https" else http.client.HTTPConnection
                    conn = cls(host, port, timeout=timeout)
                    pool[key] = conn
                    reused = False
        try:
            conn.request(method.upper(), target, body=body, headers=req_headers)
            resp = conn.getresponse()
            resp_body = resp.read()
            resp_headers = dict(resp.getheaders())
            conn_hdr = (resp.getheader("Connection") or "").lower()
            if resp.version == 10 and "keep-alive" not in conn_hdr or "close" in conn_hdr:
                _close_cached_conn(key)
            return int(resp.status), resp_headers, resp_body
        except (http.client.HTTPException, BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError, TimeoutError) as exc:
            _close_cached_conn(key)
            if reused and attempt < _HTTP_MAX_KEEPALIVE_RETRIES:
                continue
            raise exc
    raise RuntimeError("unreachable")


class FleetLeaseError(RuntimeError):
    """Raised when OPL Fleet rejects capability acquisition or is unavailable."""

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
    if explicit_url is not None and str(explicit_url).strip():
        return str(explicit_url).strip().rstrip("/")
    if env_url := os.environ.get("OPL_FLEET_GATEWAY_URL", "").strip():
        return env_url.rstrip("/")
    node_toml = Path.home() / ".config/opl/node.toml"
    try:
        if node_toml.is_file():
            if m := _NODE_TOML_GW_RE.search(node_toml.read_text(encoding="utf-8")):
                if m.group(1).strip():
                    return m.group(1).strip().rstrip("/")
    except OSError:
        pass
    return "http://127.0.0.1:18945"


def _gateway_json(method: str, path: str, payload: dict[str, Any] | None = None, *, gateway_url: str | None = None, timeout_sec: float = 5.0) -> tuple[int, dict[str, Any]]:
    url = f"{resolve_gateway_url(gateway_url)}{path}"
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    headers = {"Accept": "application/json", **({"Content-Type": "application/json"} if data is not None else {})}
    try:
        status, _resp_headers, raw_bytes = _http_keepalive_request(method, url, body=data, headers=headers, timeout_sec=timeout_sec)
        raw = raw_bytes.decode("utf-8", errors="replace")
        try:
            doc = json.loads(raw) if raw.strip() else {}
        except ValueError:
            if status >= 400:
                return status, {"ok": False, "error_code": f"http_{status}", "message": raw or f"http {status}"}
            raise
        if isinstance(doc, dict):
            return status, doc
        return status, ({"raw": doc} if status < 400 else {"ok": False, "message": raw})
    except FleetLeaseError:
        raise
    except (http.client.HTTPException, OSError, TimeoutError) as exc:
        raise FleetLeaseError(f"OPL Fleet gateway unreachable at {url}: {exc}", error_code="gateway_unreachable", status_code=503) from exc


def gateway_health(*, gateway_url: str | None = None, timeout_sec: float = 1.0) -> dict[str, Any]:
    st, doc = _gateway_json("GET", "/healthz", None, gateway_url=gateway_url, timeout_sec=timeout_sec)
    if st != 200 or not doc.get("ok"):
        raise FleetLeaseError(str(doc.get("message") or "gateway healthz failed"), error_code=str(doc.get("error_code") or "gateway_unhealthy"), status_code=st, payload=doc)
    return doc


def gateway_status(*, gateway_url: str | None = None, timeout_sec: float = 2.0) -> dict[str, Any]:
    st, doc = _gateway_json("GET", "/v1/status", None, gateway_url=gateway_url, timeout_sec=timeout_sec)
    if st != 200 or not doc.get("ok"):
        raise FleetLeaseError(str(doc.get("message") or "gateway status failed"), error_code=str(doc.get("error_code") or "status_failed"), status_code=st, payload=doc)
    return doc


def route_capability(capability: str, *, node: str = "auto", backend: str | None = None, track: str = "batch", priority: int = 400, require_coretext: bool = False, seed: str = "", gateway_url: str | None = None, timeout_sec: float = 2.0) -> dict[str, Any]:
    """Query the loopback L2 OPL Fleet Inference & Media Gateway (`POST /v1/route`)."""
    body: dict[str, Any] = {"capability": capability, "node": node, "track": track, "priority": int(priority), "require_coretext": bool(require_coretext), "seed": seed}
    if backend is not None:
        body["backend"] = backend
    st, doc = _gateway_json("POST", "/v1/route", body, gateway_url=gateway_url, timeout_sec=timeout_sec)
    if st == 400:
        raise FleetLeaseError(str(doc.get("message") or f"unknown capability: {capability}"), error_code=str(doc.get("error_code") or "unknown_capability"), status_code=400, payload=doc)
    return doc


def batch_route_capabilities(requests: list[dict[str, Any]], *, gateway_url: str | None = None, timeout_sec: float = 2.0) -> dict[str, Any]:
    """Preflight up to 64 capability routes in one zero-probe call (`POST /v1/batch/route`)."""
    st, doc = _gateway_json("POST", "/v1/batch/route", {"requests": list(requests)}, gateway_url=gateway_url, timeout_sec=timeout_sec)
    if st != 200 or not doc.get("ok"):
        raise FleetLeaseError(str(doc.get("message") or "batch route failed"), error_code=str(doc.get("error_code") or "batch_route_failed"), status_code=st, payload=doc)
    return doc


def _admin_headers(admin_token: str | None = None) -> dict[str, str]:
    tok = admin_token if admin_token is not None else ((p := Path.home() / ".config/opl/gateway-admin.token").read_text(encoding="utf-8").strip() if p.is_file() else "")
    return {"Authorization": f"Bearer {tok}"} if tok else {}


def _admin_post_json(path: str, body: dict[str, Any], *, gateway_url: str | None, admin_token: str | None, timeout_sec: float, err_code: str) -> dict[str, Any]:
    url = f"{resolve_gateway_url(gateway_url)}{path}"
    headers = {"Accept": "application/json", "Content-Type": "application/json", **_admin_headers(admin_token)}
    try:
        status, _resp_headers, raw_bytes = _http_keepalive_request("POST", url, body=json.dumps(body).encode("utf-8"), headers=headers, timeout_sec=timeout_sec)
        doc = json.loads(raw_bytes.decode("utf-8", errors="replace") or "{}")
    except (http.client.HTTPException, OSError, TimeoutError) as exc:
        raise FleetLeaseError(f"OPL Fleet gateway unreachable at {url}: {exc}", error_code="gateway_unreachable", status_code=503) from exc
    if status >= 400:
        raise FleetLeaseError(str(doc.get("message") or f"{path} failed"), error_code=str(doc.get("error_code") or err_code), status_code=status, payload=doc)
    return doc


def issue_scoped_token(allowed_capabilities: list[str], owner_run_id: str, *, max_requests: int = 64, ttl_seconds: int = 600, gateway_url: str | None = None, admin_token: str | None = None, timeout_sec: float = 5.0) -> dict[str, Any]:
    return _admin_post_json("/v1/tokens/issue", {"allowed_capabilities": list(allowed_capabilities), "max_requests": int(max_requests), "ttl_seconds": int(ttl_seconds), "owner_run_id": owner_run_id}, gateway_url=gateway_url, admin_token=admin_token, timeout_sec=timeout_sec, err_code="cap_token_issue_failed")


def revoke_scoped_token(*, token_id: str | None = None, token: str | None = None, owner_run_id: str | None = None, gateway_url: str | None = None, admin_token: str | None = None, timeout_sec: float = 5.0) -> dict[str, Any]:
    return _admin_post_json("/v1/tokens/revoke", {k: v for k, v in (("token_id", token_id), ("token", token), ("owner_run_id", owner_run_id)) if v}, gateway_url=gateway_url, admin_token=admin_token, timeout_sec=timeout_sec, err_code="cap_token_revoke_failed")


def acquire_lease(
    capability: str, *, node: str = "auto", on_busy: str = "wait", wait_timeout_sec: int = 45, priority: int = 800,
    ttl_seconds: int = 300, owner_task: str | None = None, owner_pid: int | None = None, model: str | None = None,
    backend: str | None = None, track: str = "batch", cohort: str | None = None, include_on_demand: bool = True,
    allow_wake: bool = False, force_occupied: bool = False, local_port: int | None = None, gateway_url: str | None = None,
) -> dict[str, Any]:
    eff_wait = max(1, min(180, int(wait_timeout_sec)))
    http_timeout = max(60.0 if (capability == "llm.rp_local" or allow_wake) else 25.0, float(eff_wait) + 25.0)
    body: dict[str, Any] = {
        "capability": capability, "node": node, "on_busy": on_busy, "wait_timeout_sec": eff_wait, "priority": int(priority),
        "ttl_seconds": max(5, int(ttl_seconds)), "include_on_demand": bool(include_on_demand), "allow_wake": bool(allow_wake),
        "force_occupied": bool(force_occupied), "track": track,
    }
    for k, v in (("owner_task", owner_task), ("model", model), ("backend", backend), ("cohort", cohort)):
        if v is not None:
            body[k] = v
    if owner_pid is not None:
        body["owner_pid"] = int(owner_pid)
    if local_port is not None:
        body["local_port"] = int(local_port)
    st, doc = _gateway_json("POST", "/v1/leases/acquire", body, gateway_url=gateway_url, timeout_sec=http_timeout)
    if st != 200 or not doc.get("ok"):
        raise FleetLeaseError(str(doc.get("message") or f"failed to acquire {capability}"), error_code=str(doc.get("error_code") or "acquire_failed"), status_code=int(doc.get("code") or st or 503), payload=doc)
    return doc


def heartbeat_lease(node_id: str, lease_id: str, generation: int, nonce: str, owner_task: str, *, ttl_seconds: int = 300, gateway_url: str | None = None, timeout_sec: float = 5.0) -> dict[str, Any]:
    body = {"node_id": node_id, "lease_id": lease_id, "generation": int(generation), "nonce": nonce, "owner_task": owner_task, "ttl_seconds": max(5, int(ttl_seconds))}
    st, doc = _gateway_json("POST", "/v1/leases/heartbeat", body, gateway_url=gateway_url, timeout_sec=timeout_sec)
    if st != 200 or not doc.get("ok"):
        raise FleetLeaseError(str(doc.get("message") or "lease heartbeat failed"), error_code=str(doc.get("error_code") or "heartbeat_failed"), status_code=st, payload=doc)
    return doc


def release_lease(node_id: str, lease_id: str, generation: int, nonce: str, owner_task: str, *, unload_self: bool = False, gateway_url: str | None = None, timeout_sec: float = 10.0) -> dict[str, Any]:
    body = {"node_id": node_id, "lease_id": lease_id, "generation": int(generation), "nonce": nonce, "owner_task": owner_task, "unload_self": bool(unload_self)}
    st, doc = _gateway_json("POST", "/v1/leases/release", body, gateway_url=gateway_url, timeout_sec=timeout_sec)
    if st != 200 or not doc.get("ok"):
        raise FleetLeaseError(str(doc.get("message") or "lease release failed"), error_code=str(doc.get("error_code") or "release_failed"), status_code=st, payload=doc)
    return doc


def cap_proxy_url(capability: str, upstream_path: str = "", *, gateway_url: str | None = None) -> str:
    base = f"{resolve_gateway_url(gateway_url)}/v1/cap/{capability}"
    if not upstream_path:
        return base
    return f"{base}{upstream_path}" if upstream_path.startswith("/") else f"{base}/{upstream_path}"


def cap_request(
    capability: str, method: str, upstream_path: str = "/", *, body: bytes | dict[str, Any] | list[Any] | None = None,
    headers: dict[str, str] | None = None, lease_doc: dict[str, Any] | None = None, cap_token: str | None = None, gateway_url: str | None = None, timeout_sec: float = 180.0,
) -> tuple[int, dict[str, str], bytes]:
    url = cap_proxy_url(capability, upstream_path, gateway_url=gateway_url)
    hdrs: dict[str, str] = dict(headers or {})
    if cap_token:
        hdrs.setdefault("X-Opl-Cap-Token", cap_token)
    if lease_doc is not None:
        l_obj = lease_doc.get("lease") if isinstance(lease_doc.get("lease"), dict) else lease_doc
        lid, nid = str(l_obj.get("lease_id") or ""), str(lease_doc.get("node_id") or l_obj.get("node_id") or "")
        if lid:
            hdrs.setdefault("X-Opl-Lease-Id", lid)
        if nid:
            hdrs.setdefault("X-Opl-Node", nid)
    if isinstance(body, (dict, list)):
        data_bytes: bytes | None = json.dumps(body).encode("utf-8")
        hdrs.setdefault("Content-Type", "application/json")
    else:
        data_bytes = body
    try:
        return _http_keepalive_request(method.upper(), url, body=data_bytes, headers=hdrs, timeout_sec=timeout_sec)
    except FleetLeaseError:
        raise
    except (http.client.HTTPException, OSError, TimeoutError) as exc:
        raise FleetLeaseError(f"gateway proxy request failed: {exc}", error_code="gateway_unreachable", status_code=503) from exc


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
    if not any(isinstance(tk, dict) and isinstance(tk.get("expires_at"), str) and dt.datetime.fromisoformat(str(tk["expires_at"]).replace("Z", "+00:00")) > now for tk in (doc.get("tickets") or [])):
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
    """Context manager for v3.1 `:18945` HTTP gateway leases with isolated local CLI test mode."""

    def __init__(
        self, capability: str, *, node: str = "auto", on_busy: str = "failover", wait_timeout_sec: int = 60,
        priority: int = 800, ttl_seconds: int = 180, owner_task: str | None = None, owner_pid: int | None = None,
        include_on_demand: bool = True, allow_wake: bool = False, force_occupied: bool = False,
        unload_on_exit: bool = False, auto_renew: bool = True, renew_interval_sec: float | None = None,
        model: str | None = None, backend: str | None = None, track: str = "batch", cohort: str | None = None,
        local_port: int | None = None, gateway_url: str | None = None, state_root: str | Path | None = None, core_bin: str | Path | None = None,
    ) -> None:
        self.capability, self.requested_node, self.on_busy = capability, node, on_busy
        self.wait_timeout_sec, self.priority, self.ttl_seconds = max(1, min(180, int(wait_timeout_sec))), int(priority), max(5, int(ttl_seconds))
        self.owner_task, self.owner_pid = owner_task, (os.getpid() if owner_pid is None else int(owner_pid))
        self.include_on_demand, self.allow_wake, self.force_occupied = bool(include_on_demand), bool(allow_wake), bool(force_occupied)
        self.unload_on_exit, self.auto_renew = bool(unload_on_exit), bool(auto_renew)
        self.renew_interval_sec = float(renew_interval_sec) if renew_interval_sec is not None else max(2.0, min(60.0, self.ttl_seconds * 0.45))
        self.model, self.backend, self.track, self.cohort, self.local_port = model, backend, track, cohort, local_port
        self.gateway_url, self.state_root, self.core_bin = gateway_url, state_root, core_bin
        self.raw: dict[str, Any] = {}
        self.endpoint = self.node_id = self.logical_node_id = self.tier = self.service_id = ""
        self.yield_requested = self._via_gateway = False
        self._lock, self._stop_evt = threading.Lock(), threading.Event()
        self._lease: dict[str, Any] | None = None
        self._released = False
        self._renew_thread: threading.Thread | None = None

    @property
    def lease_id(self) -> str | None:
        with self._lock:
            return str(self._lease["lease_id"]) if self._lease and self._lease.get("lease_id") else None

    @property
    def proxy_endpoint(self) -> str:
        return cap_proxy_url(self.capability, gateway_url=self.gateway_url)

    def lease_headers(self) -> dict[str, str]:
        if (lid := self.lease_id) and self.node_id:
            return {"X-Opl-Lease-Id": lid, "X-Opl-Node": self.node_id}
        return {"X-Opl-Node": "local"} if self.tier == "local" else {}

    def check_yield(self) -> dict[str, Any]:
        info = check_yield_directive(self.service_id or self.capability, state_root=self.state_root)
        if info.get("yield_requested"):
            self.yield_requested = True
        return info

    def _acquire_via_cli(self) -> dict[str, Any]:
        argv = [
            "cap", "acquire", self.capability, "--node", self.requested_node, "--on-busy", self.on_busy,
            "--wait-timeout", str(self.wait_timeout_sec), "--priority", str(self.priority), "--ttl", str(self.ttl_seconds),
            "--owner-pid", str(self.owner_pid), "--include-on-demand" if self.include_on_demand else "--no-include-on-demand",
            *(["--owner-task", self.owner_task] if self.owner_task else []),
            *(["--allow-wake"] if self.allow_wake else []), *(["--force-occupied"] if self.force_occupied else []),
        ]
        rc, doc = _run_core(argv, state_root=self.state_root, core_bin=self.core_bin, timeout_sec=max(30.0, float(self.wait_timeout_sec) + 25.0))
        if rc != 0 or not doc.get("ok"):
            raise FleetLeaseError(str(doc.get("message") or f"failed to acquire {self.capability}"), error_code=str(doc.get("error_code") or "acquire_failed"), status_code=int(doc.get("code") or 503), payload=doc)
        return doc

    def acquire(self) -> "FleetCapabilityLease":
        if (self.core_bin is not None) or (self.state_root is not None and self.gateway_url is None):
            doc, self._via_gateway = self._acquire_via_cli(), False
        else:
            strict = os.environ.get("OPL_FLEET_GATEWAY_STRICT", "").strip().lower() in {"1", "true", "yes"}
            try:
                doc = acquire_lease(
                    self.capability, node=self.requested_node, on_busy=self.on_busy, wait_timeout_sec=self.wait_timeout_sec,
                    priority=self.priority, ttl_seconds=self.ttl_seconds, owner_task=self.owner_task, owner_pid=self.owner_pid,
                    model=self.model, backend=self.backend, track=self.track, cohort=self.cohort, include_on_demand=self.include_on_demand,
                    allow_wake=self.allow_wake, force_occupied=self.force_occupied, local_port=self.local_port, gateway_url=self.gateway_url,
                )
                self._via_gateway = True
            except FleetLeaseError as exc:
                if exc.error_code != "gateway_unreachable" or strict:
                    raise
                doc, self._via_gateway = self._acquire_via_cli(), False
        self.raw = doc
        self.endpoint, self.node_id = str(doc.get("endpoint") or ""), str(doc.get("node_id") or "")
        self.logical_node_id, self.tier, self.service_id = str(doc.get("logical_node_id") or self.node_id), str(doc.get("tier") or "lan"), str(doc.get("service_id") or "")
        if isinstance((lease_obj := doc.get("lease")), dict) and lease_obj.get("lease_id"):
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
            if self._via_gateway:
                try:
                    doc, rc = heartbeat_lease(self.node_id, str(cur["lease_id"]), int(cur["generation"]), str(cur["nonce"]), str(cur["owner_task"]), ttl_seconds=self.ttl_seconds, gateway_url=self.gateway_url), 0
                except FleetLeaseError:
                    rc, doc = 1, {}
            else:
                rc, doc = _run_core(["cap", "renew", "--node", self.node_id, "--lease-id", str(cur["lease_id"]), "--generation", str(cur["generation"]), "--nonce", str(cur["nonce"]), "--owner-task", str(cur["owner_task"]), "--ttl-seconds", str(self.ttl_seconds)], state_root=self.state_root, core_bin=self.core_bin, timeout_sec=10.0)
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
        if self._via_gateway:
            try:
                return release_lease(self.node_id, str(cur["lease_id"]), int(cur["generation"]), str(cur["nonce"]), str(cur["owner_task"]), unload_self=do_unload, gateway_url=self.gateway_url)
            except FleetLeaseError as exc:
                return exc.payload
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
