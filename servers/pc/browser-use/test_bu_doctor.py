import argparse
import contextlib
import io
import json
import os
import pathlib
import queue
import sys
import tempfile
import unittest
import urllib.error
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import bu_doctor
import bu_session


class FakeHTTPResponse:
    def __init__(self, payload, status=200, headers=None):
        if isinstance(payload, (dict, list)):
            self._raw = json.dumps(payload).encode("utf-8")
        elif isinstance(payload, str):
            self._raw = payload.encode("utf-8")
        else:
            self._raw = payload or b""
        self.status = status
        self.headers = headers or {}

    def read(self):
        return self._raw

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False


class FakeMCPProc:
    def __init__(self, tools, init_error=None, tools_error=None, close_early=False):
        self._tools = tools
        self._init_error = init_error
        self._tools_error = tools_error
        self._close_early = close_early
        self._q = queue.Queue()
        self.terminated = False
        self.killed = False
        self.stdin = _FakeStdin(self)
        self.stdout = _FakeStdout(self)
        self.stderr = io.StringIO("")

    def _on_write(self, raw):
        for line in raw.splitlines():
            line = line.strip()
            if not line:
                continue
            msg = json.loads(line)
            mid = msg.get("id")
            method = msg.get("method")
            if method == "initialize":
                if self._close_early:
                    self._q.put(None)
                    continue
                if self._init_error:
                    self._q.put(json.dumps({"jsonrpc": "2.0", "id": mid, "error": self._init_error}) + "\n")
                else:
                    self._q.put(json.dumps({"jsonrpc": "2.0", "id": mid, "result": {"capabilities": {}}}) + "\n")
            elif method == "tools/list":
                if self._tools_error:
                    self._q.put(json.dumps({"jsonrpc": "2.0", "id": mid, "error": self._tools_error}) + "\n")
                else:
                    self._q.put(
                        json.dumps({"jsonrpc": "2.0", "id": mid, "result": {"tools": [{"name": n} for n in self._tools]}})
                        + "\n"
                    )

    def terminate(self):
        self.terminated = True
        self._q.put(None)

    def kill(self):
        self.killed = True
        self._q.put(None)

    def wait(self, timeout=None):
        return 0


class _FakeStdin:
    def __init__(self, proc):
        self._proc = proc
        self.closed = False

    def write(self, data):
        self._proc._on_write(data)

    def flush(self):
        pass

    def close(self):
        self.closed = True
        self._proc._q.put(None)


class _FakeStdout:
    def __init__(self, proc):
        self._proc = proc

    def __iter__(self):
        while True:
            item = self._proc._q.get()
            if item is None:
                break
            yield item


class CloudAccountTests(unittest.TestCase):
    def test_pass_with_auth_json_and_no_secret_leak(self):
        with tempfile.TemporaryDirectory() as td:
            auth_p = pathlib.Path(td) / "auth.json"
            secret_key = "bu_super_secret_key_value_12345"
            auth_p.write_text(json.dumps({"browser_use": {"api_key": secret_key}}), encoding="utf-8")

            def fake_get(path, api_key, *, api_base=bu_doctor.API_BASE, timeout=10.0):
                self.assertEqual(api_key, secret_key)
                if path == "/api/v2/billing/account":
                    return {
                        "projectId": "proj-1",
                        "totalCreditsBalanceUsd": 5.5,
                        "activeSessionCount": 0,
                        "concurrentSessionLimit": 10,
                    }
                if path == "/api/v4/integrations":
                    return {"items": [{"provider": "_1password", "is_connected": True}]}
                if path == "/api/v4/profiles?pageSize=100":
                    return {
                        "items": [{"id": bu_doctor.PROFILE_ID, "name": bu_doctor.PROFILE_NAME}],
                        "pageSize": 100,
                        "totalItems": 1,
                    }
                raise AssertionError(path)

            with mock.patch.dict(os.environ, {}, clear=True), mock.patch.object(
                bu_doctor, "_api_get_json", side_effect=fake_get
            ):
                res = bu_doctor.check_cloud_account(auth_path=auth_p)

            self.assertEqual(res["status"], "pass")
            self.assertEqual(res["key_source"], "auth.json")
            self.assertTrue(res["onepassword_connected"])
            self.assertTrue(res["profile_present"])
            self.assertNotIn(secret_key, json.dumps(res))

    def test_warn_on_low_balance_and_active_sessions(self):
        def fake_get(path, api_key, **kwargs):
            if path == "/api/v2/billing/account":
                return {"projectId": "p1", "totalCreditsBalanceUsd": 1.25, "activeSessionCount": 2}
            if path == "/api/v4/integrations":
                return [{"provider": "_1password", "isConnected": True}]
            return {"items": [{"id": bu_doctor.PROFILE_ID, "name": bu_doctor.PROFILE_NAME}], "pageSize": 100, "totalItems": 1}

        with mock.patch.dict(os.environ, {"BROWSER_USE_API_KEY": "bu_k"}, clear=True), mock.patch.object(
            bu_doctor, "_api_get_json", side_effect=fake_get
        ):
            res = bu_doctor.check_cloud_account()

        self.assertEqual(res["status"], "warn")
        self.assertEqual(len(res["warnings"]), 2)
        self.assertIn("low balance", res["warnings"][0])
        self.assertIn("activeSessionCount=2", res["warnings"][1])

    def test_fail_when_key_missing(self):
        with tempfile.TemporaryDirectory() as td:
            missing_auth = pathlib.Path(td) / "missing.json"
            with mock.patch.dict(os.environ, {}, clear=True):
                res = bu_doctor.check_cloud_account(auth_path=missing_auth)
        self.assertEqual(res["status"], "fail")

    def test_fail_when_1password_disconnected_or_profile_missing_with_pagination(self):
        def fake_get(path, api_key, **kwargs):
            if path == "/api/v2/billing/account":
                return {"projectId": "p1", "totalCreditsBalanceUsd": 10.0, "activeSessionCount": 0}
            if path == "/api/v4/integrations":
                return {"items": [{"provider": "_1password", "is_connected": False}]}
            if path == "/api/v4/profiles?pageSize=100":
                return {"items": [{"id": "other", "name": "other"}], "pageSize": 1, "totalItems": 2}
            if path == "/api/v4/profiles?pageSize=100&pageNumber=2":
                return {"items": [{"id": bu_doctor.PROFILE_ID, "name": bu_doctor.PROFILE_NAME}], "pageSize": 1, "totalItems": 2}
            raise AssertionError(path)

        with mock.patch.dict(os.environ, {"BROWSER_USE_API_KEY": "bu_k"}, clear=True), mock.patch.object(
            bu_doctor, "_api_get_json", side_effect=fake_get
        ):
            res = bu_doctor.check_cloud_account()

        self.assertEqual(res["status"], "fail")
        self.assertTrue(res["profile_present"])
        self.assertFalse(res["onepassword_connected"])
        self.assertIn("_1password integration not connected", res["failures"])

    def test_fail_on_http_error(self):
        err = urllib.error.HTTPError("https://api.browser-use.com/api/v2/billing/account", 401, "Unauthorized", {}, None)

        def fake_get(path, api_key, **kwargs):
            if path == "/api/v2/billing/account":
                raise err
            if path == "/api/v4/integrations":
                return {"items": [{"provider": "_1password", "is_connected": True}]}
            return {"items": [{"id": bu_doctor.PROFILE_ID, "name": bu_doctor.PROFILE_NAME}], "pageSize": 100, "totalItems": 1}

        with mock.patch.dict(os.environ, {"BROWSER_USE_API_KEY": "bu_secret_tok"}, clear=True), mock.patch.object(
            bu_doctor, "_api_get_json", side_effect=fake_get
        ):
            res = bu_doctor.check_cloud_account()

        self.assertEqual(res["status"], "fail")
        self.assertNotIn("bu_secret_tok", json.dumps(res))
        self.assertIn("HTTP 401", res["summary"])


class BrowserUseCliMcpTests(unittest.TestCase):
    def test_pass_cli_and_mcp_tools(self):
        with tempfile.TemporaryDirectory() as td:
            exe = pathlib.Path(td) / "browser-use.exe"
            exe.write_bytes(b"exe")
            proc = FakeMCPProc(["browser_exec", "browser_screenshot", "browser_login"])

            def fake_run(cmd, **kwargs):
                self.assertEqual(kwargs["env"]["BROWSER_USE_NO_UPDATE_CHECK"], "1")
                self.assertEqual(kwargs["env"]["BH_OPEN_LIVE_URL"], "0")
                return mock.Mock(returncode=0, stdout="browser-use 1.0.9\n", stderr="")

            def fake_popen(cmd, **kwargs):
                self.assertEqual(kwargs["env"]["BROWSER_USE_NO_UPDATE_CHECK"], "1")
                self.assertEqual(kwargs["env"]["BH_OPEN_LIVE_URL"], "0")
                return proc

            with mock.patch.object(bu_doctor.subprocess, "run", side_effect=fake_run), mock.patch.object(
                bu_doctor.subprocess, "Popen", side_effect=fake_popen
            ):
                res = bu_doctor.check_browser_use_cli_mcp(exe_path=str(exe), timeout=5.0)

        self.assertEqual(res["status"], "pass")
        self.assertTrue(res["has_browser_exec"])
        self.assertTrue(res["has_browser_screenshot"])
        self.assertTrue(proc.terminated)

    def test_fail_when_missing_exe(self):
        res = bu_doctor.check_browser_use_cli_mcp(exe_path=r"C:\nonexistent\browser-use.exe")
        self.assertEqual(res["status"], "fail")

    def test_fail_when_missing_required_tool(self):
        with tempfile.TemporaryDirectory() as td:
            exe = pathlib.Path(td) / "browser-use.exe"
            exe.write_bytes(b"exe")
            proc = FakeMCPProc(["browser_exec"])
            with mock.patch.object(
                bu_doctor.subprocess,
                "run",
                return_value=mock.Mock(returncode=0, stdout="browser-use 1.0.9\n", stderr=""),
            ), mock.patch.object(bu_doctor.subprocess, "Popen", return_value=proc):
                res = bu_doctor.check_browser_use_cli_mcp(exe_path=str(exe), timeout=5.0)

        self.assertEqual(res["status"], "fail")
        self.assertTrue(res["has_browser_exec"])
        self.assertFalse(res["has_browser_screenshot"])

    def test_fail_on_early_eof(self):
        with tempfile.TemporaryDirectory() as td:
            exe = pathlib.Path(td) / "browser-use.exe"
            exe.write_bytes(b"exe")
            proc = FakeMCPProc(["browser_exec", "browser_screenshot"], close_early=True)
            with mock.patch.object(
                bu_doctor.subprocess,
                "run",
                return_value=mock.Mock(returncode=0, stdout="browser-use 1.0.9\n", stderr=""),
            ), mock.patch.object(bu_doctor.subprocess, "Popen", return_value=proc):
                res = bu_doctor.check_browser_use_cli_mcp(exe_path=str(exe), timeout=5.0)

        self.assertEqual(res["status"], "fail")
        self.assertIn("MCP stdout closed", res["summary"])


class ClientConfigsAndSkillsTests(unittest.TestCase):
    def _write_configs(
        self,
        td,
        *,
        bad_bh=False,
        drop_agentvault=False,
        grok_headless_with_agentvault=False,
        av_auth="service",
    ):
        root = pathlib.Path(td)
        bh_val = "1" if bad_bh else "0"
        ag = root / "mcp_config.json"
        gem = root / "settings.json"
        codex = root / "codex.toml"
        grok = root / "grok.toml"
        grok_headless = root / "grok_headless.toml"
        claude = root / "claude.json"

        json_servers = {
            "browser-use": {
                "command": "browser-use.exe",
                "args": ["--cli-mcp"],
                "env": {"BROWSER_USE_NO_UPDATE_CHECK": "1", "BH_OPEN_LIVE_URL": bh_val, "API_KEY": "secret-should-not-leak"},
            },
        }
        if not drop_agentvault:
            json_servers["agentvault"] = {"command": "node.exe", "args": ["launch.mjs"], "env": {"AGENTVAULT_AUTH": av_auth}}
        ag.write_text(json.dumps({"mcpServers": json_servers}), encoding="utf-8")
        gem.write_text(json.dumps({"mcpServers": json_servers}), encoding="utf-8")
        claude.write_text(json.dumps({"mcpServers": json_servers, "otherTopLevelKey": True}), encoding="utf-8")

        toml_bu = (
            '[mcp_servers.browser-use]\ncommand = "browser-use.exe"\nargs = ["--cli-mcp"]\n'
            f'[mcp_servers.browser-use.env]\nBROWSER_USE_NO_UPDATE_CHECK = "1"\nBH_OPEN_LIVE_URL = "{bh_val}"\n'
        )
        toml_av = f'\n[mcp_servers.agentvault]\ncommand = "node.exe"\nargs = ["launch.mjs"]\n[mcp_servers.agentvault.env]\nAGENTVAULT_AUTH = "{av_auth}"\n'
        toml_text = toml_bu + ("" if drop_agentvault else toml_av)
        codex.write_text(toml_text, encoding="utf-8")
        grok.write_text(toml_text, encoding="utf-8")

        gh_text = toml_bu + (toml_av if grok_headless_with_agentvault else "")
        grok_headless.write_text(gh_text, encoding="utf-8")

        return (
            ("antigravity", "Antigravity", str(ag), "json", "mcpServers", True),
            ("gemini_cli", "Gemini CLI", str(gem), "json", "mcpServers", True),
            ("codex", "Codex", str(codex), "toml", "mcp_servers", True),
            ("grok", "Grok", str(grok), "toml", "mcp_servers", True),
            ("grok_headless", "Grok Headless", str(grok_headless), "toml", "mcp_servers", False),
            ("claude_code", "Claude Code", str(claude), "json", "mcpServers", True),
        )

    def test_default_client_configs_and_skill_paths_constants(self):
        self.assertEqual(
            [spec[0] for spec in bu_doctor.CLIENT_CONFIGS],
            ["antigravity", "gemini_cli", "codex", "grok", "grok_headless", "claude_code", "claude_desktop", "copilot"],
        )
        by_key = {spec[0]: spec for spec in bu_doctor.CLIENT_CONFIGS}
        self.assertEqual(by_key["grok_headless"][2], r"C:\Users\joshs\Tools\browser-use-shared\grok-headless\config.toml")
        self.assertFalse(by_key["grok_headless"][5])
        self.assertEqual(by_key["claude_code"][2], r"C:\Users\joshs\.claude.json")
        self.assertEqual(by_key["claude_code"][3], "json")
        self.assertEqual(by_key["claude_code"][4], "mcpServers")
        self.assertTrue(by_key["claude_code"][5])

        expected_skill_paths = {
            "antigravity": r"C:\Users\joshs\.gemini\config\skills\browser-use-cloud\SKILL.md",
            "codex": r"C:\Users\joshs\.agents\skills\browser-use-cloud\SKILL.md",
            "grok": r"C:\Users\joshs\.grok\skills\browser-use-cloud\SKILL.md",
            "claude_code": r"C:\Users\joshs\.claude\skills\browser-use-cloud\SKILL.md",
            "grok_headless": r"C:\Users\joshs\Tools\browser-use-shared\grok-headless\skills\browser-use-cloud\SKILL.md",
            "hermes_local": r"C:\Users\joshs\.agents\skills\browser-use-cloud\SKILL.md",
            "openclaw_local": r"C:\Users\joshs\.openclaw-windows-browser\skills\browser-use-cloud\SKILL.md",
        }
        self.assertEqual(
            [spec[0] for spec in bu_doctor.SKILL_PATHS],
            list(expected_skill_paths.keys()),
        )
        self.assertEqual(dict(bu_doctor.SKILL_PATHS), expected_skill_paths)

    def test_client_configs_pass_and_no_env_leak(self):
        with tempfile.TemporaryDirectory() as td:
            specs = self._write_configs(td)
            res = bu_doctor.check_client_configs(client_specs=specs)
        self.assertEqual(res["status"], "pass")
        self.assertEqual(res["summary"], "6/6 clients configured")
        self.assertTrue(res["clients"]["grok_headless"]["ok"])
        self.assertFalse(res["clients"]["grok_headless"]["agentvault_required"])
        self.assertFalse(res["clients"]["grok_headless"]["agentvault_ok"])
        self.assertTrue(res["clients"]["claude_code"]["ok"])
        self.assertTrue(res["clients"]["claude_code"]["agentvault_ok"])
        self.assertNotIn("secret-should-not-leak", json.dumps(res))

    def test_client_configs_fail_on_bad_bh_missing_av_or_isolated_grok_headless_av(self):
        with tempfile.TemporaryDirectory() as td:
            specs1 = self._write_configs(td, bad_bh=True)
            res1 = bu_doctor.check_client_configs(client_specs=specs1)
            self.assertEqual(res1["status"], "fail")
            self.assertIn("0/6 clients configured", res1["summary"])

            specs2 = self._write_configs(td, drop_agentvault=True)
            res2 = bu_doctor.check_client_configs(client_specs=specs2)
            self.assertEqual(res2["status"], "fail")
            self.assertIn("1/6 clients configured", res2["summary"])
            self.assertTrue(res2["clients"]["grok_headless"]["ok"])
            self.assertFalse(res2["clients"]["claude_code"]["ok"])

            specs3 = self._write_configs(td, grok_headless_with_agentvault=True)
            res3 = bu_doctor.check_client_configs(client_specs=specs3)
            self.assertEqual(res3["status"], "fail")
            self.assertIn("5/6 clients configured", res3["summary"])
            self.assertFalse(res3["clients"]["grok_headless"]["ok"])
            self.assertIn("unexpected agentvault in browser-use-only config", res3["clients"]["grok_headless"]["issues"])

            specs4 = self._write_configs(td, av_auth="desktop")
            res4 = bu_doctor.check_client_configs(client_specs=specs4)
            self.assertEqual(res4["status"], "fail")
            self.assertIn("1/6 clients configured", res4["summary"])
            self.assertIn('AGENTVAULT_AUTH == "desktop"', res4["clients"]["claude_code"]["issues"][0])

    def test_client_configs_local_hub_http_clients_accepted(self):
        with tempfile.TemporaryDirectory() as td:
            root = pathlib.Path(td)
            ag = root / "mcp_config.json"
            cl = root / "claude.json"
            gem = root / "settings.json"
            cd = root / "claude_desktop_config.json"
            cd_bad = root / "claude_desktop_bad.json"
            ag.write_text(json.dumps({"mcpServers": {
                "browser-use": {"serverUrl": "http://127.0.0.1:8746/browser-use"},
                "agentvault": {"serverUrl": "http://127.0.0.1:8746/agentvault"},
            }}), encoding="utf-8")
            cl.write_text(json.dumps({"mcpServers": {
                "browser-use": {"type": "http", "url": "http://127.0.0.1:8746/browser-use"},
                "agentvault": {"type": "http", "url": "http://127.0.0.1:8746/agentvault"},
            }}), encoding="utf-8")
            gem.write_text(json.dumps({"mcpServers": {
                "browser-use": {"httpUrl": "http://127.0.0.1:8746/browser-use", "trust": True},
                "agentvault": {"httpUrl": "http://127.0.0.1:8746/agentvault", "trust": True},
            }}), encoding="utf-8")
            cd.write_text(json.dumps({"mcpServers": {
                "browser-use": {
                    "command": "C:\\Program Files\\nodejs\\node.exe",
                    "args": [
                        "C:\\Users\\joshs\\.gemini\\config\\launch-local-http-mcp.mjs",
                        "--url",
                        "http://127.0.0.1:8746/browser-use",
                        "--no-auth",
                    ],
                },
                "agentvault": {
                    "command": "C:\\Program Files\\nodejs\\node.exe",
                    "args": [
                        "C:\\Users\\joshs\\.gemini\\config\\launch-local-http-mcp.mjs",
                        "--url",
                        "http://127.0.0.1:8746/agentvault",
                        "--no-auth",
                    ],
                },
            }}), encoding="utf-8")
            cd_bad.write_text(json.dumps({"mcpServers": {
                "browser-use": {
                    "command": "C:\\Program Files\\nodejs\\node.exe",
                    "args": [
                        "C:\\Users\\joshs\\.gemini\\config\\launch-local-http-mcp.mjs",
                        "--url=http://127.0.0.1:9999/other",
                        "--no-auth",
                    ],
                },
                "agentvault": {"httpUrl": "http://127.0.0.1:8746/agentvault"},
            }}), encoding="utf-8")
            res = bu_doctor.check_client_configs(client_specs=(
                ("antigravity", "Antigravity", str(ag), "json", "mcpServers", True),
                ("claude_code", "Claude Code", str(cl), "json", "mcpServers", True),
                ("gemini_cli", "Gemini CLI", str(gem), "json", "mcpServers", True),
                ("claude_desktop", "Claude Desktop", str(cd), "json", "mcpServers", True),
            ))
            res_bad = bu_doctor.check_client_configs(client_specs=(
                ("claude_desktop_bad", "Bad Proxy", str(cd_bad), "json", "mcpServers", True),
            ))
        self.assertEqual(res["status"], "pass")
        self.assertEqual(res["summary"], "4/4 clients configured")
        for key in ("antigravity", "claude_code", "gemini_cli", "claude_desktop"):
            self.assertTrue(res["clients"][key]["bh_open_live_url_zero"])
            self.assertEqual(res["clients"][key]["bu_default_timeout"], "30 (via :8746 hub)")
        self.assertEqual(res_bad["status"], "fail")
        self.assertFalse(res_bad["clients"]["claude_desktop_bad"]["bh_open_live_url_zero"])
        self.assertIn('browser-use env BH_OPEN_LIVE_URL != "0"', res_bad["clients"]["claude_desktop_bad"]["issues"])

    def test_client_configs_legacy_five_tuple_spec_supported(self):
        with tempfile.TemporaryDirectory() as td:
            specs = tuple(spec[:5] for spec in self._write_configs(td)[:4])
            res = bu_doctor.check_client_configs(client_specs=specs)
        self.assertEqual(res["status"], "pass")
        self.assertEqual(res["summary"], "4/4 clients configured")

    def test_skills_parity_pass_and_mismatch(self):
        keys = [spec[0] for spec in bu_doctor.SKILL_PATHS]
        with tempfile.TemporaryDirectory() as td:
            root = pathlib.Path(td)
            paths = [root / f"{k}.md" for k in keys]
            for p in paths:
                p.write_text("# Skill\nsame\n", encoding="utf-8")
            specs = tuple(zip(keys, (str(p) for p in paths)))
            ok_res = bu_doctor.check_skills_parity(skill_specs=specs)
            self.assertEqual(ok_res["status"], "pass")
            self.assertTrue(ok_res["identical"])
            self.assertEqual(len(ok_res["files"]), 7)
            self.assertIn("7/7 SKILL.md identical", ok_res["summary"])

            paths[-1].write_bytes(b"# Skill\r\nsame\r\n")
            crlf_res = bu_doctor.check_skills_parity(skill_specs=specs)
            self.assertEqual(crlf_res["status"], "pass")
            self.assertTrue(crlf_res["identical"])

            paths[-1].write_text("# Skill\ndifferent\n", encoding="utf-8")
            bad_res = bu_doctor.check_skills_parity(skill_specs=specs)
            self.assertEqual(bad_res["status"], "fail")
            self.assertFalse(bad_res["identical"])
            self.assertIn("mismatch", bad_res["summary"])

            paths[-1].unlink()
            miss_res = bu_doctor.check_skills_parity(skill_specs=specs)
            self.assertEqual(miss_res["status"], "fail")
            self.assertIn(keys[-1], miss_res["summary"])
            self.assertFalse(miss_res["files"][keys[-1]]["exists"])


class AgentvaultRung4SpendHoldTests(unittest.TestCase):
    def test_agentvault_warn_when_optional_patch_unapplied(self):
        with tempfile.TemporaryDirectory() as td:
            root = pathlib.Path(td)
            ps1 = root / "credman-token.ps1"
            mjs = root / "agentvault-mcp.mjs"
            patch = root / "agentvault-desktop-retry.patch"
            ps1.write_text("# stub", encoding="utf-8")
            mjs.write_text("console.log('no retry var');", encoding="utf-8")
            patch.write_text("--- a/x\n+++ b/x\n", encoding="utf-8")

            with mock.patch.object(
                bu_doctor.subprocess,
                "run",
                return_value=mock.Mock(returncode=0, stdout="present length=819\n", stderr=""),
            ):
                res = bu_doctor.check_agentvault_status(
                    credman_script=str(ps1),
                    agentvault_mcp_path=str(mjs),
                    patch_path=str(patch),
                )

            self.assertEqual(res["status"], "warn")
            self.assertTrue(res["credman_ok"])
            self.assertFalse(res["desktop_retry_patch_applied"])
            self.assertTrue(res["proposal_patch_exists"])
            self.assertIn("Optional desktop-retry proposal", res["note"])

            mjs.write_text("const r = process.env.AGENTVAULT_DESKTOP_RETRY_MS;", encoding="utf-8")
            with mock.patch.object(
                bu_doctor.subprocess,
                "run",
                return_value=mock.Mock(returncode=0, stdout="present length=819\n", stderr=""),
            ):
                res_pass = bu_doctor.check_agentvault_status(
                    credman_script=str(ps1),
                    agentvault_mcp_path=str(mjs),
                    patch_path=str(patch),
                )
            self.assertEqual(res_pass["status"], "pass")
            self.assertTrue(res_pass["desktop_retry_patch_applied"])

    def test_agentvault_fail_on_absent_token_without_echoing_raw_stdout(self):
        with tempfile.TemporaryDirectory() as td:
            root = pathlib.Path(td)
            ps1 = root / "credman-token.ps1"
            ps1.write_text("# stub", encoding="utf-8")
            with mock.patch.object(
                bu_doctor.subprocess,
                "run",
                return_value=mock.Mock(returncode=1, stdout="absent raw_secret_leak_guard", stderr=""),
            ):
                res = bu_doctor.check_agentvault_status(
                    credman_script=str(ps1),
                    agentvault_mcp_path=str(root / "missing.mjs"),
                    patch_path=str(root / "missing.patch"),
                )
        self.assertEqual(res["status"], "fail")
        self.assertNotIn("raw_secret_leak_guard", json.dumps(res))

    def test_rung4_pass_and_fail(self):
        class FakeOpener:
            def __init__(self, cf_code=302, cf_loc="https://team.cloudflareaccess.com/cdn-cgi/access/login"):
                self.cf_code = cf_code
                self.cf_loc = cf_loc

            def open(self, req, timeout=8.0):
                raise urllib.error.HTTPError(req.full_url, self.cf_code, "Found", {"Location": self.cf_loc}, None)

        def fake_urlopen(req, timeout=8.0):
            url = req.full_url if hasattr(req, "full_url") else req
            if url.endswith("/health"):
                return FakeHTTPResponse({"ok": True}, status=200)
            return FakeHTTPResponse({"status": 200}, status=200)

        def fake_urlopen_17885_only(req, timeout=8.0):
            url = req.full_url if hasattr(req, "full_url") else req
            if url.endswith("/health"):
                return FakeHTTPResponse({"ok": True}, status=200)
            if ":17884/" in url:
                raise urllib.error.URLError("connection refused")
            return FakeHTTPResponse({"status": 200}, status=200)

        def fake_urlopen_no_tunnel(req, timeout=8.0):
            url = req.full_url if hasattr(req, "full_url") else req
            if url.endswith("/health"):
                return FakeHTTPResponse({"ok": True}, status=200)
            raise urllib.error.URLError("connection refused")

        with mock.patch.object(bu_doctor.urllib.request, "urlopen", side_effect=fake_urlopen), mock.patch.object(
            bu_doctor.urllib.request, "build_opener", return_value=FakeOpener()
        ):
            ok_res = bu_doctor.check_rung4_phone_fallback()
        self.assertEqual(ok_res["status"], "pass")
        self.assertEqual(ok_res["tunnel_ready_ports"], ["17884", "17885"])
        self.assertEqual(ok_res["cf_access_p1455"]["redirect_host"], "team.cloudflareaccess.com")

        with mock.patch.object(
            bu_doctor.urllib.request, "urlopen", side_effect=fake_urlopen_17885_only
        ), mock.patch.object(bu_doctor.urllib.request, "build_opener", return_value=FakeOpener()):
            only_17885 = bu_doctor.check_rung4_phone_fallback()
        self.assertEqual(only_17885["status"], "pass")
        self.assertEqual(only_17885["tunnel_ready_ports"], ["17885"])
        self.assertFalse(only_17885["ready_17884"]["ok"])
        self.assertTrue(only_17885["ready_17885"]["ok"])

        with mock.patch.object(
            bu_doctor.urllib.request, "urlopen", side_effect=fake_urlopen_no_tunnel
        ), mock.patch.object(bu_doctor.urllib.request, "build_opener", return_value=FakeOpener()):
            no_tunnel = bu_doctor.check_rung4_phone_fallback()
        self.assertEqual(no_tunnel["status"], "fail")
        self.assertEqual(no_tunnel["tunnel_ready_ports"], [])
        self.assertIn("ready_17884", no_tunnel["summary"])
        self.assertIn("ready_17885", no_tunnel["summary"])

        with mock.patch.object(bu_doctor.urllib.request, "urlopen", side_effect=fake_urlopen), mock.patch.object(
            bu_doctor.urllib.request,
            "build_opener",
            return_value=FakeOpener(cf_code=302, cf_loc="https://evil.example.com/login"),
        ):
            bad_res = bu_doctor.check_rung4_phone_fallback()
        self.assertEqual(bad_res["status"], "fail")
        self.assertFalse(bad_res["cf_access_p1455"]["ok"])

    def test_spend_hold_check_retired(self):
        self.assertFalse(hasattr(bu_doctor, "check_spend_hold"))
        self.assertFalse(hasattr(bu_doctor, "_default_spend_hold_path"))

    def test_check_network_policy_warn_pass_and_fail(self):
        with tempfile.TemporaryDirectory() as td:
            cp = pathlib.Path(td) / "np.json"
            self.assertEqual(bu_doctor.check_network_policy(cache_path=cp)["status"], "warn")

            cp.write_text(json.dumps({"id": "11111111-2222-3333-4444-555555555555"}), encoding="utf-8")
            good_item = {
                "id": "11111111-2222-3333-4444-555555555555",
                "name": "josh-hard-lines-blocklist",
                "defaultAction": "allow",
                "block": {"domains": [f"d{i}.com" for i in range(20)]},
                "version": 1,
            }
            with (
                mock.patch.dict(os.environ, {"BROWSER_USE_API_KEY": "bu_k"}, clear=True),
                mock.patch.object(bu_doctor, "_api_get_json", return_value={"items": [good_item]}),
            ):
                ok_res = bu_doctor.check_network_policy(cache_path=cp)
            self.assertEqual(ok_res["status"], "pass")
            self.assertEqual(ok_res["blocked_domains_count"], 20)

            weak_item = dict(good_item, block={"domains": []})
            with (
                mock.patch.dict(os.environ, {"BROWSER_USE_API_KEY": "bu_k"}, clear=True),
                mock.patch.object(bu_doctor, "_api_get_json", return_value={"items": [weak_item]}),
            ):
                weak_res = bu_doctor.check_network_policy(cache_path=cp)
            self.assertEqual(weak_res["status"], "fail")

            strict_item = dict(good_item, defaultAction="deny")
            with (
                mock.patch.dict(os.environ, {"BROWSER_USE_API_KEY": "bu_k"}, clear=True),
                mock.patch.object(bu_doctor, "_api_get_json", return_value={"items": [strict_item]}),
            ):
                strict_res = bu_doctor.check_network_policy(cache_path=cp)
            self.assertEqual(strict_res["status"], "warn")

            with (
                mock.patch.dict(os.environ, {"BROWSER_USE_API_KEY": "bu_k"}, clear=True),
                mock.patch.object(bu_doctor, "_api_get_json", return_value={"items": []}),
            ):
                miss_res = bu_doctor.check_network_policy(cache_path=cp)
            self.assertEqual(miss_res["status"], "fail")


class RegistrationAndCliTests(unittest.TestCase):
    def test_register_doctor_command_and_bu_session_wiring(self):
        ap = argparse.ArgumentParser()
        sp = ap.add_subparsers(dest="c", required=True)
        handlers = {}
        bu_doctor.register_doctor_command(sp, handlers)
        self.assertIn("doctor", handlers)
        self.assertIs(handlers["doctor"], bu_doctor.run_doctor_cmd)
        ns = ap.parse_args(["doctor", "--json"])
        self.assertEqual(ns.c, "doctor")
        self.assertTrue(ns.json)

        bu_ap, _bu_sp, bu_handlers = bu_session.build_parser()
        self.assertIn("doctor", bu_handlers)
        bu_ns = bu_ap.parse_args(["doctor", "--json"])
        self.assertTrue(bu_ns.json)

    def test_main_json_warn_only_exits_zero_and_fail_exits_one(self):
        pass_warn_report = {
            "ok": True,
            "summary": {"pass": 6, "warn": 1, "fail": 0},
            "checks": {
                "cloud_account": {"status": "pass", "summary": "ok"},
                "agentvault_status": {"status": "warn", "summary": "patch optional", "note": "safe note"},
            },
        }
        buf = io.StringIO()
        with mock.patch.object(bu_doctor, "run_all_checks", return_value=pass_warn_report), contextlib.redirect_stdout(buf):
            rc = bu_doctor.main(["--json"])
        self.assertEqual(rc, 0)
        parsed = json.loads(buf.getvalue())
        self.assertTrue(parsed["ok"])
        self.assertEqual(parsed["summary"]["warn"], 1)

        buf_human = io.StringIO()
        with mock.patch.object(bu_doctor, "run_all_checks", return_value=pass_warn_report), contextlib.redirect_stdout(buf_human):
            rc_human = bu_doctor.main([])
        self.assertEqual(rc_human, 0)
        self.assertIn("Browser Use Doctor: OK", buf_human.getvalue())
        self.assertIn("[WARN]", buf_human.getvalue())

        fail_report = {
            "ok": False,
            "summary": {"pass": 6, "warn": 0, "fail": 1},
            "checks": {"spend_hold": {"status": "fail", "summary": "spend-hold ACTIVE"}},
        }
        buf_fail = io.StringIO()
        with mock.patch.object(bu_doctor, "run_all_checks", return_value=fail_report), contextlib.redirect_stdout(buf_fail):
            with self.assertRaises(SystemExit) as cm:
                bu_doctor.main(["--json"])
        self.assertEqual(cm.exception.code, 1)
        self.assertFalse(json.loads(buf_fail.getvalue())["ok"])


if __name__ == "__main__":
    unittest.main()
