#!/usr/bin/env node
// Browser-vault gate: verifies headless Browser Use Cloud sign-in via agentvault
// through the browser-use MCP interface without an interactive owner step.
// Privacy/security: never receives, reads, stores, or prints credentials; never
// echoes raw MCP tool text, raw page bodies, or raw tool error text.
import { spawn } from "node:child_process";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { constants as osConstants } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRedactor, mcpRpcCall } from "./mcp-portal-proof.mjs";

const DEFAULT_TIMEOUT_MS = 60000;
const MAX_TOOLS_LIST_PAGES = 20;
// browser-use answers a slow start or stop only after 50 s, so never give up on one sooner.
const LIFECYCLE_TIMEOUT_MS = 60000;
const START_COLLECT_CALLS = 3;
const POSIX = process.platform !== "win32";
// Exact replies of servers/pc/browser-use/bu_mcp_wrapper.py.
const LOGIN_HINT =
  "Not signed in to Browser Use Cloud. Call the browser_login tool (it opens the browser to approve), then retry.";
const OWNED_SESSION =
  "CLOUD_SESSION_UNCERTAIN: reconcile the previous operation with provider evidence before further execution or allocation. Owned session ID: ";
const STOP_ACKNOWLEDGED = `Stop acknowledged, provider termination unverified. ${OWNED_SESSION}`;
const NO_BROWSER = "No cloud browser is running in this server.";
// Only the request that sent a start gets the child's text with an unresolved start, so this reply proves whose it is.
const OWN_START_UNRESOLVED =
  /^CLOUD_SESSION_UNCERTAIN: [^\n]* Allocation ID unknown\. [^\n]*\nBrowser server reply: /;
const RESULT_PREFIX = "__BVG_RESULT__";
const KNOWN_BROWSER_MCP_TOOLS = new Set([
  "browser_exec",
  "browser_screenshot",
  "browser_login",
  "browser_feedback"
]);
const ALLOWED_OWNER_REASONS = new Set([
  "2fa_page",
  "captcha",
  "owner_prompt",
  "native_dialog",
  "browser_login_required"
]);
const VALID_MARKER_TYPES = new Set(["auto", "text", "selector"]);

const USAGE = `Usage: node vm/verification/browser-vault-gate.mjs [options]

Options:
  --browser-mcp <url|cmd>         browser-use MCP HTTP(S) URL or stdio command (required)
  --browser-mcp-arg <arg>         Extra stdio arg appended to command (optional, repeatable)
  --login-url <url>               Target login URL (http/https, required)
  --vault-item <ref>              Agent vault item reference (required; never raw credentials)
  --logged-in-marker <marker>     Logged-in text or CSS selector (required)
  --marker-type <auto|text|selector>  How to match marker (default: auto)
  --allow-paid-starts <1|2>       Most cloud browsers this run may start (required). Each start costs money, and
                                  so does the hosted sign-in run, which uses its own cloud browser that this
                                  number does not count. That run saves its cookies to the profile, so
                                  checking them needs a second start in a fresh stdio server: pass 2. The second
                                  start follows an acknowledged stop, which is not the provider's proof that the
                                  first browser ended. An HTTP server gets one start at most, and only while it
                                  reports that no browser is running, so it can pass only if it offers
                                  fill_from_vault. No start is ever retried.
  --out <path>                    Also write the JSON report to path (optional). It is printed first; a failed
                                  write is reported on stderr and does not change the exit code.
  --timeout-ms <ms>               Per-call timeout in ms (default: ${DEFAULT_TIMEOUT_MS}; browser start and stop wait
                                  at least ${LIFECYCLE_TIMEOUT_MS})
  -h, --help                      Show this help message

Exit codes:
  0  PASS (signed in via agent vault without owner step)
  1  FAIL (gate failed or owner step needed)
  2  REFUSED (invalid CLI input)
  128+n  Interrupted by SIGINT, SIGTERM or SIGHUP. The gate first stops its own browser, which takes up to a few
     minutes if a start or a cell is still running. Further signals do not skip that stop.
`;

export class InputError extends Error {}

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

function splitCommandLine(cmd) {
  if (typeof cmd !== "string" || cmd.trim() === "") {
    throw new InputError("--browser-mcp command must not be empty");
  }
  const tokens = [];
  let current = "";
  let quote = null;
  let inToken = false;

  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i];
    if (quote) {
      if (quote === '"' && ch === "\\" && i + 1 < cmd.length && cmd[i + 1] === '"') {
        current += '"';
        i += 1;
      } else if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
    } else if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current);
        current = "";
        inToken = false;
      }
    } else {
      current += ch;
      inToken = true;
    }
  }

  if (quote) {
    throw new InputError("--browser-mcp command contains an unclosed quote");
  }
  if (inToken) {
    tokens.push(current);
  }
  if (tokens.length === 0 || !tokens[0]) {
    throw new InputError("--browser-mcp command must include an executable");
  }
  return tokens;
}

function validateVaultItem(raw) {
  if (typeof raw !== "string" || raw.trim() === "") {
    throw new InputError("--vault-item requires a non-empty value");
  }
  if (/[\u0000-\u001f\u007f]/.test(raw)) {
    throw new InputError("--vault-item must not contain control characters or newlines");
  }
  const trimmed = raw.trim();
  if (trimmed.startsWith("-")) {
    throw new InputError("--vault-item must not start with '-'");
  }
  if (/^op:\/\/(?:personal|private)(?:\/|$)/i.test(trimmed)) {
    throw new InputError("--vault-item must reference an agent vault, not Personal/Private");
  }
  if (/(?:password|passwd|pwd|secret|token|api[_-]?key)\s*[:=]/i.test(trimmed)) {
    throw new InputError("--vault-item must not contain raw credential assignments");
  }
  if (/:\/\/[^/\s@]+:[^/\s@]+@/.test(trimmed)) {
    throw new InputError("--vault-item must not contain embedded URL credentials");
  }
  return raw;
}

function validateHttpUrl(raw, flagName) {
  if (typeof raw !== "string" || raw.trim() === "") {
    throw new InputError(`${flagName} requires a non-empty URL`);
  }
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new InputError(`${flagName} is not a valid URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new InputError(`${flagName} must use http or https protocol`);
  }
  if (parsed.username || parsed.password) {
    throw new InputError(`${flagName} must not embed credentials`);
  }
  return parsed;
}

function validatePaidStarts(raw) {
  if (raw === null || raw === undefined) {
    throw new InputError("--allow-paid-starts is required: this gate starts paid cloud browsers (1 or 2)");
  }
  if (!/^[12]$/.test(String(raw))) {
    throw new InputError("--allow-paid-starts must be 1 or 2");
  }
  return Number(raw);
}

export function parseArgs(argv) {
  const cfg = {
    browserMcp: null,
    browserMcpArgs: [],
    transport: null,
    mcpUrl: null,
    stdioCommand: null,
    stdioArgs: [],
    loginUrl: null,
    loginOrigin: null,
    vaultItem: null,
    loggedInMarker: null,
    markerType: "auto",
    allowPaidStarts: null,
    out: null,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    help: false
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "-h" || token === "--help") {
      cfg.help = true;
      return cfg;
    }
    if (!token.startsWith("--")) {
      throw new InputError(`Unexpected positional argument: ${token}`);
    }

    let flag = token;
    let value;
    const eqIdx = token.indexOf("=");
    if (eqIdx !== -1) {
      flag = token.slice(0, eqIdx);
      value = token.slice(eqIdx + 1);
    } else {
      if (i + 1 >= argv.length) {
        throw new InputError(`${flag} requires a value`);
      }
      i += 1;
      value = argv[i];
    }

    if (value === undefined) {
      throw new InputError(`${flag} requires a value`);
    }

    switch (flag) {
      case "--browser-mcp":
        if (value.trim() === "") throw new InputError("--browser-mcp requires a non-empty value");
        cfg.browserMcp = value;
        break;
      case "--browser-mcp-arg":
        if (value === "") throw new InputError("--browser-mcp-arg must not be empty");
        cfg.browserMcpArgs.push(value);
        break;
      case "--login-url":
        cfg.loginUrl = value;
        break;
      case "--vault-item":
        cfg.vaultItem = value;
        break;
      case "--logged-in-marker":
        cfg.loggedInMarker = value;
        break;
      case "--marker-type":
        cfg.markerType = value;
        break;
      case "--allow-paid-starts":
        cfg.allowPaidStarts = value;
        break;
      case "--out":
        if (value.trim() === "") throw new InputError("--out requires a non-empty path");
        cfg.out = value;
        break;
      case "--timeout-ms":
        cfg.timeoutMs = value;
        break;
      default:
        throw new InputError(`Unknown argument: ${flag}`);
    }
  }

  for (const [flag, key] of [
    ["--browser-mcp", "browserMcp"],
    ["--login-url", "loginUrl"],
    ["--vault-item", "vaultItem"],
    ["--logged-in-marker", "loggedInMarker"]
  ]) {
    if (cfg[key] === null) {
      throw new InputError(`${flag} is required`);
    }
  }

  cfg.allowPaidStarts = validatePaidStarts(cfg.allowPaidStarts);

  if (/[\u0000-\u001f\u007f]/.test(cfg.browserMcp)) {
    throw new InputError("--browser-mcp must not contain control characters");
  }

  let maybeHttpUrl = null;
  if (/^https?:\/\//i.test(cfg.browserMcp.trim())) {
    maybeHttpUrl = validateHttpUrl(cfg.browserMcp.trim(), "--browser-mcp");
  } else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(cfg.browserMcp.trim())) {
    throw new InputError("--browser-mcp URL must use http or https protocol");
  }

  if (maybeHttpUrl) {
    if (cfg.browserMcpArgs.length > 0) {
      throw new InputError("--browser-mcp-arg is only supported when --browser-mcp is a stdio command");
    }
    cfg.transport = "http";
    cfg.mcpUrl = maybeHttpUrl.toString();
  } else {
    const [cmd, ...inlineArgs] = splitCommandLine(cfg.browserMcp);
    cfg.transport = "stdio";
    cfg.stdioCommand = cmd;
    cfg.stdioArgs = [...inlineArgs, ...cfg.browserMcpArgs];
  }

  const parsedLogin = validateHttpUrl(cfg.loginUrl, "--login-url");
  cfg.loginUrl = parsedLogin.toString();
  cfg.loginOrigin = `${parsedLogin.origin}${parsedLogin.pathname}`;

  cfg.vaultItem = validateVaultItem(cfg.vaultItem);

  if (typeof cfg.loggedInMarker !== "string" || cfg.loggedInMarker.trim() === "") {
    throw new InputError("--logged-in-marker requires a non-empty value");
  }
  if (/[\u0000-\u001f\u007f]/.test(cfg.loggedInMarker)) {
    throw new InputError("--logged-in-marker must not contain control characters");
  }

  if (!VALID_MARKER_TYPES.has(cfg.markerType)) {
    throw new InputError("--marker-type must be one of: auto, text, selector");
  }

  const timeoutNum = typeof cfg.timeoutMs === "number" ? cfg.timeoutMs : Number(cfg.timeoutMs);
  if (String(cfg.timeoutMs).trim() === "" || !Number.isFinite(timeoutNum) || timeoutNum <= 0) {
    throw new InputError("--timeout-ms must be a positive finite number");
  }
  cfg.timeoutMs = timeoutNum;

  return cfg;
}

export function buildOpenLoginCode(loginUrl) {
  return `BVG_STEP = "open_login"
BVG_LOGIN_URL = ${JSON.stringify(loginUrl)}
import json
from urllib.parse import urlparse

def _bvg_clean_url(raw):
    try:
        u = urlparse(str(raw or ""))
        if u.scheme in ("http", "https") and u.netloc:
            return f"{u.scheme}://{u.netloc}{u.path}"
    except Exception:
        pass
    return ""

_bvg_out = {
    "step": BVG_STEP,
    "ok": False,
    "url": "",
    "has_login_form": False,
    "owner_prompt": False,
    "two_factor": False,
    "owner_reason": None,
}
try:
    try:
        goto_url(BVG_LOGIN_URL)
    except Exception:
        new_tab(BVG_LOGIN_URL)
    import time as _bvg_time
    _bvg_deadline = _bvg_time.monotonic() + 10.0
    while _bvg_time.monotonic() < _bvg_deadline:
        try:
            _cur = page_info() or {}
            if isinstance(_cur, dict) and (_cur.get("dialog") or str(_cur.get("url") or "").startswith(("http://", "https://"))):
                break
        except Exception:
            pass
        _bvg_time.sleep(0.2)
    try:
        wait_for_load(timeout=15.0)
    except Exception:
        pass
    info = page_info() or {}
    if isinstance(info, dict) and info.get("dialog"):
        _bvg_out["ok"] = True
        _bvg_out["owner_prompt"] = True
        _bvg_out["owner_reason"] = "native_dialog"
    else:
        _bvg_out["url"] = _bvg_clean_url(info.get("url") if isinstance(info, dict) else "")
        _bvg_inspect_js = r"""(function() {
  var pw = !!document.querySelector('input[type="password"], input[autocomplete="current-password"], input[name*="password" i], input[id*="password" i]');
  var form = !!document.querySelector('form[action*="login" i], form[action*="signin" i]');
  var otpEl = !!document.querySelector('input[autocomplete="one-time-code"], input[name*="otp" i], input[name*="totp" i], input[name*="mfa" i], input[name*="2fa" i], input[id*="otp" i], input[id*="2fa" i]');
  var captchaEl = !!document.querySelector('iframe[src*="recaptcha" i], iframe[src*="hcaptcha" i], iframe[src*="turnstile" i], .g-recaptcha, .h-captcha, .cf-turnstile, [data-sitekey]');
  var txt = ((document.body && (document.body.innerText || document.body.textContent)) || "").toLowerCase();
  var twoFaTxt = /two-factor|2fa|verification code|authenticator app|one-time code|enter code|6-digit code/.test(txt);
  // A passkey/security-key mention is a challenge only when no password login is offered and the
  // page is actively asking for it; an optional "Sign in with passkey" button next to a password form is not.
  var passkeyChallenge = !pw && /(use|insert|touch|tap|waiting for|verify with|approve with) (your |a )?(passkey|security key)|(passkey|security key) (is )?required/.test(txt);
  var ownerTxt = /verify you are human|are you a robot|approve sign-in|approve this sign-in|check your phone|confirm it.?s you|consent required/.test(txt);
  var twoFactor = otpEl || twoFaTxt || passkeyChallenge;
  var ownerPrompt = captchaEl || ownerTxt;
  var reason = twoFactor ? "2fa_page" : (captchaEl ? "captcha" : (ownerPrompt ? "owner_prompt" : null));
  return JSON.stringify({ has_login_form: pw || form, two_factor: twoFactor, owner_prompt: ownerPrompt, owner_reason: reason });
})()"""
        _raw_probe = js(_bvg_inspect_js)
        _probe = json.loads(_raw_probe) if isinstance(_raw_probe, str) else (_raw_probe if isinstance(_raw_probe, dict) else {})
        _bvg_out["ok"] = True
        _bvg_out["has_login_form"] = bool(_probe.get("has_login_form"))
        _bvg_out["two_factor"] = bool(_probe.get("two_factor"))
        _bvg_out["owner_prompt"] = bool(_probe.get("owner_prompt"))
        _bvg_out["owner_reason"] = _probe.get("owner_reason")
except Exception:
    _bvg_out["ok"] = False

print("__BVG_RESULT__" + json.dumps(_bvg_out))
`;
}

// freshSessionAllowed: whether the gate can check the saved cookies in a second browser. Without that the
// hosted run could never be verified, so the cell stops before it spends money or uses the vault.
export function buildVaultSignInCode(vaultItem, loginUrl, freshSessionAllowed = true) {
  return `BVG_STEP = "vault_sign_in"
BVG_VAULT_ITEM = ${JSON.stringify(vaultItem)}
BVG_LOGIN_URL = ${JSON.stringify(loginUrl)}
BVG_FRESH_SESSION_ALLOWED = ${freshSessionAllowed ? "True" : "False"}
import json, os, re, shutil, subprocess, sys, time as _bvg_time
from pathlib import Path
from urllib.parse import urlparse

def _bvg_clean_url(raw):
    try:
        u = urlparse(str(raw or ""))
        if u.scheme in ("http", "https") and u.netloc:
            return f"{u.scheme}://{u.netloc}{u.path}"
    except Exception:
        pass
    return ""

def _bvg_find_bu_session_cmd():
    env_script = os.environ.get("BU_SESSION_PY")
    candidates = [
        Path(env_script) if env_script else None,
        Path.cwd() / "servers" / "pc" / "browser-use" / "bu_session.py",
        Path.home() / "Tools" / "browser-use-shared" / "bu_session.py",
    ]
    for cand in candidates:
        if cand is not None and cand.is_file():
            return [sys.executable, str(cand)]
    bu_session = shutil.which("bu-session") or shutil.which("bu-session.cmd")
    return [bu_session] if bu_session else []

def _bvg_run_bu_v4_item_login(vault_item, login_url):
    # Hosted Browser Use Cloud _1password plugin (Layer 2a): accepts a 26-char 1Password item ID
    # and resolves credentials server-side on josh-shared without returning secrets to the caller.
    if not re.fullmatch(r"[a-z0-9]{26}", str(vault_item or "")):
        return False, False, False, False, None
    parsed_login = urlparse(str(login_url or ""))
    host = parsed_login.hostname or ""
    if not host:
        return False, False, False, False, None
    bu_args = _bvg_find_bu_session_cmd()
    if not bu_args:
        return False, False, False, False, None
    if not BVG_FRESH_SESSION_ALLOWED:
        return False, False, False, False, "fresh_session"
    task = f"Open {login_url} and sign in using login_username and login_password. Stop immediately if 2FA, OTP, CAPTCHA, or owner approval appears."
    cmd = [*bu_args, "v4-run", "--task", task, "--item", vault_item, "--domains", host, "--wait", "--max-wait", "30"]
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=90, check=False)
    except Exception:
        return False, False, False, False, None
    if proc.returncode != 0:
        return False, False, False, False, None
    try:
        parsed = json.loads(proc.stdout or "")
    except Exception:
        return False, False, False, False, None
    if not isinstance(parsed, dict):
        return False, False, False, False, None
    status = str(parsed.get("status") or "").lower()
    run_id = str(parsed.get("id") or "")
    if status not in ("finished", "completed", "succeeded", "ok", "failed", "cancelled", "stopped") and re.fullmatch(r"[A-Za-z0-9_-]{1,128}", run_id):
        # --max-wait only bounds polling; stop a still-running hosted run so it cannot keep using the vault.
        try:
            subprocess.run([*bu_args, "v4-stop", run_id], capture_output=True, text=True, timeout=30, check=False)
        except Exception:
            pass
        return False, False, False, False, None
    out_text = str(parsed.get("output") or "").lower()
    if any(k in out_text for k in ("two-factor", "2fa", "verification code", "authenticator", "one-time code", "otp")):
        return False, True, True, True, "2fa_page"
    if any(k in out_text for k in ("captcha", "verify you are human", "approve sign-in", "owner approval")):
        return False, True, True, True, "owner_prompt"
    if status not in ("finished", "completed", "succeeded", "ok"):
        return False, False, False, False, None
    # The cookies are now in the saved profile, not in this browser. The gate checks them in a fresh one.
    return True, True, True, False, None

_bvg_out = {
    "step": BVG_STEP,
    "ok": False,
    "filled": False,
    "submitted": False,
    "needs_fresh_session": False,
    "url": "",
    "owner_prompt": False,
    "two_factor": False,
    "owner_reason": None,
}
try:
    _pre_info = page_info() or {}
    _pre_url = _bvg_clean_url(_pre_info.get("url") if isinstance(_pre_info, dict) else "")
    _v4_owner = False
    _v4_reason = None
    _fresh = False
    _fn = globals().get("fill_from_vault")
    if callable(_fn):
        _res = _fn(BVG_VAULT_ITEM, submit=True)
        if isinstance(_res, dict):
            _filled = bool(_res.get("filled", _res.get("ok", False)))
            _submitted = bool(_res.get("submitted", _filled))
            _ok = bool(_res.get("ok", _filled))
        else:
            _filled = bool(_res)
            _submitted = bool(_res)
            _ok = bool(_res)
    else:
        _ok, _filled, _submitted, _v4_owner, _v4_reason = _bvg_run_bu_v4_item_login(BVG_VAULT_ITEM, BVG_LOGIN_URL)
        _fresh = _ok or _v4_reason == "fresh_session"

    if _v4_owner:
        _bvg_out["owner_prompt"] = True
        _bvg_out["two_factor"] = (_v4_reason == "2fa_page")
        _bvg_out["owner_reason"] = _v4_reason
    elif _ok and _submitted and not _fresh:
        _nav_deadline = _bvg_time.monotonic() + 5.0
        while _bvg_time.monotonic() < _nav_deadline:
            try:
                _cur = page_info() or {}
                if isinstance(_cur, dict):
                    if _cur.get("dialog"):
                        break
                    _cur_u = _bvg_clean_url(_cur.get("url"))
                    if _cur_u and _cur_u != _pre_url:
                        break
            except Exception:
                pass
            _bvg_time.sleep(0.25)
    if _ok and not _v4_owner and not _fresh:
        try:
            wait_for_load(timeout=15.0)
        except Exception:
            pass
        info = page_info() or {}
        if isinstance(info, dict) and info.get("dialog"):
            _bvg_out["owner_prompt"] = True
            _bvg_out["owner_reason"] = "native_dialog"
        else:
            _bvg_out["url"] = _bvg_clean_url(info.get("url") if isinstance(info, dict) else "")
            _bvg_post_js = r"""(function() {
  var otpEl = !!document.querySelector('input[autocomplete="one-time-code"], input[name*="otp" i], input[name*="totp" i], input[name*="mfa" i], input[name*="2fa" i], input[id*="otp" i], input[id*="2fa" i]');
  var captchaEl = !!document.querySelector('iframe[src*="recaptcha" i], iframe[src*="hcaptcha" i], iframe[src*="turnstile" i], .g-recaptcha, .h-captcha, .cf-turnstile, [data-sitekey]');
  var nodes = document.querySelectorAll('h1, h2, h3, [role="alert"], form, label');
  var focused = Array.prototype.map.call(nodes, function(n) { return (n.innerText || n.textContent || ''); }).join(' ').toLowerCase();
  var bodyTxt = ((document.body && (document.body.innerText || document.body.textContent)) || '').toLowerCase();
  var twoFaTxt = /two-factor|verification code|authenticator app|one-time code|enter code|6-digit code/.test(focused) || (!!document.querySelector('form') && /two-factor|verification code|authenticator|one-time code/.test(bodyTxt));
  var ownerTxt = /verify you are human|are you a robot|approve sign-in|approve this sign-in|check your phone|confirm it.?s you|consent required/.test(bodyTxt);
  var twoFactor = otpEl || twoFaTxt;
  var ownerPrompt = captchaEl || ownerTxt;
  var reason = twoFactor ? "2fa_page" : (captchaEl ? "captcha" : (ownerPrompt ? "owner_prompt" : null));
  return JSON.stringify({ two_factor: twoFactor, owner_prompt: ownerPrompt, owner_reason: reason });
})()"""
            _raw_probe = js(_bvg_post_js)
            _probe = json.loads(_raw_probe) if isinstance(_raw_probe, str) else (_raw_probe if isinstance(_raw_probe, dict) else {})
            _bvg_out["two_factor"] = bool(_probe.get("two_factor"))
            _bvg_out["owner_prompt"] = bool(_probe.get("owner_prompt"))
            _bvg_out["owner_reason"] = _probe.get("owner_reason")
    _bvg_out["ok"] = bool(_ok)
    _bvg_out["filled"] = bool(_filled)
    _bvg_out["submitted"] = bool(_submitted)
    _bvg_out["needs_fresh_session"] = bool(_fresh)
except Exception:
    _bvg_out["ok"] = False

print("__BVG_RESULT__" + json.dumps(_bvg_out))
`;
}

export function buildVerifySessionCode(loggedInMarker, markerType) {
  return `BVG_STEP = "verify_session"
BVG_MARKER = ${JSON.stringify(loggedInMarker)}
BVG_MARKER_TYPE = ${JSON.stringify(markerType)}
import json
from urllib.parse import urlparse

def _bvg_clean_url(raw):
    try:
        u = urlparse(str(raw or ""))
        if u.scheme in ("http", "https") and u.netloc:
            return f"{u.scheme}://{u.netloc}{u.path}"
    except Exception:
        pass
    return ""

_bvg_out = {
    "step": BVG_STEP,
    "ok": False,
    "url": "",
    "marker_found": False,
    "matched_by": None,
    "owner_prompt": False,
    "two_factor": False,
    "owner_reason": None,
}
try:
    info = page_info() or {}
    if isinstance(info, dict) and info.get("dialog"):
        _bvg_out["ok"] = True
        _bvg_out["owner_prompt"] = True
        _bvg_out["owner_reason"] = "native_dialog"
    else:
        _bvg_out["url"] = _bvg_clean_url(info.get("url") if isinstance(info, dict) else "")
        _bvg_verify_fn = r"""(function(marker, mtype) {
  var otpEl = !!document.querySelector('input[autocomplete="one-time-code"], input[name*="otp" i], input[name*="totp" i], input[name*="mfa" i], input[name*="2fa" i], input[id*="otp" i], input[id*="2fa" i]');
  var captchaEl = !!document.querySelector('iframe[src*="recaptcha" i], iframe[src*="hcaptcha" i], iframe[src*="turnstile" i], .g-recaptcha, .h-captcha, .cf-turnstile, [data-sitekey]');
  var txt = ((document.body && (document.body.innerText || document.body.textContent)) || '');
  var low = txt.toLowerCase();
  var nodes = document.querySelectorAll('h1, h2, h3, [role="alert"], form, label');
  var focused = Array.prototype.map.call(nodes, function(n) { return (n.innerText || n.textContent || ''); }).join(' ').toLowerCase();
  var twoFaTxt = /two-factor|verification code|authenticator app|one-time code|enter code|6-digit code/.test(focused) || (!!document.querySelector('form') && /two-factor|verification code|authenticator|one-time code/.test(low));
  var ownerTxt = /verify you are human|are you a robot|approve sign-in|approve this sign-in|check your phone|confirm it.?s you|consent required/.test(low);
  var twoFactor = otpEl || twoFaTxt;
  var ownerPrompt = captchaEl || ownerTxt;
  var reason = twoFactor ? '2fa_page' : (captchaEl ? 'captcha' : (ownerPrompt ? 'owner_prompt' : null));
  var found = false;
  var matchedBy = null;
  var trimmedMarker = String(marker || '').trim();
  var looksLikeSelector = trimmedMarker.charAt(0) === '#' || trimmedMarker.charAt(0) === '.' || trimmedMarker.charAt(0) === '[';
  if (mtype === 'selector' || (mtype === 'auto' && looksLikeSelector)) {
    try {
      if (document.querySelector(trimmedMarker) !== null) {
        found = true;
        matchedBy = 'selector';
      }
    } catch (e) {}
  }
  if (!found && (mtype === 'text' || mtype === 'auto')) {
    if (txt.indexOf(marker) !== -1) {
      found = true;
      matchedBy = 'text';
    }
  }
  return JSON.stringify({ marker_found: found, matched_by: matchedBy, two_factor: twoFactor, owner_prompt: ownerPrompt, owner_reason: reason });
})"""
        _bvg_verify_js = _bvg_verify_fn + "(" + json.dumps(BVG_MARKER) + ", " + json.dumps(BVG_MARKER_TYPE) + ")"
        _raw_probe = js(_bvg_verify_js)
        _probe = json.loads(_raw_probe) if isinstance(_raw_probe, str) else (_raw_probe if isinstance(_raw_probe, dict) else {})
        _bvg_out["ok"] = True
        _bvg_out["marker_found"] = bool(_probe.get("marker_found"))
        _bvg_out["matched_by"] = _probe.get("matched_by") if _bvg_out["marker_found"] else None
        _bvg_out["two_factor"] = bool(_probe.get("two_factor"))
        _bvg_out["owner_prompt"] = bool(_probe.get("owner_prompt"))
        _bvg_out["owner_reason"] = _probe.get("owner_reason")
except Exception:
    _bvg_out["ok"] = False

print("__BVG_RESULT__" + json.dumps(_bvg_out))
`;
}

const ABORTED = Object.freeze({ ok: false, result: null, aborted: true });

// Settles with ABORTED as soon as the signal fires; the request itself is left to end on its own.
function orAborted(signal, send) {
  if (signal?.aborted) return Promise.resolve(ABORTED);
  if (!signal) return send();
  return new Promise((resolvePromise, rejectPromise) => {
    const onAbort = () => resolvePromise(ABORTED);
    signal.addEventListener("abort", onAbort, { once: true });
    send()
      .then(resolvePromise, rejectPromise)
      .finally(() => signal.removeEventListener("abort", onAbort));
  });
}

async function sendHttpNotification({ url, headers, timeoutMs }) {
  let res;
  try {
    res = await fetch(url, {
      method: "POST",
      redirect: "manual",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      signal: AbortSignal.timeout(timeoutMs)
    });
    await res.arrayBuffer().catch(() => {});
  } catch {
    return { ok: false };
  }
  const st = res.status;
  if (st === 200 || st === 202 || st === 204 || st === 405) {
    return { ok: true };
  }
  return { ok: false };
}

function createHttpClient(url, headers, timeoutMs, redact) {
  let nextId = 1;
  let sessionId = null;

  const baseHeaders = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    ...headers
  };

  function currentHeaders() {
    return sessionId ? { ...baseHeaders, "Mcp-Session-Id": sessionId } : baseHeaders;
  }

  return {
    async request(method, params, callTimeoutMs = timeoutMs) {
      const res = await mcpRpcCall({
        url,
        method,
        params,
        id: nextId++,
        headers: currentHeaders(),
        timeoutMs: callTimeoutMs,
        redact
      });
      if (res.sessionId) {
        sessionId = res.sessionId;
      }
      if (!res.ok) {
        return { ok: false, result: null };
      }
      return { ok: true, result: res.result };
    },
    async notifyInitialized() {
      return sendHttpNotification({ url, headers: currentHeaders(), timeoutMs });
    },
    async close() {
      if (!sessionId) return;
      try {
        const res = await fetch(url, {
          method: "DELETE",
          redirect: "manual",
          headers: currentHeaders(),
          signal: AbortSignal.timeout(Math.min(timeoutMs, 5000))
        });
        await res.arrayBuffer().catch(() => {});
      } catch {
        // Best-effort Streamable HTTP session teardown.
      }
    }
  };
}

function createStdioClient(command, args, timeoutMs, env) {
  let child = null;
  let closed = false;
  let exitDetected = false; // no more replies can come
  let exited = false; // the process itself has ended
  let nextId = 1;
  let stdoutBuf = "";
  const pending = new Map();

  function failAllPending() {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.resolve({ ok: false, result: null });
    }
    pending.clear();
  }

  function markDead() {
    exitDetected = true;
    failAllPending();
  }

  // On POSIX the wrapper leads its own process group, so this also reaches the server that it started.
  function kill(sig) {
    try {
      if (POSIX && child.pid) process.kill(-child.pid, sig);
      else if (!exited) child.kill(sig);
    } catch {
      // already gone
    }
  }
  const killOnExit = () => kill("SIGKILL");

  // Whatever still holds the pipes, this process no longer waits for it.
  function release() {
    kill("SIGKILL");
    process.removeListener("exit", killOnExit);
    for (const stream of child.stdio) stream?.destroy();
    child.unref();
  }

  function start() {
    if (child || closed) return;
    child = spawn(command, args, {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      detached: POSIX, // so Ctrl-C reaches only the gate, which must still send the stop through the wrapper
      env
    });
    process.once("exit", killOnExit);
    child.stderr.on("data", () => {
      // Drain child stderr without ever printing or storing it.
    });
    child.stdin.on("error", markDead);
    child.on("error", markDead);
    child.on("close", markDead);
    child.on("exit", () => {
      exited = true;
      // "close" can be held up by a leftover process on the pipes; allow a moment for replies already sent.
      if (!closed) setTimeout(markDead, 200);
    });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdoutBuf += chunk;
      let idx;
      while ((idx = stdoutBuf.indexOf("\n")) !== -1) {
        const line = stdoutBuf.slice(0, idx).trim();
        stdoutBuf = stdoutBuf.slice(idx + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (!isPlainObject(msg) || !("id" in msg)) continue;
        const entry = pending.get(msg.id);
        if (!entry) continue;
        pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error || !("result" in msg)) {
          entry.resolve({ ok: false, result: null });
        } else {
          entry.resolve({ ok: true, result: msg.result });
        }
      }
    });
  }

  return {
    request(method, params, callTimeoutMs = timeoutMs) {
      start();
      if (closed || exitDetected || !child || !child.stdin.writable) {
        return Promise.resolve({ ok: false, result: null });
      }
      const id = nextId++;
      const payload = `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`;
      return new Promise((resolvePromise) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          resolvePromise({ ok: false, result: null });
        }, callTimeoutMs);
        pending.set(id, { resolve: resolvePromise, timer });
        try {
          child.stdin.write(payload, "utf8", (err) => {
            if (err) {
              const entry = pending.get(id);
              if (entry) {
                pending.delete(id);
                clearTimeout(entry.timer);
                entry.resolve({ ok: false, result: null });
              }
            }
          });
        } catch {
          const entry = pending.get(id);
          if (entry) {
            pending.delete(id);
            clearTimeout(entry.timer);
            entry.resolve({ ok: false, result: null });
          }
        }
      });
    },
    async notifyInitialized() {
      start();
      if (closed || exitDetected || !child || !child.stdin.writable) {
        return { ok: false };
      }
      const payload = `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`;
      return new Promise((resolvePromise) => {
        try {
          child.stdin.write(payload, "utf8", (err) => resolvePromise({ ok: !err }));
        } catch {
          resolvePromise({ ok: false });
        }
      });
    },
    async close() {
      if (closed) return;
      closed = true;
      failAllPending();
      if (!child) return;
      if (!exited && child.pid) {
        await new Promise((resolveClose) => {
          const timers = [
            setTimeout(() => kill("SIGTERM"), 300),
            setTimeout(() => kill("SIGKILL"), 700),
            setTimeout(resolveClose, 1000)
          ];
          child.once("close", () => {
            timers.forEach(clearTimeout);
            resolveClose();
          });
          child.stdin.end();
        });
      }
      release();
    }
  };
}

function extractResultText(result) {
  if (!isPlainObject(result) || !Array.isArray(result.content)) return "";
  const parts = [];
  for (const item of result.content) {
    if (isPlainObject(item) && typeof item.text === "string") {
      parts.push(item.text);
    }
  }
  return parts.join("\n");
}

function parseBvgResult(rawText) {
  if (typeof rawText !== "string" || !rawText) return null;
  const lines = rawText.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const trimmed = lines[i].trimStart();
    if (!trimmed.startsWith(RESULT_PREFIX)) continue;
    const jsonPart = trimmed.slice(RESULT_PREFIX.length).trim();
    if (!jsonPart) continue;
    try {
      const parsed = JSON.parse(jsonPart);
      if (isPlainObject(parsed)) return parsed;
    } catch {
      return null;
    }
  }
  return null;
}

function detectBrowserLoginError(rawText) {
  if (typeof rawText !== "string" || !rawText) return false;
  const lower = rawText.toLowerCase();
  if (lower.includes("no reply from browser-use within") || lower.includes("refused:")) {
    return false;
  }
  if (lower.includes("cloud browser auto-start failed") && lower.includes("detail:")) {
    const detail = lower.slice(lower.indexOf("detail:") + "detail:".length);
    return (
      detail.includes("not signed in") ||
      detail.includes("unauthorized") ||
      detail.includes("401") ||
      detail.includes("api key") ||
      detail.includes("browser_login") ||
      detail.includes("waiting for the user to approve")
    );
  }
  return (
    lower.includes("not signed in to browser use cloud") ||
    lower.includes("call the browser_login tool") ||
    lower.includes("waiting for the user to approve") ||
    (lower.includes("browser_login") &&
      (lower.includes("not signed in") || lower.includes("unauthorized") || lower.includes("401") || lower.includes("login")))
  );
}

function sanitizeOwnerReason(rawReason, isTwoFactor) {
  if (typeof rawReason === "string") {
    const normalized = rawReason.trim().toLowerCase();
    if (ALLOWED_OWNER_REASONS.has(normalized)) {
      return normalized;
    }
  }
  return isTwoFactor ? "2fa_page" : "owner_prompt";
}

function evaluateExecStep(stepName, callOutcome) {
  if (callOutcome.aborted) {
    return { ok: false, ownerStepNeeded: false, ownerReason: null, parsed: null, errorCategory: "interrupted" };
  }
  if (!callOutcome.ok || !isPlainObject(callOutcome.result)) {
    return { ok: false, ownerStepNeeded: false, ownerReason: null, parsed: null, errorCategory: `${stepName} failed` };
  }
  const result = callOutcome.result;
  const rawText = extractResultText(result);
  const isError = result.isError === true;

  if (isError && detectBrowserLoginError(rawText)) {
    return {
      ok: false,
      ownerStepNeeded: true,
      ownerReason: "browser_login_required",
      parsed: null,
      errorCategory: "owner step needed"
    };
  }

  const parsed = parseBvgResult(rawText);
  if (!parsed || parsed.step !== stepName) {
    return {
      ok: false,
      ownerStepNeeded: false,
      ownerReason: null,
      parsed: null,
      errorCategory: isError ? `${stepName} failed` : "malformed browser_exec result"
    };
  }

  if (parsed.two_factor === true || parsed.owner_prompt === true) {
    return {
      ok: false,
      ownerStepNeeded: true,
      ownerReason: sanitizeOwnerReason(parsed.owner_reason, parsed.two_factor === true),
      parsed,
      errorCategory: "owner step needed"
    };
  }

  if (isError || parsed.ok === false) {
    return {
      ok: false,
      ownerStepNeeded: false,
      ownerReason: null,
      parsed,
      errorCategory: `${stepName} failed`
    };
  }

  if (typeof parsed.ok !== "boolean") {
    return {
      ok: false,
      ownerStepNeeded: false,
      ownerReason: null,
      parsed,
      errorCategory: "malformed browser_exec result"
    };
  }

  return { ok: true, ownerStepNeeded: false, ownerReason: null, parsed, errorCategory: null };
}

function ownedSessionId(text, prefix = OWNED_SESSION) {
  return text.startsWith(prefix) ? text.slice(prefix.length).match(/^(\S+)\.(?:\s|$)/)?.[1] ?? null : null;
}

function startReceiptId(text) {
  const line = text.split(/\r?\n/).find((l) => l.startsWith("BU-START-RECEIPT "));
  try {
    const { id } = JSON.parse(line.slice("BU-START-RECEIPT ".length));
    return typeof id === "string" && id ? id : null;
  } catch {
    return null;
  }
}

// One paid browser in one wrapper process: one start, then one stop, neither ever repeated.
// sharedServer: other agents may use the same wrapper (HTTP), so only a session proven to be ours may be stopped.
function createBrowserSession(client, timeoutMs, { sharedServer = false, signal = null } = {}) {
  const lifecycleMs = Math.max(timeoutMs, LIFECYCLE_TIMEOUT_MS);
  let sessionId = null; // never leaves this function
  let stopOwed = false;
  let unanswered = false;

  const send = (code, callTimeoutMs = timeoutMs) =>
    client.request("tools/call", { name: "browser_exec", arguments: { code } }, callTimeoutMs);

  return {
    async exec(code) {
      const call = await orAborted(signal, () => send(code));
      if (!call.ok) unanswered = true;
      return call;
    },
    // An abort does not cut this short: only the reply shows what there is to stop.
    async start() {
      const notStarted = (reason, loginNeeded = false) => ({ ok: false, reason, loginNeeded, mayHaveStarted: false });
      if (sharedServer) {
        const idle = await orAborted(signal, () => send(""));
        const text = extractResultText(idle.result);
        if (!idle.ok || idle.result?.isError === true || text !== NO_BROWSER) {
          return notStarted(
            idle.ok
              ? "browser server is in use or already used its one start; restart it or use a stdio command"
              : "browser server did not confirm that it has no browser",
            idle.result?.isError === true && detectBrowserLoginError(text)
          );
        }
      }
      if (signal?.aborted) return notStarted("interrupted");
      stopOwed = true; // until a reply proves that nothing was allocated for this gate
      const call = await send("start_remote_daemon()", lifecycleMs);
      const text = extractResultText(call.result);
      if (call.ok && call.result?.isError !== true) {
        sessionId = startReceiptId(text);
        return { ok: sessionId !== null, reason: "browser start gave no receipt", loginNeeded: false, mayHaveStarted: true };
      }
      if (text.trim() === LOGIN_HINT || text.startsWith("Refused before dispatch:")) {
        stopOwed = false;
        return notStarted("browser start refused", text.trim() === LOGIN_HINT);
      }
      if (text.startsWith("CLOUD_SESSION_ACTIVE:") || ownedSessionId(text) !== null) {
        // A known ID in reply to a start is an earlier session of a shared server. It is not ours to stop.
        stopOwed = false;
        return notStarted("browser server already used its one start; restart it or use a stdio command");
      }
      if (sharedServer && !OWN_START_UNRESOLVED.test(text)) {
        // The reply was lost. An ID collected now could be another agent's, so there is nothing safe to do here.
        return { ok: false, reason: "browser start not confirmed", loginNeeded: false, mayHaveStarted: true };
      }
      // Slow or unknown start: an empty cell allocates nothing and waits for the receipt, which allows only the stop.
      for (let i = 0; i < START_COLLECT_CALLS && sessionId === null; i += 1) {
        sessionId = ownedSessionId(extractResultText((await send("", lifecycleMs)).result));
      }
      return {
        ok: false,
        reason: sessionId ? "browser start too slow; the wrapper then allows only its stop" : "browser start not confirmed",
        loginNeeded: detectBrowserLoginError(text),
        mayHaveStarted: true
      };
    },
    // null: no stop owed; true: the wrapper acknowledged the stop of this session; false: not confirmed.
    async stop() {
      if (!stopOwed) return null;
      stopOwed = false;
      if (sharedServer && sessionId === null) return false;
      try {
        // The wrapper takes one call at a time, so after a cell with no reply the stop first waits for that cell.
        const call = await send("stop_remote_daemon()", unanswered ? 2 * lifecycleMs : lifecycleMs);
        const stoppedId = ownedSessionId(extractResultText(call.result), STOP_ACKNOWLEDGED);
        return call.result?.isError === true && stoppedId !== null && (sessionId === null || stoppedId === sessionId);
      } catch {
        return false;
      }
    }
  };
}

// initialize -> notifications/initialized -> tools/list
async function connectMcp(client, signal) {
  const fail = (reason, detail = reason) => ({ ok: false, reason, detail, tools: [], toolCount: 0 });
  const initRes = await orAborted(signal, () =>
    client.request("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "browser-vault-gate", version: "1.0.0" }
    })
  );
  if (!initRes.ok) return fail("mcp initialize failed");
  const notifRes = await orAborted(signal, () => client.notifyInitialized());
  if (!notifRes.ok) return fail("mcp initialize failed", "notifications/initialized failed");

  const allTools = [];
  let cursor;
  let complete = false;
  for (let page = 0; page < MAX_TOOLS_LIST_PAGES && !complete; page += 1) {
    const listRes = await orAborted(signal, () => client.request("tools/list", cursor ? { cursor } : {}));
    if (!listRes.ok || !isPlainObject(listRes.result) || !Array.isArray(listRes.result.tools)) break;
    allTools.push(...listRes.result.tools);
    cursor = listRes.result.nextCursor;
    complete = typeof cursor !== "string" || cursor.length === 0;
  }
  if (!complete) return fail("mcp tools/list failed");

  const tools = allTools
    .map((t) => (isPlainObject(t) && typeof t.name === "string" ? t.name.trim() : ""))
    .filter((name) => KNOWN_BROWSER_MCP_TOOLS.has(name));
  if (!tools.includes("browser_exec")) {
    return { ...fail("browser_exec tool missing"), tools, toolCount: allTools.length };
  }
  return { ok: true, reason: null, detail: `connected (${allTools.length} tools)`, tools, toolCount: allTools.length };
}

function normalizeRuntimeConfig(rawCfg) {
  const loginParsed = validateHttpUrl(rawCfg.loginUrl, "--login-url");
  const markerType = rawCfg.markerType ?? "auto";
  const timeoutMs = rawCfg.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let transport = rawCfg.transport;
  let mcpUrl = rawCfg.mcpUrl ?? null;
  let stdioCommand = rawCfg.stdioCommand ?? null;
  let stdioArgs = Array.isArray(rawCfg.stdioArgs) ? rawCfg.stdioArgs : [];

  if (!transport && rawCfg.browserMcp) {
    const parsed = parseArgs([
      "--browser-mcp", rawCfg.browserMcp,
      ...(Array.isArray(rawCfg.browserMcpArgs) ? rawCfg.browserMcpArgs.flatMap((a) => ["--browser-mcp-arg", a]) : []),
      "--login-url", rawCfg.loginUrl,
      "--vault-item", rawCfg.vaultItem,
      "--logged-in-marker", rawCfg.loggedInMarker,
      "--marker-type", markerType,
      ...(rawCfg.allowPaidStarts == null ? [] : ["--allow-paid-starts", String(rawCfg.allowPaidStarts)]),
      "--timeout-ms", String(timeoutMs)
    ]);
    return parsed;
  }

  if (transport !== "http" && transport !== "stdio") {
    throw new InputError("transport must be 'http' or 'stdio'");
  }
  if (transport === "http") {
    mcpUrl = validateHttpUrl(mcpUrl, "--browser-mcp").toString();
  } else if (typeof stdioCommand !== "string" || stdioCommand.trim() === "") {
    throw new InputError("--browser-mcp stdio command is required");
  }
  const allowPaidStarts = validatePaidStarts(rawCfg.allowPaidStarts);
  const vaultItem = validateVaultItem(rawCfg.vaultItem);
  if (typeof rawCfg.loggedInMarker !== "string" || rawCfg.loggedInMarker.trim() === "") {
    throw new InputError("--logged-in-marker requires a non-empty value");
  }
  if (/[\u0000-\u001f\u007f]/.test(rawCfg.loggedInMarker)) {
    throw new InputError("--logged-in-marker must not contain control characters");
  }
  if (!VALID_MARKER_TYPES.has(markerType)) {
    throw new InputError("--marker-type must be one of: auto, text, selector");
  }
  const timeoutNum = typeof timeoutMs === "number" ? timeoutMs : Number(timeoutMs);
  if (!Number.isFinite(timeoutNum) || timeoutNum <= 0) {
    throw new InputError("--timeout-ms must be a positive finite number");
  }

  return {
    ...rawCfg,
    transport,
    mcpUrl,
    stdioCommand,
    stdioArgs,
    vaultItem,
    loginUrl: loginParsed.toString(),
    loginOrigin: rawCfg.loginOrigin || `${loginParsed.origin}${loginParsed.pathname}`,
    markerType,
    allowPaidStarts,
    timeoutMs: timeoutNum
  };
}

function buildEnvRedactor(env = process.env) {
  return createRedactor([
    env.BROWSER_MCP_CF_ACCESS_CLIENT_ID || "",
    env.BROWSER_MCP_CF_ACCESS_CLIENT_SECRET || "",
    env.CF_ACCESS_CLIENT_ID || "",
    env.CF_ACCESS_CLIENT_SECRET || ""
  ]);
}

// signal: an AbortSignal that ends the run early. The browser is still stopped, once, and a report is still returned.
export async function runGate(rawCfg, env = process.env, { signal = null } = {}) {
  const cfg = normalizeRuntimeConfig(rawCfg);

  const cfId = env.BROWSER_MCP_CF_ACCESS_CLIENT_ID || env.CF_ACCESS_CLIENT_ID || "";
  const cfSecret = env.BROWSER_MCP_CF_ACCESS_CLIENT_SECRET || env.CF_ACCESS_CLIENT_SECRET || "";
  const redact = buildEnvRedactor(env);

  const httpHeaders = {};
  if (cfId && cfSecret) {
    httpHeaders["CF-Access-Client-Id"] = cfId;
    httpHeaders["CF-Access-Client-Secret"] = cfSecret;
  }

  let client =
    cfg.transport === "http"
      ? createHttpClient(cfg.mcpUrl, httpHeaders, cfg.timeoutMs, redact)
      : createStdioClient(cfg.stdioCommand, cfg.stdioArgs, cfg.timeoutMs, env);

  // An HTTP server is one shared wrapper process, so it can never give a second start.
  const maxStarts = cfg.transport === "stdio" ? cfg.allowPaidStarts : 1;

  const checks = {
    mcpConnect: { status: "FAIL", detail: "not run" },
    startBrowser: { status: "FAIL", detail: "not run" },
    openLogin: { status: "FAIL", detail: "not run" },
    signedOutFirst: { status: "FAIL", detail: "not run" },
    vaultSignIn: { status: "FAIL", detail: "not run" },
    verifySession: { status: "FAIL", detail: "not run" },
    noOwnerStep: { status: "PASS", detail: "no owner prompt observed" }
  };

  let browserReady = false;
  let session = null;
  let browserStarts = 0;
  let cleanupOk = null;
  let mcpTools = [];
  let mcpToolCount = 0;
  let ownerStepNeeded = false;
  let ownerReason = null;
  let markerFound = false;
  let matchedBy = null;
  let failureReason = null;

  const skipChecks = (why, ...keys) => {
    for (const key of keys) checks[key] = { status: "FAIL", detail: `skipped (${why})` };
  };

  async function startBrowser() {
    session = createBrowserSession(client, cfg.timeoutMs, { sharedServer: cfg.transport === "http", signal });
    const start = await session.start();
    if (start.mayHaveStarted) browserStarts += 1;
    if (start.ok) {
      checks.startBrowser = { status: "PASS", detail: `browser started (${browserStarts} of ${maxStarts} allowed)` };
      return true;
    }
    failureReason = start.reason;
    checks.startBrowser = { status: "FAIL", detail: start.reason };
    if (start.loginNeeded) {
      ownerStepNeeded = true;
      ownerReason = "browser_login_required";
      checks.noOwnerStep = { status: "FAIL", detail: `owner step needed (${ownerReason})` };
    }
    return false;
  }

  async function endSession() {
    const stopped = session ? await session.stop() : null;
    if (stopped !== null) cleanupOk = stopped && cleanupOk !== false;
    await client.close();
  }

  // The hosted sign-in saved its cookies to the profile, which only a newly started browser loads. A wrapper
  // process allows one start even after a clean stop, so stop and close it, then start in a fresh process.
  async function openFreshSession() {
    await endSession();
    if (cleanupOk !== true) {
      failureReason = "browser cleanup failed";
      return false;
    }
    if (signal?.aborted) {
      failureReason = "interrupted";
      return false;
    }
    client = createStdioClient(cfg.stdioCommand, cfg.stdioArgs, cfg.timeoutMs, env);
    const connection = await connectMcp(client, signal);
    if (!connection.ok) {
      failureReason = connection.reason;
      return false;
    }
    if (!(await startBrowser())) return false;
    // Only the navigation counts here: verify_session makes its own owner-step checks on a signed-in page.
    const opened = evaluateExecStep("open_login", await session.exec(buildOpenLoginCode(cfg.loginUrl)));
    if (opened.parsed?.ok !== true) {
      failureReason = "open_login failed in the fresh session";
      return false;
    }
    return true;
  }

  // Cookies already in the profile, or a marker that the login page shows too, would pass without any sign-in.
  async function checkSignedOut() {
    const before = evaluateExecStep(
      "verify_session",
      await session.exec(buildVerifySessionCode(cfg.loggedInMarker, cfg.markerType))
    );
    if (before.parsed?.marker_found === true) {
      failureReason = "already signed in, or marker is on the login page";
    } else if (before.ownerStepNeeded) {
      ownerStepNeeded = true;
      ownerReason = before.ownerReason;
      failureReason = "owner step needed";
      checks.noOwnerStep = { status: "FAIL", detail: `owner step needed (${ownerReason})` };
    } else if (!before.ok) {
      failureReason = `check before sign-in failed (${before.errorCategory})`;
    } else {
      checks.signedOutFirst = { status: "PASS", detail: "marker absent before sign-in" };
      return true;
    }
    checks.signedOutFirst = { status: "FAIL", detail: failureReason };
    return false;
  }

  try {
    const connection = await connectMcp(client, signal);
    mcpTools = connection.tools;
    mcpToolCount = connection.toolCount;
    checks.mcpConnect = { status: connection.ok ? "PASS" : "FAIL", detail: connection.detail };
    if (!connection.ok) {
      failureReason = connection.reason;
      skipChecks("mcpConnect failed", "startBrowser", "openLogin", "signedOutFirst", "vaultSignIn", "verifySession");
    } else if (!(await startBrowser())) {
      skipChecks("startBrowser failed", "openLogin", "signedOutFirst", "vaultSignIn", "verifySession");
    } else {
      browserReady = true;
    }

    // Step 1: open_login
    if (browserReady) {
      const openCall = await session.exec(buildOpenLoginCode(cfg.loginUrl));
      const step1 = evaluateExecStep("open_login", openCall);
      if (step1.ownerStepNeeded) {
        ownerStepNeeded = true;
        ownerReason = step1.ownerReason;
        failureReason = "owner step needed";
        checks.openLogin = { status: "FAIL", detail: `owner step needed (${ownerReason})` };
        checks.noOwnerStep = { status: "FAIL", detail: `owner step needed (${ownerReason})` };
        skipChecks("owner step needed", "signedOutFirst", "vaultSignIn", "verifySession");
      } else if (!step1.ok) {
        failureReason = step1.errorCategory;
        checks.openLogin = { status: "FAIL", detail: step1.errorCategory };
        skipChecks("open_login failed", "signedOutFirst", "vaultSignIn", "verifySession");
      } else {
        checks.openLogin = {
          status: "PASS",
          detail: step1.parsed.has_login_form ? "login page opened (form detected)" : "login page opened"
        };
      }

      // Step 2: vault_sign_in, only from a signed-out page
      if (checks.openLogin.status === "PASS" && !(await checkSignedOut())) {
        skipChecks("signedOutFirst failed", "vaultSignIn", "verifySession");
      } else if (checks.openLogin.status === "PASS") {
        const signInCall = await session.exec(buildVaultSignInCode(cfg.vaultItem, cfg.loginUrl, maxStarts > 1));
        const step2 = evaluateExecStep("vault_sign_in", signInCall);
        if (step2.ownerStepNeeded) {
          ownerStepNeeded = true;
          ownerReason = step2.ownerReason;
          failureReason = "owner step needed";
          checks.vaultSignIn = { status: "FAIL", detail: `owner step needed (${ownerReason})` };
          checks.noOwnerStep = { status: "FAIL", detail: `owner step needed (${ownerReason})` };
          checks.verifySession = { status: "FAIL", detail: "skipped (owner step needed)" };
        } else if (step2.parsed?.needs_fresh_session === true && maxStarts < 2) {
          failureReason =
            cfg.transport === "http"
              ? "hosted sign-in needs a second browser start, which an HTTP server cannot give; use a stdio command"
              : "hosted sign-in needs a second browser start; pass --allow-paid-starts 2";
          checks.vaultSignIn = { status: "FAIL", detail: failureReason };
          skipChecks("no second browser start", "verifySession");
        } else if (!step2.ok) {
          failureReason = step2.errorCategory;
          checks.vaultSignIn = { status: "FAIL", detail: step2.errorCategory };
          checks.verifySession = { status: "FAIL", detail: "skipped (vault_sign_in failed)" };
        } else if (step2.parsed.filled !== true || step2.parsed.submitted !== true) {
          failureReason = "vault_sign_in did not fill and submit";
          checks.vaultSignIn = { status: "FAIL", detail: failureReason };
          checks.verifySession = { status: "FAIL", detail: "skipped (vault_sign_in did not fill and submit)" };
        } else if (step2.parsed.needs_fresh_session === true && !(await openFreshSession())) {
          checks.vaultSignIn = { status: "PASS", detail: "vault fill and submit ok" };
          skipChecks("no fresh session", "verifySession");
        } else {
          checks.vaultSignIn = {
            status: "PASS",
            detail: "vault fill and submit ok"
          };

          // Step 3: verify_session
          const verifyCall = await session.exec(buildVerifySessionCode(cfg.loggedInMarker, cfg.markerType));
          const step3 = evaluateExecStep("verify_session", verifyCall);
          if (step3.parsed) {
            markerFound = step3.parsed.marker_found === true;
            if (markerFound && (step3.parsed.matched_by === "selector" || step3.parsed.matched_by === "text")) {
              matchedBy = step3.parsed.matched_by;
            }
          }

          if (step3.ownerStepNeeded) {
            ownerStepNeeded = true;
            ownerReason = step3.ownerReason;
            failureReason = "owner step needed";
            checks.verifySession = {
              status: markerFound ? "PASS" : "FAIL",
              detail: markerFound
                ? `marker found (${matchedBy || "unknown"}) but owner step needed`
                : `owner step needed (${ownerReason})`
            };
            checks.noOwnerStep = { status: "FAIL", detail: `owner step needed (${ownerReason})` };
          } else if (!step3.ok) {
            failureReason = step3.errorCategory;
            checks.verifySession = { status: "FAIL", detail: step3.errorCategory };
          } else if (!markerFound) {
            failureReason = "logged-in marker not found";
            checks.verifySession = { status: "FAIL", detail: "logged-in marker not found" };
          } else {
            checks.verifySession = {
              status: "PASS",
              detail: matchedBy ? `logged-in marker found (${matchedBy})` : "logged-in marker found"
            };
          }
        }
      }
    }
  } finally {
    await endSession();
  }

  const interrupted = signal?.aborted === true;
  const allPass =
    !interrupted &&
    !ownerStepNeeded &&
    !failureReason &&
    markerFound &&
    cleanupOk === true &&
    checks.mcpConnect.status === "PASS" &&
    checks.startBrowser.status === "PASS" &&
    checks.openLogin.status === "PASS" &&
    checks.signedOutFirst.status === "PASS" &&
    checks.vaultSignIn.status === "PASS" &&
    checks.verifySession.status === "PASS" &&
    checks.noOwnerStep.status === "PASS";

  const reason = allPass
    ? "signed in via agent vault without owner step"
    : interrupted
      ? "interrupted"
      : ownerStepNeeded
        ? "owner step needed"
        : failureReason || (cleanupOk === false ? "browser cleanup failed" : "logged-in marker not found");

  const cleanup =
    cleanupOk === null
      ? "no stop was owed"
      : cleanupOk
        ? "stop acknowledged"
        : "unconfirmed: a paid browser may still be running";

  const report = {
    gate: "browser_vault_gate",
    generatedAt: new Date().toISOString(),
    status: allPass ? "PASS" : "FAIL",
    reason,
    ownerStepNeeded,
    ownerReason,
    transport: cfg.transport,
    loginOrigin: cfg.loginOrigin,
    vaultItem: cfg.vaultItem,
    markerType: cfg.markerType,
    markerFound,
    matchedBy,
    mcpTools,
    mcpToolCount,
    checks,
    browserStarts,
    cleanupOk,
    cleanup
  };

  const lines = Object.entries(checks).map(
    ([key, chk]) => `[PROOF] browser_vault_gate check=${key} status=${chk.status} ${JSON.stringify(chk.detail)}`
  );
  lines.push(
    `[PROOF] browser_vault_gate status=${report.status} owner_step_needed=${ownerStepNeeded} marker_found=${markerFound} browser_starts=${browserStarts} cleanup_ok=${cleanupOk} reason=${JSON.stringify(reason)}`
  );

  const redactedReport = JSON.parse(redact(JSON.stringify(report)));
  const redactedLines = lines.map((line) => redact(line));

  return { exitCode: allPass ? 0 : 1, report: redactedReport, lines: redactedLines };
}

async function main() {
  let cfg;
  try {
    cfg = parseArgs(process.argv.slice(2));
  } catch (err) {
    if (!(err instanceof InputError)) throw err;
    console.error(`[PROOF] browser_vault_gate status=REFUSED reason=${JSON.stringify(err.message)}`);
    process.exitCode = 2;
    return;
  }

  if (cfg.help) {
    process.stdout.write(USAGE);
    process.exitCode = 0;
    return;
  }

  // The handlers stay until the report is out, so no signal can end the process before the browser is stopped.
  // They only abort the run: the one stop is sent by its normal cleanup, whose every wait has a limit.
  const abort = new AbortController();
  let signalName = null;
  const onSignal = (name) => {
    if (signalName) return;
    signalName = name;
    console.error("[PROOF] browser_vault_gate interrupted; stopping its own browser before exit");
    abort.abort();
  };
  for (const name of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(name, onSignal);
  for (const stream of [process.stdout, process.stderr]) stream.on("error", () => {}); // the terminal may be gone

  const redact = buildEnvRedactor(process.env);
  const { exitCode, report, lines } = await runGate(cfg, process.env, { signal: abort.signal });
  process.exitCode = signalName ? 128 + osConstants.signals[signalName] : exitCode;
  const json = redact(JSON.stringify(report, null, 2));
  console.log(json);
  for (const line of lines) {
    console.log(redact(line));
  }
  if (cfg.out) {
    try {
      const outPath = resolve(cfg.out);
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, `${json}\n`, "utf8");
    } catch {
      console.error("[PROOF] browser_vault_gate --out write failed; the result above is complete");
    }
  }
  for (const name of ["SIGINT", "SIGTERM", "SIGHUP"]) process.removeListener(name, onSignal);
  // An abandoned HTTP request may still be open; do not wait for it.
  if (signalName) process.stdout.write("", () => process.exit());
}

function isDirectExecution() {
  if (!process.argv[1]) return false;
  const selfPath = fileURLToPath(import.meta.url);
  const entryPath = resolve(process.argv[1]);
  if (selfPath === entryPath) return true;
  if (process.platform === "win32" && selfPath.toLowerCase() === entryPath.toLowerCase()) {
    return true;
  }
  try {
    return realpathSync(selfPath) === realpathSync(entryPath);
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  main().catch(() => {
    console.error("Fatal error in browser vault gate");
    process.exitCode = 1;
  });
}
