"""Shared runtime primitives for OPL Flow scripts (zero Fleet imports).

Consolidates project venv discovery, UTC timestamp helpers, atomic file I/O,
cross-platform FileLock, plistlib XML rendering, python-frontmatter parsing,
tenacity retry helpers, and Pydantic validation adapters.
"""

from __future__ import annotations

import contextlib
import datetime as dt
import importlib
import importlib.util
import json
import os
import site
import sys
from pathlib import Path
from typing import Any, Callable, Iterator, TypeVar

sys.modules.setdefault("opl_runtime", sys.modules[__name__])
sys.modules.setdefault("scripts.opl_runtime", sys.modules[__name__])

T = TypeVar("T")

_REQUIRED_THIRD_PARTY_MODULES = ("filelock", "frontmatter", "pydantic", "tenacity", "typer")


def _site_packages_dir(venv_root: Path) -> Path | None:
    if not venv_root.is_dir():
        return None
    ver = f"python{sys.version_info.major}.{sys.version_info.minor}"
    for site_dir in (venv_root / "lib" / ver / "site-packages", venv_root / "Lib" / "site-packages"):
        if site_dir.is_dir():
            return site_dir
    return None


def _all_third_party_modules_available() -> bool:
    for module_name in _REQUIRED_THIRD_PARTY_MODULES:
        try:
            if importlib.util.find_spec(module_name) is None:
                return False
        except (ModuleNotFoundError, ImportError, ValueError):
            return False
    return True


def _prepend_site_dir(site_dir: Path) -> None:
    resolved_site_dir = site_dir.resolve()
    before = set(sys.path)
    site.addsitedir(str(resolved_site_dir))
    added = [entry for entry in sys.path if entry not in before]
    if str(resolved_site_dir) not in added:
        added.insert(0, str(resolved_site_dir))
    remaining = [entry for entry in sys.path if entry not in added]
    insert_at = 1 if remaining else 0
    sys.path[:] = [*remaining[:insert_at], *added, *remaining[insert_at:]]


def _find_uv_binary() -> str | None:
    import shutil

    found = shutil.which("uv")
    if found:
        return found
    for candidate in (
        Path(sys.executable).with_name("uv"),
        Path.home() / ".local" / "bin" / "uv",
        Path("/opt/homebrew/bin/uv"),
    ):
        if candidate.is_file() and os.access(candidate, os.X_OK):
            return str(candidate)
    return None


def _ensure_cached_uv_venv(repo_root: Path) -> Path | None:
    import hashlib

    pyproject = repo_root / "pyproject.toml"
    lockfile = repo_root / "uv.lock"
    if not pyproject.is_file() or not lockfile.is_file():
        return None
    lock_hash = hashlib.sha256(lockfile.read_bytes()).hexdigest()[:12]
    cache_env = os.environ.get("OPL_FLOW_VENV_CACHE_DIR", "").strip()
    cache_root = Path(cache_env).expanduser() if cache_env else (Path.home() / ".cache" / "opl-flow" / "venvs")
    target_venv = cache_root / f"py{sys.version_info.major}.{sys.version_info.minor}-{lock_hash}"
    existing_site = _site_packages_dir(target_venv)
    if existing_site is not None:
        return existing_site
    import shutil
    import subprocess
    import tempfile

    uv_bin = _find_uv_binary()
    if not uv_bin:
        return None
    cache_root.mkdir(parents=True, exist_ok=True)
    staging_venv = Path(tempfile.mkdtemp(prefix=f".staging-{lock_hash}-", dir=str(cache_root)))
    try:
        synced = False
        for extra_flags in (["--offline"], []):
            env = {**os.environ, "UV_PROJECT_ENVIRONMENT": str(staging_venv)}
            res = subprocess.run(
                [
                    uv_bin,
                    "sync",
                    "--frozen",
                    "--no-dev",
                    "--no-progress",
                    "--python",
                    sys.executable,
                    *extra_flags,
                ],
                cwd=str(repo_root),
                env=env,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=90,
                check=False,
            )
            if res.returncode == 0 and _site_packages_dir(staging_venv) is not None:
                synced = True
                break
        if synced:
            try:
                staging_venv.rename(target_venv)
            except OSError:
                pass
    except (OSError, subprocess.SubprocessError):
        pass
    finally:
        if staging_venv.exists():
            shutil.rmtree(staging_venv, ignore_errors=True)
    return _site_packages_dir(target_venv)


def _find_cached_venv_fallback(cache_root: Path) -> Path | None:
    if not cache_root.is_dir():
        return None
    prefix = f"py{sys.version_info.major}.{sys.version_info.minor}-"
    candidates: list[tuple[float, Path]] = []
    try:
        for entry in cache_root.iterdir():
            if not entry.name.startswith(prefix) or entry.name.startswith(".") or not entry.is_dir():
                continue
            site_dir = _site_packages_dir(entry)
            if site_dir is not None:
                try:
                    mtime = entry.stat().st_mtime
                except OSError:
                    mtime = 0.0
                candidates.append((mtime, site_dir))
    except OSError:
        return None
    if not candidates:
        return None
    candidates.sort(key=lambda item: item[0], reverse=True)
    return candidates[0][1]


def bootstrap_venv() -> None:
    """Attach a project .venv or uv.lock cached venv site-packages when invoked under bare python3."""
    repo_root = Path(__file__).resolve().parent.parent
    project_site = _site_packages_dir(repo_root / ".venv")
    if project_site is not None and str(project_site) not in sys.path:
        _prepend_site_dir(project_site)
    if _all_third_party_modules_available():
        return
    cached_site = _ensure_cached_uv_venv(repo_root)
    if cached_site is not None:
        if str(cached_site) not in sys.path:
            _prepend_site_dir(cached_site)
        if _all_third_party_modules_available():
            return
    cache_env = os.environ.get("OPL_FLOW_VENV_CACHE_DIR", "").strip()
    cache_root = Path(cache_env).expanduser() if cache_env else (Path.home() / ".cache" / "opl-flow" / "venvs")
    fallback_site = _find_cached_venv_fallback(cache_root)
    if fallback_site is not None and str(fallback_site) not in sys.path:
        _prepend_site_dir(fallback_site)


bootstrap_venv()

_FILELOCK_LOADED = False
_FRONTMATTER_LOADED = False
_TENACITY_LOADED = False
_PYDANTIC_LOADED = False

_HAS_TENACITY = False
_Retrying: Any = None
_retry_if_exception_type: Any = None
_stop_after_attempt: Any = None
_wait_exponential: Any = None
_frontmatter_mod: Any = None
_FileLock_cls: Any = None
_FileLockTimeout_cls: Any = None
_pydantic_ns: dict[str, Any] = {}

_LAZY_PYDANTIC_NAMES = frozenset({
    "BaseModel",
    "ConfigDict",
    "Field",
    "StrictBool",
    "StrictFloat",
    "StrictInt",
    "StrictStr",
    "ValidationError",
    "field_validator",
    "model_validator",
})


def _load_filelock() -> tuple[Any, Any]:
    global _FILELOCK_LOADED, _FileLock_cls, _FileLockTimeout_cls
    if _FILELOCK_LOADED:
        return _FileLock_cls, _FileLockTimeout_cls
    try:
        from filelock import FileLock as _FL, Timeout as _FLT

        _FileLock_cls, _FileLockTimeout_cls = _FL, _FLT
    except (ModuleNotFoundError, ImportError):
        import time as _time

        class FileLockTimeout(TimeoutError):
            """Stdlib fallback timeout when filelock is unavailable."""

        class FileLock:
            """Cross-platform stdlib file lock fallback using fcntl / msvcrt."""

            def __init__(self, lock_file: str | os.PathLike[str], mode: int = 0o600, timeout: float = 30.0) -> None:
                self.lock_file = str(lock_file)
                self._mode = mode
                self.timeout = timeout
                self._fd: int | None = None

            def acquire(self, timeout: float | None = None) -> "FileLock":
                wait_limit = self.timeout if timeout is None else timeout
                deadline = _time.monotonic() + max(0.0, float(wait_limit))
                flags = os.O_CREAT | os.O_RDWR
                while True:
                    fd = os.open(self.lock_file, flags, self._mode)
                    try:
                        if os.name == "nt":
                            import msvcrt  # type: ignore[import-not-found]
                            msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
                        else:
                            _fcntl = importlib.import_module("fcntl")
                            _fcntl.flock(fd, _fcntl.LOCK_EX | _fcntl.LOCK_NB)
                        self._fd = fd
                        return self
                    except OSError as exc:
                        os.close(fd)
                        if _time.monotonic() >= deadline:
                            raise FileLockTimeout(f"Timed out acquiring lock {self.lock_file}") from exc
                        _time.sleep(0.02)

            def release(self) -> None:
                fd = self._fd
                if fd is None:
                    return
                self._fd = None
                try:
                    if os.name == "nt":
                        import msvcrt  # type: ignore[import-not-found]
                        try:
                            os.lseek(fd, 0, os.SEEK_SET)
                            msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)
                        except OSError:
                            pass
                    else:
                        _fcntl = importlib.import_module("fcntl")
                        try:
                            _fcntl.flock(fd, _fcntl.LOCK_UN)
                        except OSError:
                            pass
                finally:
                    try:
                        os.close(fd)
                    except OSError:
                        pass

        _FileLock_cls, _FileLockTimeout_cls = FileLock, FileLockTimeout
    globals()["FileLock"] = _FileLock_cls
    globals()["FileLockTimeout"] = _FileLockTimeout_cls
    _FILELOCK_LOADED = True
    return _FileLock_cls, _FileLockTimeout_cls


def _load_frontmatter() -> Any:
    global _FRONTMATTER_LOADED, _frontmatter_mod
    if _FRONTMATTER_LOADED:
        return _frontmatter_mod
    try:
        import frontmatter as _fm

        _frontmatter_mod = _fm
    except (ModuleNotFoundError, ImportError):
        _frontmatter_mod = None
    globals()["frontmatter"] = _frontmatter_mod
    _FRONTMATTER_LOADED = True
    return _frontmatter_mod


def _load_tenacity() -> bool:
    global _TENACITY_LOADED, _HAS_TENACITY, _Retrying, _retry_if_exception_type, _stop_after_attempt, _wait_exponential
    if _TENACITY_LOADED:
        return _HAS_TENACITY
    try:
        from tenacity import (
            Retrying as _R,
            retry_if_exception_type as _ri,
            stop_after_attempt as _sa,
            wait_exponential as _we,
        )

        _Retrying = _R
        _retry_if_exception_type = _ri
        _stop_after_attempt = _sa
        _wait_exponential = _we
        _HAS_TENACITY = True
    except (ModuleNotFoundError, ImportError):
        _HAS_TENACITY = False
    globals()["_HAS_TENACITY"] = _HAS_TENACITY
    globals()["Retrying"] = _Retrying
    globals()["retry_if_exception_type"] = _retry_if_exception_type
    globals()["stop_after_attempt"] = _stop_after_attempt
    globals()["wait_exponential"] = _wait_exponential
    _TENACITY_LOADED = True
    return _HAS_TENACITY


def _load_pydantic() -> dict[str, Any]:
    global _PYDANTIC_LOADED
    if _PYDANTIC_LOADED:
        return _pydantic_ns
    try:
        from pydantic import (
            BaseModel,
            ConfigDict,
            Field,
            StrictBool,
            StrictFloat,
            StrictInt,
            StrictStr,
            ValidationError,
            field_validator,
            model_validator,
        )
    except (ModuleNotFoundError, ImportError):
        import inspect
        import re as _re
        import types as _types
        from typing import Annotated, Literal, Union, get_args, get_origin, get_type_hints

        _UNSET = object()
        _UNION_ORIGINS = tuple({Union, getattr(_types, "UnionType", Union)})

        class _StrictTypeMeta(type):
            def __or__(cls, other: Any) -> Any:
                return Union[cls, other]  # type: ignore[valid-type]

            def __ror__(cls, other: Any) -> Any:
                return Union[other, cls]  # type: ignore[valid-type]

        class StrictStr(metaclass=_StrictTypeMeta):  # type: ignore[no-redef]
            __opl_strict_kind__ = "str"

        class StrictBool(metaclass=_StrictTypeMeta):  # type: ignore[no-redef]
            __opl_strict_kind__ = "bool"

        class StrictInt(metaclass=_StrictTypeMeta):  # type: ignore[no-redef]
            __opl_strict_kind__ = "int"

        class StrictFloat(metaclass=_StrictTypeMeta):  # type: ignore[no-redef]
            __opl_strict_kind__ = "float"

        def _resolve_model_hints(cls: type[Any]) -> dict[str, Any]:
            if sys.version_info >= (3, 10):
                return get_type_hints(cls, include_extras=True)
            import ast

            class _Pep604Rewriter(ast.NodeTransformer):
                def visit_BinOp(self, node: ast.BinOp) -> ast.AST:
                    self.generic_visit(node)
                    if isinstance(node.op, ast.BitOr):
                        return ast.Subscript(
                            value=ast.Name(id="_OplUnion", ctx=ast.Load()),
                            slice=ast.Tuple(elts=[node.left, node.right], ctx=ast.Load()),
                            ctx=ast.Load(),
                        )
                    return node

            hints: dict[str, Any] = {}
            for base in reversed(cls.__mro__):
                raw_ann = base.__dict__.get("__annotations__", {})
                if not raw_ann:
                    continue
                mod = sys.modules.get(base.__module__)
                ns = {**(mod.__dict__ if mod else {}), **cls.__dict__, "_OplUnion": Union}
                for name, expr in raw_ann.items():
                    if isinstance(expr, str):
                        tree = _Pep604Rewriter().visit(ast.parse(expr, mode="eval"))
                        ast.fix_missing_locations(tree)
                        hints[name] = eval(compile(tree, "<annotation>", "eval"), ns)  # noqa: S307
                    else:
                        hints[name] = expr
            return hints

        class _FieldInfo:
            def __init__(
                self,
                default: Any = _UNSET,
                *,
                default_factory: Callable[[], Any] | None = None,
                alias: str | None = None,
                pattern: str | None = None,
                min_length: int | None = None,
                ge: int | float | None = None,
                le: int | float | None = None,
            ) -> None:
                self.default = default
                self.default_factory = default_factory
                self.alias = alias
                self.pattern = pattern
                self.min_length = min_length
                self.ge = ge
                self.le = le

        def Field(  # type: ignore[misc]
            default: Any = _UNSET,
            *,
            default_factory: Callable[[], Any] | None = None,
            alias: str | None = None,
            pattern: str | None = None,
            min_length: int | None = None,
            ge: int | float | None = None,
            le: int | float | None = None,
            **_kwargs: Any,
        ) -> Any:
            return _FieldInfo(
                default,
                default_factory=default_factory,
                alias=alias,
                pattern=pattern,
                min_length=min_length,
                ge=ge,
                le=le,
            )

        def ConfigDict(**kwargs: Any) -> dict[str, Any]:  # type: ignore[misc]
            return dict(kwargs)

        class ValidationError(ValueError):  # type: ignore[no-redef]
            def __init__(self, message: str) -> None:
                super().__init__(message)
                self._msg = message

            def errors(self) -> list[dict[str, Any]]:
                return [{"msg": self._msg}]

        class _ValidatorContext:
            def __init__(self, field_name: str) -> None:
                self.field_name = field_name

        def field_validator(*fields: str, mode: str = "after", **_kwargs: Any) -> Callable[[Any], Any]:  # type: ignore[misc]
            def _decorator(fn: Any) -> Any:
                raw = fn.__func__ if isinstance(fn, classmethod) else fn
                setattr(raw, "__opl_field_validator__", (fields, mode))
                return classmethod(raw)

            return _decorator

        def model_validator(*, mode: str = "after", **_kwargs: Any) -> Callable[[Any], Any]:  # type: ignore[misc]
            def _decorator(fn: Any) -> Any:
                setattr(fn, "__opl_model_validator__", mode)
                return fn

            return _decorator

        def _coerce_type(value: Any, tp: Any, field_name: str) -> Any:
            if tp is Any:
                return value
            strict_kind = getattr(tp, "__opl_strict_kind__", None)
            if strict_kind is not None:
                if strict_kind == "str":
                    if not isinstance(value, str):
                        raise ValidationError(f"{field_name}: expected strict string")
                    return value
                if strict_kind == "bool":
                    if not isinstance(value, bool):
                        raise ValidationError(f"{field_name}: expected strict bool")
                    return value
                if strict_kind == "int":
                    if not isinstance(value, int) or isinstance(value, bool):
                        raise ValidationError(f"{field_name}: expected strict int")
                    return value
                if strict_kind == "float":
                    if not isinstance(value, (int, float)) or isinstance(value, bool):
                        raise ValidationError(f"{field_name}: expected strict float")
                    return float(value)
            origin = get_origin(tp)
            if origin is Annotated:
                args = get_args(tp)
                base_tp = args[0]
                val = _coerce_type(value, base_tp, field_name)
                for meta in args[1:]:
                    if isinstance(meta, _FieldInfo):
                        if meta.pattern is not None and isinstance(val, str) and not _re.fullmatch(meta.pattern, val):
                            raise ValidationError(f"{field_name}: string does not match pattern")
                        if meta.min_length is not None and hasattr(val, "__len__") and len(val) < meta.min_length:
                            raise ValidationError(f"{field_name}: shorter than min_length")
                        if meta.ge is not None and isinstance(val, (int, float)) and val < meta.ge:
                            raise ValidationError(f"{field_name}: less than minimum")
                        if meta.le is not None and isinstance(val, (int, float)) and val > meta.le:
                            raise ValidationError(f"{field_name}: greater than maximum")
                return val
            if origin in _UNION_ORIGINS:
                union_args = get_args(tp)
                if value is None and type(None) in union_args:
                    return None
                last_err: ValidationError | None = None
                for sub in union_args:
                    if sub is type(None):
                        continue
                    try:
                        return _coerce_type(value, sub, field_name)
                    except ValidationError as err:
                        last_err = err
                raise last_err or ValidationError(f"{field_name}: invalid union value")
            if origin is Literal:
                allowed = get_args(tp)
                if not any(value == opt and type(value) is type(opt) for opt in allowed):
                    raise ValidationError(f"{field_name}: value not in Literal {allowed!r}")
                return value
            if origin is list:
                if not isinstance(value, list):
                    raise ValidationError(f"{field_name}: expected list")
                item_tp = get_args(tp)[0] if get_args(tp) else Any
                return [_coerce_type(item, item_tp, field_name) for item in value]
            if origin is dict:
                if not isinstance(value, dict):
                    raise ValidationError(f"{field_name}: expected dict")
                args = get_args(tp)
                k_tp = args[0] if len(args) > 0 else Any
                v_tp = args[1] if len(args) > 1 else Any
                return {_coerce_type(k, k_tp, field_name): _coerce_type(v, v_tp, field_name) for k, v in value.items()}
            if isinstance(tp, type) and issubclass(tp, BaseModel):
                return tp.model_validate(value)
            if tp is str:
                if not isinstance(value, str):
                    raise ValidationError(f"{field_name}: expected str")
                return value
            if tp is bool:
                if not isinstance(value, bool):
                    raise ValidationError(f"{field_name}: expected bool")
                return value
            if tp is int:
                if not isinstance(value, int) or isinstance(value, bool):
                    raise ValidationError(f"{field_name}: expected int")
                return value
            if tp is float:
                if not isinstance(value, (int, float)) or isinstance(value, bool):
                    raise ValidationError(f"{field_name}: expected float")
                return float(value)
            return value

        class BaseModel:  # type: ignore[no-redef]
            model_config: dict[str, Any] = {}

            def __init__(self, **kwargs: Any) -> None:
                for k, v in kwargs.items():
                    setattr(self, k, v)

            @classmethod
            def model_validate(cls, data: Any) -> "BaseModel":
                if isinstance(data, cls):
                    return data
                if not isinstance(data, dict):
                    raise ValidationError(f"{cls.__name__} expects dict")
                cfg = getattr(cls, "model_config", {}) or {}
                extra_policy = cfg.get("extra", "ignore")
                populate_by_name = bool(cfg.get("populate_by_name", False))
                hints = _resolve_model_hints(cls)
                before_validators: list[tuple[tuple[str, ...], Any]] = []
                after_validators: list[tuple[tuple[str, ...], Any]] = []
                model_after: list[Any] = []
                for attr_name in dir(cls):
                    attr = inspect.getattr_static(cls, attr_name)
                    raw = attr.__func__ if isinstance(attr, classmethod) else attr
                    fv = getattr(raw, "__opl_field_validator__", None)
                    if fv is not None:
                        fields_tuple, mode = fv
                        if mode == "before":
                            before_validators.append((fields_tuple, getattr(cls, attr_name)))
                        else:
                            after_validators.append((fields_tuple, getattr(cls, attr_name)))
                    mv = getattr(raw, "__opl_model_validator__", None)
                    if mv == "after":
                        model_after.append(raw)

                resolved: dict[str, Any] = {}
                consumed_keys: set[str] = set()
                for fname, ftype in hints.items():
                    if fname == "model_config" or fname.startswith("_"):
                        continue
                    default_attr = inspect.getattr_static(cls, fname, _UNSET)
                    finfo = default_attr if isinstance(default_attr, _FieldInfo) else None
                    alias = finfo.alias if finfo else None
                    found_raw = _UNSET
                    if alias and alias in data:
                        found_raw = data[alias]
                        consumed_keys.add(alias)
                    elif (not alias or populate_by_name) and fname in data:
                        found_raw = data[fname]
                        consumed_keys.add(fname)

                    if found_raw is _UNSET:
                        if finfo is not None:
                            if finfo.default_factory is not None:
                                val = finfo.default_factory()
                            elif finfo.default is not _UNSET and finfo.default is not Ellipsis:
                                val = finfo.default
                            else:
                                raise ValidationError(f"Field required: {fname}")
                        elif default_attr is not _UNSET and default_attr is not Ellipsis:
                            val = default_attr
                        else:
                            raise ValidationError(f"Field required: {fname}")
                    else:
                        val = found_raw
                        for target_fields, vfn in before_validators:
                            if fname in target_fields:
                                try:
                                    params = list(inspect.signature(vfn).parameters)
                                    val = vfn(val, _ValidatorContext(fname)) if len(params) >= 2 else vfn(val)
                                except ValidationError:
                                    raise
                                except Exception as exc:
                                    raise ValidationError(f"Value error, {exc}") from exc

                    val = _coerce_type(val, ftype, fname)
                    if finfo is not None and found_raw is not _UNSET:
                        if finfo.pattern is not None and isinstance(val, str) and not _re.fullmatch(meta_pat := finfo.pattern, val):
                            raise ValidationError(f"{fname}: string does not match pattern")
                        if finfo.min_length is not None and hasattr(val, "__len__") and len(val) < finfo.min_length:
                            raise ValidationError(f"{fname}: shorter than min_length")
                        if finfo.ge is not None and isinstance(val, (int, float)) and val < finfo.ge:
                            raise ValidationError(f"{fname}: less than minimum")
                        if finfo.le is not None and isinstance(val, (int, float)) and val > finfo.le:
                            raise ValidationError(f"{fname}: greater than maximum")

                    for target_fields, vfn in after_validators:
                        if fname in target_fields:
                            try:
                                params = list(inspect.signature(vfn).parameters)
                                val = vfn(val, _ValidatorContext(fname)) if len(params) >= 2 else vfn(val)
                            except ValidationError:
                                raise
                            except Exception as exc:
                                raise ValidationError(f"Value error, {exc}") from exc
                    resolved[fname] = val

                if extra_policy == "forbid":
                    extra_keys = set(data) - consumed_keys
                    if extra_keys:
                        raise ValidationError(f"Extra inputs are not permitted: {sorted(extra_keys)}")
                elif extra_policy == "allow":
                    for k, v in data.items():
                        if k not in consumed_keys:
                            resolved[k] = v

                instance = cls(**resolved)
                for mfn in model_after:
                    try:
                        res = mfn(instance)
                        if isinstance(res, cls):
                            instance = res
                    except ValidationError:
                        raise
                    except Exception as exc:
                        raise ValidationError(f"Value error, {exc}") from exc
                return instance

            def model_dump(self) -> dict[str, Any]:
                def _dump(v: Any) -> Any:
                    if isinstance(v, BaseModel):
                        return v.model_dump()
                    if isinstance(v, list):
                        return [_dump(i) for i in v]
                    if isinstance(v, dict):
                        return {k: _dump(val) for k, val in v.items()}
                    return v

                return {k: _dump(v) for k, v in self.__dict__.items() if not k.startswith("_")}

    _pydantic_ns.update({
        "BaseModel": BaseModel,
        "ConfigDict": ConfigDict,
        "Field": Field,
        "StrictBool": StrictBool,
        "StrictFloat": StrictFloat,
        "StrictInt": StrictInt,
        "StrictStr": StrictStr,
        "ValidationError": ValidationError,
        "field_validator": field_validator,
        "model_validator": model_validator,
    })
    globals().update(_pydantic_ns)
    _PYDANTIC_LOADED = True
    return _pydantic_ns


def __getattr__(name: str) -> Any:
    if name in {"FileLock", "FileLockTimeout"}:
        _load_filelock()
        return globals()[name]
    if name == "frontmatter":
        return _load_frontmatter()
    if name == "_HAS_TENACITY" or name in {"Retrying", "retry_if_exception_type", "stop_after_attempt", "wait_exponential"}:
        _load_tenacity()
        return globals()[name]
    if name in _LAZY_PYDANTIC_NAMES:
        return _load_pydantic()[name]
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")


def utc_now() -> dt.datetime:
    return dt.datetime.now(dt.timezone.utc)


def iso_utc(value: dt.datetime, *, drop_microseconds: bool = False) -> str:
    normalized = value.astimezone(dt.timezone.utc)
    if drop_microseconds:
        normalized = normalized.replace(microsecond=0)
    return normalized.isoformat().replace("+00:00", "Z")


def parse_utc(
    value: Any,
    *,
    error_cls: type[Exception] = ValueError,
    require_timezone: bool = False,
    allow_none: bool = False,
    error_message: str | None = None,
) -> dt.datetime | None:
    if not isinstance(value, str) or not value.strip():
        if allow_none:
            return None
        raise error_cls(error_message or "timestamp must be a non-empty ISO-8601 string")
    text = value.strip()
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    try:
        parsed = dt.datetime.fromisoformat(text)
    except ValueError as exc:
        if allow_none:
            return None
        raise error_cls(error_message or f"invalid ISO-8601 timestamp: {value!r}") from exc
    if parsed.tzinfo is None:
        if require_timezone:
            if allow_none:
                return None
            raise error_cls(error_message or "timestamp must include a timezone")
        parsed = parsed.replace(tzinfo=dt.timezone.utc)
    return parsed.astimezone(dt.timezone.utc)


def chmod_best_effort(path: Path, mode: int) -> None:
    try:
        os.chmod(path, mode)
    except OSError:
        pass


def ensure_private_dir(path: Path, *, mode: int = 0o700) -> None:
    path.mkdir(parents=True, exist_ok=True)
    chmod_best_effort(path, mode)


def atomic_write_text(
    path: Path,
    text: str,
    *,
    mode: int | None = 0o600,
    preserve_mode: bool = False,
    fsync: bool = True,
    fsync_dir: bool = False,
    private_dir: bool = False,
) -> None:
    import tempfile

    if private_dir:
        ensure_private_dir(path.parent)
    else:
        path.parent.mkdir(parents=True, exist_ok=True)
    effective_mode = mode
    if preserve_mode:
        effective_mode = path.stat().st_mode if path.exists() and not path.is_symlink() else (mode if mode is not None else 0o644)
    fd, temp_name = tempfile.mkstemp(prefix=f".{path.name}.", dir=str(path.parent))
    temp_path = Path(temp_name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(text)
            if fsync:
                handle.flush()
                os.fsync(handle.fileno())
        if effective_mode is not None:
            os.chmod(temp_path, effective_mode)
        os.replace(temp_path, path)
        if fsync_dir and hasattr(os, "O_RDONLY"):
            try:
                dir_fd = os.open(path.parent, os.O_RDONLY)
                try:
                    os.fsync(dir_fd)
                finally:
                    os.close(dir_fd)
            except OSError:
                pass
    except BaseException:
        temp_path.unlink(missing_ok=True)
        raise


def atomic_write_json(
    path: Path,
    payload: Any,
    *,
    mode: int = 0o600,
    sort_keys: bool = True,
    ensure_ascii: bool = False,
    fsync: bool = True,
    fsync_dir: bool = False,
    private_dir: bool = False,
) -> None:
    rendered = json.dumps(payload, indent=2, sort_keys=sort_keys, ensure_ascii=ensure_ascii) + "\n"
    atomic_write_text(
        path,
        rendered,
        mode=mode,
        fsync=fsync,
        fsync_dir=fsync_dir,
        private_dir=private_dir,
    )


def read_json_object(
    path: Path,
    *,
    error_cls: type[Exception] = ValueError,
    label: str | None = None,
) -> dict[str, Any]:
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise error_cls(f"{label or 'JSON file'} is unreadable: {path}") from exc
    if not isinstance(payload, dict):
        raise error_cls(f"expected JSON object: {path}")
    return payload


def run_with_retry(
    fn: Callable[[], T],
    *,
    attempts: int = 4,
    min_wait: float = 0.02,
    max_wait: float = 0.25,
    retry_on: tuple[type[BaseException], ...] | None = None,
) -> T:
    if retry_on is None:
        import sqlite3

        _, fl_timeout = _load_filelock()
        retry_on = (OSError, sqlite3.OperationalError, fl_timeout)
    max_attempts = max(1, attempts)
    if _load_tenacity():
        retrying = _Retrying(
            stop=_stop_after_attempt(max_attempts),
            wait=_wait_exponential(multiplier=min_wait, min=min_wait, max=max_wait),
            retry=_retry_if_exception_type(retry_on),
            reraise=True,
        )
        return retrying(fn)
    import time as _time

    for attempt in range(max_attempts):
        try:
            return fn()
        except retry_on:
            if attempt + 1 >= max_attempts:
                raise
            delay = min(float(max_wait), float(min_wait) * (2 ** attempt))
            _time.sleep(max(0.0, delay))
    return fn()


@contextlib.contextmanager
def file_lock(
    lock_path: Path,
    *,
    timeout: float = 30.0,
    private_dir: bool = False,
    mode: int = 0o600,
) -> Iterator[None]:
    """Cross-platform exclusive file lock backed by filelock.FileLock + tenacity."""
    fl_cls, fl_timeout = _load_filelock()
    resolved = lock_path.expanduser().resolve()
    if private_dir:
        ensure_private_dir(resolved.parent)
    else:
        resolved.parent.mkdir(parents=True, exist_ok=True)
    lock = fl_cls(str(resolved), mode=mode, timeout=timeout)
    run_with_retry(
        lambda: lock.acquire(timeout=timeout),
        attempts=3,
        min_wait=0.05,
        max_wait=0.3,
        retry_on=(fl_timeout, OSError),
    )
    chmod_best_effort(resolved, mode)
    try:
        yield
    finally:
        lock.release()


def render_plist_xml(payload: dict[str, Any]) -> str:
    """Render an Apple XML property list using stdlib plistlib."""
    import plistlib

    return plistlib.dumps(payload, fmt=plistlib.FMT_XML, sort_keys=True).decode("utf-8")


def split_frontmatter(text: str) -> tuple[str, str]:
    """Split raw YAML frontmatter prefix and body via python-frontmatter or stdlib fallback.

    Preserves exact frontmatter text and body formatting while degrading
    gracefully on missing or unclosed frontmatter blocks.
    """
    fm = _load_frontmatter()
    if fm is not None:
        handler = fm.YAMLHandler()
        if not handler.detect(text):
            return "", text
        try:
            _, content = handler.split(text)
        except ValueError:
            return "", text
        if content.startswith("\r\n"):
            body = content[2:]
        elif content.startswith("\n"):
            body = content[1:]
        else:
            body = content
        prefix_len = len(text) - len(body)
        return text[:prefix_len], body

    import re as _re

    match = _re.match(r"\A---[ \t]*\r?\n.*?\r?\n---[ \t]*(?:\r?\n|\Z)", text, flags=_re.DOTALL)
    if not match:
        return "", text
    prefix = match.group(0)
    return prefix, text[len(prefix) :]


def strip_frontmatter(text: str) -> str:
    """Return Markdown body without its leading YAML frontmatter block."""
    _, body = split_frontmatter(text)
    return body


def validate_model(
    model_cls: type[Any],
    data: Any,
    *,
    error_cls: type[Exception],
    message: str | None = None,
) -> Any:
    """Validate data against a Pydantic v2 model and map errors to domain exceptions."""
    pyd_ns = _load_pydantic()
    validation_error = pyd_ns["ValidationError"]
    try:
        return model_cls.model_validate(data)
    except validation_error as exc:
        if message is not None:
            raise error_cls(message) from exc
        first = exc.errors()[0] if exc.errors() else None
        if first and isinstance(first.get("msg"), str):
            detail = first["msg"].removeprefix("Value error, ")
            raise error_cls(detail) from exc
        raise error_cls(str(exc)) from exc
