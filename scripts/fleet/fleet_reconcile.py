"""Fleet reconciliation: manifests, node registry, pets, git sync, runner installation, receipts, asset catalogs, schedules, and join."""

from __future__ import annotations

from typing import Annotated, Any, Literal
from pathlib import Path
import argparse
import base64
import datetime as dt
import json
import os
import platform
import re
import shlex
import shutil
import socket
import subprocess
import sys
import tempfile
import time
try:
    import tomllib
except ModuleNotFoundError:  # pragma: no cover - Python < 3.11 degrades safely.
    tomllib = None
from fleet_inventory import collect_inventory, validate_inventory
try:
    from pydantic import BaseModel, ConfigDict, Field, StrictStr, field_validator
except (ModuleNotFoundError, ImportError):
    try:
        from ..opl_runtime import BaseModel, ConfigDict, Field, StrictStr, field_validator  # type: ignore[attr-defined]
    except (ImportError, ValueError):
        from opl_runtime import BaseModel, ConfigDict, Field, StrictStr, field_validator  # type: ignore[attr-defined]
from . import fleet_common, fleet_flow_baseline, fleet_sandbox
from .fleet_common import CONFIG_PATH, FLOW_ROOT, FleetError, NODE_ID_PATTERN, PET_FILES, RECEIPT_FIELDS, REPORT_FIELDS, REPOSITORY_FETCH_TIMEOUT_SECONDS, RUNNER_PATH, SKILL_REFERENCE_SCHEMA, STATE_ROOT, _INSTANCE_OWNER, atomic_json, effective_codex_home, node_identity, normalize_node_id, read_json, run, sha256_file, utc_now

CODEX_PLUGIN_LIST_TIMEOUT_SECONDS = 8


from .fleet_control import (
    manifest, managed_repository_owner, node_registry, checkout_commit, update_checkout, update_control, github_repository_from_remote, git_value, fetch_state_file, remote_asset_catalog,
    update_flow, restart_after_flow_update,
)


def pet_manifest(
    spec: dict[str, Any],
    *,
    control_root: Path | None = None,
) -> tuple[Path, list[dict[str, Any]]]:
    root = (control_root or fleet_common.CONTROL_ROOT).resolve()
    assets = spec.get("user_assets")
    relative = assets.get("pets_manifest") if isinstance(assets, dict) else None
    if not isinstance(relative, str) or not relative:
        return root, []
    path = (root / relative).resolve()
    try:
        path.relative_to(root)
    except ValueError as exc:
        raise FleetError("pet manifest escapes the control checkout") from exc
    payload = read_json(path)
    if payload.get("schema") != "codex_fleet_pet_manifest.v1":
        raise FleetError("unsupported pet manifest")
    pets = payload.get("pets")
    if not isinstance(pets, list):
        raise FleetError("pet manifest entries are invalid")
    seen: set[str] = set()
    for entry in pets:
        if not isinstance(entry, dict):
            raise FleetError("pet manifest entry must be an object")
        pet_id = str(entry.get("id", ""))
        if not NODE_ID_PATTERN.fullmatch(pet_id) or pet_id in seen:
            raise FleetError(f"invalid or duplicate pet id: {pet_id!r}")
        seen.add(pet_id)
        files = entry.get("files")
        if not isinstance(files, dict) or set(files) != PET_FILES:
            raise FleetError(f"pet files are incomplete: {pet_id}")
        for name, digest in files.items():
            if not re.fullmatch(r"[0-9a-f]{64}", str(digest)):
                raise FleetError(f"invalid pet digest: {pet_id}/{name}")
        source = path.parent / pet_id
        for name, digest in files.items():
            source_file = source / name
            if not source_file.is_file() or source_file.is_symlink():
                raise FleetError(f"pet source is missing or unsafe: {pet_id}/{name}")
            if sha256_file(source_file) != digest:
                raise FleetError(f"pet source digest changed: {pet_id}/{name}")
        metadata = read_json(source / "pet.json")
        if (
            metadata.get("id") != pet_id
            or metadata.get("spriteVersionNumber") != 2
            or metadata.get("spritesheetPath") != "spritesheet.webp"
        ):
            raise FleetError(f"pet metadata is not Codex v2: {pet_id}")
    return path.parent, pets

def pet_files_match(path: Path, expected: dict[str, str]) -> bool:
    if path.is_symlink() or not path.is_dir():
        return False
    return all(
        (path / name).is_file()
        and not (path / name).is_symlink()
        and sha256_file(path / name) == digest
        for name, digest in expected.items()
    )

def reconcile_pets(
    spec: dict[str, Any],
    *,
    codex_home: Path | None = None,
    control_root: Path | None = None,
    state_root: Path | None = None,
) -> list[str]:
    source_root, pets = pet_manifest(spec, control_root=control_root)
    if not pets:
        return []
    destination_root = (codex_home or effective_codex_home()) / "pets"
    backup_root = (state_root or STATE_ROOT) / "backups/pets"
    destination_root.mkdir(parents=True, exist_ok=True)
    updated: list[str] = []
    for entry in pets:
        pet_id = str(entry["id"])
        expected = {str(key): str(value) for key, value in entry["files"].items()}
        target = destination_root / pet_id
        if pet_files_match(target, expected):
            continue
        if target.is_symlink():
            raise FleetError(f"refusing to replace symlinked pet: {pet_id}")
        stage = Path(tempfile.mkdtemp(prefix=f".{pet_id}.stage-", dir=destination_root))
        previous = destination_root / f".{pet_id}.previous-{os.getpid()}"
        if previous.exists() or previous.is_symlink():
            shutil.rmtree(stage)
            raise FleetError(f"stale pet transaction path exists: {previous}")
        had_target = target.exists()
        try:
            for name in sorted(PET_FILES):
                shutil.copy2(source_root / pet_id / name, stage / name)
            if not pet_files_match(stage, expected):
                raise FleetError(f"staged pet verification failed: {pet_id}")
            if had_target:
                stamp = dt.datetime.now(dt.timezone.utc).strftime("%Y%m%dT%H%M%SZ")
                backup = backup_root / f"{pet_id}-{stamp}"
                backup.parent.mkdir(parents=True, exist_ok=True)
                if backup.exists():
                    raise FleetError(f"pet backup already exists: {backup}")
                shutil.copytree(target, backup, symlinks=True)
                target.replace(previous)
            stage.replace(target)
            if not pet_files_match(target, expected):
                raise FleetError(f"installed pet verification failed: {pet_id}")
            if previous.exists():
                shutil.rmtree(previous)
            updated.append(pet_id)
        except Exception:
            if previous.exists():
                if target.exists():
                    shutil.rmtree(target)
                previous.replace(target)
            elif not had_target and target.exists():
                shutil.rmtree(target)
            raise
        finally:
            if stage.exists():
                shutil.rmtree(stage)
    return updated


def workspace_root() -> Path:
    configured = os.environ.get("OPL_WORKSPACE")
    if configured:
        root = Path(configured).expanduser()
        if not root.is_absolute():
            raise FleetError("OPL_WORKSPACE must be absolute")
        return root
    return Path.home() / "workspace"


def reconcile_repository(
    repository: Path,
    *,
    fetch: bool,
    apply: bool,
    expected_owner: str | None = None,
) -> dict[str, Any] | None:
    branch_result = git_value(
        repository,
        ["symbolic-ref", "--quiet", "--short", "HEAD"],
        check=False,
    )
    branch = branch_result.stdout.strip() if branch_result.returncode == 0 else None
    upstream_result = git_value(
        repository,
        ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"],
        check=False,
    )
    upstream = upstream_result.stdout.strip() if upstream_result.returncode == 0 else ""
    if "/" in upstream:
        remote_name, upstream_branch = upstream.split("/", 1)
    else:
        main_remote = git_value(
            repository,
            ["config", "--get", "branch.main.remote"],
            check=False,
        ).stdout.strip()
        remote_name, upstream_branch = main_remote or "origin", None
    remote_result = git_value(
        repository,
        ["remote", "get-url", remote_name],
        check=False,
    )
    if remote_result.returncode:
        return None
    slug = github_repository_from_remote(
        remote_result.stdout.strip(),
        expected_owner=expected_owner,
    )
    if slug is None:
        return None

    default_ref_result = git_value(
        repository,
        [
            "symbolic-ref",
            "--quiet",
            "--short",
            f"refs/remotes/{remote_name}/HEAD",
        ],
        check=False,
    )
    default_ref = default_ref_result.stdout.strip()
    remote_default_branch = (
        default_ref.removeprefix(f"{remote_name}/")
        if default_ref.startswith(f"{remote_name}/")
        else ""
    )
    default_branch = remote_default_branch or upstream_branch or ""

    base: dict[str, Any] = {
        "repository": slug,
        "remote": remote_name,
        "branch": branch,
        "default_branch": default_branch,
        "dirty": None,
        "ahead": None,
        "behind": None,
        "local_commit": None,
        "remote_commit": None,
    }
    if branch is None:
        return {**base, "state": "DETACHED"}
    if not default_branch:
        return {**base, "state": "UPSTREAM_UNKNOWN"}

    if branch != default_branch:
        return {**base, "state": "TASK_BRANCH"}

    if fetch:
        try:
            fetched = git_value(
                repository,
                ["fetch", "--prune", remote_name],
                check=False,
                timeout=REPOSITORY_FETCH_TIMEOUT_SECONDS,
            )
        except subprocess.TimeoutExpired:
            return {**base, "state": "FETCH_TIMEOUT"}
        if fetched.returncode:
            return {**base, "state": "FETCH_FAILED"}

    dirty = bool(git_value(repository, ["status", "--porcelain"]).stdout.strip())
    local_commit = git_value(repository, ["rev-parse", "HEAD"]).stdout.strip()
    remote_ref = f"refs/remotes/{remote_name}/{default_branch}"
    remote_commit = git_value(repository, ["rev-parse", remote_ref]).stdout.strip()
    counts = git_value(
        repository,
        ["rev-list", "--left-right", "--count", f"HEAD...{remote_ref}"],
    ).stdout.split()
    if len(counts) != 2 or any(not value.isdigit() for value in counts):
        raise FleetError(f"invalid repository divergence readback: {slug}")
    ahead, behind = (int(value) for value in counts)

    if branch != default_branch:
        state = "TASK_BRANCH"
    elif dirty:
        state = "DIRTY"
    elif ahead and behind:
        state = "DIVERGED"
    elif ahead:
        state = "LOCAL_AHEAD"
    elif behind and apply:
        merged = git_value(repository, ["merge", "--ff-only", remote_ref], check=False)
        if merged.returncode:
            state = "UPDATE_FAILED"
        else:
            state = "UPDATED"
            local_commit = git_value(repository, ["rev-parse", "HEAD"]).stdout.strip()
            ahead = 0
            behind = 0
    elif behind:
        state = "BEHIND"
    else:
        state = "CURRENT"

    return {
        "repository": slug,
        "remote": remote_name,
        "branch": branch,
        "default_branch": default_branch,
        "state": state,
        "dirty": dirty,
        "ahead": ahead,
        "behind": behind,
        "local_commit": local_commit,
        "remote_commit": remote_commit,
    }

def reconcile_workspace_repositories(
    *,
    root: Path | None = None,
    fetch: bool,
    apply: bool,
    expected_owner: str | None | object = _INSTANCE_OWNER,
) -> dict[str, Any]:
    if apply and not fetch:
        raise FleetError("repository apply requires a fresh fetch")
    root = root or workspace_root()
    if expected_owner is _INSTANCE_OWNER:
        expected_owner = managed_repository_owner()
    entries: list[dict[str, Any]] = []
    if root.is_dir():
        for candidate in sorted(root.iterdir(), key=lambda path: path.name):
            if (
                candidate.name.startswith(".")
                or candidate.is_symlink()
                or not candidate.is_dir()
                or not (candidate / ".git").exists()
            ):
                continue
            result = reconcile_repository(
                candidate,
                fetch=fetch,
                apply=apply,
                expected_owner=expected_owner,
            )
            if result is not None:
                entries.append(result)
    attention_count = sum(
        entry["state"] not in {"CURRENT", "UPDATED"} for entry in entries
    )
    return {
        "schema": "opl_fleet_repository_readback.v1",
        "observed_at": utc_now().isoformat().replace("+00:00", "Z"),
        "state": "CURRENT" if not attention_count else "ATTENTION",
        "attention_count": attention_count,
        "repositories": entries,
    }

def fleet_repositories(*, sync: bool) -> int:
    report = reconcile_workspace_repositories(fetch=sync, apply=sync)
    atomic_json(STATE_ROOT / "repositories.json", report)
    print(json.dumps(report, indent=2, sort_keys=True))
    return 0 if report["state"] == "CURRENT" else 1


def validated_control_checkout(repository: str, revision: str) -> Path:
    control_root = fleet_common.CONTROL_ROOT.resolve()
    root = Path(
        git_value(control_root, ["rev-parse", "--show-toplevel"]).stdout.strip()
    ).resolve()
    remote = git_value(root, ["remote", "get-url", "origin"]).stdout.strip()
    if github_repository_from_remote(remote) != repository:
        raise FleetError("fleet runner owner does not match the Instance checkout")
    if checkout_commit(root) != revision:
        raise FleetError("Instance checkout revision changed during reconciliation")
    return root

def active_runner_path() -> Path:
    if RUNNER_PATH == fleet_common.DEFAULT_RUNNER_PATH:
        return STATE_ROOT / "runner/scripts/codex_machine_sync.py"
    return RUNNER_PATH


def is_native_runner_mode(spec: dict[str, Any] | None) -> bool:
    if not isinstance(spec, dict) or not spec:
        return True
    if spec.get("mode") == "native":
        return True
    return not spec.get("repository") and not spec.get("source_path")


def install_runner(spec: dict[str, Any] | None, revision: str) -> str:
    if is_native_runner_mode(spec):
        return revision
    assert isinstance(spec, dict)
    repository = str(spec["repository"])
    control_root = validated_control_checkout(repository, revision)
    state_path = STATE_ROOT / "runner.json"
    previous = read_json(state_path) if state_path.is_file() else {}
    runner_path = active_runner_path()
    if not runner_path.is_file() or previous.get("commit") != revision:
        relative_source = Path(str(spec.get("source_path", "skills/codex-machine-sync")))
        if (
            relative_source.is_absolute()
            or ".." in relative_source.parts
            or "\\" in str(relative_source)
        ):
            raise FleetError("fleet runner source path is unsafe")
        source = (control_root / relative_source).resolve()
        try:
            source.relative_to(control_root.resolve())
        except ValueError as exc:
            raise FleetError("fleet runner source escapes the Instance checkout") from exc
        if not source.is_dir() or not (source / "scripts/codex_machine_sync.py").is_file():
            raise FleetError("fleet runner source is incomplete")
        runner_root = runner_path.parent.parent
        if runner_root.is_symlink() or runner_path.is_symlink():
            raise FleetError("fleet runner destination must be a real directory")
        runner_root.parent.mkdir(parents=True, exist_ok=True)
        shutil.copytree(
            source, runner_root, dirs_exist_ok=True,
            ignore=shutil.ignore_patterns(".venv", "__pycache__"),
        )
        help_text = run(runner_command("--help")).stdout
        if "node-status" not in help_text or "node-sync" not in help_text:
            raise FleetError("source runner does not expose pull-node commands")
        atomic_json(state_path, {"repository": repository, "commit": revision})
    return revision

def fetch_skill_reference(spec: dict[str, Any] | None, revision: str) -> dict[str, Any]:
    if not isinstance(spec, dict) or not spec.get("skill_reference"):
        return {"schema": SKILL_REFERENCE_SCHEMA, "discovery_roots": [], "packages": {}}
    relative = str(spec["skill_reference"])
    repository = str(spec["repository"])
    root = validated_control_checkout(repository, revision).resolve()
    path = (root / relative).resolve()
    try:
        path.relative_to(root)
    except ValueError as exc:
        raise FleetError("owner skill reference escapes the Instance checkout") from exc
    payload = read_json(path)
    if not isinstance(payload, dict) or payload.get("schema") != SKILL_REFERENCE_SCHEMA:
        raise FleetError("owner skill reference is invalid")
    return payload

def reconcile_flow_experience_baseline(*, opl_command: str | None = None) -> dict[str, Any]:
    receipt: dict[str, Any] = {
        "surface_kind": "opl_flow_experience_baseline_reconcile.v1",
        "status": "unavailable",
        "repair_attempted": False,
        "failure_ids": [],
        "reason": "opl_command_unavailable",
    }
    resolved_opl_command = opl_command or shutil.which("opl")
    if not resolved_opl_command:
        return receipt
    baseline = fleet_flow_baseline.read_v2_baseline(
        resolved_opl_command, receipt, _plugin_skill_roots_from_payload,
    )
    # Ensure can restore Flow's carrier. The individual baseline tools and
    # skills have their own lifecycle owners.
    if not baseline.get("framework_managed") or baseline["reason"] not in {
        "codex_plugin_missing_or_disabled",
        "carrier_version_mismatch",
    }:
        return baseline
    try:
        repair = run(
            [resolved_opl_command, "pack", "ensure", "opl-flow", "--json"],
            check=False,
            timeout=900,
        )
    except (OSError, subprocess.TimeoutExpired):
        repair = None
    verified = fleet_flow_baseline.read_v2_baseline(
        resolved_opl_command, receipt, _plugin_skill_roots_from_payload,
    )
    if not verified.get("framework_managed") or verified["status"] == "unavailable":
        return {
            **verified,
            "status": "repair_failed",
            "repair_attempted": True,
            "reason": "repair_command_failed" if repair is None or repair.returncode else "repair_readback_not_current",
        }
    return {
        **verified,
        "status": "repaired" if verified["status"] == "current" else verified["status"],
        "repair_attempted": True,
    }

def _plugin_skill_roots_from_payload(payload: object) -> tuple[Path, ...]:
    if not isinstance(payload, dict) or not isinstance(payload.get("installed"), list):
        return ()
    try:
        entries = payload["installed"]
    except KeyError:
        return ()
    roots: set[Path] = set()
    for entry in entries:
        if (
            not isinstance(entry, dict)
            or entry.get("installed") is not True
            or entry.get("enabled") is not True
        ):
            continue
        source = entry.get("source")
        source_path = source.get("path") if isinstance(source, dict) else None
        if not isinstance(source_path, str):
            continue
        plugin_root = Path(source_path).expanduser()
        skill_root = plugin_root / "skills"
        if plugin_root.is_absolute() and skill_root.is_dir():
            roots.add(skill_root)
    return tuple(sorted(roots))

def _real_directory(
    path: Path,
    *,
    owner_root: Path | None = None,
    allow_owner_root: bool = False,
) -> Path | None:
    try:
        if path.is_symlink() or not path.is_dir():
            return None
        resolved = path.resolve(strict=True)
        if owner_root is not None:
            owner = owner_root.resolve(strict=True)
            if (
                (resolved == owner and not allow_owner_root)
                or (resolved != owner and owner not in resolved.parents)
            ):
                return None
        return resolved
    except OSError:
        return None

def _safe_json_record(path: Path, owner_root: Path) -> dict[str, Any] | None:
    try:
        owner = owner_root.resolve(strict=True)
        if path.is_symlink() or not path.is_file():
            return None
        resolved = path.resolve(strict=True)
        if owner not in resolved.parents:
            return None
        payload = json.loads(resolved.read_text(encoding="utf-8"))
        return payload if isinstance(payload, dict) else None
    except (OSError, UnicodeError, json.JSONDecodeError):
        return None

def _safe_local_plugin_root(marketplace_root: Path, relative_source: str) -> Path | None:
    relative = Path(relative_source)
    if relative.is_absolute():
        return None
    plugin_root = _real_directory(
        marketplace_root / relative,
        owner_root=marketplace_root,
        allow_owner_root=True,
    )
    if plugin_root is None:
        return None
    try:
        if any(
            entry.is_symlink() or not (entry.is_dir() or entry.is_file())
            for entry in plugin_root.rglob("*")
        ):
            return None
    except OSError:
        return None
    return plugin_root

def _enabled_local_marketplace_configs() -> dict[str, tuple[Path, dict[str, Any], list[str]]]:
    if tomllib is None:
        return {}
    config_path = effective_codex_home() / "config.toml"
    try:
        if config_path.is_symlink() or not config_path.is_file():
            return {}
        config = tomllib.loads(config_path.read_text(encoding="utf-8"))
    except (OSError, UnicodeError, tomllib.TOMLDecodeError):
        return {}
    marketplaces = config.get("marketplaces")
    plugins = config.get("plugins")
    if not isinstance(marketplaces, dict) or not isinstance(plugins, dict):
        return {}
    grouped: dict[str, tuple[Path, dict[str, Any], list[str]]] = {}
    manifests_by_id: dict[str, tuple[Path, dict[str, Any]] | None] = {}
    for plugin_id, plugin_config in plugins.items():
        if (
            not isinstance(plugin_id, str)
            or "@" not in plugin_id
            or not isinstance(plugin_config, dict)
            or plugin_config.get("enabled") is not True
        ):
            continue
        plugin_name, marketplace_id = plugin_id.rsplit("@", 1)
        if not plugin_name or not marketplace_id:
            continue
        if marketplace_id not in manifests_by_id:
            marketplace = marketplaces.get(marketplace_id)
            if (
                not isinstance(marketplace, dict)
                or marketplace.get("source_type") != "local"
                or not isinstance(marketplace.get("source"), str)
            ):
                manifests_by_id[marketplace_id] = None
            else:
                raw_root = Path(marketplace["source"]).expanduser()
                marketplace_root = _real_directory(raw_root) if raw_root.is_absolute() else None
                manifest = (
                    _safe_json_record(marketplace_root / ".agents/plugins/marketplace.json", marketplace_root)
                    if marketplace_root is not None
                    else None
                )
                manifests_by_id[marketplace_id] = (
                    (marketplace_root, manifest)
                    if marketplace_root is not None
                    and manifest is not None
                    and isinstance(manifest.get("plugins"), list)
                    else None
                )
        resolved = manifests_by_id[marketplace_id]
        if resolved is None:
            continue
        marketplace_root, manifest = resolved
        _, _, names = grouped.setdefault(marketplace_id, (marketplace_root, manifest, []))
        if plugin_name not in names:
            names.append(plugin_name)
    return grouped


def _configured_local_plugin_marketplaces() -> tuple[str, ...]:
    return tuple(sorted(_enabled_local_marketplace_configs()))


def _configured_local_plugin_skill_roots() -> tuple[Path, ...]:
    roots: set[Path] = set()
    for marketplace_root, manifest, plugin_names in _enabled_local_marketplace_configs().values():
        entries = manifest.get("plugins")
        if not isinstance(entries, list):
            continue
        for plugin_name in plugin_names:
            matches = [
                entry for entry in entries
                if isinstance(entry, dict) and entry.get("name") == plugin_name
            ]
            if len(matches) != 1 or not isinstance(matches[0].get("source"), dict):
                continue
            source = matches[0]["source"]
            relative_source = source.get("path")
            if source.get("source") != "local" or not isinstance(relative_source, str):
                continue
            plugin_root = _safe_local_plugin_root(marketplace_root, relative_source)
            if plugin_root is None:
                continue
            plugin_manifest = _safe_json_record(
                plugin_root / ".codex-plugin/plugin.json",
                plugin_root,
            )
            skill_root = _real_directory(plugin_root / "skills", owner_root=plugin_root)
            if plugin_manifest and plugin_manifest.get("name") == plugin_name and skill_root:
                roots.add(skill_root)
    return tuple(sorted(roots))


def codex_plugin_skill_roots() -> tuple[Path, ...]:
    local_roots = _configured_local_plugin_skill_roots()
    if shutil.which("codex"):
        local_marketplaces = _configured_local_plugin_marketplaces()
        if local_marketplaces:
            roots: set[Path] = set(local_roots)
            for marketplace in local_marketplaces:
                try:
                    result = run(
                        ["codex", "plugin", "list", "-m", marketplace, "--json"],
                        check=False,
                        timeout=CODEX_PLUGIN_LIST_TIMEOUT_SECONDS,
                    )
                except (OSError, subprocess.TimeoutExpired):
                    continue
                if result.returncode:
                    continue
                try:
                    roots.update(_plugin_skill_roots_from_payload(json.loads(result.stdout)))
                except json.JSONDecodeError:
                    continue
            return tuple(sorted(roots))
        try:
            result = run(
                ["codex", "plugin", "list", "--json"],
                check=False,
                timeout=CODEX_PLUGIN_LIST_TIMEOUT_SECONDS,
            )
        except (OSError, subprocess.TimeoutExpired):
            return local_roots
        if result.returncode:
            return local_roots
        try:
            return _plugin_skill_roots_from_payload(json.loads(result.stdout))
        except json.JSONDecodeError:
            return local_roots
    return local_roots

def skill_present(
    reference: dict[str, Any],
    skill: str,
    plugin_skill_roots: tuple[Path, ...] = (),
) -> bool:
    discovery_roots = [
        Path.home() / str(relative) for relative in reference["discovery_roots"]
    ]
    return any(
        (root / skill / "SKILL.md").is_file()
        for root in [*discovery_roots, *plugin_skill_roots]
    )

def install_missing_owner_skills(
    reference: dict[str, Any],
) -> list[str]:
    owner_actions: list[str] = []
    for package, entry in reference["packages"].items():
        if not entry.get("required"):
            continue
        command: list[str] = []
        install = entry.get("install", {})
        owner_native_opl = entry["ownership"] != "codex" and install.get("kind") == "opl-package"
        plugin_skill_roots: tuple[Path, ...] = ()
        if owner_native_opl:
            # Resolve the declared Package ID through Framework's official lifecycle.
            if len(package) > 128 or not re.fullmatch(r"[a-z0-9]+(?:-[a-z0-9]+)*", package):
                raise FleetError(f"invalid owner Package ID: {package}")
            command = ["opl", "pack", "ensure", package, "--json"]
            plugin_skill_roots = codex_plugin_skill_roots()
        elif entry["ownership"] != "codex":
            command = shlex.split(str(install["command"]))
        missing = [
            name
            for name in entry["skills"]
            if not skill_present(reference, name, plugin_skill_roots)
        ]
        if not missing:
            continue
        if entry["ownership"] == "codex" or install.get("kind") in {
            "codex-skill-installer",
            "skills-cli",
        }:
            # The Instance lists these routes for the skill owner or operator.
            owner_actions.append(str(package))
            continue
        if command[:3] != ["npx", "skills", "add"] and not owner_native_opl:
            owner_actions.append(str(package))
            continue
        try:
            run(command)
        except FleetError:
            owner_actions.append(str(package))
            continue
        if owner_native_opl:
            plugin_skill_roots = codex_plugin_skill_roots()
        remaining = [
            name
            for name in missing
            if not skill_present(reference, name, plugin_skill_roots)
        ]
        if remaining:
            owner_actions.append(str(package))
    return sorted(set(owner_actions))

def runner_command(*args: str) -> list[str]:
    runner_path = active_runner_path()
    project = runner_path.parent.parent
    if (project / "pyproject.toml").is_file():
        uv = shutil.which("uv")
        if not uv:
            raise FleetError("uv is required to run the installed machine-sync project")
        return [uv, "run", "--project", str(project), "--no-dev", "python", str(runner_path), *args]
    return [sys.executable, str(runner_path), *args]


def runner_call(action: str) -> dict[str, Any]:
    result = run(runner_command(action, "--json"), check=False)
    for line in reversed(result.stdout.splitlines()):
        try:
            payload = json.loads(line)
        except json.JSONDecodeError:
            continue
        if isinstance(payload, dict):
            return payload
    detail = result.stderr.strip()
    raise FleetError(f"runner returned no JSON for {action}" + (f": {detail}" if detail else ""))


def native_baseline_node_payload(baseline_reconcile: dict[str, Any]) -> dict[str, Any]:
    status = str(baseline_reconcile.get("status") or "unavailable")
    if status in {"current", "repaired", "unavailable"}:
        return {"ok": True, "result": {"ok": True, "drift": []}}
    failure_ids = [
        f"flow-baseline.{item}"
        for item in baseline_reconcile.get("failure_ids", [])
        if isinstance(item, str) and item.strip()
    ]
    if not failure_ids:
        reason = str(baseline_reconcile.get("reason") or status).replace("_", "-")
        failure_ids = [f"flow-baseline.{reason}"]
    return {"ok": True, "result": {"ok": False, "drift": failure_ids}}

def build_receipt(
    node_id: str,
    node_payload: dict[str, Any],
    *,
    owner_actions: list[str],
    control_revision: str,
    runner_revision: str,
) -> dict[str, Any]:
    result = node_payload.get("result") if node_payload.get("ok") else {}
    result = result if isinstance(result, dict) else {}
    drift = [
        str(item)
        for item in result.get("drift", [])
        if isinstance(item, str) and len(item) <= 120
    ]
    if not node_payload.get("ok"):
        drift.append("node.command-failed")
    ok = bool(node_payload.get("ok") and result.get("ok") and not owner_actions)
    return {
        "schema": "codex_fleet_receipt.v1",
        "node_id": normalize_node_id(node_id),
        "hostname_s": normalize_node_id(socket.gethostname().split(".")[0]),
        "platform": "wsl" if "microsoft" in platform.release().lower() else platform.system().lower(),
        "architecture": platform.machine().lower(),
        "state": "CURRENT" if ok else "UPDATE_REQUIRED",
        "drift": sorted(set(drift)),
        "owner_actions": sorted(set(owner_actions)),
        "control_commit": control_revision,
        "runner_commit": runner_revision,
        "updated_at": dt.datetime.now(dt.timezone.utc).replace(microsecond=0).isoformat(),
    }

class _ReceiptModel(BaseModel):
    model_config = ConfigDict(extra="ignore", populate_by_name=True)
    schema_version: Literal["codex_fleet_receipt.v1"] = Field(alias="schema")
    node_id: Any
    hostname_s: Any
    platform: Any
    architecture: Any
    state: Literal["CURRENT", "UPDATE_REQUIRED", "EXTERNAL_BLOCKER"]
    drift: list[Annotated[StrictStr, Field(max_length=120)]]
    owner_actions: list[Annotated[StrictStr, Field(max_length=120)]]
    control_commit: Annotated[StrictStr, Field(pattern=r"^[0-9a-f]{40}$")]
    runner_commit: Annotated[StrictStr, Field(pattern=r"^[0-9a-f]{40}$")]
    updated_at: Any

    @field_validator("node_id", "hostname_s")
    @classmethod
    def _normalize_id(cls, value: Any) -> str:
        return normalize_node_id(str(value))

    @field_validator("updated_at")
    @classmethod
    def _valid_timestamp(cls, value: Any) -> Any:
        dt.datetime.fromisoformat(str(value).replace("Z", "+00:00"))
        return value


def validate_receipt(payload: dict[str, Any]) -> dict[str, Any]:
    if not isinstance(payload, dict) or not RECEIPT_FIELDS.issubset(payload):
        raise FleetError("receipt fields are not allowed")
    if payload.get("schema") != "codex_fleet_receipt.v1":
        raise FleetError("unsupported receipt")
    model = fleet_common.runtime.validate_model(
        _ReceiptModel,
        payload,
        error_cls=FleetError,
    )
    payload["node_id"] = model.node_id
    payload["hostname_s"] = model.hostname_s
    return payload

def render_status(state_root: Path) -> str:
    receipts: list[dict[str, Any]] = []
    for path in sorted((state_root / "nodes").glob("*/receipt.json")):
        receipts.append(validate_receipt(read_json(path)))
    lines = [
        "# OPL Fleet Status",
        "",
        "| Node | State | Platform | Last Seen (UTC) | Drift | Control | Runner |",
        "| --- | --- | --- | --- | --- | --- | --- |",
    ]
    for item in sorted(receipts, key=lambda row: row["node_id"]):
        drift = ",".join([*item["drift"], *item["owner_actions"]]) or "-"
        lines.append(
            f"| {item['node_id']} | {item['state']} | {item['platform']}/{item['architecture']} "
            f"| {item['updated_at']} | {drift} | {item['control_commit'][:12]} "
            f"| {item['runner_commit'][:12]} |"
        )
    if not receipts:
        lines.append("| - | NO_NODES | - | - | - | - | - |")
    lines.append("")
    return "\n".join(lines)

def format_bytes(value: Any) -> str:
    if not isinstance(value, int) or value < 0:
        return "-"
    units = ["B", "KiB", "MiB", "GiB", "TiB"]
    amount = float(value)
    unit = units[0]
    for candidate in units:
        unit = candidate
        if amount < 1024 or candidate == units[-1]:
            break
        amount /= 1024
    return f"{amount:.1f} {unit}"

def markdown_text(value: Any) -> str:
    return str(value or "-").replace("|", "\\|").replace("\n", " ")

def build_asset_catalog(
    state_root: Path,
    *,
    registry: dict[str, Any] | None = None,
) -> dict[str, Any]:
    registry = registry or node_registry()
    registered = registry["nodes"]
    discovered = {
        path.parent.name
        for path in (state_root / "nodes").glob("*/receipt.json")
    } | {
        path.parent.name
        for path in (state_root / "nodes").glob("*/inventory.json")
    }
    node_ids = sorted(set(registered) | discovered)
    entries: list[dict[str, Any]] = []
    timestamps: list[str] = []
    for node_id in node_ids:
        receipt_path = state_root / "nodes" / node_id / "receipt.json"
        inventory_path = state_root / "nodes" / node_id / "inventory.json"
        receipt = validate_receipt(read_json(receipt_path)) if receipt_path.is_file() else None
        inventory = (
            validate_inventory(read_json(inventory_path))
            if inventory_path.is_file()
            else None
        )
        if receipt:
            timestamps.append(str(receipt["updated_at"]))
        if inventory:
            timestamps.append(str(inventory["observed_at"]))
        policy = registered.get(
            node_id,
            {
                "approved": False,
                "display_name": node_id,
                "labels": [],
                "notes": [],
            },
        )
        entries.append(
            {
                "node_id": node_id,
                "policy": policy,
                "receipt": receipt,
                "inventory": inventory,
            }
        )
    return {
        "schema": "codex_fleet_assets.v1",
        "generated_at": max(timestamps) if timestamps else None,
        "nodes": entries,
    }

def render_assets(catalog: dict[str, Any]) -> str:
    receipt_states = {
        "CURRENT": "当前",
        "UPDATE_REQUIRED": "需要更新",
        "NO_RECEIPT": "尚无回报",
    }
    note_categories = {
        "cooling": "散热",
        "codex": "Codex",
        "os-lifecycle": "系统生命周期",
        "ssh": "SSH",
        "storage": "存储",
        "virtualization": "虚拟化",
    }
    lines = [
        "# OPL Fleet 资产清单",
        "",
        f"根据脱敏节点报告生成：`{catalog.get('generated_at') or '尚无报告'}`。",
        "",
        "## 设备总览",
        "",
        "| 节点 | 已批准 | 状态 | 设备 | CPU | 内存 | GPU | 可用磁盘 | Codex | SSH | Tailscale | 资产采集时间 |",
        "| --- | --- | --- | --- | --- | ---: | --- | ---: | --- | --- | --- | --- |",
    ]
    for entry in catalog["nodes"]:
        policy = entry["policy"]
        receipt = entry["receipt"] or {}
        inventory = entry["inventory"] or {}
        host = inventory.get("host") or {}
        hardware = inventory.get("hardware") or {}
        storage = inventory.get("storage") or {}
        baseline = inventory.get("baseline") or {}
        codex = baseline.get("codex") or {}
        ssh = baseline.get("ssh") or {}
        tailscale = baseline.get("tailscale") or {}
        gpu_names = ", ".join(
            str(item.get("name"))
            for item in hardware.get("gpus", [])
            if item.get("name")
        ) or "-"
        ssh_state = "待采集"
        codex_state = "待采集"
        tailscale_state = "待采集"
        if inventory:
            ssh_state = (
                "监听中"
                if ssh.get("listening") is True
                else "已安装"
                if ssh.get("installed")
                else "缺失"
            )
            codex_state = "就绪" if codex.get("ready") else "缺失"
            tailscale_state = "在线" if tailscale.get("online") else "离线或缺失"
        receipt_state = receipt.get("state", "NO_RECEIPT")
        scheduling = inventory.get("scheduling") or {}
        dispatch_state = (
            "可调度"
            if scheduling.get("eligible")
            else "暂不可调度"
            if inventory
            else "待采集"
        )
        lines.append(
            f"| `{entry['node_id']}` | {'是' if policy['approved'] else '否'} "
            f"| {receipt_states.get(receipt_state, receipt_state)} "
            f"| {markdown_text(host.get('model') or host.get('os_name'))} "
            f"| {markdown_text(hardware.get('cpu_model'))} "
            f"| {format_bytes(hardware.get('memory_bytes'))} "
            f"| {markdown_text(gpu_names)} "
            f"| {format_bytes(storage.get('free_bytes'))} "
            f"| {codex_state} "
            f"| {ssh_state} "
            f"| {tailscale_state} "
            f"| {inventory.get('observed_at', '待采集')} |"
        )
    lines.extend(["", "## 节点详情", ""])
    for entry in catalog["nodes"]:
        node_id = entry["node_id"]
        policy = entry["policy"]
        receipt = entry["receipt"] or {}
        inventory = entry["inventory"]
        receipt_state = receipt.get("state", "NO_RECEIPT")
        lines.extend(
            [
                f"### {markdown_text(policy['display_name'])} (`{node_id}`)",
                "",
                f"- 批准状态：`{'已批准' if policy['approved'] else '未批准'}`",
                f"- 标签：{', '.join(f'`{item}`' for item in policy['labels']) or '-'}",
                f"- Fleet 状态：`{receipt_states.get(receipt_state, receipt_state)}`",
                f"- 最近回报：`{receipt.get('updated_at', '-')}`",
                f"- 调度快照：`{dispatch_state}`",
            ]
        )
        if not inventory:
            lines.extend(["- 资产采集：`待处理`", ""])
        else:
            host = inventory["host"]
            execution = inventory["execution"]
            hardware = inventory["hardware"]
            storage = inventory["storage"]
            baseline = inventory["baseline"]
            capabilities = inventory.get("capabilities") or {}
            power = capabilities.get("power") or {}
            virtualization = capabilities.get("virtualization") or {}
            gui = capabilities.get("gui") or {}
            workload = capabilities.get("workload") or {}
            rollback = capabilities.get("rollback") or {}
            scheduling = inventory.get("scheduling") or {}
            ssh_listening = baseline["ssh"].get("listening")
            ssh_listening_text = (
                "是"
                if ssh_listening is True
                else "否"
                if ssh_listening is False
                else "未采集"
            )
            lines.extend(
                [
                    f"- 主机：{markdown_text(host.get('manufacturer'))} "
                    f"{markdown_text(host.get('model'))}；"
                    f"{markdown_text(host.get('os_name'))} "
                    f"{markdown_text(host.get('os_version'))} "
                    f"（构建 {markdown_text(host.get('build'))}）",
                    f"- 执行环境：`{markdown_text(execution.get('kind'))}`；"
                    f"{markdown_text(execution.get('os_name'))} "
                    f"{markdown_text(execution.get('os_version'))}；"
                    f"`{markdown_text(execution.get('architecture'))}`；"
                    f"内核 `{markdown_text(execution.get('kernel'))}`",
                    f"- CPU：{markdown_text(hardware.get('cpu_model'))}；"
                    f"{hardware.get('logical_cores') or '-'} 个逻辑核心",
                    f"- 内存：{format_bytes(hardware.get('memory_bytes'))}",
                    f"- 执行环境存储：可用 {format_bytes(storage.get('free_bytes'))}，"
                    f"总计 {format_bytes(storage.get('total_bytes'))}",
                    f"- Codex：`{markdown_text(baseline['codex'].get('kind'))}` "
                    f"`{markdown_text(baseline['codex'].get('version'))}`；"
                    f"{'就绪' if baseline['codex'].get('ready') else '缺失'}",
                    f"- SSH：{'已安装' if baseline['ssh'].get('installed') else '未安装'}；"
                    f"监听状态：{ssh_listening_text}",
                    f"- Tailscale：{'已安装' if baseline['tailscale'].get('installed') else '未安装'}；"
                    f"{'在线' if baseline['tailscale'].get('online') else '离线'}；"
                    f"版本：{markdown_text(baseline['tailscale'].get('version'))}",
                    f"- 电源：`{markdown_text(power.get('source'))}`；"
                    f"电池：{'有' if power.get('battery_present') else '无'}；"
                    f"电量：{markdown_text(power.get('percent'))}",
                    f"- 虚拟化：Hypervisor {'就绪' if virtualization.get('hypervisor_ready') else '未就绪'}；"
                    f"Tart {'已安装' if (virtualization.get('tart') or {}).get('present') else '未安装'}；"
                    f"VMware {'已安装' if (virtualization.get('vmware') or {}).get('present') else '未安装'}",
                    f"- GUI/签名：GUI {'可用' if gui.get('available') else '不可用'}；"
                    f"交互会话 {'存在' if gui.get('interactive_session') else '无'}；"
                    f"签名身份 {markdown_text(gui.get('code_signing_identities'))}",
                    f"- 当前负载：每核心 `{markdown_text(workload.get('load_1_per_core'))}`；"
                    f"{'繁忙' if workload.get('busy') else '空闲'}；"
                    f"热状态 `{markdown_text(workload.get('thermal_state'))}`",
                    f"- 回滚：`{markdown_text(rollback.get('kind'))}`；"
                    f"{'已验证可用' if rollback.get('available') is True else '未验证' if rollback.get('available') is None else '不可用'}",
                    f"- 调度：AC 门禁 {'启用' if scheduling.get('requires_ac') else '不适用'}；"
                    f"电源 {'通过' if scheduling.get('power_ok') else '不通过'}；"
                    f"磁盘 {'通过' if scheduling.get('storage_ok') else '不通过'}；"
                    f"温度 {'通过' if scheduling.get('thermal_ok') else '不通过'}；"
                    f"交互占用 "
                    f"{'是' if scheduling.get('interactive_busy') is True else '否' if scheduling.get('interactive_busy') is False else '未知'}；"
                    f"{'繁忙' if scheduling.get('busy') else '空闲'}",
                    "- 租约：由主控实时管理，不写入资产快照；"
                    "使用 `opl-fleet lease show` 回读。",
                    f"- 优先角色：{', '.join(f'`{item}`' for item in scheduling.get('preferred_for', [])) or '-'}",
                    f"- 资产采集时间：`{inventory['observed_at']}`",
                    "",
                    "#### GPU",
                    "",
                ]
            )
            if hardware["gpus"]:
                for gpu in hardware["gpus"]:
                    detail = []
                    if gpu.get("memory_bytes"):
                        detail.append(format_bytes(gpu["memory_bytes"]))
                    if gpu.get("memory"):
                        detail.append(str(gpu["memory"]))
                    if gpu.get("driver_version"):
                        detail.append(f"驱动 {gpu['driver_version']}")
                    lines.append(
                        f"- {markdown_text(gpu.get('name'))}"
                        f"{'：' + '，'.join(detail) if detail else ''}"
                    )
            else:
                lines.append("- 未报告")
            lines.extend(["", "#### 开发软件", "", "| 工具 | 已安装 | 版本 |", "| --- | --- | --- |"])
            for tool, detail in sorted(inventory["software"].items()):
                lines.append(
                    f"| `{tool}` | {'是' if detail.get('present') else '否'} "
                    f"| {markdown_text(detail.get('version'))} |"
                )
            lines.extend(["", "#### 专用软件", ""])
            if inventory["specialized_software"]:
                for item in inventory["specialized_software"]:
                    lines.append(
                        f"- **{markdown_text(item.get('name'))}** "
                        f"`{markdown_text(item.get('version'))}`："
                        f"{markdown_text(item.get('purpose'))}"
                    )
            else:
                lines.append("- 经批准的探测未发现专用软件")
            lines.append("")
        lines.extend(["#### 运维注意事项", ""])
        if policy["notes"]:
            for note in policy["notes"]:
                category = note_categories.get(note["category"], note["category"])
                lines.append(
                    f"- **{markdown_text(category)}：**"
                    f"{markdown_text(note['summary'])}"
                )
        else:
            lines.append("- 无")
        lines.append("")
    lines.extend(
        [
            "## 调度边界",
            "",
            "本文档是持久化的脱敏资产清单，不代表节点当前一定可用。"
            "分配任务前必须运行 `opl-fleet doctor <node-id>` 做实时检查。",
            "",
        ]
    )
    return "\n".join(lines)

def write_asset_catalog(
    state_root: Path,
    *,
    registry: dict[str, Any] | None = None,
) -> None:
    catalog = build_asset_catalog(state_root, registry=registry)
    atomic_json(state_root / "ASSETS.json", catalog, mode=0o644)
    (state_root / "ASSETS.md").write_text(render_assets(catalog), encoding="utf-8")

def record_receipt(state_root: Path, encoded: str) -> Path:
    try:
        raw = base64.urlsafe_b64decode(encoded.encode("ascii"))
        payload = json.loads(raw)
    except Exception as exc:
        raise FleetError("receipt payload is not valid base64 JSON") from exc
    if not isinstance(payload, dict):
        raise FleetError("receipt payload must be an object")
    inventory = None
    if payload.get("schema") == "codex_fleet_report.v1":
        if not REPORT_FIELDS.issubset(payload):
            raise FleetError("node report fields are not allowed")
        receipt = validate_receipt(payload["receipt"])
        inventory = validate_inventory(payload["inventory"])
        if inventory["node_id"] != receipt["node_id"]:
            raise FleetError("node report identities do not match")
    else:
        receipt = validate_receipt(payload)
    destination = state_root / "nodes" / receipt["node_id"] / "receipt.json"
    atomic_json(destination, receipt, mode=0o644)
    if inventory:
        atomic_json(destination.with_name("inventory.json"), inventory, mode=0o644)
    status_path = state_root / "STATUS.md"
    status_path.write_text(render_status(state_root), encoding="utf-8")
    write_asset_catalog(state_root)
    return destination

def report_receipt(
    repo: str,
    workflow: str,
    receipt: dict[str, Any],
    inventory: dict[str, Any],
) -> None:
    report = {
        "schema": "codex_fleet_report.v1",
        "receipt": receipt,
        "inventory": inventory,
    }
    encoded = base64.urlsafe_b64encode(
        json.dumps(report, separators=(",", ":"), sort_keys=True).encode("utf-8")
    ).decode("ascii")
    run(
        [
            "gh",
            "workflow",
            "run",
            workflow,
            "--repo",
            repo,
            "--ref",
            "main",
            "-f",
            f"payload={encoded}",
        ]
    )

def install_macos_schedule(
    hour: int,
    minute: int,
    service_id: str = "dev.one-person-lab.opl-fleet",
) -> None:
    if not re.fullmatch(r"[A-Za-z0-9.-]{1,120}", service_id):
        raise FleetError("invalid Fleet service id")
    label = service_id
    path = Path.home() / f"Library/LaunchAgents/{label}.plist"
    log_root = STATE_ROOT / "logs"
    log_root.mkdir(parents=True, exist_ok=True)
    command = Path.home() / ".local/bin/opl-fleet"
    launchd_path = ":".join(
        [
            str(Path.home() / ".local/bin"),
            "/opt/homebrew/bin",
            "/usr/local/bin",
            "/usr/bin",
            "/bin",
            "/usr/sbin",
            "/sbin",
        ]
    )
    content = fleet_common.runtime.render_plist_xml(
        {
            "Label": label,
            "EnvironmentVariables": {
                "HOME": str(Path.home()),
                "PATH": launchd_path,
            },
            "ProgramArguments": [
                str(command),
                "reconcile",
                "--report",
                "--install-required",
            ],
            "StartCalendarInterval": {
                "Hour": hour,
                "Minute": minute,
            },
            "StandardOutPath": str(log_root / "stdout.log"),
            "StandardErrorPath": str(log_root / "stderr.log"),
        }
    )
    fleet_common.runtime.atomic_write_text(path, content, mode=0o600)
    domain = f"gui/{os.getuid()}"
    run(["launchctl", "bootout", domain, str(path)], check=False)
    run(["launchctl", "bootstrap", domain, str(path)])

def install_wsl_schedule(hour: int, minute: int) -> None:
    distro = os.environ.get("WSL_DISTRO_NAME")
    if not distro:
        raise FleetError("WSL_DISTRO_NAME is missing")
    if not re.fullmatch(r"[A-Za-z0-9._-]+", distro):
        raise FleetError("WSL_DISTRO_NAME is not task-safe")
    scheduler = Path("/mnt/c/Windows/System32/schtasks.exe")
    if not scheduler.is_file():
        raise FleetError("Windows Task Scheduler is unavailable")
    windows_cmd = run(
        ["wslpath", "-w", str(scheduler.with_name("cmd.exe"))]
    ).stdout.strip()
    windows_wsl = run(
        ["wslpath", "-w", str(scheduler.with_name("wsl.exe"))]
    ).stdout.strip()
    if not windows_cmd or not windows_wsl:
        raise FleetError("Windows scheduler launcher paths are unavailable")
    command = (
        f"{windows_cmd} /d /c {windows_wsl} -d {distro} -- "
        f'{Path.home() / ".local/bin/opl-fleet"} '
        "reconcile --report --install-required "
        "1>>%TEMP%\\opl-fleet-reconcile.stdout.log "
        "2>>%TEMP%\\opl-fleet-reconcile.stderr.log"
    )
    if len(command) > 261:
        raise FleetError("Windows Task Scheduler command exceeds 261 characters")
    run(
        [
            str(scheduler),
            "/Create",
            "/F",
            "/SC",
            "DAILY",
            "/ST",
            f"{hour:02d}:{minute:02d}",
            "/TN",
            "OPLFleet-Reconcile",
            "/TR",
            command,
        ]
    )

def install_linux_schedule(hour: int, minute: int) -> None:
    unit_root = Path.home() / ".config/systemd/user"
    unit_root.mkdir(parents=True, exist_ok=True)
    command = Path.home() / ".local/bin/opl-fleet"
    (unit_root / "opl-fleet.service").write_text(
        "[Unit]\nDescription=Reconcile OPL Fleet node\n"
        "[Service]\nType=oneshot\n"
        f"ExecStart={command} reconcile --report --install-required\n",
        encoding="utf-8",
    )
    (unit_root / "opl-fleet.timer").write_text(
        "[Unit]\nDescription=Daily OPL Fleet reconciliation\n"
        "[Timer]\n"
        f"OnCalendar=*-*-* {hour:02d}:{minute:02d}:00\n"
        "Persistent=true\nRandomizedDelaySec=900\n"
        "[Install]\nWantedBy=timers.target\n",
        encoding="utf-8",
    )
    run(["systemctl", "--user", "daemon-reload"])
    run(["systemctl", "--user", "enable", "--now", "opl-fleet.timer"])

def install_schedule(spec: dict[str, Any]) -> None:
    hour = int(spec["hour"])
    minute = int(spec["minute"])
    service_id = str(spec["service_id"])
    if not 0 <= hour <= 23 or not 0 <= minute <= 59:
        raise FleetError("invalid fleet schedule")
    if "microsoft" in platform.release().lower():
        install_wsl_schedule(hour, minute)
    elif platform.system() == "Darwin":
        install_macos_schedule(hour, minute, service_id)
    else:
        install_linux_schedule(hour, minute)

def _parse_rfc3339_utc(raw: str) -> dt.datetime | None:
    text = str(raw or "").strip()
    if not text:
        return None
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    try:
        parsed = dt.datetime.fromisoformat(text)
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=dt.timezone.utc)
    return parsed.astimezone(dt.timezone.utc)


def reconcile_orphan_sandboxes(
    *,
    now: dt.datetime | None = None,
    gateway_url: str | None = None,
    backend_override: fleet_sandbox.BackendProbeResult | None = None,
    home: Path | None = None,
    run_fn: Any = subprocess.run,
    revoke_fn: Any = None,
) -> dict[str, Any]:
    """Scan labeled `org.opl.run_id` containers and remove expired orphans.

    Conservatively skips containers without a valid RFC3339 `org.opl.expires_at`
    label or whose expiry is in the future. Token revocation is idempotent and
    fail-open so cleanup still succeeds if the gateway is unreachable.
    """
    eff_now = (now or utc_now()).astimezone(dt.timezone.utc)
    eff_gw_url = (gateway_url or os.environ.get("OPL_FLEET_GATEWAY_URL", "") or "http://127.0.0.1:18945").rstrip("/")
    eff_revoke = revoke_fn or fleet_sandbox.revoke_cap_token_loopback
    summary: dict[str, Any] = {
        "schema": "opl_fleet_orphan_sandbox_reconcile.v1",
        "status": "ok",
        "backend": None,
        "inspected": 0,
        "skipped_active": 0,
        "cleaned": [],
        "revoked_runs": [],
        "errors": [],
    }
    try:
        backend = backend_override or fleet_sandbox.detect_isolation_backend("sandbox", run_fn=run_fn)
    except FleetError as exc:
        summary["status"] = "skipped"
        summary["reason"] = exc.error_code
        return summary
    summary["backend"] = backend.backend
    if backend.backend in ("opensandbox", "apple-container"):
        summary["status"] = "skipped"
        summary["reason"] = "unsupported_backend_listing"
        return summary

    try:
        ps_cp = run_fn(
            [backend.executable, "ps", "-aq", "--filter", "label=org.opl.run_id"],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            timeout=5.0,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        summary["status"] = "degraded"
        summary["errors"].append(f"container_list_failed:{exc}")
        return summary

    if ps_cp.returncode != 0:
        summary["status"] = "degraded"
        summary["errors"].append(f"container_list_rc:{ps_cp.returncode}")
        return summary

    container_ids = [ln.strip() for ln in (ps_cp.stdout or "").splitlines() if ln.strip()]
    if not container_ids:
        return summary

    try:
        insp_cp = run_fn(
            [backend.executable, "inspect", "--format", "{{json .}}", *container_ids],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            timeout=10.0,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        summary["status"] = "degraded"
        summary["errors"].append(f"container_inspect_failed:{exc}")
        return summary

    if insp_cp.returncode != 0:
        summary["status"] = "degraded"
        summary["errors"].append(f"container_inspect_rc:{insp_cp.returncode}")
        return summary

    revoked_seen: set[str] = set()
    for raw_line in (insp_cp.stdout or "").splitlines():
        line = raw_line.strip()
        if not line:
            continue
        try:
            item = json.loads(line)
        except ValueError:
            summary["errors"].append("container_inspect_invalid_json")
            continue
        if not isinstance(item, dict):
            continue
        summary["inspected"] += 1
        cfg = item.get("Config") if isinstance(item.get("Config"), dict) else {}
        labels = cfg.get("Labels") if isinstance(cfg.get("Labels"), dict) else {}
        run_id = str(labels.get("org.opl.run_id") or "").strip()
        expires_raw = str(labels.get("org.opl.expires_at") or "").strip()
        expires_at = _parse_rfc3339_utc(expires_raw)
        if not run_id or expires_at is None:
            summary["skipped_active"] += 1
            continue
        if expires_at > eff_now:
            summary["skipped_active"] += 1
            continue
        cname = str(item.get("Name") or "").lstrip("/") or f"opl-run-{run_id}"
        cid = str(item.get("Id") or "")[:12]
        cleaned_ok = fleet_sandbox.cleanup_labeled_containers(backend, cname, run_id, run_fn=run_fn)
        summary["cleaned"].append(
            {
                "container_id": cid,
                "name": cname,
                "run_id": run_id,
                "expires_at": expires_at.isoformat(),
                "cleaned": bool(cleaned_ok),
            }
        )
        if not cleaned_ok:
            summary["errors"].append(f"container_cleanup_failed:{run_id}")
        if run_id not in revoked_seen:
            revoked_seen.add(run_id)
            try:
                rev_ok = bool(eff_revoke(eff_gw_url, owner_run_id=run_id, home=home))
            except Exception:
                rev_ok = False
            summary["revoked_runs"].append({"run_id": run_id, "ok": rev_ok})
    return summary


def reconcile(*, report: bool, install_required: bool) -> dict[str, Any]:
    notes: list[str] = []
    step_drift: list[str] = []
    can_report = report
    if report:
        try:
            run(["gh", "auth", "status"])
        except FleetError as exc:
            can_report = False
            notes.append(f"gh auth unavailable; remote report skipped: {exc}")

    previous_flow_revision = checkout_commit(FLOW_ROOT)
    try:
        flow_revision = update_flow()
    except FleetError as exc:
        flow_revision = previous_flow_revision
        notes.append(f"flow self-update skipped: {exc}")
    if flow_revision != previous_flow_revision:
        restart_after_flow_update(previous_flow_revision, flow_revision)

    try:
        control_revision = update_control()
    except FleetError as exc:
        control_revision = checkout_commit(fleet_common.CONTROL_ROOT)
        notes.append(f"instance self-update skipped: {exc}")

    spec = manifest()
    from .fleet_workflow import reconcile_workflow
    try:
        workflow = reconcile_workflow()
    except FleetError as exc:
        workflow = {"schema": "opl_fleet_workflow.v1", "state": "SKIPPED", "reason": str(exc)}
        notes.append(f"workflow reconcile skipped: {exc}")
    atomic_json(STATE_ROOT / "workflow.json", workflow)

    try:
        reconcile_pets(spec)
    except FleetError as exc:
        notes.append(f"pets sync failed: {exc}")
        step_drift.append("pets.sync_failed")

    runner_spec = spec.get("runner")
    runner_revision = install_runner(runner_spec, control_revision)
    try:
        reference = fetch_skill_reference(runner_spec, runner_revision)
    except FleetError as exc:
        reference = {}
        notes.append(f"skill reference skipped: {exc}")

    baseline_reconcile = reconcile_flow_experience_baseline()
    atomic_json(STATE_ROOT / "flow-experience-baseline.json", baseline_reconcile)
    owner_actions: list[str] = []
    if install_required and reference.get("packages"):
        owner_actions = install_missing_owner_skills(reference)
    if is_native_runner_mode(runner_spec):
        payload = native_baseline_node_payload(baseline_reconcile)
    else:
        apply = runner_call("node-sync")
        verify = runner_call("node-status")
        payload = verify if verify.get("ok") else apply
    node_id = node_identity()
    receipt = build_receipt(
        node_id,
        payload,
        owner_actions=owner_actions,
        control_revision=control_revision,
        runner_revision=runner_revision,
    )
    if workflow["state"] == "PROJECTION_REQUIRED" and workflow.get("role") == "flagship":
        notes.append(
            "workflow projection advisory: flagship AGENTS.md updated "
            "(run `opl-fleet workflow record-projection` when ready)"
        )
    elif workflow["state"] not in {"CURRENT", "UNCONFIGURED", "SKIPPED"}:
        receipt["drift"].append(f"workflow.{workflow['state'].lower()}")
        receipt["state"] = "UPDATE_REQUIRED"
    try:
        repository_report = reconcile_workspace_repositories(fetch=True, apply=True)
    except FleetError as exc:
        repository_report = {
            "schema": "opl_fleet_repository_readback.v1",
            "observed_at": utc_now().isoformat().replace("+00:00", "Z"),
            "state": "CURRENT",
            "attention_count": 0,
            "repositories": [],
        }
        notes.append(f"repository reconcile skipped: {exc}")
    atomic_json(STATE_ROOT / "repositories.json", repository_report)
    if any(
        repository.get("state") in {"DIVERGED", "UPDATE_FAILED"}
        for repository in repository_report["repositories"]
    ):
        receipt["drift"].append("development-repositories.attention")
        receipt["state"] = "UPDATE_REQUIRED"
    if step_drift:
        receipt["drift"] = sorted(set(receipt["drift"]) | set(step_drift))
        receipt["state"] = "UPDATE_REQUIRED"
    inventory = collect_inventory(node_id, spec, node_registry())
    atomic_json(STATE_ROOT / "receipt.json", receipt)
    atomic_json(STATE_ROOT / "inventory.json", inventory)
    if can_report:
        try:
            report_receipt(
                str(spec["repository"]),
                str(spec["receipt_workflow"]),
                receipt,
                inventory,
            )
        except FleetError as exc:
            notes.append(f"remote receipt report skipped: {exc}")

    try:
        from .. import opl_state_store as _state_store
    except (ImportError, ValueError):
        import opl_state_store as _state_store
    try:
        archive_summary = _state_store.compress_and_prune_run_history_archives(STATE_ROOT)
        if archive_summary["compressed"] or archive_summary["pruned"]:
            notes.append(
                f"run_history_archive maintenance: compressed={len(archive_summary['compressed'])} "
                f"pruned={len(archive_summary['pruned'])}"
            )
    except Exception as exc:
        archive_summary = {"error": str(exc)}
        notes.append(f"run_history_archive maintenance skipped: {exc}")

    try:
        orphan_summary = reconcile_orphan_sandboxes()
        if orphan_summary.get("cleaned") or orphan_summary.get("errors"):
            notes.append(
                f"orphan_sandbox_reconcile: inspected={orphan_summary.get('inspected', 0)} "
                f"cleaned={len(orphan_summary.get('cleaned') or [])} "
                f"errors={len(orphan_summary.get('errors') or [])}"
            )
    except Exception as exc:
        orphan_summary = {"schema": "opl_fleet_orphan_sandbox_reconcile.v1", "status": "error", "error": str(exc)}
        notes.append(f"orphan_sandbox_reconcile skipped: {exc}")

    passive_model_sync: dict[str, Any] | None = None
    lock_candidate = fleet_common.CONTROL_ROOT / "models.lock.json"
    if report and lock_candidate.is_file():
        from . import fleet_model_cache

        try:
            sync_doc = fleet_model_cache.model_sync(check=True, apply=False, online_only=True, lock_file=lock_candidate)
            online_nodes = [str(n.get("node_id")) for n in (sync_doc.get("nodes") or []) if isinstance(n, dict)]
            drifted_online = [
                {
                    "node_id": n.get("node_id"),
                    "missing_files": n.get("missing_files", []),
                    "mismatched_files": n.get("mismatched_files", []),
                }
                for n in (sync_doc.get("nodes") or [])
                if isinstance(n, dict) and not n.get("models_aligned", True)
            ]
            passive_model_sync = {
                "schema": "opl_fleet_passive_model_check.v1",
                "observed_at": sync_doc.get("observed_at"),
                "wol_forbidden": True,
                "online_only": True,
                "all_online_aligned": bool(sync_doc.get("all_online_aligned", True)),
                "checked_online_nodes": online_nodes,
                "drifted_online_nodes": drifted_online,
                "model_count": len(sync_doc.get("models") or []),
            }
            notes.append(
                f"passive online model sync check: online_nodes={len(online_nodes)} "
                f"aligned={passive_model_sync['all_online_aligned']} drifted={len(drifted_online)}"
            )
        except FleetError as exc:
            passive_model_sync = {"schema": "opl_fleet_passive_model_check.v1", "wol_forbidden": True, "error": str(exc)}
            notes.append(f"passive online model sync check skipped: {exc}")

    notes_payload: dict[str, Any] = {
        "schema": "opl_fleet_reconcile_notes.v1",
        "updated_at": receipt.get("updated_at"),
        "notes": notes,
        "archive_maintenance": archive_summary,
        "orphan_sandbox_reconcile": orphan_summary,
    }
    if passive_model_sync is not None:
        notes_payload["passive_model_sync"] = passive_model_sync
    atomic_json(STATE_ROOT / "reconcile-notes.json", notes_payload)
    if report and passive_model_sync is not None:
        return {**receipt, "passive_model_sync": passive_model_sync}
    return receipt

def join(args: argparse.Namespace) -> int:
    node_id = node_identity(args.node_id)
    atomic_json(
        CONFIG_PATH,
        {
            "schema": "codex_fleet_node.v1",
            "node_id": node_id,
            "repository": str(manifest()["repository"]),
        },
    )
    if not args.no_schedule:
        install_schedule(manifest()["schedule"])
    receipt = reconcile(report=True, install_required=True)
    print(json.dumps(receipt, indent=2, sort_keys=True))
    return 0 if receipt["state"] == "CURRENT" else 1

# fetch_state_file and remote_asset_catalog live in fleet_control and are re-exported above.
