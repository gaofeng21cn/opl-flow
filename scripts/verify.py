#!/usr/bin/env python3
"""Repository contract checks for OPL Flow."""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
from pathlib import Path
from typing import Any

ROUTER_SKILL_IDS = ("opl-flow", "software-development", "manage-codex-tasks")
VERIFY_LANES = ("core", "full")

CORE_ENTRYPOINT_FILES = (
    ".agents/plugins/marketplace.json",
    ".codex-plugin/plugin.json",
    "plugin.json",
    "opl-package.json",
    "contracts/workflow-policy.json",
    "contracts/workflow-policy.schema.json",
    "profile/manifest.json",
    "templates/antigravity/baseline-manifest.json",
    "pyproject.toml",
    "uv.lock",
    "mcp.json",
    "LICENSE",
    "THIRD_PARTY_NOTICES.md",
    "scripts/opl_workflow.py",
    "scripts/opl_fleet.py",
    "scripts/opl_antigravity.py",
    "scripts/opl_codex.py",
    "scripts/fleet/__init__.py",
    "decision-dashboard/package.json",
)

CORE_TEST_MODULES = (
    "tests/test_workspace_inventory.py",
    "tests/test_verify_lanes.py",
    "tests/test_worktree_absorption_audit.py",
    "tests/test_worktree_fleet_audit.py",
    "tests/test_worktree_lifecycle.py",
    "tests/test_opl_antigravity.py",
    "tests/test_opl_codex.py",
    "tests/test_opl_workflow.py",
    "tests/test_opl_supervisor.py",
    "tests/test_opl_events.py",
    "tests/test_opl_state_store.py",
    "tests/test_opl_codex_bridge.py",
    "tests/test_opl_antigravity_bridge.py",
    "tests/test_opl_multi_carrier_router.py",
    "tests/test_opl_service_and_ux.py",
    "tests/test_opl_app_contribution.py",
    "tests/test_opl_fleet.py",
    "tests/test_fleet_flow_baseline.py",
    "tests/test_fleet_workflow.py",
    "tests/test_fleet_adapter.py",
    "tests/test_task_owner_sovereignty.py",
    "tests/test_opl_ledger.py",
    "tests/test_execution_boundaries.py",
    "tests/test_fleet_boundaries.py",
    "tests/test_fleet_model_cache.py",
    "tests/test_fleet_inventory.py",
    "tests/test_fleet_telemetry_protocol.py",
    "tests/test_github_ssot_patrol.py",
    "tests/test_package_descriptor.py",
    "tests/test_record_browser_gif.py",
    "tests/test_fleet_bridge_provenance.py",
    "tests/test_opl_fleet_native_core.py",
    "tests/test_fleet_workload.py",
    "tests/test_fleet_gpu.py",
    "tests/test_fleet_sandbox.py",
    "tests/test_opl_fleet_client.py",
    "tests/test_fleet_burst_adapters.py",
)


def _load_json_dict(path: Path) -> dict[str, Any]:
    data = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise ValueError("JSON root must be an object")
    return data


def check_required_files(repo_root: Path) -> list[str]:
    errors = [f"missing {rel}" for rel in CORE_ENTRYPOINT_FILES if not (repo_root / rel).exists()]
    for skill_id in ROUTER_SKILL_IDS:
        for rel in (f"skills/{skill_id}/SKILL.md", f"skills/{skill_id}/agents/openai.yaml"):
            if not (repo_root / rel).is_file():
                errors.append(f"missing {rel}")
    for schema_path in sorted((repo_root / "contracts").glob("*.schema.json")):
        try:
            _load_json_dict(schema_path)
        except (OSError, ValueError) as exc:
            errors.append(f"invalid contract schema {schema_path.relative_to(repo_root).as_posix()}: {exc}")
    profile_path = repo_root / "profile" / "manifest.json"
    if profile_path.is_file():
        profile = _load_json_dict(profile_path)
        declared = [
            profile.get("runtime_profile", {}).get("path"),
            (profile.get("antigravity_profile") or {}).get("path"),
            profile.get("antigravity_baseline_manifest"),
            profile.get("authoring_source", {}).get("path"),
            *(item.get("path") for item in profile.get("modules", []) if isinstance(item, dict)),
        ]
        errors.extend(f"missing {rel}" for rel in declared if isinstance(rel, str) and not (repo_root / rel).is_file())
    agy_manifest = repo_root / "templates" / "antigravity" / "baseline-manifest.json"
    if agy_manifest.is_file():
        manifest = _load_json_dict(agy_manifest)
        declared = [
            *(rule.get("template_path") for rule in manifest.get("rules", []) if isinstance(rule, dict)),
            *(s.get("template_path") for s in manifest.get("skills", []) if isinstance(s, dict) and s.get("source") == "bundled_template"),
            *(f"{p['bundled_path']}/plugin.json" for p in manifest.get("plugins", []) if p.get("bundled_path")),
            (manifest.get("optional_pretool_guard") or {}).get("template_path"),
        ]
        errors.extend(f"missing {rel}" for rel in declared if isinstance(rel, str) and not (repo_root / rel).is_file())
    return errors


def check_plugin_json(repo_root: Path) -> list[str]:
    errors: list[str] = []
    manifest = _load_json_dict(repo_root / ".codex-plugin" / "plugin.json")
    portable = _load_json_dict(repo_root / "plugin.json")
    if manifest.get("name") != "opl-flow":
        errors.append("plugin name must be opl-flow")
    if manifest.get("skills") != "./skills/":
        errors.append("plugin skills path must be ./skills/")
    if {p.relative_to(repo_root).as_posix() for p in (repo_root / "skills").rglob("SKILL.md")} != {
        f"skills/{skill_id}/SKILL.md" for skill_id in ROUTER_SKILL_IDS
    }:
        errors.append("default plugin must expose exactly the three OPL Flow router Skills")
    bad_refs = [
        p.relative_to(repo_root).as_posix()
        for rid in ROUTER_SKILL_IDS
        for p in (repo_root / "skills" / rid / "references").rglob("*.md")
        if re.match(r"\A---\s*\n(?=[\s\S]*?\n---\s*\n)(?=[\s\S]*?^name:\s*)(?=[\s\S]*?^description:\s*)",
                    p.read_text(encoding="utf-8"), flags=re.MULTILINE)
    ]
    if bad_refs:
        errors.append("internal references must not contain discoverable Skill frontmatter: " + ", ".join(sorted(bad_refs)))
    marketplace = _load_json_dict(repo_root / ".agents" / "plugins" / "marketplace.json")
    pkg = _load_json_dict(repo_root / "opl-package.json")
    exports = pkg.get("provides", {}).get("skills", [])
    default_ids = {skill["id"] for skill in exports if skill.get("exposure", "default") == "default"}
    if default_ids != set(ROUTER_SKILL_IDS):
        errors.append("the Flow Package must expose its three router Skills by default")
    for skill in exports:
        path = repo_root / skill["path"] / "SKILL.md"
        if not path.resolve().is_relative_to(repo_root.resolve()) or not path.is_file():
            errors.append(f"invalid exported Skill path: {skill['path']}")
    if marketplace.get("name") != "opl-flow":
        errors.append("marketplace name must be opl-flow")
    pkg_name = pkg.get("host_hints", {}).get("codex", {}).get("plugin_name")
    if pkg_name != manifest.get("name") or not any(e.get("name") == pkg_name for e in marketplace.get("plugins", [])):
        errors.append("the Flow Package and marketplace must select the same Codex plugin")
    if pkg.get("provides", {}).get("contribution_handler") != {
        "kind": "cli", "argv": ["python3", "./scripts/opl_app_contribution.py"], "transport": "stdin_json_stdout_json",
    }:
        errors.append("the Flow Package must declare its Python contribution handler")
    if not any(
        v.get("id") == "opl-flow.decision.dashboard" and v.get("data_ref") == "opl-flow.decision.v1#dashboard"
        for v in pkg.get("ui", {}).get("declarative", {}).get("views", [])
    ):
        errors.append("the Flow Package must declare its Decision Dashboard view and data ref")
    policy = _load_json_dict(repo_root / "contracts" / "workflow-policy.json")
    if manifest.get("version") != policy.get("package", {}).get("version"):
        errors.append("plugin version must match contracts/workflow-policy.json package.version")
    if portable.get("$schema") != "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json":
        errors.append("portable plugin must use Agent Plugins 1.0")
    if (portable.get("name") != manifest.get("name") or portable.get("version") != manifest.get("version")
            or portable.get("extensions", {}).get("com.openai", {}).get("interface") != manifest.get("interface")):
        errors.append("portable and Codex plugin manifests must bind the same identity and interface")
    interface = manifest.get("interface", {})
    if not isinstance(manifest.get("description"), str) or not manifest["description"].strip():
        errors.append("plugin description must be a non-empty string")
    if not isinstance(interface.get("longDescription"), str) or not interface["longDescription"].strip():
        errors.append("interface.longDescription must be a non-empty string")
    if not interface.get("defaultPrompt") or len(interface["defaultPrompt"]) > 128:
        errors.append("interface.defaultPrompt must exist and be at most 128 characters")
    return errors


def _same_json(left: Any, right: Any) -> bool:
    if isinstance(left, list) and isinstance(right, list):
        return len(left) == len(right) and all(_same_json(a, b) for a, b in zip(left, right))
    if isinstance(left, dict) and isinstance(right, dict):
        return left.keys() == right.keys() and all(_same_json(left[k], right[k]) for k in left)
    return type(left) is type(right) and left == right


def _matches_type(value: Any, expected: str) -> bool:
    checks = {
        "object": isinstance(value, dict),
        "array": isinstance(value, list),
        "string": isinstance(value, str),
        "boolean": isinstance(value, bool),
        "integer": isinstance(value, int) and not isinstance(value, bool),
        "number": isinstance(value, (int, float)) and not isinstance(value, bool),
        "null": value is None,
    }
    return checks.get(expected, True)


def _validate_schema(val: Any, schema: dict[str, Any], defs: dict[str, Any], path: str = "$") -> list[str]:
    if "$ref" in schema and str(schema["$ref"]).startswith("#/$defs/"):
        target = defs.get(str(schema["$ref"]).removeprefix("#/$defs/"))
        if isinstance(target, dict):
            return _validate_schema(val, target, defs, path)
    errs: list[str] = []
    if "type" in schema:
        types = [schema["type"]] if isinstance(schema["type"], str) else schema["type"]
        if not any(_matches_type(val, t) for t in types):
            return [f"{path}: expected type {schema['type']}"]
    if "const" in schema and not _same_json(val, schema["const"]):
        errs.append(f"{path}: value must match schema const")
    if "enum" in schema and not any(_same_json(val, opt) for opt in schema["enum"]):
        errs.append(f"{path}: value {val!r} not in enum")
    if isinstance(val, str):
        if "minLength" in schema and len(val) < schema["minLength"]:
            errs.append(f"{path}: string shorter than {schema['minLength']}")
        if "pattern" in schema and re.search(schema["pattern"], val) is None:
            errs.append(f"{path}: string {val!r} does not match pattern")
    elif isinstance(val, (int, float)) and not isinstance(val, bool):
        if "minimum" in schema and val < schema["minimum"]:
            errs.append(f"{path}: value {val} < minimum {schema['minimum']}")
        if "maximum" in schema and val > schema["maximum"]:
            errs.append(f"{path}: value {val} > maximum {schema['maximum']}")
    elif isinstance(val, list):
        if "minItems" in schema and len(val) < schema["minItems"]:
            errs.append(f"{path}: fewer than {schema['minItems']} items")
        if schema.get("uniqueItems") and len([json.dumps(x, sort_keys=True) for x in val]) != len(
            {json.dumps(x, sort_keys=True) for x in val}
        ):
            errs.append(f"{path}: array items must be unique")
        if isinstance(schema.get("items"), dict):
            for idx, item in enumerate(val):
                errs.extend(_validate_schema(item, schema["items"], defs, f"{path}[{idx}]"))
    elif isinstance(val, dict):
        props = schema.get("properties", {})
        errs.extend(f"{path}: missing required key {k}" for k in schema.get("required", []) if k not in val)
        for key, item in val.items():
            if key in props and isinstance(props[key], dict):
                errs.extend(_validate_schema(item, props[key], defs, f"{path}.{key}"))
            elif schema.get("additionalProperties") is False:
                errs.append(f"{path}: unexpected property {key}")
            elif isinstance(schema.get("additionalProperties"), dict):
                errs.extend(_validate_schema(item, schema["additionalProperties"], defs, f"{path}.{key}"))
    for sub in schema.get("allOf", []):
        if isinstance(sub, dict):
            errs.extend(_validate_schema(val, sub, defs, path))
    if "if" in schema and "then" in schema and not _validate_schema(val, schema["if"], defs, path):
        errs.extend(_validate_schema(val, schema["then"], defs, path))
    return errs


def check_workflow_policy(repo_root: Path) -> list[str]:
    try:
        policy = _load_json_dict(repo_root / "contracts" / "workflow-policy.json")
        schema = _load_json_dict(repo_root / "contracts" / "workflow-policy.schema.json")
    except (OSError, ValueError) as exc:
        return [f"invalid workflow policy or schema JSON: {exc}"]
    errors = _validate_schema(policy, schema, schema.get("$defs", {}))
    caps = [item for sec in ("provides", "requires", "experience_baseline", "compatible_optional") for item in policy.get(sec, [])]
    cap_keys = [(item.get("kind"), item.get("id")) for item in caps]
    if len(cap_keys) != len(set(cap_keys)):
        errors.append("workflow capability identity must be unique by (kind, id)")
    provides = policy.get("provides", [])
    if {(i.get("kind"), i.get("id")) for i in provides} != {("codex_plugin", "opl-flow"), *(("codex_skill", s) for s in ROUTER_SKILL_IDS)}:
        errors.append("workflow policy provided Plugin and Skills must match the package payload")
    for item in provides:
        if item.get("kind") == "codex_skill" and (
            item.get("source") != "https://github.com/gaofeng21cn/opl-flow" or item.get("source_path") != f"skills/{item.get('id')}"
        ):
            errors.append(f"provided Skill {item.get('id')} must use canonical GitHub source and path")
    baseline, optional = policy.get("experience_baseline", []), policy.get("compatible_optional", [])
    req_meta = {"bundle_id", "install_source", "lifecycle_owner", "offline_bundle", "readiness_adapter", "conflict_policy", "credential_policy"}
    if any(not item.get("online_install_default") or not req_meta.issubset(item) for item in baseline):
        errors.append("experience baseline items must be default-enabled and declare lifecycle metadata")
    if any(item.get("online_install_default") is not False or item.get("offline_bundle", "none") != "none" for item in optional):
        errors.append("compatible optional capabilities must remain non-default and outside offline Full bundles")
    bundle_members = {f"{item.get('kind')}:{item.get('id')}": item.get("bundle_id") for item in [*baseline, *optional]}
    bundles = policy.get("capability_bundles", [])
    if len([b.get("id") for b in bundles]) != len({b.get("id") for b in bundles}):
        errors.append("workflow policy capability bundle ids must be unique")
    member_refs = [ref for b in bundles for ref in b.get("member_refs", [])]
    if len(member_refs) != len(set(member_refs)) or set(member_refs) != set(bundle_members):
        errors.append("workflow policy capability bundles must cover every baseline and optional capability exactly once")
    for bundle in bundles:
        for ref in bundle.get("member_refs", []):
            if bundle_members.get(ref) != bundle.get("id"):
                errors.append(f"workflow capability {ref} must point back to bundle {bundle.get('id')}")
    if any(item.get("id") == "agent-reach" for item in policy.get("requires", [])):
        errors.append("agent-reach must not make the OPL Flow package operational dependency set")
    if any(i.get("version_requirement") == "release_lock_exact" or i.get("install_source") == "framework_managed_release_lock"
           for i in [*policy.get("requires", []), *baseline]):
        errors.append("workflow dependencies must not require a release lock")
    if "installation_convergence" in policy:
        errors.append("workflow policy must not bind composition to a delivery carrier")
    retired_ids = {did for item in [*policy.get("conflicts", []), *policy.get("retires", [])] for did in item.get("discovery_ids", [])}
    if {"ponytail-audit", "ponytail-review"} & retired_ids:
        errors.append("explicit Ponytail audit and review skills must remain outside workflow retirement")
    return errors


def check_profile(repo_root: Path) -> list[str]:
    agents = (repo_root / "templates" / "AGENTS.md").read_text(encoding="utf-8")
    source = (repo_root / "profile" / "modules" / "01-user-preferences.md").read_text(encoding="utf-8")
    return [] if agents == source else ["templates/AGENTS.md must match profile/modules/01-user-preferences.md"]


def contract_test_modules(lane: str) -> tuple[str, ...]:
    if lane in VERIFY_LANES:
        return CORE_TEST_MODULES
    raise ValueError(f"unknown verification lane: {lane}")


def check_all_tests_registered(repo_root: Path) -> list[str]:
    registered = set(CORE_TEST_MODULES)
    return [
        f"test suite is not registered in a verification lane: tests/{p.name}"
        for p in sorted((repo_root / "tests").glob("test_*.py"))
        if f"tests/{p.name}" not in registered
    ]


def ensure_native_core_built(repo_root: Path) -> list[str]:
    import shutil

    native_bin = repo_root / "native/opl-fleet-core/target/release/opl-fleet-core"
    manifest = repo_root / "native/opl-fleet-core/Cargo.toml"
    if native_bin.is_file() or not manifest.is_file():
        return []
    cargo = shutil.which("cargo")
    if not cargo:
        return []
    cp = subprocess.run(
        [cargo, "build", "--release", "--manifest-path", str(manifest)],
        cwd=repo_root, check=False, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
    )
    return [] if cp.returncode == 0 else ["native opl-fleet-core build failed: " + (cp.stdout + cp.stderr).strip()]


def check_contract_tests(repo_root: Path, lane: str) -> list[str]:
    build_errs = ensure_native_core_built(repo_root)
    if build_errs:
        return build_errs
    use_xdist = subprocess.run([sys.executable, "-c", "import pytest, xdist"], cwd=repo_root, capture_output=True).returncode == 0
    runner_cmd = (
        [sys.executable, "-m", "pytest", "-n", "auto", "--dist", "loadfile", "-q", *contract_test_modules(lane)]
        if use_xdist
        else [sys.executable, "-m", "unittest", "-v", *contract_test_modules(lane)]
    )
    result = subprocess.run(
        runner_cmd,
        cwd=repo_root, check=False, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
    )
    return [] if result.returncode == 0 else ["contract tests failed: " + (result.stdout + result.stderr).strip()]


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("lane", nargs="?", choices=VERIFY_LANES, default="core")
    parser.add_argument("--framework-root", type=Path, help="Optional Framework checkout root (compatibility flag)")
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    repo_root = Path(__file__).resolve().parents[1]
    errors: list[str] = []
    if args.framework_root and not (args.framework_root / "scripts" / "package-release-cli.py").is_file():
        errors.append(f"Framework checkout missing canonical package release CLI: {args.framework_root / 'scripts' / 'package-release-cli.py'}")
    for check in (check_required_files, check_plugin_json, check_workflow_policy, check_profile, check_all_tests_registered):
        errors.extend(check(repo_root))
    errors.extend(check_contract_tests(repo_root, args.lane))
    if errors:
        for error in errors:
            print(f"ERROR: {error}", file=sys.stderr)
        return 1
    print(f"OPL Flow {args.lane} verification passed")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
