#!/usr/bin/env python3
"""Read-only diagnostics for Josh's shared Browser Use Cloud & Rung 4 stack.

Zero spend, zero cloud browser starts, stdlib only.
Never prints API keys, tokens, passwords, liveUrl, cdpUrl, or auth.json contents.
"""
import argparse
import hashlib
import json
import os
import pathlib
import queue
import re
import subprocess
import sys
import threading
import time
import tomllib
import urllib.error
import urllib.parse
import urllib.request

API_BASE = "https://api.browser-use.com"
PROFILE_NAME = "josh-shared"
PROFILE_ID = "38acbc2e-fe4e-4e8a-8208-14789d43a39a"
BROWSER_USE_EXE = r"C:\Users\joshs\.local\bin\browser-use.exe"
# Timeout alignment note: bu_mcp_wrapper.py / bu_session CLI default to 15 min when BU_DEFAULT_TIMEOUT is unset;
# local MCP client configs set BU_DEFAULT_TIMEOUT="30" (30 min).
BU_DEFAULT_TIMEOUT_WRAPPER_MIN = "15"
BU_DEFAULT_TIMEOUT_CLIENT_RECOMMENDED_MIN = "30"

CLIENT_CONFIGS = (
    ("antigravity", "Antigravity", r"C:\Users\joshs\.gemini\config\mcp_config.json", "json", "mcpServers", True),
    ("gemini_cli", "Gemini CLI", r"C:\Users\joshs\.gemini\settings.json", "json", "mcpServers", True),
    ("codex", "Codex", r"C:\Users\joshs\.codex\config.toml", "toml", "mcp_servers", True),
    ("grok", "Grok", r"C:\Users\joshs\.grok\config.toml", "toml", "mcp_servers", True),
    (
        "grok_headless",
        "Grok Headless",
        r"C:\Users\joshs\Tools\browser-use-shared\grok-headless\config.toml",
        "toml",
        "mcp_servers",
        False,
    ),
    ("claude_code", "Claude Code", r"C:\Users\joshs\.claude.json", "json", "mcpServers", True),
    ("claude_desktop", "Claude Desktop", r"C:\Users\joshs\AppData\Roaming\Claude\claude_desktop_config.json", "json", "mcpServers", True),
    ("copilot", "GitHub Copilot", r"C:\Users\joshs\.copilot\mcp-config.json", "json", "mcpServers", True),
)

SKILL_PATHS = (
    ("antigravity", r"C:\Users\joshs\.gemini\config\skills\browser-use-cloud\SKILL.md"),
    ("codex", r"C:\Users\joshs\.agents\skills\browser-use-cloud\SKILL.md"),
    ("grok", r"C:\Users\joshs\.grok\skills\browser-use-cloud\SKILL.md"),
    ("claude_code", r"C:\Users\joshs\.claude\skills\browser-use-cloud\SKILL.md"),
    ("grok_headless", r"C:\Users\joshs\Tools\browser-use-shared\grok-headless\skills\browser-use-cloud\SKILL.md"),
    ("hermes_local", r"C:\Users\joshs\.agents\skills\browser-use-cloud\SKILL.md"),
    ("openclaw_local", r"C:\Users\joshs\.openclaw-windows-browser\skills\browser-use-cloud\SKILL.md"),
)

LOCAL_HUB_BROWSER_USE_URL = "http://127.0.0.1:8746/browser-use"

CREDMAN_SCRIPT = r"C:\Users\joshs\ai-rules-vault\agentvault\credman-token.ps1"
AGENTVAULT_MCP_PATH = r"C:\Users\joshs\ai-rules-vault\agentvault\agentvault-mcp.mjs"
AGENTVAULT_PATCH_PATH = r"C:\Users\joshs\ai-rules\proposals\agentvault-desktop-retry\agentvault-desktop-retry.patch"

RUNG4_HEALTH_URL = "http://127.0.0.1:17891/health"
RUNG4_READY_URLS = (
    ("17884", "http://127.0.0.1:17884/ready"),
    ("17885", "http://127.0.0.1:17885/ready"),
)
RUNG4_CF_URL = "https://browser.joshsimpson.me/p/1455/"

_USER_AGENT = "bu-doctor/1.0"


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _default_auth_path():
    env_path = os.environ.get("BH_AUTH_PATH")
    if env_path:
        return pathlib.Path(env_path)
    return pathlib.Path.home() / ".config" / "browser-harness" / "auth.json"


def _load_api_key(auth_path=None):
    """Return (api_key, source) without ever exposing raw key or file contents."""
    env_key = (os.environ.get("BROWSER_USE_API_KEY") or "").strip()
    if env_key:
        return env_key, "env"
    p = pathlib.Path(auth_path) if auth_path is not None else _default_auth_path()
    try:
        data = json.loads(p.read_text(encoding="utf-8"))
        k = (data.get("browser_use") or {}).get("api_key")
        if isinstance(k, str) and k.strip():
            return k.strip(), "auth.json"
    except Exception:
        pass
    return None, "missing"


def _api_get_json(path, api_key, *, api_base=API_BASE, timeout=10.0):
    req = urllib.request.Request(
        api_base.rstrip("/") + path,
        method="GET",
        headers={
            "X-Browser-Use-API-Key": api_key,
            "Accept": "application/json",
            "User-Agent": _USER_AGENT,
        },
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        raw = resp.read()
        return json.loads(raw.decode("utf-8")) if raw else {}


def _safe_http_err(exc, target):
    if isinstance(exc, urllib.error.HTTPError):
        return f"HTTP {exc.code} on {target}"
    if isinstance(exc, urllib.error.URLError):
        return f"URL error on {target}: {exc.reason}"
    return f"{type(exc).__name__} on {target}"


def check_cloud_account(*, api_base=API_BASE, auth_path=None, timeout=10.0):
    """Check Browser Use Cloud billing, _1password integration, and josh-shared profile."""
    api_key, key_source = _load_api_key(auth_path=auth_path)
    if not api_key:
        return {
            "status": "fail",
            "summary": "Browser Use API key missing (BROWSER_USE_API_KEY / auth.json)",
            "key_source": key_source,
        }

    warnings = []
    failures = []
    acct = None
    integrations_raw = None
    profiles = []

    try:
        acct = _api_get_json("/api/v2/billing/account", api_key, api_base=api_base, timeout=timeout)
    except Exception as exc:
        failures.append(_safe_http_err(exc, "/api/v2/billing/account"))

    try:
        integrations_raw = _api_get_json("/api/v4/integrations", api_key, api_base=api_base, timeout=timeout)
    except Exception as exc:
        failures.append(_safe_http_err(exc, "/api/v4/integrations"))

    try:
        page = 1
        while True:
            path = "/api/v4/profiles?pageSize=100" if page == 1 else f"/api/v4/profiles?pageSize=100&pageNumber={page}"
            prof_resp = _api_get_json(path, api_key, api_base=api_base, timeout=timeout)
            items = prof_resp.get("items") if isinstance(prof_resp, dict) else None
            if isinstance(items, list):
                profiles.extend(items)
            page_size = prof_resp.get("pageSize", 100) if isinstance(prof_resp, dict) else 100
            total_items = prof_resp.get("totalItems", 0) if isinstance(prof_resp, dict) else 0
            if not isinstance(page_size, int) or page_size <= 0 or page * page_size >= total_items or not items:
                break
            page += 1
    except Exception as exc:
        failures.append(_safe_http_err(exc, "/api/v4/profiles"))

    balance_usd = None
    active_sessions = None
    concurrent_limit = None
    project_id = None
    if isinstance(acct, dict):
        project_id = acct.get("projectId")
        raw_bal = acct.get("totalCreditsBalanceUsd")
        if isinstance(raw_bal, (int, float)) and not isinstance(raw_bal, bool):
            balance_usd = float(raw_bal)
            if balance_usd < 2.0:
                warnings.append(f"low balance ${balance_usd:.2f} (< $2.00)")
        else:
            warnings.append("totalCreditsBalanceUsd missing")
        raw_active = acct.get("activeSessionCount")
        if isinstance(raw_active, int) and not isinstance(raw_active, bool):
            active_sessions = raw_active
            if active_sessions > 0:
                warnings.append(f"activeSessionCount={active_sessions} (> 0)")
        concurrent_limit = acct.get("concurrentSessionLimit")

    onepassword_connected = False
    if integrations_raw is not None:
        if isinstance(integrations_raw, list):
            int_items = integrations_raw
        elif isinstance(integrations_raw, dict):
            int_items = integrations_raw.get("items") or integrations_raw.get("integrations") or []
        else:
            int_items = []
        for item in int_items:
            if not isinstance(item, dict):
                continue
            if item.get("provider") != "_1password":
                continue
            is_conn = item.get("is_connected") is True or (
                "is_connected" not in item and item.get("isConnected") is True
            )
            if is_conn:
                onepassword_connected = True
                break
        if not onepassword_connected:
            failures.append("_1password integration not connected")

    profile_present = False
    if profiles or not any("/api/v4/profiles" in f for f in failures):
        for p in profiles:
            if isinstance(p, dict) and p.get("id") == PROFILE_ID and p.get("name") == PROFILE_NAME:
                profile_present = True
                break
        if not profile_present:
            failures.append(f"profile {PROFILE_NAME} ({PROFILE_ID}) missing")

    if failures:
        status = "fail"
    elif warnings:
        status = "warn"
    else:
        status = "pass"

    bal_txt = f"${balance_usd:.2f}" if balance_usd is not None else "unknown"
    act_txt = str(active_sessions) if active_sessions is not None else "unknown"
    summary_parts = [
        f"balance={bal_txt}",
        f"active={act_txt}",
        f"_1password={'yes' if onepassword_connected else 'no'}",
        f"{PROFILE_NAME}={'yes' if profile_present else 'no'}",
    ]
    if warnings:
        summary_parts.append("warnings: " + "; ".join(warnings))
    if failures:
        summary_parts.append("failures: " + "; ".join(failures))

    return {
        "status": status,
        "summary": ", ".join(summary_parts),
        "key_source": key_source,
        "project_id": project_id,
        "balance_usd": balance_usd,
        "active_session_count": active_sessions,
        "concurrent_session_limit": concurrent_limit,
        "onepassword_connected": onepassword_connected,
        "profile_present": profile_present,
        "warnings": warnings,
        "failures": failures,
    }


def _read_jsonrpc_response(q, target_id, deadline):
    while True:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError(f"Timed out waiting for JSON-RPC response id={target_id}")
        try:
            line = q.get(timeout=remaining)
        except queue.Empty as exc:
            raise TimeoutError(f"Timed out waiting for JSON-RPC response id={target_id}") from exc
        if line is None:
            raise EOFError(f"MCP stdout closed before response id={target_id}")
        text = line.strip()
        if not text:
            continue
        msg = json.loads(text)
        if isinstance(msg, dict) and msg.get("id") == target_id:
            return msg


def check_browser_use_cli_mcp(*, exe_path=BROWSER_USE_EXE, timeout=30.0):
    """Check browser-use.exe --version and MCP JSON-RPC initialize + tools/list."""
    exe = pathlib.Path(exe_path)
    if not exe.is_file():
        return {
            "status": "fail",
            "summary": f"browser-use.exe not found at {exe_path}",
            "executable": str(exe),
            "version": None,
            "has_browser_exec": False,
            "has_browser_screenshot": False,
        }

    env = dict(os.environ)
    env["BROWSER_USE_NO_UPDATE_CHECK"] = "1"
    env["BH_OPEN_LIVE_URL"] = "0"

    try:
        ver_res = subprocess.run(
            [str(exe), "--version"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            env=env,
            timeout=timeout,
            check=False,
        )
    except Exception as exc:
        return {
            "status": "fail",
            "summary": f"--version failed: {exc}",
            "executable": str(exe),
            "version": None,
            "has_browser_exec": False,
            "has_browser_screenshot": False,
        }

    version = (ver_res.stdout or ver_res.stderr or "").strip()
    if ver_res.returncode != 0 or not version:
        return {
            "status": "fail",
            "summary": f"--version exited {ver_res.returncode}",
            "executable": str(exe),
            "version": version or None,
            "has_browser_exec": False,
            "has_browser_screenshot": False,
        }

    proc = None
    q = queue.Queue()
    try:
        proc = subprocess.Popen(
            [str(exe), "--cli-mcp"],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=env,
            text=True,
            encoding="utf-8",
            errors="replace",
            bufsize=1,
        )

        def _reader():
            try:
                assert proc.stdout is not None
                for line in proc.stdout:
                    q.put(line)
            finally:
                q.put(None)

        t = threading.Thread(target=_reader, daemon=True)
        t.start()

        deadline = time.monotonic() + timeout
        assert proc.stdin is not None
        proc.stdin.write(
            json.dumps({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "initialize",
                "params": {
                    "protocolVersion": "2024-11-05",
                    "capabilities": {},
                    "clientInfo": {"name": "bu-doctor", "version": "1.0"},
                },
            }) + "\n"
        )
        proc.stdin.flush()
        init_resp = _read_jsonrpc_response(q, 1, deadline)
        if "error" in init_resp:
            raise RuntimeError(f"MCP initialize error: {init_resp['error']}")

        proc.stdin.write(json.dumps({"jsonrpc": "2.0", "method": "notifications/initialized", "params": {}}) + "\n")
        proc.stdin.write(json.dumps({"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}}) + "\n")
        proc.stdin.flush()
        tools_resp = _read_jsonrpc_response(q, 2, deadline)
        if "error" in tools_resp:
            raise RuntimeError(f"MCP tools/list error: {tools_resp['error']}")

        tools = (tools_resp.get("result") or {}).get("tools") or []
        tool_names = [item.get("name") for item in tools if isinstance(item, dict) and item.get("name")]
        has_exec = "browser_exec" in tool_names
        has_shot = "browser_screenshot" in tool_names
        ok = has_exec and has_shot
        return {
            "status": "pass" if ok else "fail",
            "summary": f"{version}; tools={len(tool_names)} (browser_exec={has_exec}, browser_screenshot={has_shot})",
            "executable": str(exe),
            "version": version,
            "tools_count": len(tool_names),
            "tools": tool_names,
            "has_browser_exec": has_exec,
            "has_browser_screenshot": has_shot,
        }
    except Exception as exc:
        return {
            "status": "fail",
            "summary": f"{version}; MCP probe failed: {exc}",
            "executable": str(exe),
            "version": version,
            "has_browser_exec": False,
            "has_browser_screenshot": False,
        }
    finally:
        if proc is not None:
            try:
                if proc.stdin:
                    proc.stdin.close()
            except Exception:
                pass
            try:
                proc.terminate()
                proc.wait(timeout=2)
            except Exception:
                try:
                    proc.kill()
                except Exception:
                    pass


def _server_enabled(entry):
    if not isinstance(entry, dict):
        return False
    if entry.get("disabled") is True:
        return False
    if entry.get("enabled") is False:
        return False
    return True


def _extract_browser_use_url(entry):
    """Extract direct MCP URL or local-http-proxy --url target from a server config entry."""
    if not isinstance(entry, dict):
        return ""
    for key in ("url", "serverUrl", "httpUrl"):
        val = str(entry.get(key) or "").strip().rstrip("/")
        if val:
            return val
    args = entry.get("args")
    if isinstance(args, list):
        str_args = [str(a).strip() for a in args if isinstance(a, str) and str(a).strip()]
        is_http_launcher = any("launch-local-http-mcp.mjs" in a.lower() for a in str_args)
        for idx, arg in enumerate(str_args):
            candidate = ""
            if arg == "--url" and idx + 1 < len(str_args):
                candidate = str_args[idx + 1].rstrip("/")
            elif arg.startswith("--url="):
                candidate = arg.split("=", 1)[1].strip().rstrip("/")
            if candidate and (is_http_launcher or candidate == LOCAL_HUB_BROWSER_USE_URL):
                return candidate
    return ""


def check_client_configs(*, client_specs=CLIENT_CONFIGS):
    """Parse configured client MCP configs for browser-use (and agentvault where required).

    Recognizes intentional #20 Grok interactive disablement when grok-headless is wired and healthy.
    Surfaces BU_DEFAULT_TIMEOUT per client (wrapper default: 15 min; client configs set 30 min).
    """
    clients = {}
    all_ok = True
    grok_explicit_disable_flags = {}

    for spec in client_specs:
        if len(spec) == 5:
            key, label, path_str, fmt, server_key = spec
            require_agentvault = True
        elif len(spec) == 6:
            key, label, path_str, fmt, server_key, require_agentvault = spec
        else:
            raise ValueError(f"Invalid client_spec length: {len(spec)}")

        p = pathlib.Path(path_str)
        issues = []
        parsed = False
        bu_ok = False
        bh_zero = False
        av_ok = False
        av_auth = None
        bu_timeout = None
        bu_explicitly_disabled = False
        av_explicitly_disabled = False

        if not p.is_file():
            issues.append("config file missing")
        else:
            try:
                raw = p.read_text(encoding="utf-8")
                data = json.loads(raw) if fmt == "json" else tomllib.loads(raw)
                parsed = isinstance(data, dict)
            except Exception as exc:
                data = None
                issues.append(f"parse error: {exc}")

            if parsed:
                servers = data.get(server_key)
                if not isinstance(servers, dict):
                    issues.append(f"missing {server_key} mapping")
                else:
                    bu = servers.get("browser-use")
                    bu_url = _extract_browser_use_url(bu)
                    if isinstance(bu, dict):
                        bu_env = bu.get("env") if isinstance(bu.get("env"), dict) else {}
                        raw_to = bu_env.get("BU_DEFAULT_TIMEOUT")
                        if raw_to is not None and str(raw_to).strip():
                            bu_timeout = str(raw_to).strip()
                    if not _server_enabled(bu):
                        bu_explicitly_disabled = isinstance(bu, dict) and (
                            bu.get("disabled") is True or bu.get("enabled") is False
                        )
                        issues.append("browser-use missing or disabled")
                    else:
                        bu_ok = True
                        env = bu.get("env") if isinstance(bu.get("env"), dict) else {}
                        if bu_url == LOCAL_HUB_BROWSER_USE_URL:
                            # Local :8746 MCP hub spawns bu_mcp_wrapper.py with BH_OPEN_LIVE_URL="0" and BU_DEFAULT_TIMEOUT="30".
                            bh_zero = True
                            if not bu_timeout:
                                bu_timeout = f"{BU_DEFAULT_TIMEOUT_CLIENT_RECOMMENDED_MIN} (via :8746 hub)"
                        elif str(env.get("BH_OPEN_LIVE_URL")) == "0":
                            bh_zero = True
                        else:
                            issues.append('browser-use env BH_OPEN_LIVE_URL != "0"')

                    av = servers.get("agentvault")
                    if require_agentvault:
                        if not _server_enabled(av):
                            av_explicitly_disabled = isinstance(av, dict) and (
                                av.get("disabled") is True or av.get("enabled") is False
                            )
                            issues.append("agentvault missing or disabled")
                        else:
                            av_ok = True
                            av_env = av.get("env") if isinstance(av.get("env"), dict) else {}
                            av_auth = str(av_env.get("AGENTVAULT_AUTH") or "service").strip().lower()
                            if av_auth == "desktop":
                                issues.append('agentvault env AGENTVAULT_AUTH == "desktop" (prompts PC 1Password)')
                    elif av is not None and _server_enabled(av):
                        av_ok = True
                        issues.append("unexpected agentvault in browser-use-only config")

        if key == "grok":
            grok_explicit_disable_flags = {
                "bu_disabled": bu_explicitly_disabled,
                "av_disabled": av_explicitly_disabled,
            }

        client_ok = parsed and bu_ok and bh_zero and (av_ok if require_agentvault else True) and not issues
        clients[key] = {
            "label": label,
            "path": str(p),
            "parsed": parsed,
            "browser_use_ok": bu_ok,
            "bh_open_live_url_zero": bh_zero,
            "bu_default_timeout": bu_timeout or f"{BU_DEFAULT_TIMEOUT_WRAPPER_MIN} (wrapper default)",
            "agentvault_ok": av_ok,
            "agentvault_auth": av_auth,
            "agentvault_required": require_agentvault,
            "ok": client_ok,
            "issues": issues,
        }

    # Recognize intentional #20 Grok interactive disablement when grok-headless is wired and healthy.
    if (
        "grok" in clients
        and "grok_headless" in clients
        and clients["grok_headless"]["ok"]
        and clients["grok"]["parsed"]
        and grok_explicit_disable_flags.get("bu_disabled")
    ):
        g = clients["grok"]
        remaining_issues = [
            iss for iss in g["issues"]
            if iss != "browser-use missing or disabled"
            and not (iss == "agentvault missing or disabled" and grok_explicit_disable_flags.get("av_disabled"))
        ]
        if not remaining_issues:
            g["issues"] = []
            g["ok"] = True
            g["intentional_disable_20"] = True
            g["note"] = "Intentional #20 interactive Grok MCP disablement; grok-headless is wired and active"

    all_ok = all(c["ok"] for c in clients.values())
    ok_count = sum(1 for c in clients.values() if c["ok"])
    bad = [c["label"] for c in clients.values() if not c["ok"]]
    summary = f"{ok_count}/{len(clients)} clients configured" + (f" (issues: {', '.join(bad)})" if bad else "")
    return {
        "status": "pass" if all_ok else "fail",
        "summary": summary,
        "bu_default_timeout_note": (
            f"CLI/wrapper default={BU_DEFAULT_TIMEOUT_WRAPPER_MIN}m; "
            f"client MCP configs set BU_DEFAULT_TIMEOUT={BU_DEFAULT_TIMEOUT_CLIENT_RECOMMENDED_MIN}m"
        ),
        "clients": clients,
    }


def check_skills_parity(*, skill_specs=SKILL_PATHS):
    """Verify all browser-use-cloud SKILL.md files exist and share identical SHA-256."""
    files = {}
    hashes = []
    missing = []

    for key, path_str in skill_specs:
        p = pathlib.Path(path_str)
        if not p.is_file():
            missing.append(key)
            files[key] = {"path": str(p), "exists": False, "bytes": 0, "sha256": None}
            continue
        data = p.read_bytes()
        normalized = data.replace(b"\r\n", b"\n")
        digest = hashlib.sha256(normalized).hexdigest()
        hashes.append(digest)
        files[key] = {"path": str(p), "exists": True, "bytes": len(data), "sha256": digest}

    total = len(skill_specs)
    identical = total > 0 and (not missing) and len(hashes) == total and len(set(hashes)) == 1
    common_sha = hashes[0] if identical else None
    if identical:
        summary = f"{total}/{total} SKILL.md identical (sha256={common_sha[:12]}...)"
    elif missing:
        summary = f"missing SKILL.md for: {', '.join(missing)}"
    else:
        summary = "SKILL.md SHA-256 mismatch across clients"

    return {
        "status": "pass" if identical else "fail",
        "summary": summary,
        "identical": identical,
        "sha256": common_sha,
        "files": files,
    }


def check_agentvault_status(
    *,
    credman_script=CREDMAN_SCRIPT,
    agentvault_mcp_path=AGENTVAULT_MCP_PATH,
    patch_path=AGENTVAULT_PATCH_PATH,
    timeout=30.0,
):
    """Check CredMan token status (non-secret) and desktop-retry proposal patch state."""
    script = pathlib.Path(credman_script)
    credman_ok = False
    token_present = False
    token_length = None
    credman_error = None

    if not script.is_file():
        credman_error = f"credman-token.ps1 not found at {credman_script}"
    else:
        try:
            res = subprocess.run(
                [
                    "powershell",
                    "-NoProfile",
                    "-ExecutionPolicy",
                    "Bypass",
                    "-File",
                    str(script),
                    "-Action",
                    "Status",
                ],
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=timeout,
                check=False,
            )
            out_txt = (res.stdout or "").strip()
            token_present = bool(re.search(r"\bpresent\b", out_txt, re.IGNORECASE))
            m_len = re.search(r"\blength=(\d+)\b", out_txt)
            if m_len:
                token_length = int(m_len.group(1))
            credman_ok = res.returncode == 0 and token_present
            if not credman_ok:
                credman_error = f"credman status rc={res.returncode}, present={token_present}"
        except Exception as exc:
            credman_error = f"credman status error: {exc}"

    mcp_file = pathlib.Path(agentvault_mcp_path)
    mcp_exists = mcp_file.is_file()
    desktop_retry_patch_applied = False
    if mcp_exists:
        try:
            desktop_retry_patch_applied = "AGENTVAULT_DESKTOP_RETRY_MS" in mcp_file.read_text(encoding="utf-8")
        except Exception:
            desktop_retry_patch_applied = False

    proposal_patch_exists = pathlib.Path(patch_path).is_file()

    if not credman_ok:
        status = "fail"
        note = credman_error or "CredMan token unavailable"
        summary = note
    elif not desktop_retry_patch_applied:
        status = "warn"
        note = (
            "Optional desktop-retry proposal is not yet applied to agentvault-mcp.mjs "
            "(AGENTVAULT_DESKTOP_RETRY_MS absent; read-only check — safe to leave unapplied until approved)"
        )
        summary = f"CredMan token present (len={token_length}); desktop_retry_patch_applied=False (optional proposal)"
    else:
        status = "pass"
        note = "CredMan token present and AGENTVAULT_DESKTOP_RETRY_MS applied"
        summary = f"CredMan token present (len={token_length}); desktop_retry_patch_applied=True"

    return {
        "status": status,
        "summary": summary,
        "credman_ok": credman_ok,
        "token_present": token_present,
        "token_length": token_length,
        "agentvault_mcp_exists": mcp_exists,
        "desktop_retry_patch_applied": desktop_retry_patch_applied,
        "proposal_patch_exists": proposal_patch_exists,
        "note": note,
    }


def check_rung4_phone_fallback(
    *,
    health_url=RUNG4_HEALTH_URL,
    ready_urls=RUNG4_READY_URLS,
    cf_url=RUNG4_CF_URL,
    timeout=8.0,
):
    """Check Rung 4 local phone fallback ports and unauthenticated Cloudflare Access 302."""
    probes = {}

    # 17891 /health -> ok: true
    try:
        req = urllib.request.Request(health_url, method="GET", headers={"User-Agent": _USER_AGENT})
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            data = json.loads(resp.read().decode("utf-8"))
            ok = resp.status == 200 and isinstance(data, dict) and data.get("ok") is True
            probes["health_17891"] = {"ok": ok, "status_code": resp.status, "health_ok": bool(isinstance(data, dict) and data.get("ok") is True)}
    except Exception as exc:
        probes["health_17891"] = {"ok": False, "error": _safe_http_err(exc, health_url)}

    # 17884 or 17885 /ready -> 200 (tunnel is healthy if either ready port answers)
    tunnel_ready_ports = []
    for label, url in ready_urls:
        key = f"ready_{label}"
        try:
            req = urllib.request.Request(url, method="GET", headers={"User-Agent": _USER_AGENT})
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                ok = resp.status == 200
                probes[key] = {"ok": ok, "status_code": resp.status}
        except Exception as exc:
            probes[key] = {"ok": False, "error": _safe_http_err(exc, url)}
        if probes[key]["ok"]:
            tunnel_ready_ports.append(label)

    # Cloudflare Access HEAD without following redirects -> 302 to *.cloudflareaccess.com
    opener = urllib.request.build_opener(_NoRedirectHandler())
    cf_req = urllib.request.Request(cf_url, method="HEAD", headers={"User-Agent": _USER_AGENT})
    cf_status = None
    cf_location = None
    cf_err = None
    try:
        with opener.open(cf_req, timeout=timeout) as resp:
            cf_status = resp.status
            cf_location = resp.headers.get("Location")
    except urllib.error.HTTPError as exc:
        cf_status = exc.code
        cf_location = exc.headers.get("Location") if exc.headers else None
    except Exception as exc:
        cf_err = _safe_http_err(exc, cf_url)

    loc_host = ""
    if cf_location:
        loc_host = (urllib.parse.urlsplit(cf_location).hostname or "").lower()
    cf_ok = (
        cf_err is None
        and cf_status == 302
        and (loc_host == "cloudflareaccess.com" or loc_host.endswith(".cloudflareaccess.com"))
    )
    probes["cf_access_p1455"] = {
        "ok": cf_ok,
        "status_code": cf_status,
        "redirect_host": loc_host or None,
    }
    if cf_err:
        probes["cf_access_p1455"]["error"] = cf_err

    tunnel_ok = bool(tunnel_ready_ports)
    all_ok = bool(probes["health_17891"]["ok"] and tunnel_ok and cf_ok)
    failed = []
    if not probes["health_17891"]["ok"]:
        failed.append("health_17891")
    if not tunnel_ok:
        failed.extend(f"ready_{label}" for label, _url in ready_urls)
    if not cf_ok:
        failed.append("cf_access_p1455")

    summary = (
        f"Rung 4 healthy (tunnel ready on port {', '.join(tunnel_ready_ports)})"
        if all_ok
        else f"failed probes: {', '.join(failed)}"
    )
    return {
        "status": "pass" if all_ok else "fail",
        "summary": summary,
        "tunnel_ready_ports": tunnel_ready_ports,
        **probes,
    }


def check_network_policy(*, cache_path=None, auth_path=None, api_base=API_BASE, timeout=10.0):
    """Verify enforced sensitive-site-block networkPolicyId on Browser Use Cloud."""
    from bu_session import DEFAULT_NETWORK_POLICY_ID

    enforced_id = DEFAULT_NETWORK_POLICY_ID.strip().lower()
    if cache_path is not None:
        cp = pathlib.Path(cache_path)
    else:
        env_c = (os.environ.get("BU_NETWORK_POLICY_CACHE") or "").strip()
        cp = pathlib.Path(env_c) if env_c else (pathlib.Path.home() / ".config" / "browser-harness" / "bu-network-policy.json")

    cached_id = ""
    if cp.is_file():
        try:
            cached = json.loads(cp.read_text(encoding="utf-8"))
            cached_id = (cached.get("id") or "").strip().lower() if isinstance(cached, dict) else ""
        except Exception as exc:
            return {
                "status": "fail",
                "summary": f"network policy cache unreadable: {exc}",
                "cache_path": str(cp),
                "cached": False,
            }
    elif cache_path is not None:
        return {
            "status": "warn",
            "summary": "no local network policy cache (run bu-session network-policy-ensure)",
            "cache_path": str(cp),
            "cached": False,
        }
    target_id = cached_id if (cache_path is not None and cached_id) else enforced_id

    api_key, _src = _load_api_key(auth_path)
    if not api_key:
        return {
            "status": "warn",
            "summary": f"enforced policy {target_id}; skipped live verification (API key missing)",
            "cache_path": str(cp),
            "cached": bool(cached_id),
            "id": target_id,
        }
    try:
        res = _api_get_json("/api/v4/network-policies?pageSize=100", api_key, api_base=api_base, timeout=timeout)
    except Exception as exc:
        return {
            "status": "fail",
            "summary": _safe_http_err(exc, "/api/v4/network-policies"),
            "cache_path": str(cp),
            "cached": bool(cached_id),
            "id": target_id,
        }

    items = res.get("items", []) if isinstance(res, dict) else []
    hit = next((x for x in items if isinstance(x, dict) and (x.get("id") or "").lower() == target_id), None)
    if not hit:
        return {
            "status": "fail",
            "summary": f"enforced networkPolicyId {target_id} not found on Browser Use Cloud",
            "cache_path": str(cp),
            "cached": bool(cached_id),
            "id": target_id,
        }
    blocked = ((hit.get("block") or {}).get("domains") or [])
    if hit.get("defaultAction") != "allow" or len(blocked) < 20:
        # A default other than "allow" is stricter, not weaker: flag the drift without failing.
        weaker = hit.get("defaultAction") == "allow"
        return {
            "status": "fail" if weaker else "warn",
            "summary": f"policy {hit.get('name')} {'not enforced' if weaker else 'drift'} (defaultAction={hit.get('defaultAction')}, blocked={len(blocked)})",
            "cache_path": str(cp),
            "cached": bool(cached_id),
            "id": hit.get("id"),
            "name": hit.get("name"),
            "blocked_domains_count": len(blocked),
            "version": hit.get("version"),
        }
    if cache_path is None and cached_id and cached_id != enforced_id:
        return {
            "status": "warn",
            "summary": f"{hit.get('name')} active (blocked={len(blocked)}, v{hit.get('version')}); stale local cache points to {cached_id}",
            "cache_path": str(cp),
            "cached": True,
            "id": hit.get("id"),
            "name": hit.get("name"),
            "blocked_domains_count": len(blocked),
            "version": hit.get("version"),
        }
    return {
        "status": "pass",
        "summary": f"{hit.get('name')} active (blocked={len(blocked)}, v{hit.get('version')})",
        "cache_path": str(cp),
        "cached": bool(cached_id),
        "id": hit.get("id"),
        "name": hit.get("name"),
        "blocked_domains_count": len(blocked),
        "version": hit.get("version"),
    }


def run_all_checks():
    """Run all read-only health checks in parallel and return the aggregate report dict."""
    from concurrent.futures import ThreadPoolExecutor

    tasks = (
        ("cloud_account", check_cloud_account),
        ("browser_use_cli_mcp", check_browser_use_cli_mcp),
        ("client_configs", check_client_configs),
        ("skills_parity", check_skills_parity),
        ("agentvault_status", check_agentvault_status),
        ("network_policy", check_network_policy),
        ("rung4_phone_fallback", check_rung4_phone_fallback),
        # spend_hold removed 9 Dec 2026: Browser Use Cloud has no weekly cap or hold
    )
    with ThreadPoolExecutor(max_workers=len(tasks)) as pool:
        futures = {name: pool.submit(fn) for name, fn in tasks}
        checks = {name: futures[name].result() for name, _fn in tasks}
    counts = {"pass": 0, "warn": 0, "fail": 0}
    for item in checks.values():
        st = item.get("status", "fail")
        if st not in counts:
            st = "fail"
        counts[st] += 1
    return {
        "ok": counts["fail"] == 0,
        "summary": counts,
        "checks": checks,
    }


def format_human_report(report):
    """Render a crisp plain-English summary table/lines for terminal output."""
    s = report["summary"]
    overall = "OK" if report["ok"] else "FAIL"
    lines = [
        f"Browser Use Doctor: {overall} ({s['pass']} pass, {s['warn']} warn, {s['fail']} fail)",
        "",
    ]
    for name, item in report["checks"].items():
        tag = item["status"].upper().ljust(4)
        lines.append(f"[{tag}] {name:<21} {item['summary']}")
        note = item.get("note")
        if item["status"] == "warn" and note:
            lines.append(f"       note: {note}")
    return "\n".join(lines)


def run_doctor_cmd(args=None):
    """Execute doctor checks, print JSON or human output, and exit 1 if any check failed."""
    as_json = bool(getattr(args, "json", False))
    report = run_all_checks()
    if as_json:
        print(json.dumps(report, indent=2))
    else:
        print(format_human_report(report))
    if not report["ok"]:
        sys.exit(1)
    return 0


def register_doctor_command(sp, handlers):
    """Register `doctor [--json]` subcommand with bu_session.py's parser."""
    p = sp.add_parser("doctor")
    p.add_argument("--json", action="store_true")
    handlers["doctor"] = run_doctor_cmd
    return p


def main(argv=None):
    ap = argparse.ArgumentParser(description="Read-only diagnostics for Browser Use Cloud & Rung 4.")
    ap.add_argument("--json", action="store_true")
    args = ap.parse_args(argv)
    return run_doctor_cmd(args)


if __name__ == "__main__":
    main()
