from __future__ import annotations

import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from unittest import mock

import sys

_SCRIPTS_DIR = Path(__file__).resolve().parents[1] / "scripts"
if str(_SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(_SCRIPTS_DIR))

from fleet import fleet_cli, fleet_common, fleet_dispatch, fleet_reconcile, fleet_sandbox, opl_fleet_client  # noqa: E402


class _FakeCompleted:
    def __init__(self, returncode: int = 0, stdout: str = "", stderr: str = "") -> None:
        self.returncode = returncode
        self.stdout = stdout
        self.stderr = stderr


class FleetSandboxTests(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.fake_home = self.root / "home"
        self.fake_home.mkdir()
        self.workspace = self.root / "work"
        self.workspace.mkdir()
        (self.workspace / "raw").mkdir()
        (self.workspace / "out").mkdir()

    def test_mount_denylist_blocks_sensitive_dirs_ancestors_and_symlinks(self) -> None:
        for rel in (".ssh", ".config", ".config/opl", "Library/Keychains", ".aws", ".gnupg", ".kube", ".docker"):
            sensitive = self.fake_home / rel
            sensitive.mkdir(parents=True, exist_ok=True)
            with self.assertRaises(fleet_common.FleetError) as ctx:
                fleet_sandbox.parse_and_validate_mount_spec(f"{sensitive}:/mnt/bad", readonly=True, home=self.fake_home)
            self.assertEqual(ctx.exception.error_code, "mount_path_forbidden")

        # Ancestor directory containing ~/.ssh must also be blocked
        with self.assertRaises(fleet_common.FleetError) as ctx:
            fleet_sandbox.parse_and_validate_mount_spec(f"{self.fake_home}:/mnt/home", readonly=True, home=self.fake_home)
        self.assertEqual(ctx.exception.error_code, "mount_path_forbidden")

        # Symlink escaping into ~/.ssh must be blocked after realpath()
        link = self.workspace / "sneaky_link"
        link.symlink_to(self.fake_home / ".ssh")
        with self.assertRaises(fleet_common.FleetError) as ctx:
            fleet_sandbox.parse_and_validate_mount_spec(f"{link}:/mnt/link", readonly=True, home=self.fake_home)
        self.assertEqual(ctx.exception.error_code, "mount_path_forbidden")

        # Protected container destination & traversal must be blocked
        with self.assertRaises(fleet_common.FleetError):
            fleet_sandbox.parse_and_validate_mount_spec(f"{self.workspace / 'raw'}:/etc", readonly=True, home=self.fake_home)
        with self.assertRaises(fleet_common.FleetError):
            fleet_sandbox.parse_and_validate_mount_spec(f"{self.workspace / 'raw'}:/data/../etc", readonly=True, home=self.fake_home)

        # Clean workspace mount succeeds and canonicalizes realpath
        ok = fleet_sandbox.parse_and_validate_mount_spec(f"{self.workspace / 'raw'}:/data/raw", readonly=True, home=self.fake_home)
        self.assertEqual(ok.host_path, os.path.realpath(str(self.workspace / "raw")))
        self.assertEqual(ok.container_path, "/data/raw")
        self.assertTrue(ok.readonly)

    def test_normalize_isolation_options_defaults_and_conflicts(self) -> None:
        native = fleet_sandbox.normalize_isolation_options(run_id="r1", timeout_seconds=30, home=self.fake_home)
        self.assertEqual((native.mode, native.network), ("native", "full"))

        sb_none = fleet_sandbox.normalize_isolation_options(
            isolation="sandbox",
            mount_ro=[f"{self.workspace / 'raw'}:/data/raw"],
            mount_rw=[f"{self.workspace / 'out'}:/work/out"],
            profile="opl-sci-core",
            run_id="r2",
            timeout_seconds=60,
            home=self.fake_home,
        )
        self.assertEqual((sb_none.mode, sb_none.network, sb_none.profile), ("sandbox", "none", "opl-sci-core"))
        self.assertEqual(len(sb_none.mounts), 2)

        # Specifying --cap-allow auto-selects gateway-only when --network is omitted
        sb_gw = fleet_sandbox.normalize_isolation_options(
            isolation="sandbox",
            cap_allow="tts.zh,llm.rp_local",
            cap_max_requests=5,
            run_id="r3",
            timeout_seconds=60,
            home=self.fake_home,
        )
        self.assertEqual(sb_gw.network, "gateway-only")
        self.assertEqual(sb_gw.cap_allow, ("tts.zh", "llm.rp_local"))
        self.assertEqual(sb_gw.cap_max_requests, 5)

        # Conflicting combinations fail closed
        for kwargs in (
            {"isolation": "sandbox", "network": "none", "cap_allow": "tts.zh"},
            {"isolation": "native", "cap_allow": "tts.zh"},
            {"isolation": "sandbox", "cap_allow": "*"},
            {"isolation": "sandbox", "cap_max_requests": 4},
            {"isolation": "bogus"},
            {"isolation": "native", "mount_ro": [f"{self.workspace / 'raw'}:/data/raw"]},
        ):
            with self.assertRaises(fleet_common.FleetError):
                fleet_sandbox.normalize_isolation_options(run_id="rx", timeout_seconds=30, home=self.fake_home, **kwargs)

    def test_backend_detection_priority_and_fail_closed(self) -> None:
        # macOS prefers Apple `container` CLI over Docker
        res = fleet_sandbox.detect_isolation_backend(
            "sandbox",
            system="darwin",
            which_fn=lambda name: f"/usr/local/bin/{name}" if name in ("container", "docker") else None,
            run_fn=lambda argv, **kw: _FakeCompleted(0, "container 1.0"),
        )
        self.assertEqual(res.backend, "apple-container")

        # macOS falls back to OrbStack/Docker for sandbox when Apple `container` is absent
        res_docker = fleet_sandbox.detect_isolation_backend(
            "sandbox",
            system="darwin",
            which_fn=lambda name: "/usr/local/bin/docker" if name == "docker" else None,
            run_fn=lambda argv, **kw: _FakeCompleted(0, "OrbStack orbstack 29.10"),
        )
        self.assertEqual(res_docker.backend, "orbstack-docker")

        # macOS microvm refuses silent fallback to native or plain Docker
        with self.assertRaises(fleet_common.FleetError) as ctx:
            fleet_sandbox.detect_isolation_backend(
                "microvm",
                system="darwin",
                which_fn=lambda name: "/usr/local/bin/docker" if name == "docker" else None,
                run_fn=lambda argv, **kw: _FakeCompleted(0, "OrbStack 29.10"),
            )
        self.assertEqual(ctx.exception.error_code, "sandbox_backend_unavailable")

        # Linux sandbox selects rootless podman before docker
        res_linux = fleet_sandbox.detect_isolation_backend(
            "sandbox",
            system="linux",
            which_fn=lambda name: f"/usr/bin/{name}" if name in ("podman", "docker") else None,
            run_fn=lambda argv, **kw: _FakeCompleted(0, "5.0.0"),
            env={},
        )
        self.assertEqual(res_linux.backend, "podman-rootless")

    def test_build_container_command_hardening_and_minimal_env(self) -> None:
        spec = fleet_sandbox.normalize_isolation_options(
            isolation="sandbox",
            network="gateway-only",
            mount_ro=[f"{self.workspace / 'raw'}:/data/raw"],
            profile="opl-sci-core",
            cap_allow="tts.zh",
            cap_max_requests=3,
            run_id="run-abc123",
            timeout_seconds=120,
            home=self.fake_home,
        )
        backend = fleet_sandbox.BackendProbeResult(
            backend="orbstack-docker",
            executable="/usr/local/bin/docker",
            mode_supported=("sandbox",),
        )
        fake_cap_tok = "oplcap_" + ("0" * 64)
        with mock.patch.dict(os.environ, {"OPENAI_API_KEY": "should-never-leak", "GH_TOKEN": "nope"}, clear=False):
            cmd, cname = fleet_sandbox.build_container_command(
                spec,
                backend,
                ["python3", "-c", "print('ok')"],
                cap_token=fake_cap_tok,
                bridge_gateway_url="http://host.docker.internal:18946",
                env={},
            )
        self.assertEqual(cname, "opl-run-run-abc123")
        for flag in ("--rm", "--read-only", "--cap-drop=ALL", "--pids-limit", "256", "--security-opt", "no-new-privileges"):
            self.assertIn(flag, cmd)
        self.assertIn("org.opl.run_id=run-abc123", cmd)
        self.assertIn(f"OPL_CAP_TOKEN={fake_cap_tok}", cmd)
        self.assertIn("OPL_FLEET_GATEWAY_URL=http://host.docker.internal:18946", cmd)
        joined = " ".join(cmd)
        self.assertNotIn("should-never-leak", joined)
        self.assertNotIn("GH_TOKEN", joined)
        self.assertNotIn("--privileged", cmd)
        self.assertNotIn("host", [cmd[i + 1] for i, x in enumerate(cmd) if x == "--network"])

    def test_mount_spec_supports_colons_and_emits_mount_flag(self) -> None:
        digest_ro = "a" * 64
        digest_rw = "b" * 64
        derived_ro = self.workspace / "derived" / f"sha256:{digest_ro}"
        derived_rw = self.workspace / "derived" / f"sha256:{digest_rw}"
        derived_ro.mkdir(parents=True)
        derived_rw.mkdir(parents=True)
        colon_host = self.workspace / "a:b"
        colon_host.mkdir()

        ro_spec = f"{derived_ro}:/work/derived/sha256:{digest_ro}"
        rw_spec = f"{derived_rw}:/work/derived/sha256:{digest_rw}"
        colon_spec = f"{colon_host}:/data/raw"

        parsed_ro = fleet_sandbox.parse_and_validate_mount_spec(ro_spec, readonly=True, home=self.fake_home)
        self.assertEqual(parsed_ro.host_path, os.path.realpath(str(derived_ro)))
        self.assertEqual(parsed_ro.container_path, f"/work/derived/sha256:{digest_ro}")
        self.assertTrue(parsed_ro.readonly)

        parsed_rw = fleet_sandbox.parse_and_validate_mount_spec(rw_spec, readonly=False, home=self.fake_home)
        self.assertEqual(parsed_rw.host_path, os.path.realpath(str(derived_rw)))
        self.assertEqual(parsed_rw.container_path, f"/work/derived/sha256:{digest_rw}")
        self.assertFalse(parsed_rw.readonly)

        parsed_colon = fleet_sandbox.parse_and_validate_mount_spec(colon_spec, readonly=True, home=self.fake_home)
        self.assertEqual(parsed_colon.host_path, os.path.realpath(str(colon_host)))
        self.assertEqual(parsed_colon.container_path, "/data/raw")

        for bad_spec in (":/data/raw", "/tmp/a:", "/tmp/a:rel", "/tmp/a", "", "/tmp/a\n:/data/raw"):
            with self.assertRaises(fleet_common.FleetError) as ctx:
                fleet_sandbox.parse_and_validate_mount_spec(bad_spec, readonly=True, home=self.fake_home)
            self.assertEqual(ctx.exception.error_code, "invalid_mount_spec", msg=bad_spec)

        iso = fleet_sandbox.normalize_isolation_options(
            isolation="sandbox",
            mount_ro=[ro_spec, colon_spec],
            mount_rw=[rw_spec],
            run_id="run-colon-1",
            timeout_seconds=60,
            home=self.fake_home,
        )
        self.assertEqual(len(iso.mounts), 3)

        docker_backend = fleet_sandbox.BackendProbeResult("orbstack-docker", "/usr/local/bin/docker", ("sandbox",))
        cmd, _ = fleet_sandbox.build_container_command(iso, docker_backend, ["true"])
        self.assertNotIn("-v", cmd)
        mount_args = [cmd[i + 1] for i, tok in enumerate(cmd) if tok == "--mount"]
        self.assertEqual(
            mount_args,
            [
                f"type=bind,source={os.path.realpath(str(derived_ro))},target=/work/derived/sha256:{digest_ro},readonly",
                f"type=bind,source={os.path.realpath(str(colon_host))},target=/data/raw,readonly",
                f"type=bind,source={os.path.realpath(str(derived_rw))},target=/work/derived/sha256:{digest_rw}",
            ],
        )

        # apple-container uses -v only when neither side contains ':' and falls back to --mount otherwise
        apple_backend = fleet_sandbox.BackendProbeResult("apple-container", "/usr/local/bin/container", ("sandbox",))
        apple_iso = fleet_sandbox.normalize_isolation_options(
            isolation="sandbox",
            mount_ro=[f"{self.workspace / 'raw'}:/data/raw"],
            mount_rw=[rw_spec],
            run_id="run-colon-apple",
            timeout_seconds=60,
            home=self.fake_home,
        )
        apple_cmd, _ = fleet_sandbox.build_container_command(apple_iso, apple_backend, ["true"])
        self.assertIn("-v", apple_cmd)
        self.assertIn(f"{os.path.realpath(str(self.workspace / 'raw'))}:/data/raw:ro", apple_cmd)
        self.assertIn("--mount", apple_cmd)
        self.assertIn(f"type=bind,source={os.path.realpath(str(derived_rw))},target=/work/derived/sha256:{digest_rw}", apple_cmd)

        # Comma in path must be rejected when emitting --mount
        comma_dir = self.workspace / "bad,dir"
        comma_dir.mkdir()
        comma_iso = fleet_sandbox.normalize_isolation_options(
            isolation="sandbox",
            mount_ro=[f"{comma_dir}:/data/raw"],
            run_id="run-comma",
            timeout_seconds=60,
            home=self.fake_home,
        )
        with self.assertRaises(fleet_common.FleetError) as comma_ctx:
            fleet_sandbox.build_container_command(comma_iso, docker_backend, ["true"])
        self.assertEqual(comma_ctx.exception.error_code, "invalid_mount_spec")

    def test_process_group_timeout_kills_descendant_processes(self) -> None:
        pid_file = self.root / "child.pid"
        script = (
            "import os, subprocess, sys, time; "
            f"p = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)']); "
            f"open({str(pid_file)!r}, 'w').write(str(p.pid)); "
            "time.sleep(60)"
        )
        res = fleet_sandbox.run_with_process_group(
            [sys.executable, "-c", script],
            timeout_seconds=1,
            grace_seconds=0.3,
        )
        self.assertTrue(res["timed_out"])
        self.assertIsNone(res["exit_code"])
        if pid_file.is_file():
            child_pid = int(pid_file.read_text().strip())
            time.sleep(0.15)
            with self.assertRaises(ProcessLookupError):
                os.kill(child_pid, 0)

    def test_remote_executor_rejects_non_native_isolation(self) -> None:
        payload = json.dumps({
            "argv": ["echo", "hi"],
            "cwd": None,
            "timeout_seconds": 10,
            "output_limit": 1024,
            "stdin_text": None,
            "isolation": {"mode": "sandbox"},
        })
        cp = subprocess.run(
            [sys.executable, "-c", fleet_common.REMOTE_EXECUTOR],
            input=payload,
            text=True,
            capture_output=True,
            check=False,
        )
        self.assertEqual(cp.returncode, 0)
        doc = json.loads(cp.stdout)
        self.assertEqual(doc["exit_code"], 2)
        self.assertIn("isolation_not_supported_on_node", doc["stderr"])

    def test_execute_sandboxed_issues_and_revokes_scoped_token_in_finally(self) -> None:
        events: list[tuple[str, dict]] = []
        fake_tok = "oplcap_" + ("1" * 64)

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, format, *args):  # noqa: A002
                pass

            def do_POST(self):  # noqa: N802
                length = int(self.headers.get("Content-Length") or 0)
                body = json.loads(self.rfile.read(length).decode("utf-8"))
                events.append((self.path, body))
                if self.path == "/v1/tokens/issue":
                    resp = {"ok": True, "token_id": "tok_test00000001", "token": fake_tok}
                    code = 201
                elif self.path == "/v1/tokens/revoke":
                    resp = {"ok": True, "revoked_count": 1}
                    code = 200
                elif self.path == "/v1/batch/route":
                    resp = {"ok": True, "results": [], "summary": {"total": len(body["requests"]), "routable": 0, "unavailable": len(body["requests"]), "invalid": 0, "elapsed_us": 10}}
                    code = 200
                else:
                    resp = {"ok": False}
                    code = 404
                raw = json.dumps(resp).encode("utf-8")
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

        srv = HTTPServer(("127.0.0.1", 0), Handler)
        port = srv.server_address[1]
        thr = threading.Thread(target=srv.serve_forever, daemon=True)
        thr.start()
        self.addCleanup(srv.shutdown)
        self.addCleanup(srv.server_close)

        gw_url = f"http://127.0.0.1:{port}"
        spec = fleet_sandbox.normalize_isolation_options(
            isolation="sandbox",
            network="gateway-only",
            cap_allow="tts.zh",
            cap_max_requests=2,
            run_id="run-life-1",
            timeout_seconds=15,
            home=self.fake_home,
        )
        backend = fleet_sandbox.BackendProbeResult("orbstack-docker", "/usr/local/bin/docker", ("sandbox",))
        with mock.patch.object(
            fleet_sandbox,
            "run_with_process_group",
            return_value={
                "schema": "codex_fleet_ssh_execution_result.v1",
                "started_at": "2027-01-01T00:00:00+00:00",
                "finished_at": "2027-01-01T00:00:01+00:00",
                "exit_code": 0,
                "timed_out": False,
                "stdout": "ok",
                "stderr": "",
                "stdout_truncated": False,
                "stderr_truncated": False,
                "exec_ms": 12,
                "peak_rss_mb": 1.0,
                "cpu_user_ms": 1,
                "cpu_sys_ms": 1,
                "load_1m": 0.1,
            },
        ):
            exec_res, meta = fleet_sandbox.execute_sandboxed(
                spec,
                ["true"],
                gateway_url=gw_url,
                bridge_gateway_url="http://host.docker.internal:18946",
                backend_override=backend,
                home=self.fake_home,
                run_fn=lambda argv, **kw: _FakeCompleted(0, ""),
            )
        self.assertEqual(exec_res["exit_code"], 0)
        self.assertEqual(meta["cap_token_id"], "tok_test00000001")
        self.assertNotIn(fake_tok, json.dumps(meta))
        self.assertEqual([e[0] for e in events], ["/v1/tokens/issue", "/v1/tokens/revoke"])
        self.assertEqual(events[1][1]["token_id"], "tok_test00000001")

        # Also exercise opl_fleet_client thin wrappers against the same loopback stub
        issued = opl_fleet_client.issue_scoped_token(["tts.zh"], "run-cli-1", max_requests=2, gateway_url=gw_url, admin_token="")
        self.assertEqual(issued["token_id"], "tok_test00000001")
        rev = opl_fleet_client.revoke_scoped_token(token_id="tok_test00000001", gateway_url=gw_url, admin_token="")
        self.assertEqual(rev["revoked_count"], 1)
        br = opl_fleet_client.batch_route_capabilities([{"id": "a", "capability": "tts.zh"}], gateway_url=gw_url)
        self.assertEqual(br["summary"]["total"], 1)

    def test_fleet_run_pool_and_cli_wire_isolation_flags(self) -> None:
        backend = fleet_sandbox.BackendProbeResult("orbstack-docker", "/usr/local/bin/docker", ("sandbox",))
        with mock.patch.object(fleet_sandbox, "detect_isolation_backend", return_value=backend):
            plan = fleet_dispatch.fleet_run_pool(
                argv=["echo", "hi"],
                isolation="sandbox",
                network="none",
                profile="opl-sci-core",
                mount_ro=[f"{self.workspace / 'raw'}:/data/raw"],
                dry_run=True,
                state_root=self.root / "state",
            )
        self.assertEqual(plan["status"], "planned_sandbox")
        self.assertEqual(plan["isolation"]["backend"], "orbstack-docker")
        self.assertEqual(plan["isolation"]["mounts_ro_count"], 1)

        with mock.patch.object(fleet_cli, "fleet_run_pool", return_value={"status": "planned_sandbox"}) as m_run:
            rc = fleet_cli.main([
                "run",
                "--isolation", "sandbox",
                "--network", "none",
                "--mount-ro", f"{self.workspace / 'raw'}:/data/raw",
                "--mount-rw", f"{self.workspace / 'out'}:/work/out",
                "--profile", "opl-sci-core",
                "--dry-run",
                "--",
                "echo",
                "hi",
            ])
        self.assertEqual(rc, 0)
        call_kw = m_run.call_args.kwargs
        self.assertEqual(call_kw["isolation"], "sandbox")
        self.assertEqual(call_kw["network"], "none")
        self.assertEqual(call_kw["profile"], "opl-sci-core")
        self.assertEqual(len(call_kw["mount_ro"]), 1)
        self.assertEqual(len(call_kw["mount_rw"]), 1)

    def test_live_docker_network_none_smoke_if_available(self) -> None:
        docker_bin = shutil.which("docker")
        if not docker_bin:
            self.skipTest("docker CLI not available")
        info = subprocess.run([docker_bin, "info"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=5, check=False)
        if info.returncode != 0:
            self.skipTest("docker daemon unavailable")

        # Prefer env override or standard public tiny images; do not pull over network during tests.
        import platform as _plat
        raw_arch = _plat.machine().lower()
        host_arch = {"x86_64": "amd64", "amd64": "amd64", "aarch64": "arm64", "arm64": "arm64"}.get(raw_arch, raw_arch)
        candidate_images = [
            os.environ.get("OPL_TEST_SANDBOX_IMAGE", "").strip(),
            "alpine:latest",
            "busybox:latest",
            "busybox:musl",
            "debian:bookworm-slim",
            "python:3.12-slim",
            "python:3.11-slim",
        ]
        chosen_image = None
        for img in [c for c in candidate_images if c]:
            chk = subprocess.run(
                [docker_bin, "image", "inspect", "--format", "{{.Architecture}}", img],
                capture_output=True,
                text=True,
                timeout=5,
                check=False,
            )
            if chk.returncode == 0 and chk.stdout.strip() in ("", host_arch):
                chosen_image = img
                break
        if not chosen_image:
            # Fallback to any cached local image matching host arch without custom ENTRYPOINT or IP tag.
            ls_cp = subprocess.run([docker_bin, "images", "--format", "{{.Repository}}:{{.Tag}}"], capture_output=True, text=True, timeout=5, check=False)
            for ln in (ls_cp.stdout or "").splitlines():
                tag = ln.strip()
                if tag and "<none>" not in tag and ":" in tag and not tag[0].isdigit():
                    ep_cp = subprocess.run(
                        [docker_bin, "image", "inspect", "--format", "{{.Architecture}}|{{json .Config.Entrypoint}}", tag],
                        capture_output=True,
                        text=True,
                        timeout=5,
                        check=False,
                    )
                    if ep_cp.returncode == 0:
                        arch_part, _, ep_part = ep_cp.stdout.strip().partition("|")
                        if arch_part == host_arch and ep_part in ("null", "[]", ""):
                            chosen_image = tag
                            break
        if not chosen_image:
            self.skipTest("no local cached container image for offline --network none smoke test")

        marker = self.workspace / "raw" / "input.txt"
        marker.write_text("sandbox-ro-ok", encoding="utf-8")
        spec = fleet_sandbox.normalize_isolation_options(
            isolation="sandbox",
            network="none",
            profile=chosen_image,
            mount_ro=[f"{self.workspace / 'raw'}:/data/raw"],
            run_id=f"smoke-{int(time.time())}",
            timeout_seconds=30,
            home=self.fake_home,
        )
        backend = fleet_sandbox.BackendProbeResult("orbstack-docker", docker_bin, ("sandbox",))
        exec_res, meta = fleet_sandbox.execute_sandboxed(
            spec,
            ["sh", "-c", "cat /data/raw/input.txt && (touch /data/raw/nope 2>/dev/null && exit 9 || echo ro-enforced)"],
            backend_override=backend,
            home=self.fake_home,
        )
        if exec_res["exit_code"] == 127 or "executable file not found" in exec_res["stderr"]:
            self.skipTest(f"cached image {chosen_image} lacks /bin/sh")
        self.assertEqual(exec_res["exit_code"], 0, msg=exec_res["stderr"])
        self.assertIn("sandbox-ro-ok", exec_res["stdout"])
        self.assertIn("ro-enforced", exec_res["stdout"])
        self.assertTrue(meta["container_cleaned"])

    def test_reconcile_orphan_sandboxes_cleans_expired_and_revokes_idempotently(self) -> None:
        import datetime as dt

        now = dt.datetime(2027, 1, 2, 12, 0, tzinfo=dt.timezone.utc)
        backend = fleet_sandbox.BackendProbeResult("orbstack-docker", "/usr/local/bin/docker", ("sandbox",))
        inspected_docs = [
            {
                "Id": "111111111111abcdef",
                "Name": "/opl-run-expired-1",
                "Config": {"Labels": {"org.opl.run_id": "expired-1", "org.opl.expires_at": "2027-01-02T11:59:00Z"}},
            },
            {
                "Id": "222222222222abcdef",
                "Name": "/opl-run-expired-1-dup",
                "Config": {"Labels": {"org.opl.run_id": "expired-1", "org.opl.expires_at": "2027-01-02T11:50:00+00:00"}},
            },
            {
                "Id": "333333333333abcdef",
                "Name": "/opl-run-active-1",
                "Config": {"Labels": {"org.opl.run_id": "active-1", "org.opl.expires_at": "2027-01-02T12:30:00Z"}},
            },
            {
                "Id": "444444444444abcdef",
                "Name": "/opl-run-bad-ts",
                "Config": {"Labels": {"org.opl.run_id": "bad-ts", "org.opl.expires_at": "not-a-timestamp"}},
            },
            {
                "Id": "555555555555abcdef",
                "Name": "/opl-run-missing-ts",
                "Config": {"Labels": {"org.opl.run_id": "missing-ts"}},
            },
        ]
        commands: list[list[str]] = []
        revoked: list[tuple[str, str | None]] = []

        def fake_run(argv, **kw):
            commands.append(list(argv))
            if argv[1:4] == ["ps", "-aq", "--filter"]:
                if "org.opl.run_id=" in argv[4]:
                    return _FakeCompleted(0, "")
                return _FakeCompleted(0, "\n".join(d["Id"][:12] for d in inspected_docs) + "\n")
            if argv[1] == "inspect":
                return _FakeCompleted(0, "\n".join(json.dumps(d) for d in inspected_docs) + "\n")
            if argv[1:3] == ["rm", "-f"]:
                return _FakeCompleted(0, "")
            return _FakeCompleted(0, "")

        def fake_revoke(gw_url, *, owner_run_id=None, **kw):
            revoked.append((gw_url, owner_run_id))
            raise OSError("gateway offline")

        summary = fleet_reconcile.reconcile_orphan_sandboxes(
            now=now,
            gateway_url="http://127.0.0.1:18945",
            backend_override=backend,
            home=self.fake_home,
            run_fn=fake_run,
            revoke_fn=fake_revoke,
        )
        self.assertEqual(summary["status"], "ok")
        self.assertEqual(summary["inspected"], 5)
        self.assertEqual(summary["skipped_active"], 3)
        self.assertEqual([c["name"] for c in summary["cleaned"]], ["opl-run-expired-1", "opl-run-expired-1-dup"])
        self.assertEqual(summary["errors"], [])
        # Deduplicated per owner_run_id and fail-open when gateway is unreachable
        self.assertEqual(revoked, [("http://127.0.0.1:18945", "expired-1")])
        self.assertEqual(summary["revoked_runs"], [{"run_id": "expired-1", "ok": False}])
        removed_names = [cmd[3] for cmd in commands if cmd[1:3] == ["rm", "-f"]]
        self.assertEqual(removed_names, ["opl-run-expired-1", "opl-run-expired-1-dup"])

    def test_reconcile_orphan_sandboxes_skips_when_backend_unavailable(self) -> None:
        with mock.patch.object(
            fleet_sandbox,
            "detect_isolation_backend",
            side_effect=fleet_common.FleetError("no backend", error_code="sandbox_backend_unavailable"),
        ):
            summary = fleet_reconcile.reconcile_orphan_sandboxes(home=self.fake_home)
        self.assertEqual(summary["status"], "skipped")
        self.assertEqual(summary["reason"], "sandbox_backend_unavailable")
        self.assertEqual(summary["cleaned"], [])


if __name__ == "__main__":
    unittest.main()
