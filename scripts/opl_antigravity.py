#!/usr/bin/env python3
"""Direct AntiGravity baseline doctor and safe template configurator for OPL Flow."""

from __future__ import annotations

import argparse
import datetime
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import urllib.parse
from collections import Counter, defaultdict
from pathlib import Path
from typing import Any

try:
    from . import opl_runtime as runtime
except ImportError:  # Direct script execution.
    import opl_runtime as runtime


def flow_root() -> Path:
    return Path(__file__).resolve().parents[1]


def default_gemini_home() -> Path:
    env_home = os.environ.get("GEMINI_HOME", "").strip()
    if env_home:
        return Path(env_home).expanduser().resolve()
    return (Path.home() / ".gemini").resolve()


def default_agents_home(gemini_home: Path) -> Path:
    return gemini_home.parent / ".agents"


BASELINE_STATE_REL = Path("config/agy-workflow-baseline.json")


def _load_workflow_baseline(gemini_home: Path) -> dict[str, Any] | None:
    path = gemini_home / BASELINE_STATE_REL
    if not path.is_file():
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else None
    except Exception:
        return None


def stamp_workflow_baseline(
    *,
    gemini_home: Path | None = None,
    at: str | None = None,
    note: str = "",
) -> dict[str, Any]:
    """Record the latest AntiGravity workflow optimization timestamp."""
    ghome = (gemini_home or default_gemini_home()).resolve()
    target = ghome / BASELINE_STATE_REL
    if at:
        ts = _parse_iso(at)
        if ts is None:
            raise ValueError(f"invalid ISO-8601 timestamp for --at: {at!r}")
        iso_str = datetime.datetime.fromtimestamp(ts, datetime.timezone.utc).isoformat().replace("+00:00", "Z")
    else:
        iso_str = datetime.datetime.now(datetime.timezone.utc).isoformat().replace("+00:00", "Z")
    payload = {
        "schema": "opl_flow_agy_workflow_baseline.v1",
        "last_optimized_at": iso_str,
        "note": note,
    }
    atomic_write_text(target, json.dumps(payload, ensure_ascii=False, indent=2) + "\n")
    return {"status": "stamped", "path": str(target), **payload}


def load_baseline_manifest(root: Path | None = None) -> dict[str, Any]:
    base = root or flow_root()
    path = base / "templates" / "antigravity" / "baseline-manifest.json"
    data = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict) or data.get("schema") != "opl_flow_antigravity_baseline.v1":
        raise ValueError(f"invalid AntiGravity baseline manifest: {path}")
    return data


def sha256_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def split_frontmatter(text: str) -> tuple[str, str]:
    return runtime.split_frontmatter(text)


def _normalize_heading(line: str) -> str:
    stripped = line.strip()
    without_paren = re.sub(r"\s*[\(（][^\)）]*[\)）]\s*$", "", stripped)
    return re.sub(r"\s+", " ", without_paren).casefold()


def extract_headings(text: str) -> dict[str, str]:
    out: dict[str, str] = {}
    for line in text.splitlines():
        stripped = line.strip()
        if re.match(r"^#{1,3}\s+\S", stripped):
            out[_normalize_heading(stripped)] = stripped
    return out


def merge_managed_block(
    existing: str | None,
    template: str,
    *,
    start_marker: str,
    end_marker: str,
) -> tuple[str, str, list[str]]:
    """Safely merge a managed baseline block while preserving user content.

    Returns (action, candidate_text, overlapping_headings):
      - "create": target did not exist
      - "update_managed_block": existing markers updated in place
      - "append_managed_block": existing unmarked file preserved, block appended
      - "unchanged": resulting text equals existing text
      - "merge_required": existing unmarked file already contains overlapping headings
    """
    tpl_fm, tpl_body = split_frontmatter(template)
    managed_block = f"{start_marker}\n{tpl_body.strip()}\n{end_marker}\n"

    if existing is None or not existing.strip():
        candidate = f"{tpl_fm}{managed_block}"
        if existing is not None and candidate == existing:
            return "unchanged", existing, []
        return "create", candidate, []

    pattern = re.compile(
        rf"{re.escape(start_marker)}[\s\S]*?{re.escape(end_marker)}\r?\n?",
        re.MULTILINE,
    )
    if pattern.search(existing):
        candidate = pattern.sub(lambda _: managed_block, existing, count=1)
        if not candidate.endswith("\n"):
            candidate += "\n"
        if candidate == existing:
            return "unchanged", existing, []
        return "update_managed_block", candidate, []

    # Existing unmarked file: preserve user content; never silently duplicate overlapping sections.
    existing_fm, existing_body = split_frontmatter(existing)
    if existing.strip() == template.strip():
        return "unchanged", existing, []

    tpl_headings = extract_headings(tpl_body)
    existing_headings = extract_headings(existing_body)
    overlap = sorted(existing_headings[key] for key in (set(tpl_headings) & set(existing_headings)))
    if overlap:
        return "merge_required", existing, overlap

    fm_prefix = existing_fm if existing_fm else tpl_fm
    body_clean = existing_body.rstrip()
    separator = "\n\n" if body_clean else ""
    candidate = f"{fm_prefix}{body_clean}{separator}{managed_block}"
    if candidate == existing:
        return "unchanged", existing, []
    return "append_managed_block", candidate, []


def backup_file(target: Path, gemini_home: Path, backup_root: Path) -> Path:
    try:
        rel = target.resolve().relative_to(gemini_home.resolve())
    except ValueError:
        rel = Path(target.name)
    dst = backup_root / rel
    dst.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(target, dst)
    return dst


def atomic_write_text(target: Path, content: str) -> None:
    runtime.atomic_write_text(target, content, mode=0o644, preserve_mode=True, fsync=True)


def _parse_iso(value: Any) -> float | None:
    if not isinstance(value, str) or not value:
        return None
    try:
        return datetime.datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp()
    except Exception:
        return None


def _decode_args(raw: Any) -> dict[str, Any]:
    if isinstance(raw, str):
        try:
            raw = json.loads(raw)
        except Exception:
            return {}
    if not isinstance(raw, dict):
        return {}
    out: dict[str, Any] = {}
    for key, val in raw.items():
        if isinstance(val, str) and val.strip()[:1] in "{[\"":
            try:
                out[key] = json.loads(val)
            except Exception:
                out[key] = val
        else:
            out[key] = val
    return out


def inspect_recent_telemetry(
    gemini_home: Path,
    days: int,
    *,
    since: str | None = None,
    since_last_optimization: bool = False,
) -> dict[str, Any]:
    brain_dir = gemini_home / "antigravity" / "brain"
    now = datetime.datetime.now(datetime.timezone.utc).timestamp()

    window_mode = "rolling_days"
    window_since_iso: str | None = None
    cutoff: float | None = None
    if since:
        parsed_since = _parse_iso(since)
        if parsed_since is None:
            raise ValueError(f"invalid ISO-8601 timestamp for since: {since!r}")
        cutoff = parsed_since
        window_mode = "since"
        window_since_iso = datetime.datetime.fromtimestamp(parsed_since, datetime.timezone.utc).isoformat().replace("+00:00", "Z")
    elif since_last_optimization:
        baseline = _load_workflow_baseline(gemini_home)
        parsed_base = _parse_iso(baseline.get("last_optimized_at")) if baseline else None
        if parsed_base is not None:
            cutoff = parsed_base
            window_mode = "since_last_optimization"
            window_since_iso = datetime.datetime.fromtimestamp(parsed_base, datetime.timezone.utc).isoformat().replace("+00:00", "Z")
    if cutoff is None:
        cutoff = now - days * 86400
        if days > 0:
            window_since_iso = datetime.datetime.fromtimestamp(cutoff, datetime.timezone.utc).isoformat().replace("+00:00", "Z")

    window_meta = {
        "mode": window_mode,
        "since": window_since_iso,
        "days_fallback": days,
    }

    by_role: dict[str, dict[str, int]] = defaultdict(
        lambda: {
            "convs": 0,
            "turns": 0,
            "tools": 0,
            "ops": 0,
            "agy_calls": 0,
            "agy_ops": 0,
            "cli_calls": 0,
            "spills": 0,
            "img_reads": 0,
            "user_media": 0,
            "multi_edit": 0,
            "in_tok": 0,
            "cache_tok": 0,
            "turns_ge_300k": 0,
            "compactions": 0,
        }
    )
    bs_queries: list[int] = []
    ae_files: list[int] = []
    ae_hunks: list[int] = []
    ae_best_effort = 0
    ae_verify = 0
    ae_mismatch = 0
    ae_verify_fail = 0
    rc_cmds: list[int] = []
    rc_full = 0
    rc_compact = 0
    rc_trunc = 0
    qo_paths: list[int] = []
    snap_new_main = 0
    snap_hit = 0
    codex_calls = 0
    codex_by_sub: Counter[str] = Counter()
    codex_poll_bursts = 0
    codex_wakeups: Counter[str] = Counter()
    skills_read: Counter[str] = Counter()
    errors: Counter[str] = Counter()
    spill_sources: Counter[str] = Counter()
    dm_switches = 0
    dm_cold_switches = 0
    dm_sw_in = 0
    dm_sw_cache = 0
    dm_same_in = 0
    dm_same_cache = 0
    dm_exit_plan = 0
    dm_plan_review = 0

    if (days <= 0 and window_mode == "rolling_days") or not brain_dir.is_dir():
        return {
            "days": days,
            "window": window_meta,
            "scanned": False,
            "roles": {},
            "top_spills": {},
            "dual_model": {
                "model_switches": 0,
                "cold_switches": 0,
                "switch_cache_hit_rate": 0.0,
                "same_model_cache_hit_rate": 0.0,
                "exit_plan_mode_calls": 0,
                "plan_review_handbacks": 0,
            },
            "codex_supervisor": {
                "calls": 0,
                "by_sub": {},
                "poll_bursts": 0,
                "wakeups": {},
            },
        }

    for entry in brain_dir.iterdir():
        if not entry.is_dir() or entry.name == "tempmediaStorage":
            continue
        logs_dir = entry / ".system_generated" / "logs"
        full_log = logs_dir / "transcript_full.jsonl"
        compact_log = logs_dir / "transcript.jsonl"
        transcript = full_log if full_log.is_file() else compact_log
        if not transcript.is_file():
            continue
        try:
            if transcript.stat().st_mtime < cutoff:
                continue
        except OSError:
            continue

        steps: list[dict[str, Any]] = []
        with transcript.open("r", encoding="utf-8", errors="ignore") as fh:
            for line in fh:
                if not line.strip():
                    continue
                try:
                    parsed = json.loads(line)
                    if isinstance(parsed, dict):
                        steps.append(parsed)
                except Exception:
                    continue
        if not steps:
            continue

        ts_all = [t for t in (_parse_iso(s.get("created_at")) for s in steps) if t is not None]
        if not ts_all or max(ts_all) < cutoff:
            continue

        has_user = any(s.get("type") == "USER_INPUT" for s in steps)
        all_tools = {
            str(tc.get("name", ""))
            for s in steps
            for tc in (s.get("tool_calls") or [])
            if isinstance(tc, dict)
        }
        if has_user:
            role = "main"
        elif "read_board" in all_tools or "post_message" in all_tools:
            role = "swarm_worker"
        elif any(tn.startswith("mcp_agy-fast_") for tn in all_tools):
            role = "sub_mcp"
        else:
            role = "sub_other"

        st = by_role[role]
        st["convs"] += 1

        if role == "main" and min(ts_all) >= cutoff:
            snap_new_main += 1
            if any(
                s.get("type") == "SYSTEM_MESSAGE" and "[agy-fast" in str(s.get("content") or "")
                for s in steps[:5]
            ):
                snap_hit += 1

        prev_tot = 0
        prev_model: str | None = None
        consec_codex_polls = 0
        for idx, step in enumerate(steps):
            s_ts = _parse_iso(step.get("created_at")) or 0.0
            if s_ts < cutoff:
                continue
            stype = step.get("type")
            if stype == "USER_INPUT" and isinstance(step.get("media"), list) and step["media"]:
                st["user_media"] += len(step["media"])
                continue
            if stype == "SYSTEM_MESSAGE":
                scontent = str(step.get("content") or "")
                for w in re.findall(r'"wakeup"\s*:\s*"([^"]+)"', scontent):
                    codex_wakeups[w] += 1
                if role == "main" and "[plan review]" in scontent:
                    dm_plan_review += 1
                continue
            if stype == "ERROR_MESSAGE":
                err_txt = str(step.get("error") or step.get("content") or "").lower()
                if "stream was interrupted" in err_txt:
                    errors["stream_interrupted"] += 1
                elif "stream idle timeout" in err_txt:
                    errors["stream_idle_timeout"] += 1
                elif "api error" in err_txt:
                    errors["api_retry_error"] += 1
                else:
                    errors["other_error"] += 1
                continue
            if stype != "PLANNER_RESPONSE":
                continue

            st["turns"] += 1
            inp_tok = int(step.get("input_tokens") or 0)
            cache_tok = int(step.get("cache_read_tokens") or 0)
            st["in_tok"] += inp_tok
            st["cache_tok"] += cache_tok
            tot_tok = inp_tok + cache_tok
            if role == "main":
                cur_model = str(step.get("model") or "")
                if prev_model and cur_model:
                    if cur_model != prev_model:
                        dm_switches += 1
                        dm_sw_in += inp_tok
                        dm_sw_cache += cache_tok
                        if tot_tok > 0 and (cache_tok / tot_tok) < 0.5:
                            dm_cold_switches += 1
                    else:
                        dm_same_in += inp_tok
                        dm_same_cache += cache_tok
                if cur_model:
                    prev_model = cur_model
            if tot_tok >= 300000:
                st["turns_ge_300k"] += 1
            if prev_tot >= 350000 and 0 < tot_tok < prev_tot * 0.55:
                st["compactions"] += 1
            if tot_tok > 0:
                prev_tot = tot_tok
            tcs = [tc for tc in (step.get("tool_calls") or []) if isinstance(tc, dict)]
            results: list[dict[str, Any]] = []
            j = idx + 1
            while j < len(steps) and steps[j].get("type") in ("GENERIC", "SYSTEM_MESSAGE"):
                if steps[j].get("type") == "GENERIC":
                    results.append(steps[j])
                j += 1

            names = [str(tc.get("name", "")) for tc in tcs]
            if names.count("edit_file") >= 2:
                st["multi_edit"] += 1

            for c_idx, tc in enumerate(tcs):
                name = str(tc.get("name", ""))
                args = _decode_args(tc.get("args"))
                rc = str(results[c_idx].get("content") or "") if c_idx < len(results) else ""
                st["tools"] += 1
                if "output was truncated" in rc:
                    st["spills"] += 1
                    if name == "run_command":
                        raw_cmd = str(args.get("CommandLine") or "").strip()
                        first_line = raw_cmd.splitlines()[0] if raw_cmd else ""
                        cleaned_cmd = re.sub(r"^\s*(?:cd\s+[^&;]+(?:&&|;)\s*)+", "", first_line).strip()
                        cmd_tokens = cleaned_cmd.split()
                        skey = f"cmd:{cmd_tokens[0][:35]}" if cmd_tokens else "cmd:<empty>"
                    else:
                        skey = name
                    spill_sources[skey] += 1

                ops = 1
                if name == "exit_plan_mode" and role == "main":
                    dm_exit_plan += 1
                if name == "mcp_agy-fast_fast_batch_search":
                    qs = args.get("queries")
                    ops = len(qs) if isinstance(qs, list) and qs else 1
                    bs_queries.append(ops)
                    st["agy_calls"] += 1
                    st["agy_ops"] += ops
                elif name == "mcp_agy-fast_fast_apply_edits":
                    eds = args.get("edits")
                    nf = len(eds) if isinstance(eds, list) else 0
                    nh = 0
                    if isinstance(eds, list):
                        for item in eds:
                            if isinstance(item, dict):
                                if item.get("create") is not None:
                                    nh += 1
                                else:
                                    nh += max(1, len(item.get("hunks") or []))
                    has_verify = bool(args.get("verify"))
                    ops = max(1, nh) + (1 if has_verify else 0)
                    ae_files.append(nf)
                    ae_hunks.append(nh)
                    if args.get("bestEffort"):
                        ae_best_effort += 1
                    if has_verify:
                        ae_verify += 1
                    if "Partial edit applied" in rc or "Atomic edit aborted" in rc:
                        ae_mismatch += 1
                    elif "Verify [FAIL" in rc or "Verify [TIMEOUT" in rc:
                        ae_verify_fail += 1
                    st["agy_calls"] += 1
                    st["agy_ops"] += ops
                elif name == "mcp_agy-fast_fast_quick_outline":
                    ps = args.get("paths")
                    ops = len(ps) if isinstance(ps, list) and ps else 1
                    qo_paths.append(ops)
                    st["agy_calls"] += 1
                    st["agy_ops"] += ops
                elif name == "mcp_agy-fast_fast_read_slices":
                    o = args.get("outlines") or []
                    sl = args.get("slices") or []
                    lr = args.get("lineRanges") or []
                    ops = max(
                        1,
                        (len(o) if isinstance(o, list) else 0)
                        + (len(sl) if isinstance(sl, list) else 0)
                        + (len(lr) if isinstance(lr, list) else 0),
                    )
                    st["agy_calls"] += 1
                    st["agy_ops"] += ops
                elif name == "mcp_agy-fast_fast_run_checks":
                    cs = args.get("commands")
                    ops = len(cs) if isinstance(cs, list) and cs else 1
                    rc_cmds.append(ops)
                    if str(args.get("outputMode") or "compact") == "full":
                        rc_full += 1
                    else:
                        rc_compact += 1
                    if "[truncated:" in rc:
                        rc_trunc += 1
                    st["agy_calls"] += 1
                    st["agy_ops"] += ops
                elif name == "read_file":
                    fpath = str(args.get("Path") or "")
                    if fpath.endswith("SKILL.md"):
                        m = re.search(r"skills/([^/]+)/SKILL\.md", fpath)
                        skills_read[m.group(1) if m else Path(fpath).parent.name] += 1
                    if re.search(r"\.(png|jpg|jpeg|webp|gif)$", fpath, re.I):
                        st["img_reads"] += 1
                elif name == "run_command":
                    cmd = str(args.get("CommandLine") or "")
                    if "mcp-server.mjs" in cmd and "--cli" in cmd:
                        st["cli_calls"] += 1
                    if "codex-ctl.mjs" in cmd or "$CTL" in cmd:
                        cm = re.search(
                            r'(?:codex-ctl\.mjs["\']?|"?\$CTL"?)(?:[ \t]|\\\r?\n)+([a-z-]+)',
                            cmd,
                        )
                        sub = cm.group(1) if cm else ("bridge-daemon" if "bridge-daemon.mjs" in cmd else "other")
                        codex_calls += 1
                        codex_by_sub[sub] += 1
                        if sub in ("status", "history"):
                            consec_codex_polls += 1
                        elif sub in ("wait", "start", "send", "steer", "interrupt"):
                            if consec_codex_polls >= 3:
                                codex_poll_bursts += 1
                            consec_codex_polls = 0
                        if sub == "wait":
                            mw = re.search(r'"wakeup"\s*:\s*"([^"]+)"', rc)
                            if mw:
                                codex_wakeups[mw.group(1)] += 1
                st["ops"] += ops

        if consec_codex_polls >= 3:
            codex_poll_bursts += 1

    roles_out: dict[str, Any] = {}
    for role, st in by_role.items():
        in_tok = st.pop("in_tok", 0)
        cache_tok = st.pop("cache_tok", 0)
        roles_out[role] = {
            **st,
            "cache_hit_rate": round(100.0 * cache_tok / max(1, in_tok + cache_tok), 1),
            "turns_per_10_ops": round(10 * st["turns"] / max(1, st["ops"]), 2),
            "agy_avg_packing": round(st["agy_ops"] / st["agy_calls"], 2) if st["agy_calls"] else 0.0,
        }

    return {
        "days": days,
        "window": window_meta,
        "scanned": True,
        "roles": roles_out,
        "top_spills": dict(spill_sources.most_common(8)),
        "dual_model": {
            "model_switches": dm_switches,
            "cold_switches": dm_cold_switches,
            "switch_cache_hit_rate": round(100.0 * dm_sw_cache / max(1, dm_sw_in + dm_sw_cache), 1) if (dm_sw_in + dm_sw_cache) else 0.0,
            "same_model_cache_hit_rate": round(100.0 * dm_same_cache / max(1, dm_same_in + dm_same_cache), 1) if (dm_same_in + dm_same_cache) else 0.0,
            "exit_plan_mode_calls": dm_exit_plan,
            "plan_review_handbacks": dm_plan_review,
        },
        "agy_fast": {
            "batch_search": {
                "calls": len(bs_queries),
                "avg_queries": round(sum(bs_queries) / len(bs_queries), 2) if bs_queries else 0.0,
                "single_query_calls": sum(1 for x in bs_queries if x == 1),
            },
            "apply_edits": {
                "calls": len(ae_files),
                "avg_files": round(sum(ae_files) / len(ae_files), 2) if ae_files else 0.0,
                "avg_hunks": round(sum(ae_hunks) / len(ae_hunks), 2) if ae_hunks else 0.0,
                "best_effort_calls": ae_best_effort,
                "verify_calls": ae_verify,
                "mismatch_calls": ae_mismatch,
                "verify_fail_calls": ae_verify_fail,
            },
            "run_checks": {
                "calls": len(rc_cmds),
                "avg_commands": round(sum(rc_cmds) / len(rc_cmds), 2) if rc_cmds else 0.0,
                "single_command_calls": sum(1 for x in rc_cmds if x == 1),
                "full_mode_calls": rc_full,
                "compact_mode_calls": rc_compact,
                "budget_truncated_calls": rc_trunc,
            },
            "quick_outline": {
                "calls": len(qo_paths),
                "avg_paths": round(sum(qo_paths) / len(qo_paths), 2) if qo_paths else 0.0,
            },
            "session_start_new_main_hit": snap_hit,
            "session_start_new_main_total": snap_new_main,
        },
        "codex_supervisor": {
            "calls": codex_calls,
            "by_sub": dict(codex_by_sub),
            "poll_bursts": codex_poll_bursts,
            "wakeups": dict(codex_wakeups),
        },
        "skills_read": dict(skills_read),
        "errors": dict(errors),
    }


def _inspect_rule_budgets(gemini_home: Path, cap: int, warn: int) -> list[dict[str, Any]]:
    items: list[tuple[str, Path]] = [
        ("global:GEMINI.md", gemini_home / "GEMINI.md"),
        ("agy-fast:AGENTS.md", gemini_home / "config/plugins/agy-fast/rules/AGENTS.md"),
    ]
    projects_dir = gemini_home / "config" / "projects"
    if projects_dir.is_dir():
        for pfile in sorted(projects_dir.glob("*.json")):
            try:
                pdata = json.loads(pfile.read_text(encoding="utf-8"))
            except Exception:
                continue
            pname = str(pdata.get("name") or pfile.stem)
            for res in (pdata.get("projectResources") or {}).get("resources", []):
                if not isinstance(res, dict):
                    continue
                uri = str((res.get("gitFolder") or res.get("folder") or {}).get("folderUri") or "")
                if uri.startswith("file://"):
                    root = Path(urllib.parse.unquote(uri[7:]))
                    for rname in ("AGENTS.md", "GEMINI.md"):
                        candidate = root / rname
                        if candidate.is_file():
                            items.append((f"{pname}:{rname}", candidate))

    seen: set[Path] = set()
    rows: list[dict[str, Any]] = []
    for label, path in items:
        if not path.is_file():
            continue
        resolved = path.resolve()
        if resolved in seen:
            continue
        seen.add(resolved)
        size = path.stat().st_size
        status = "over_cap" if size > cap else ("warn" if size > warn else "ok")
        rows.append(
            {
                "label": label,
                "path": str(path),
                "bytes": size,
                "cap_ratio": round(size / cap, 3),
                "status": status,
            }
        )
    rows.sort(key=lambda r: -r["bytes"])
    return rows


def _run_agy_fast_doctor(doctor_script: Path) -> dict[str, Any]:
    if not doctor_script.is_file():
        return {"available": False, "ok": False}
    node = shutil.which("node")
    if not node:
        return {"available": True, "ok": False, "error": "node not found in PATH"}
    proc = subprocess.run(
        [node, str(doctor_script), "doctor"],
        check=False,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        timeout=20,
    )
    return {
        "available": True,
        "ok": proc.returncode == 0,
        "returncode": proc.returncode,
        "summary": (proc.stdout or proc.stderr).strip()[:600],
    }


def _inspect_mcp_config_drift(gemini_home: Path) -> list[str]:
    """Return MCP server names defined in legacy antigravity/mcp_config.json but missing from config/mcp_config.json."""
    active_path = gemini_home / "config" / "mcp_config.json"
    legacy_path = gemini_home / "antigravity" / "mcp_config.json"
    if not legacy_path.is_file():
        return []
    try:
        legacy_obj = json.loads(legacy_path.read_text(encoding="utf-8"))
        legacy_servers = legacy_obj.get("mcpServers") if isinstance(legacy_obj, dict) else {}
    except Exception:
        return []
    if not isinstance(legacy_servers, dict) or not legacy_servers:
        return []
    active_servers: dict[str, Any] = {}
    if active_path.is_file():
        try:
            active_obj = json.loads(active_path.read_text(encoding="utf-8"))
            if isinstance(active_obj, dict) and isinstance(active_obj.get("mcpServers"), dict):
                active_servers = active_obj["mcpServers"]
        except Exception:
            active_servers = {}
    return sorted(k for k in legacy_servers if k not in active_servers)


def antigravity_doctor(
    *,
    gemini_home: Path | None = None,
    agents_home: Path | None = None,
    root: Path | None = None,
    agy_bin: str | None = None,
    days: int = 7,
    since: str | None = None,
    since_last_optimization: bool = False,
    run_plugin_doctor: bool = True,
) -> dict[str, Any]:
    base = root or flow_root()
    ghome = (gemini_home or default_gemini_home()).resolve()
    ahome = (agents_home or default_agents_home(ghome)).resolve()
    manifest = load_baseline_manifest(base)
    markers = manifest["managed_markers"]
    budgets = manifest["rule_budgets"]

    agy_exec = agy_bin or shutil.which("agy")
    config_path = ghome / "config" / "config.json"
    config_data: dict[str, Any] = {}
    if config_path.is_file():
        try:
            parsed = json.loads(config_path.read_text(encoding="utf-8"))
            if isinstance(parsed, dict):
                config_data = parsed
        except Exception:
            config_data = {}

    plugins_cfg = config_data.get("plugins") if isinstance(config_data.get("plugins"), dict) else {}
    plugins_dir = ghome / "config" / "plugins"
    discovered_plugins: set[str] = set()
    if plugins_dir.is_dir():
        for entry in plugins_dir.iterdir():
            if entry.is_dir() and (entry / "plugin.json").is_file():
                discovered_plugins.add(entry.name)
    enabled_set = {
        k for k, v in plugins_cfg.items() if isinstance(v, dict) and v.get("enabled", True)
    }
    for pid in discovered_plugins:
        if pid not in plugins_cfg:
            enabled_set.add(pid)
    enabled_plugins = sorted(enabled_set)
    disabled_plugins = sorted(
        k for k, v in plugins_cfg.items() if isinstance(v, dict) and not v.get("enabled", True)
    )

    agy_fast_dir = ghome / "config" / "plugins" / "agy-fast"
    agy_fast_installed = (agy_fast_dir / "plugin.json").is_file()
    agy_fast_enabled = _is_plugin_enabled(plugins_cfg, "agy-fast", agy_fast_installed)
    agy_fast_version = _read_plugin_version(agy_fast_dir) if agy_fast_installed else None
    agy_fast_entry = next((p for p in manifest["plugins"] if p.get("id") == "agy-fast"), {})
    agy_fast_bundled_rel = agy_fast_entry.get("bundled_path")
    agy_fast_bundled_version = (
        _read_plugin_version(base / agy_fast_bundled_rel) if agy_fast_bundled_rel else None
    )
    iv = _parse_semver(agy_fast_version)
    bv = _parse_semver(agy_fast_bundled_version)
    agy_fast_outdated = bool(agy_fast_installed and iv is not None and bv is not None and iv < bv)
    agy_fast_doctor = (
        _run_agy_fast_doctor(agy_fast_dir / "scripts" / "install.mjs")
        if run_plugin_doctor and agy_fast_installed
        else {"available": agy_fast_installed, "ok": None}
    )

    codex_sup_dir = ghome / "config" / "plugins" / "codex-supervisor"
    codex_sup_manifest = codex_sup_dir / "plugin.json"
    codex_supervisor_installed = codex_sup_manifest.is_file()
    codex_supervisor_enabled = _is_plugin_enabled(plugins_cfg, "codex-supervisor", codex_supervisor_installed)
    codex_supervisor_version = _read_plugin_version(codex_sup_dir) if codex_supervisor_installed else None
    codex_sup_entry = next((p for p in manifest["plugins"] if p.get("id") == "codex-supervisor"), {})
    codex_sup_bundled_rel = codex_sup_entry.get("bundled_path")
    codex_supervisor_bundled_version = (
        _read_plugin_version(base / codex_sup_bundled_rel) if codex_sup_bundled_rel else None
    )
    cs_iv = _parse_semver(codex_supervisor_version)
    cs_bv = _parse_semver(codex_supervisor_bundled_version)
    codex_supervisor_outdated = bool(
        codex_supervisor_installed and cs_iv is not None and cs_bv is not None and cs_iv < cs_bv
    )
    codex_supervisor_ctl_present = (
        codex_sup_dir / "skills" / "codex-supervisor" / "scripts" / "codex-ctl.mjs"
    ).is_file()

    host_home = ghome.parent
    gemini_app_installed = _is_gemini_app_installed(host_home)
    gemini_sup_dir = ghome / "config" / "plugins" / "gemini-supervisor"
    gemini_supervisor_installed = (gemini_sup_dir / "plugin.json").is_file()
    gemini_supervisor_enabled = _is_plugin_enabled(plugins_cfg, "gemini-supervisor", gemini_supervisor_installed)
    gemini_supervisor_version = _read_plugin_version(gemini_sup_dir) if gemini_supervisor_installed else None
    gemini_sup_entry = next((p for p in manifest["plugins"] if p.get("id") == "gemini-supervisor"), {})
    gemini_sup_bundled_rel = gemini_sup_entry.get("bundled_path")
    gemini_supervisor_bundled_version = (
        _read_plugin_version(base / gemini_sup_bundled_rel) if gemini_sup_bundled_rel else None
    )
    gs_iv = _parse_semver(gemini_supervisor_version)
    gs_bv = _parse_semver(gemini_supervisor_bundled_version)
    gemini_supervisor_outdated = bool(
        gemini_supervisor_installed and gs_iv is not None and gs_bv is not None and gs_iv < gs_bv
    )
    gemini_supervisor_ctl_present = (
        gemini_sup_dir / "skills" / "gemini-supervisor" / "scripts" / "gemini-ctl.mjs"
    ).is_file()
    gemini_ax_dispatcher_ready = _read_gemini_ax_dispatcher_ready(host_home) if gemini_app_installed else False
    gemini_supervisor_default_model = _read_gemini_supervisor_default_model(host_home)
    gemini_supervisor_ready = bool(
        gemini_app_installed
        and gemini_supervisor_enabled
        and gemini_supervisor_ctl_present
        and gemini_ax_dispatcher_ready
    )
    codex_supervisor_ready = bool(codex_supervisor_enabled and codex_supervisor_ctl_present)
    if gemini_supervisor_ready:
        effective_backend_executor = "gemini-supervisor"
        codex_supervisor_mode = "explicit_or_fallback"
    elif codex_supervisor_ready:
        effective_backend_executor = "codex-supervisor"
        codex_supervisor_mode = "proactive_default"
    else:
        effective_backend_executor = "local"
        codex_supervisor_mode = "unavailable"

    # Rules status
    rules_state: dict[str, Any] = {}
    for rule in manifest["rules"]:
        target = ghome / rule["target_rel"]
        tpl = (base / rule["template_path"]).read_text(encoding="utf-8")
        if target.is_file():
            content = target.read_text(encoding="utf-8")
            action, _, overlap = merge_managed_block(
                content,
                tpl,
                start_marker=markers["start"],
                end_marker=markers["end"],
            )
            has_markers = markers["start"] in content and markers["end"] in content
            rules_state[rule["id"]] = {
                "path": str(target),
                "present": True,
                "bytes": target.stat().st_size,
                "managed_markers": has_markers,
                "sync_status": action,
                "overlapping_headings": overlap,
            }
        else:
            rules_state[rule["id"]] = {
                "path": str(target),
                "present": False,
                "bytes": 0,
                "managed_markers": False,
                "sync_status": "missing",
                "overlapping_headings": [],
            }

    # Global skills & duplicate check (scoped strictly to AntiGravity's own ~/.gemini/config/skills;
    # never flag or recommend deleting cross-harness shared skills under ~/.agents/skills)
    skills_dir = ghome / "config" / "skills"
    installed_skills = sorted(p.name for p in skills_dir.iterdir()) if skills_dir.is_dir() else []
    duplicates: list[dict[str, Any]] = []
    for dup in manifest.get("avoid_duplicates", []):
        if dup["plugin_id"] not in enabled_plugins:
            continue
        candidate = skills_dir / dup["skill_id"]
        if candidate.exists() or candidate.is_symlink():
            duplicates.append({**dup, "paths": [str(candidate)]})

    impeccable_shared = (ahome / "skills" / "impeccable").exists()
    impeccable_installed = (skills_dir / "impeccable").exists()
    swarm_skill_installed = (skills_dir / "swarm-code-worker-brief" / "SKILL.md").is_file()
    required_bundled_skills = [
        s["id"]
        for s in manifest["skills"]
        if s.get("source") == "bundled_template" and s.get("required", True)
    ]
    missing_bundled_skills = [
        sid for sid in required_bundled_skills if not (skills_dir / sid / "SKILL.md").is_file()
    ]

    # Optional weekly audit sidecar & PreToolUse guard
    audit_cfg = manifest["optional_weekly_audit"]
    sidecar_path = ghome / "config" / "sidecars" / audit_cfg["sidecar_id"] / "sidecar.json"
    audit_script_path = ghome / audit_cfg["script_target_rel"]

    guard_cfg = manifest.get("optional_pretool_guard") if isinstance(manifest.get("optional_pretool_guard"), dict) else {}
    guard_script_path = (ghome / guard_cfg["script_target_rel"]) if guard_cfg.get("script_target_rel") else None
    hooks_json_path = (ghome / guard_cfg["hooks_target_rel"]) if guard_cfg.get("hooks_target_rel") else (ghome / "config" / "hooks.json")
    hooks_valid = True
    hooks_error: str | None = None
    hooks_data: dict[str, Any] = {}
    if hooks_json_path.is_file():
        try:
            parsed_hooks = json.loads(hooks_json_path.read_text(encoding="utf-8"))
            if isinstance(parsed_hooks, dict):
                hooks_data = parsed_hooks
            else:
                hooks_valid = False
                hooks_error = f"Global hooks.json at {hooks_json_path} must be a JSON object."
        except Exception as exc:
            hooks_valid = False
            hooks_error = f"Global hooks.json at {hooks_json_path} has invalid JSON: {exc}"
    pretool_guard_present = bool(
        guard_cfg
        and guard_script_path is not None
        and guard_script_path.is_file()
        and hooks_json_path.is_file()
        and hooks_valid
        and guard_cfg.get("hook_id") in hooks_data
    )

    rule_budgets = _inspect_rule_budgets(ghome, budgets["per_file_bytes_cap"], budgets["warn_bytes"])
    rule_budget_health = (
        "over_cap"
        if any(r["status"] == "over_cap" for r in rule_budgets)
        else ("warn" if any(r["status"] == "warn" for r in rule_budgets) else "ok")
    )

    telemetry = inspect_recent_telemetry(
        ghome,
        days,
        since=since,
        since_last_optimization=since_last_optimization,
    )
    mcp_drift = _inspect_mcp_config_drift(ghome)
    shared_web_skill_present = (ahome / "skills" / "modern-web-guidance" / "SKILL.md").is_file()
    shared_web_overlap = ("modern-web-guidance-plugin" in enabled_plugins) and shared_web_skill_present

    findings: list[str] = []
    recommended_actions: list[str] = []
    if hooks_error:
        findings.append(hooks_error)
    if not agy_fast_installed:
        findings.append("Core plugin 'agy-fast' is not installed.")
        if agy_fast_bundled_rel:
            recommended_actions.append(
                "Install bundled agy-fast via `python3 scripts/opl_workflow.py antigravity apply --json` or use its official installer."
            )
        else:
            agy_install_cmd = agy_fast_entry.get("install_command") or "python3 scripts/opl_workflow.py antigravity apply --install-plugins --json"
            recommended_actions.append(
                f"Install upstream 'agy-fast' via `{agy_install_cmd}` (or pass `--install-plugins`)."
            )
    elif not agy_fast_enabled:
        findings.append("Core plugin 'agy-fast' is installed but disabled in config.json.")
        recommended_actions.append("Enable 'agy-fast' in AntiGravity Plugins Manager or `agy plugin enable agy-fast`.")
    elif (ghome / "config/plugins/agy-fast/rules/AGENTS.local.md").is_file() and (
        manifest["managed_markers"]["start"]
        in (ghome / "config/plugins/agy-fast/rules/AGENTS.local.md").read_text(encoding="utf-8", errors="ignore")
    ):
        findings.append("Retired managed agy-fast rules/AGENTS.local.md is still present (now consolidated into GEMINI.md).")
        recommended_actions.append("Run `python3 scripts/opl_workflow.py antigravity apply --json` to retire managed rules/AGENTS.local.md.")

    if agy_fast_installed and agy_fast_outdated:
        findings.append(
            f"Core plugin 'agy-fast' is at {agy_fast_version}, behind bundled baseline {agy_fast_bundled_version}."
        )
        recommended_actions.append(
            f"Run `python3 scripts/opl_workflow.py antigravity apply --json` to upgrade bundled agy-fast to {agy_fast_bundled_version}."
        )

    if not rules_state["global_gemini_rules"]["present"]:
        findings.append("Global GEMINI.md baseline is missing.")
        recommended_actions.append("Run `python3 scripts/opl_workflow.py antigravity apply --json` to create GEMINI.md.")
    elif rules_state["global_gemini_rules"]["sync_status"] == "append_managed_block":
        findings.append("Global GEMINI.md does not yet include the OPL Flow AntiGravity baseline block.")
        recommended_actions.append("Run `python3 scripts/opl_workflow.py antigravity apply --json` to append the managed block safely.")

    for sid in missing_bundled_skills:
        findings.append(f"Bundled global Skill '{sid}' is not installed.")
    if missing_bundled_skills:
        recommended_actions.append("Run `python3 scripts/opl_workflow.py antigravity apply --json` to install bundled global skills.")

    for dup in duplicates:
        paths_str = ", ".join(dup.get("paths") or [str(skills_dir / dup["skill_id"])])
        findings.append(
            f"Duplicate web guidance detected: skill '{dup['skill_id']}' ({paths_str}) exists while plugin '{dup['plugin_id']}' is enabled."
        )
        for dup_path in dup.get("paths") or [str(skills_dir / dup["skill_id"])]:
            recommended_actions.append(
                f"Remove the standalone skill/symlink at {dup_path} to avoid double-loading."
            )

    if codex_supervisor_installed and not codex_supervisor_enabled:
        findings.append("Optional plugin 'codex-supervisor' is installed but disabled in config.json.")
        recommended_actions.append(
            "Enable 'codex-supervisor' in AntiGravity Plugins Manager or `agy plugin enable codex-supervisor` when Codex delegation/fallback is needed."
        )
    elif not codex_supervisor_installed and shutil.which("codex"):
        if codex_sup_bundled_rel:
            recommended_actions.append(
                "Optional: install bundled 'codex-supervisor' via `python3 scripts/opl_workflow.py antigravity apply --json` for Codex delegation/fallback."
            )
        else:
            codex_install_cmd = codex_sup_entry.get("install_command") or "python3 scripts/opl_workflow.py antigravity apply --install-plugins --json"
            recommended_actions.append(
                f"Optional: install upstream 'codex-supervisor' via `{codex_install_cmd}` (or pass `--install-plugins`) for Codex delegation/fallback."
            )

    if codex_supervisor_installed and codex_supervisor_outdated:
        findings.append(
            f"Optional plugin 'codex-supervisor' is at {codex_supervisor_version}, behind bundled baseline {codex_supervisor_bundled_version}."
        )
        recommended_actions.append(
            f"Run `python3 scripts/opl_workflow.py antigravity apply --json` to upgrade bundled codex-supervisor to {codex_supervisor_bundled_version}."
        )

    if gemini_app_installed:
        if gemini_supervisor_installed and not gemini_supervisor_enabled:
            findings.append("Plugin 'gemini-supervisor' is installed on a Gemini.app host but disabled in config.json.")
            recommended_actions.append(
                "Enable 'gemini-supervisor' in AntiGravity Plugins Manager or `agy plugin enable gemini-supervisor` to route backend tasks to Gemini.app Task mode."
            )
        elif not gemini_supervisor_installed:
            recommended_actions.append(
                "Run `python3 scripts/opl_workflow.py antigravity apply --json` to install bundled 'gemini-supervisor' for Gemini.app Task mode delegation."
            )
        elif gemini_supervisor_outdated:
            findings.append(
                f"Plugin 'gemini-supervisor' is at {gemini_supervisor_version}, behind bundled baseline {gemini_supervisor_bundled_version}."
            )
            recommended_actions.append(
                f"Run `python3 scripts/opl_workflow.py antigravity apply --json` to upgrade bundled gemini-supervisor to {gemini_supervisor_bundled_version}."
            )
        elif gemini_supervisor_enabled and not gemini_ax_dispatcher_ready:
            recommended_actions.append(
                "Ensure OPL Fleet Bridge.app is running with Accessibility granted so gemini-supervisor can dispatch to Gemini.app Task mode without stealing focus."
            )

    if impeccable_shared and not impeccable_installed:
        recommended_actions.append(
            "Run `python3 scripts/opl_workflow.py antigravity apply --json` to link shared ~/.agents/skills/impeccable."
        )

    for row in rule_budgets:
        if row["status"] != "ok":
            findings.append(f"Rule file {row['label']} is {row['bytes']} B ({row['status']} vs 24KB cap).")

    if mcp_drift:
        drift_str = ", ".join(mcp_drift)
        findings.append(
            f"MCP config drift: server(s) [{drift_str}] exist in antigravity/mcp_config.json but are missing from active config/mcp_config.json."
        )
        recommended_actions.append(
            f"Mirror [{drift_str}] into {ghome / 'config' / 'mcp_config.json'} so AntiGravity loads them in active sessions."
        )

    if shared_web_overlap:
        findings.append(
            "Both 'modern-web-guidance-plugin' and shared 'modern-web-guidance' skill are active (duplicate prompt injection)."
        )
        recommended_actions.append(
            "Run `agy plugin disable modern-web-guidance-plugin` so AntiGravity reuses the shared skill without deleting cross-harness files."
        )

    errs = telemetry.get("errors") or {}
    if int(errs.get("api_retry_error") or 0) >= 100 or int(errs.get("stream_idle_timeout") or 0) >= 15:
        findings.append(
            f"Elevated network retry/timeout rate in telemetry (api_retry_error={errs.get('api_retry_error', 0)}, stream_idle_timeout={errs.get('stream_idle_timeout', 0)}): check NetFleet / proxy egress routing."
        )

    baseline_degraded = (
        not agy_fast_enabled
        or not rules_state["global_gemini_rules"]["present"]
        or bool(missing_bundled_skills)
        or bool(duplicates)
    )

    return {
        "schema": "opl_flow_antigravity_doctor.v1",
        "gemini_home": str(ghome),
        "status": "degraded" if baseline_degraded else "ready",
        "planes": {
            "runtime_surface": {
                "agy_cli": agy_exec,
                "config_json_present": config_path.is_file(),
                "enabled_plugins": enabled_plugins,
                "disabled_plugins": disabled_plugins,
            },
            "experience_baseline": {
                "status": "degraded" if baseline_degraded else "ready",
                "agy_fast_installed": agy_fast_installed,
                "agy_fast_enabled": agy_fast_enabled,
                "agy_fast_version": agy_fast_version,
                "agy_fast_bundled_version": agy_fast_bundled_version,
                "agy_fast_outdated": agy_fast_outdated,
                "agy_fast_doctor": agy_fast_doctor,
                "rules": rules_state,
                "swarm_code_worker_brief_installed": swarm_skill_installed,
                "missing_bundled_skills": missing_bundled_skills,
                "duplicates": duplicates,
            },
            "optional_enhancements": {
                "modern_web_guidance_plugin_enabled": "modern-web-guidance-plugin" in enabled_plugins,
                "shared_web_skill_overlap": shared_web_overlap,
                "mcp_config_drift": mcp_drift,
                "codex_supervisor_installed": codex_supervisor_installed,
                "codex_supervisor_enabled": codex_supervisor_enabled,
                "codex_supervisor_version": codex_supervisor_version,
                "codex_supervisor_bundled_version": codex_supervisor_bundled_version,
                "codex_supervisor_outdated": codex_supervisor_outdated,
                "codex_supervisor_ctl_present": codex_supervisor_ctl_present,
                "codex_supervisor_mode": codex_supervisor_mode,
                "gemini_app_installed": gemini_app_installed,
                "gemini_supervisor_installed": gemini_supervisor_installed,
                "gemini_supervisor_enabled": gemini_supervisor_enabled,
                "gemini_supervisor_version": gemini_supervisor_version,
                "gemini_supervisor_bundled_version": gemini_supervisor_bundled_version,
                "gemini_supervisor_outdated": gemini_supervisor_outdated,
                "gemini_supervisor_ctl_present": gemini_supervisor_ctl_present,
                "gemini_ax_dispatcher_ready": gemini_ax_dispatcher_ready,
                "gemini_supervisor_default_model": gemini_supervisor_default_model,
                "gemini_supervisor_ready": gemini_supervisor_ready,
                "effective_backend_executor": effective_backend_executor,
                "impeccable_installed": impeccable_installed,
                "impeccable_shared_available": impeccable_shared,
                "pretool_guard_present": pretool_guard_present,
                "hooks_json_valid": hooks_valid,
                "weekly_audit_sidecar_present": sidecar_path.is_file(),
                "weekly_audit_script_present": audit_script_path.is_file(),
            },
            "rule_budget_health": {
                "status": rule_budget_health,
                "cap_bytes": budgets["per_file_bytes_cap"],
                "warn_bytes": budgets["warn_bytes"],
                "files": rule_budgets,
            },
        },
        "installed_global_skills": installed_skills,
        "telemetry": telemetry,
        "findings": findings,
        "recommended_actions": recommended_actions,
    }


def _is_gemini_app_installed(home_dir: Path | None = None) -> bool:
    """Return True when Gemini.app is installed on macOS."""
    if sys.platform != "darwin":
        return False
    base_home = home_dir or Path.home()
    return any(
        candidate.is_dir()
        for candidate in (Path("/Applications/Gemini.app"), base_home / "Applications" / "Gemini.app")
    )


def _read_gemini_ax_dispatcher_ready(home_dir: Path) -> bool:
    """Return True when OPL Fleet Bridge's Gemini AX dispatcher is live and AX-trusted."""
    state_path = home_dir / ".local" / "state" / "opl-fleet" / "host" / "gemini-dispatcher-state.json"
    if not state_path.is_file():
        return False
    try:
        data = json.loads(state_path.read_text(encoding="utf-8"))
        return isinstance(data, dict) and data.get("is_running") is True and data.get("accessibility_trusted") is True
    except Exception:
        return False


def _read_gemini_supervisor_default_model(home_dir: Path) -> str:
    """Return persisted default model for gemini-supervisor (defaults to 'carbon')."""
    cfg_path = home_dir / ".local" / "state" / "opl-fleet" / "gemini-supervisor" / "config.json"
    if not cfg_path.is_file():
        return "carbon"
    try:
        data = json.loads(cfg_path.read_text(encoding="utf-8"))
        val = data.get("default_model") if isinstance(data, dict) else None
        return val.strip().lower() if isinstance(val, str) and val.strip() else "carbon"
    except Exception:
        return "carbon"


def _is_plugin_enabled(plugins_cfg: dict[str, Any], plugin_id: str, installed: bool) -> bool:
    """Return True when a plugin is installed and not disabled in config.json."""
    return installed and (
        plugin_id not in plugins_cfg
        or bool(isinstance(plugins_cfg.get(plugin_id), dict) and plugins_cfg[plugin_id].get("enabled", True))
    )


def _read_plugin_version(plugin_dir: Path) -> str | None:
    """Safely read the version string from plugin_dir/plugin.json."""
    manifest_path = plugin_dir / "plugin.json"
    if not manifest_path.is_file():
        return None
    try:
        data = json.loads(manifest_path.read_text(encoding="utf-8"))
        ver = data.get("version") if isinstance(data, dict) else None
        return ver.strip() if isinstance(ver, str) and ver.strip() else None
    except Exception:
        return None


def _parse_semver(version: str | None) -> tuple[int, ...] | None:
    """Parse a semver-like version string (e.g. 'v0.3.5') into an integer tuple."""
    if not isinstance(version, str):
        return None
    core = version.strip().lstrip("vV").split("+", 1)[0].split("-", 1)[0]
    if not core:
        return None
    parts = core.split(".")
    if not all(part.isdigit() for part in parts):
        return None
    return tuple(int(part) for part in parts)


def _non_interactive_git_env(gemini_home: Path) -> dict[str, str]:
    return {
        **os.environ,
        "GEMINI_HOME": str(gemini_home),
        "GIT_TERMINAL_PROMPT": "0",
        "GCM_INTERACTIVE": "never",
    }


def _clone_plugin_repo(
    git_bin: str,
    repo_url: str,
    dest: Path,
    env: dict[str, str],
) -> dict[str, Any] | None:
    """Shallow-clone a plugin repo non-interactively; returns error receipt or None."""
    try:
        clone = subprocess.run(
            [git_bin, "clone", "--depth", "1", repo_url, str(dest)],
            env=env,
            check=False,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            timeout=90,
        )
    except subprocess.TimeoutExpired as exc:
        return {"status": "failed", "step": "git_clone", "stderr": f"git clone timed out: {exc}"}
    if clone.returncode != 0:
        return {"status": "failed", "step": "git_clone", "stderr": clone.stderr.strip()[:400]}
    return None


def _enable_plugin_in_config(gemini_home: Path, plugin_id: str) -> None:
    cfg_path = gemini_home / "config" / "config.json"
    data = json.loads(cfg_path.read_text(encoding="utf-8")) if cfg_path.is_file() else {}
    if not isinstance(data, dict) or not isinstance(data.get("plugins", {}), dict):
        raise ValueError(f"expected an object and optional plugins object in {cfg_path}")
    plugins = data.setdefault("plugins", {})
    entry = plugins.get(plugin_id, {})
    if not isinstance(entry, dict):
        raise ValueError(f"expected an object for plugin {plugin_id} in {cfg_path}")
    entry["enabled"] = True
    plugins[plugin_id] = entry
    atomic_write_text(cfg_path, json.dumps(data, ensure_ascii=False, indent=2) + "\n")


def _install_bundled_plugin(bundled: Path, target_dir: Path) -> dict[str, Any]:
    target_dir.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".opl-flow-", dir=target_dir.parent) as staging:
        payload = Path(staging) / "plugin"
        shutil.copytree(bundled, payload)
        payload.rename(target_dir)
    return {"status": "installed", "source": "bundled_payload", "path": str(target_dir)}


def _upgrade_bundled_plugin(bundled: Path, target_dir: Path, *, maybe_backup: Any = None) -> dict[str, Any]:
    """Overlay updated bundled files onto target_dir while preserving user mcp_config.json and local state."""
    from_version = _read_plugin_version(target_dir)
    to_version = _read_plugin_version(bundled)
    updated_files: list[str] = []
    for src in sorted(p for p in bundled.rglob("*") if p.is_file()):
        rel = src.relative_to(bundled)
        rel_posix = rel.as_posix()
        dst = target_dir / rel
        if rel_posix == "mcp_config.json" and dst.is_file():
            continue
        src_bytes = src.read_bytes()
        if dst.is_file() and dst.read_bytes() == src_bytes:
            continue
        if dst.is_file() and maybe_backup is not None:
            maybe_backup(dst)
        dst.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp_name = tempfile.mkstemp(prefix=".opl-flow-upg-", dir=dst.parent)
        tmp_path = Path(tmp_name)
        try:
            with os.fdopen(fd, "wb") as fh:
                fh.write(src_bytes)
            shutil.copymode(src, tmp_path)
            os.replace(tmp_path, dst)
        except Exception:
            tmp_path.unlink(missing_ok=True)
            raise
        updated_files.append(rel_posix)
    return {
        "status": "upgraded",
        "source": "bundled_payload",
        "path": str(target_dir),
        "from_version": from_version,
        "to_version": to_version,
        "updated_files": updated_files,
    }


def _install_agy_fast_plugin(gemini_home: Path, source: str) -> dict[str, Any]:
    git_bin = shutil.which("git")
    node_bin = shutil.which("node")
    if not git_bin or not node_bin:
        return {"status": "failed", "reason": "git and node are required to install agy-fast"}
    env = _non_interactive_git_env(gemini_home)
    with tempfile.TemporaryDirectory(prefix="opl-flow-agy-fast-") as tmp_dir:
        err = _clone_plugin_repo(git_bin, source, Path(tmp_dir), env)
        if err:
            return err
        inst = subprocess.run(
            [node_bin, str(Path(tmp_dir) / "scripts" / "install.mjs"), "install"],
            env=env,
            check=False,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            timeout=60,
        )
        if inst.returncode != 0:
            return {"status": "failed", "step": "install", "stderr": (inst.stderr or inst.stdout).strip()[:400]}
        return {"status": "installed", "output": inst.stdout.strip()[:400]}


def _install_codex_supervisor_plugin(gemini_home: Path, source: str) -> dict[str, Any]:
    git_bin = shutil.which("git")
    if not git_bin:
        return {"status": "failed", "reason": "git is required to install codex-supervisor"}
    plugins_dir = gemini_home / "config" / "plugins"
    plugins_dir.mkdir(parents=True, exist_ok=True)
    target_dir = plugins_dir / "codex-supervisor"
    if target_dir.exists() and not (target_dir / "plugin.json").is_file():
        return {
            "status": "failed",
            "step": "precheck",
            "stderr": f"target directory already exists without plugin.json: {target_dir}",
        }
    env = _non_interactive_git_env(gemini_home)
    err = _clone_plugin_repo(git_bin, source, target_dir, env)
    if err:
        return err
    return {"status": "installed", "path": str(target_dir)}


def _build_weekly_audit_sidecar(
    *,
    gemini_home: Path,
    script_path: Path,
    cron_tz: str,
    schedule: str,
    display_name: str,
    auto_optimize: bool = False,
) -> dict[str, Any]:
    doctor_script = gemini_home / "config/plugins/agy-fast/scripts/install.mjs"
    bench_script = gemini_home / "config/plugins/agy-fast/dist/benchmark.mjs"
    gemini_md = gemini_home / "GEMINI.md"
    config_json = gemini_home / "config/config.json"
    mcp_config_json = gemini_home / "config/mcp_config.json"
    baseline_json = gemini_home / BASELINE_STATE_REL
    agy_rules = gemini_home / "config/plugins/agy-fast/rules/AGENTS.md"
    flow_repo = flow_root()
    workflow_py = flow_repo / "scripts" / "opl_workflow.py"
    if auto_optimize:
        prompt = (
            "Run the weekly AntiGravity workflow audit AND autonomously apply safe, verified optimizations on this machine, "
            "then synchronize sanitized general improvements back to OPL Flow.\n"
            "Run each read-only probe as a separate run_command call (never chain with &&) so allowlists match:\n"
            f"1. `python3 {script_path} --since-last-optimization --days 7`\n"
            f"2. `node {doctor_script} doctor`\n"
            f"3. `node {bench_script} analyze --local --recent 40 --split-usage`\n"
            "4. `gh release list -R INK-Q/agy-fast --limit 5`\n"
            f"5. Read `{gemini_md}`, `{config_json}`, `{mcp_config_json}`, `{baseline_json}`, and `{agy_rules}` (if present) to verify rule budgets (<24KB) and active plugins, and search official Google Antigravity / agy-fast updates.\n"
            "6. Back up targets before editing and apply only evidence-backed low-risk fixes locally (e.g., removing duplicate skills in `~/.gemini/config/skills`, fixing MCP drift, trimming managed baseline noise, updating bundled plugins); route any historical session cleanup through `agent-session-vault` rather than ad-hoc deletion.\n"
            f"7. Sync reusable, sanitized general workflow improvements into `{flow_repo}` using an isolated git worktree (never commit secrets/personal paths/hosts), run `python3 scripts/verify.py core`, open a PR, wait for required CI (`mergeStateStatus: CLEAN`), merge with `gh pr merge --merge --delete-branch` (never `--admin`), pull `main`, and remove the worktree.\n"
            f"8. Refresh the optimization anchor with `python3 {workflow_py} antigravity stamp-baseline --note \"weekly auto-optimization\"`.\n"
            "Output a concise Chinese scorecard covering telemetry delta, local changes applied, OPL Flow PR link, and any remaining high-risk items awaiting approval."
        )
        access_grants = [
            f"command(python3 {script_path})",
            f"command(python3 {workflow_py})",
            "command(python3 scripts/verify.py core)",
            f"command(node {doctor_script} doctor)",
            f"command(node {bench_script} analyze)",
            "command(gh release list)",
            "command(git -C)",
            "command(git status)",
            "command(git diff)",
            "command(git add)",
            "command(git commit)",
            "command(git push)",
            "command(git pull)",
            "command(git worktree)",
            "command(gh pr create)",
            "command(gh pr checks)",
            "command(gh pr view)",
            "command(gh pr merge --merge --delete-branch)",
            f"read_file({gemini_md})",
            f"write_file({gemini_md})",
            f"read_file({config_json})",
            f"write_file({config_json})",
            f"read_file({mcp_config_json})",
            f"write_file({mcp_config_json})",
            f"read_file({baseline_json})",
            f"write_file({baseline_json})",
            f"read_file({agy_rules})",
            f"read_file({flow_repo})",
            f"write_file({flow_repo})",
        ]
        description = (
            f"Runs on '{schedule}' ({cron_tz}) to audit AntiGravity telemetry, apply safe local optimizations, "
            "and sync sanitized improvements back to OPL Flow."
        )
        workspace_uris = [flow_repo.as_uri()]
    else:
        prompt = (
            "Run a strictly read-only weekly AntiGravity environment audit and community practice review. "
            "Do NOT modify local configuration, rules, or plugins, and do NOT open GitHub issues/PRs automatically. "
            "Measure telemetry starting from the previous workflow optimization timestamp recorded in "
            f"`{baseline_json}` (via `--since-last-optimization`, falling back to `--days 7` when absent). "
            "Run each read-only command as a separate run_command call (never chain with &&) so minimal allowlists match:\n"
            f"1. `python3 {script_path} --since-last-optimization --days 7`\n"
            f"2. `node {doctor_script} doctor`\n"
            f"3. `node {bench_script} analyze --local --recent 40 --split-usage`\n"
            "4. `gh release list -R INK-Q/agy-fast --limit 5`\n"
            f"5. Read `{gemini_md}`, `{config_json}`, `{mcp_config_json}`, `{baseline_json}`, and `{agy_rules}` (if present) to verify rule budgets (<24KB) and active plugins.\n"
            "6. Search the web for recent official Google Antigravity and agy-fast updates, filtering out outdated hacks.\n"
            "Output a concise scorecard and at most 3-5 prioritized proposals (keep / tune / remove / upstream) awaiting user approval. "
            "Keep any historical session cleanup proposal routed through a unified restorable archive (e.g., agent-session-vault, never ad-hoc per-client tarballs or deletion), "
            f"and upon approval synchronize sanitized general workflow improvements back to opl-flow before refreshing `{baseline_json}`."
        )
        access_grants = [
            f"command(python3 {script_path})",
            f"command(node {doctor_script} doctor)",
            f"command(node {bench_script} analyze)",
            "command(gh release list)",
            f"read_file({gemini_md})",
            f"read_file({config_json})",
            f"read_file({mcp_config_json})",
            f"read_file({baseline_json})",
            f"read_file({agy_rules})",
        ]
        description = (
            f"Runs on '{schedule}' ({cron_tz}) for a read-only weekly AntiGravity telemetry, "
            "rule-budget, skill/plugin, and upstream practice digest without mutating local configs."
        )
        workspace_uris = []

    perms: dict[str, Any] = {"access_grants": access_grants}
    if workspace_uris:
        perms["workspace_uris"] = workspace_uris
    return {
        "builtin": "schedule",
        "args": [
            f"CRON_TZ={cron_tz} {schedule}",
            "agentapi",
            "new-conversation",
            "--",
            prompt,
        ],
        "restart_policy": "always",
        "display_name": display_name,
        "description": description,
        "agent_permissions": perms,
    }


def _standalone_weekly_audit_script(gemini_home: Path) -> str:
    return (
        "#!/usr/bin/env python3\n"
        '"""Read-only weekly AntiGravity audit entrypoint materialized by OPL Flow."""\n'
        "from __future__ import annotations\n"
        "import argparse, json, sys\n"
        "from pathlib import Path\n\n"
        f"FLOW_SCRIPTS = Path({str(flow_root() / 'scripts')!r})\n"
        "if str(FLOW_SCRIPTS) not in sys.path:\n"
        "    sys.path.insert(0, str(FLOW_SCRIPTS))\n"
        "import opl_antigravity  # noqa: E402\n\n"
        "def main() -> int:\n"
        "    ap = argparse.ArgumentParser()\n"
        "    ap.add_argument('--days', type=int, default=7)\n"
        "    ap.add_argument('--since', default=None)\n"
        "    ap.add_argument('--since-last-optimization', action='store_true')\n"
        "    args = ap.parse_args()\n"
        f"    report = opl_antigravity.antigravity_doctor(gemini_home=Path({str(gemini_home)!r}), days=args.days, since=args.since, since_last_optimization=args.since_last_optimization, run_plugin_doctor=False)\n"
        "    print(json.dumps(report, ensure_ascii=False, indent=2))\n"
        "    return 0\n\n"
        "if __name__ == '__main__':\n"
        "    raise SystemExit(main())\n"
    )


def antigravity_apply(
    *,
    gemini_home: Path | None = None,
    agents_home: Path | None = None,
    root: Path | None = None,
    dry_run: bool = False,
    install_plugins: bool = False,
    with_pretool_guard: bool = False,
    with_weekly_audit: bool = False,
    auto_optimize: bool = False,
    cron_tz: str | None = None,
    schedule: str | None = None,
    run_plugin_doctor: bool = True,
) -> dict[str, Any]:
    base = root or flow_root()
    ghome = (gemini_home or default_gemini_home()).resolve()
    ahome = (agents_home or default_agents_home(ghome)).resolve()
    manifest = load_baseline_manifest(base)
    markers = manifest["managed_markers"]

    ts = datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    backup_root = ghome / ".opl-flow-backups" / ts
    backups: list[str] = []
    actions: list[dict[str, Any]] = []

    def maybe_backup(target: Path) -> None:
        if not dry_run and target.exists() and not target.is_symlink():
            bpath = backup_file(target, ghome, backup_root)
            backups.append(str(bpath))

    # 1. Materialize bundled plugins. Upstream installers are an explicit fallback.
    upstream_installers = {
        "agy-fast": _install_agy_fast_plugin,
        "codex-supervisor": _install_codex_supervisor_plugin,
    }
    planned_plugins: set[str] = set()
    for plugin in manifest["plugins"]:
        pid = plugin["id"]
        if plugin.get("requires_gemini_app") and not _is_gemini_app_installed(ghome.parent):
            continue
        pdir = ghome / "config" / "plugins" / pid
        bundled_path = plugin.get("bundled_path")
        bundled = base / bundled_path if bundled_path else None
        if bundled is not None and not (bundled / "plugin.json").is_file():
            bundled = None
        installer = upstream_installers.get(pid) if install_plugins and plugin.get("source") else None
        entry = {"target": f"plugin:{pid}", "path": str(pdir)}
        if bundled is None and installer is None:
            if (pdir / "plugin.json").is_file():
                actions.append({**entry, "action": "unchanged"})
            continue
        if (pdir / "plugin.json").is_file():
            installed_v = _read_plugin_version(pdir)
            bundled_v = _read_plugin_version(bundled) if bundled is not None else None
            installed_sv = _parse_semver(installed_v)
            bundled_sv = _parse_semver(bundled_v)
            if bundled is not None and installed_sv is not None and bundled_sv is not None and installed_sv < bundled_sv:
                if dry_run:
                    actions.append(
                        {
                            **entry,
                            "action": "would_upgrade",
                            "source": "bundled_payload",
                            "from_version": installed_v,
                            "to_version": bundled_v,
                        }
                    )
                else:
                    try:
                        res = _upgrade_bundled_plugin(bundled, pdir, maybe_backup=maybe_backup)
                    except (OSError, ValueError, subprocess.TimeoutExpired) as exc:
                        res = {"status": "failed", "reason": str(exc)}
                    actions.append({**entry, "action": res["status"], "detail": res})
            else:
                actions.append({**entry, "action": "unchanged"})
        elif pdir.exists() or pdir.is_symlink():
            actions.append({**entry, "action": "failed", "detail": "Plugin directory exists without plugin.json."})
        elif dry_run:
            planned_plugins.add(pid)
            actions.append({**entry, "action": "would_install", "source": "bundled_payload" if bundled else "upstream"})
        else:
            try:
                config = ghome / "config" / "config.json"
                if str(backup_root / "config" / "config.json") not in backups:
                    maybe_backup(config)
                if bundled is not None:
                    res = _install_bundled_plugin(bundled, pdir)
                else:
                    res = installer(ghome, plugin["source"])
                if res["status"] == "installed":
                    _enable_plugin_in_config(ghome, pid)
            except (OSError, ValueError, subprocess.TimeoutExpired) as exc:
                res = {"status": "failed", "reason": str(exc)}
            actions.append({**entry, "action": res["status"], "detail": res})

    # 2. Rules (GEMINI.md + retire legacy managed agy-fast AGENTS.local.md)
    for rule in manifest["rules"]:
        req_plugin = rule.get("requires_plugin")
        if req_plugin:
            plugin_present = (ghome / "config" / "plugins" / req_plugin / "plugin.json").is_file()
            if not plugin_present and req_plugin not in planned_plugins:
                actions.append(
                    {
                        "target": f"rule:{rule['id']}",
                        "action": "skipped_plugin_absent",
                        "requires_plugin": req_plugin,
                        "path": str(ghome / rule["target_rel"]),
                    }
                )
                continue

        target = ghome / rule["target_rel"]
        tpl = (base / rule["template_path"]).read_text(encoding="utf-8")
        existing = target.read_text(encoding="utf-8") if target.is_file() else None
        action, candidate, overlap = merge_managed_block(
            existing,
            tpl,
            start_marker=markers["start"],
            end_marker=markers["end"],
        )
        entry: dict[str, Any] = {
            "target": f"rule:{rule['id']}",
            "action": action,
            "path": str(target),
        }
        if overlap:
            entry["overlapping_headings"] = overlap
            entry["note"] = "Existing unmarked rule already contains overlapping sections; preserved untouched for semantic review."
        elif action != "unchanged" and not dry_run:
            maybe_backup(target)
            atomic_write_text(target, candidate)
        actions.append(entry)

    legacy_local = ghome / "config/plugins/agy-fast/rules/AGENTS.local.md"
    if legacy_local.is_file():
        legacy_text = legacy_local.read_text(encoding="utf-8")
        if markers["start"] in legacy_text and markers["end"] in legacy_text:
            s_idx = legacy_text.index(markers["start"])
            e_idx = legacy_text.index(markers["end"]) + len(markers["end"])
            stripped = (legacy_text[:s_idx] + legacy_text[e_idx:]).strip()
            stripped_no_fm = stripped
            if stripped_no_fm.startswith("---"):
                parts = stripped_no_fm.split("---", 2)
                if len(parts) == 3 and parts[1].strip() == "trigger: always_on":
                    stripped_no_fm = parts[2].strip()
            if not stripped_no_fm:
                if not dry_run:
                    maybe_backup(legacy_local)
                    legacy_local.unlink()
                actions.append({"target": "rule:agy_fast_local_overrides", "action": "removed_retired", "path": str(legacy_local)})
            else:
                cleaned = stripped + "\n"
                if not dry_run:
                    maybe_backup(legacy_local)
                    atomic_write_text(legacy_local, cleaned)
                actions.append({"target": "rule:agy_fast_local_overrides", "action": "stripped_retired_block", "path": str(legacy_local)})

    # 3. Skills (bundled swarm-code-worker-brief + optional impeccable symlink)
    for skill in manifest["skills"]:
        if skill["source"] == "bundled_template":
            target = ghome / skill["target_rel"]
            tpl = (base / skill["template_path"]).read_text(encoding="utf-8")
            existing = target.read_text(encoding="utf-8") if target.is_file() else None
            if existing == tpl:
                actions.append({"target": f"skill:{skill['id']}", "action": "unchanged", "path": str(target)})
            else:
                if not dry_run:
                    maybe_backup(target)
                    atomic_write_text(target, tpl)
                actions.append(
                    {
                        "target": f"skill:{skill['id']}",
                        "action": "create" if existing is None else "update",
                        "path": str(target),
                    }
                )
        elif skill["source"] == "external_owner_or_shared_agents_dir":
            shared_src = ahome / Path(skill["shared_agents_rel"]).relative_to(".agents")
            target = ghome / skill["target_rel"]
            if target.exists() or target.is_symlink():
                actions.append({"target": f"skill:{skill['id']}", "action": "unchanged", "path": str(target)})
            elif shared_src.exists():
                if not dry_run:
                    target.parent.mkdir(parents=True, exist_ok=True)
                    os.symlink(shared_src, target)
                actions.append(
                    {
                        "target": f"skill:{skill['id']}",
                        "action": "symlink_create",
                        "source": str(shared_src),
                        "path": str(target),
                    }
                )
            else:
                actions.append(
                    {
                        "target": f"skill:{skill['id']}",
                        "action": "absent_optional",
                        "install_hint": skill.get("install_hint"),
                    }
                )

    # 4. Optional weekly read-only audit sidecar (never auto-enabled in config.json)
    if with_weekly_audit:
        audit_cfg = manifest["optional_weekly_audit"]
        eff_tz = cron_tz or audit_cfg["default_cron_tz"]
        eff_sched = schedule or audit_cfg["default_schedule"]
        script_path = ghome / audit_cfg["script_target_rel"]
        sidecar_path = ghome / "config" / "sidecars" / audit_cfg["sidecar_id"] / "sidecar.json"

        script_text = _standalone_weekly_audit_script(ghome)
        if script_path.is_file() and script_path.read_text(encoding="utf-8") == script_text:
            actions.append({"target": "weekly_audit:script", "action": "unchanged", "path": str(script_path)})
        else:
            if not dry_run:
                maybe_backup(script_path)
                atomic_write_text(script_path, script_text)
                os.chmod(script_path, 0o755)
            actions.append(
                {
                    "target": "weekly_audit:script",
                    "action": "create" if not script_path.is_file() else "update",
                    "path": str(script_path),
                }
            )

        sidecar_payload = json.dumps(
            _build_weekly_audit_sidecar(
                gemini_home=ghome,
                script_path=script_path,
                cron_tz=eff_tz,
                schedule=eff_sched,
                display_name=audit_cfg["display_name"],
                auto_optimize=auto_optimize,
            ),
            ensure_ascii=False,
            indent=2,
        ) + "\n"
        if sidecar_path.is_file() and sidecar_path.read_text(encoding="utf-8") == sidecar_payload:
            actions.append({"target": "weekly_audit:sidecar", "action": "unchanged", "path": str(sidecar_path), "auto_optimize": auto_optimize})
        else:
            if not dry_run:
                maybe_backup(sidecar_path)
                atomic_write_text(sidecar_path, sidecar_payload)
            actions.append(
                {
                    "target": "weekly_audit:sidecar",
                    "action": "create" if not sidecar_path.is_file() else "update",
                    "path": str(sidecar_path),
                    "auto_optimize": auto_optimize,
                    "auto_enabled": False,
                    "note": "Enable manually in AntiGravity Automations dashboard (sidecar://dashboard).",
                }
            )

    # 5. Optional deterministic PreToolUse guard (safely merges hook_id into config/hooks.json)
    if with_pretool_guard and isinstance(manifest.get("optional_pretool_guard"), dict):
        guard_cfg = manifest["optional_pretool_guard"]
        guard_tpl = (base / guard_cfg["template_path"]).read_text(encoding="utf-8")
        guard_script = ghome / guard_cfg["script_target_rel"]
        existing_guard = guard_script.read_text(encoding="utf-8") if guard_script.is_file() else None
        if existing_guard == guard_tpl:
            actions.append({"target": "pretool_guard:script", "action": "unchanged", "path": str(guard_script)})
        else:
            if not dry_run:
                maybe_backup(guard_script)
                atomic_write_text(guard_script, guard_tpl)
                os.chmod(guard_script, 0o755)
            actions.append(
                {
                    "target": "pretool_guard:script",
                    "action": "create" if existing_guard is None else "update",
                    "path": str(guard_script),
                }
            )

        hooks_path = ghome / guard_cfg["hooks_target_rel"]
        hooks_obj: dict[str, Any] = {}
        hooks_err: str | None = None
        existing_hooks_raw: str | None = None
        if hooks_path.is_file():
            existing_hooks_raw = hooks_path.read_text(encoding="utf-8")
            try:
                parsed_hooks = json.loads(existing_hooks_raw)
                if isinstance(parsed_hooks, dict):
                    hooks_obj = parsed_hooks
                else:
                    hooks_err = "hooks.json root must be a JSON object"
            except Exception as exc:
                hooks_err = f"invalid hooks.json: {exc}"

        if hooks_err:
            actions.append(
                {
                    "target": "pretool_guard:hooks",
                    "action": "merge_required",
                    "path": str(hooks_path),
                    "note": hooks_err,
                }
            )
        else:
            hook_id = guard_cfg["hook_id"]
            rel_script = Path(guard_cfg["script_target_rel"]).relative_to("config").as_posix()
            desired_entry = {
                "PreToolUse": [
                    {
                        "matcher": guard_cfg["matcher"],
                        "hooks": [
                            {
                                "type": "command",
                                "command": f"node ./{rel_script}",
                                "timeout": guard_cfg.get("timeout", 5),
                            }
                        ],
                    }
                ]
            }
            if hooks_obj.get(hook_id) == desired_entry:
                actions.append({"target": "pretool_guard:hooks", "action": "unchanged", "path": str(hooks_path)})
            else:
                merged_hooks = {**hooks_obj, hook_id: desired_entry}
                hooks_payload = json.dumps(merged_hooks, ensure_ascii=False, indent=2) + "\n"
                if not dry_run:
                    maybe_backup(hooks_path)
                    atomic_write_text(hooks_path, hooks_payload)
                actions.append(
                    {
                        "target": "pretool_guard:hooks",
                        "action": "create" if existing_hooks_raw is None else "merge_update",
                        "path": str(hooks_path),
                    }
                )

    readback = antigravity_doctor(
        gemini_home=ghome,
        agents_home=ahome,
        root=base,
        days=0,
        run_plugin_doctor=run_plugin_doctor and not dry_run,
    )
    return {
        "schema": "opl_flow_antigravity_apply_receipt.v1",
        "dry_run": dry_run,
        "gemini_home": str(ghome),
        "backup_dir": str(backup_root) if backups else None,
        "backups": backups,
        "actions": actions,
        "doctor_readback": readback,
    }


def add_antigravity_subparser(subparsers: Any) -> None:
    ag = subparsers.add_parser(
        "antigravity",
        help="inspect or configure the AntiGravity experience baseline",
    )
    ag_sub = ag.add_subparsers(dest="antigravity_action", required=True)

    doc = ag_sub.add_parser("doctor", help="inspect AntiGravity plugins, rules, skills, and telemetry")
    doc.add_argument("--gemini-home", type=Path)
    doc.add_argument("--agents-home", type=Path)
    doc.add_argument("--agy-bin")
    doc.add_argument("--days", type=int, default=7)
    doc.add_argument("--since")
    doc.add_argument("--since-last-optimization", action="store_true")
    doc.add_argument("--skip-plugin-doctor", action="store_true")
    doc.add_argument("--json", action="store_true", help="emit JSON output (default)")

    app = ag_sub.add_parser("apply", help="safely apply the OPL Flow AntiGravity baseline templates")
    app.add_argument("--gemini-home", type=Path)
    app.add_argument("--agents-home", type=Path)
    app.add_argument("--dry-run", action="store_true")
    app.add_argument("--install-plugins", action="store_true", help="allow upstream downloads when a bundled plugin is unavailable")
    app.add_argument("--with-pretool-guard", action="store_true")
    app.add_argument("--with-weekly-audit", action="store_true")
    app.add_argument("--auto-optimize", action="store_true")
    app.add_argument("--tz", dest="cron_tz")
    app.add_argument("--schedule")
    app.add_argument("--skip-plugin-doctor", action="store_true")
    app.add_argument("--json", action="store_true", help="emit JSON output (default)")

    stamp = ag_sub.add_parser("stamp-baseline", help="record the latest workflow optimization baseline timestamp")
    stamp.add_argument("--gemini-home", type=Path)
    stamp.add_argument("--at")
    stamp.add_argument("--note", default="")
    stamp.add_argument("--json", action="store_true", help="emit JSON output (default)")


def dispatch_antigravity(args: argparse.Namespace) -> dict[str, Any]:
    if args.antigravity_action == "doctor":
        return antigravity_doctor(
            gemini_home=args.gemini_home,
            agents_home=args.agents_home,
            agy_bin=args.agy_bin,
            days=args.days,
            since=args.since,
            since_last_optimization=args.since_last_optimization,
            run_plugin_doctor=not args.skip_plugin_doctor,
        )
    if args.antigravity_action == "apply":
        return antigravity_apply(
            gemini_home=args.gemini_home,
            agents_home=args.agents_home,
            dry_run=args.dry_run,
            install_plugins=args.install_plugins,
            with_pretool_guard=args.with_pretool_guard,
            with_weekly_audit=args.with_weekly_audit,
            auto_optimize=args.auto_optimize,
            cron_tz=args.cron_tz,
            schedule=args.schedule,
            run_plugin_doctor=not args.skip_plugin_doctor,
        )
    if args.antigravity_action == "stamp-baseline":
        return stamp_workflow_baseline(
            gemini_home=args.gemini_home,
            at=args.at,
            note=args.note,
        )
    raise ValueError(f"unsupported antigravity action: {args.antigravity_action}")


def main(argv: list[str] | None = None) -> int:
    root_parser = argparse.ArgumentParser(description=__doc__)
    sub = root_parser.add_subparsers(dest="command", required=True)
    add_antigravity_subparser(sub)
    ns = root_parser.parse_args(["antigravity", *(argv if argv is not None else sys.argv[1:])])
    result = dispatch_antigravity(ns)
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
