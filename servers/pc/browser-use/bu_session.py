#!/usr/bin/env python3
"""Browser Use Cloud helper (Josh PC copy, account joshsimpson@outlook.com.au, project cac11730) for the shared `josh-shared` profile. Never prints or stores the API key.

Key lookup order (same as the browser-use CLI/connector): $BROWSER_USE_API_KEY, then
~/.config/browser-harness/auth.json (written by `browser-use auth login`). Stdlib only.

  bu_session.py whoami                 # project id + concurrency + credits (read-only)
  bu_session.py profile-ensure         # find or create profile `josh-shared`; prints its id
  bu_session.py start [--timeout 15|--minutes 15] [--agent LABEL] [--task-label LABEL] [--dry-run] [--url URL] [--proxy au|us|none] [--phone] [--width W] [--height H] [--record] [--network-policy ID|--no-network-policy] [--show-live]
                                       # live URLs are printed only with --phone or --show-live (use handover for Josh)
  bu_session.py status <browser_id>
  bu_session.py stop <browser_id>      # ALWAYS call this when done (saves cookies, ends billing)
  bu_session.py list [--all]           # active browsers (no live/cdp URLs printed); --all = recent incl. stopped
  bu_session.py test                   # start -> open https://example.com -> print title + projectId -> stop
  bu_session.py title <browser_id> [--url URL]  # open URL in the browser via CDP and print the page title
  bu_session.py resize <browser_id> --mode phone|desktop [--width W] [--height H]  # resize active page viewport via CDP
  bu_session.py handover <browser_id> [--site TEXT] [--action TEXT] [--no-prep]  # phone handover card + ?fit=1 URL
  bu_session.py page <browser_id>             # read-only active page URL/title/readyState via CDP
  bu_session.py needs-login <browser_id>      # read-only check for password/OTP/CAPTCHA/auth URL via CDP
  bu_session.py integrations                  # list connected v4 integrations + 1Password status
  bu_session.py v4-run --task TEXT [--vault ID] [--no-vault] [--item ID --domains D1,D2] [--fields F1,F2] [--alias-prefix P] [--integration-id ID] [--allowed-domains D1,D2] [--model M] [--proxy au|us|none] [--agentmail] [--output-schema JSON|@PATH] [--max-cost USD] [--keep-alive SEC] [--session-id ID] [--workspace-id ID] [--attach-file ID] [--judge] [--record] [--network-policy ID|--no-network-policy] [--wait] [--max-wait 120]
  bu_session.py v4-status <run_id>            # safe metadata for a v4 run
  bu_session.py v4-stop <run_id>              # stop/cancel a v4 run
  bu_session.py fill-login <browser_id> [--submit]  # fill login from BU_FILL_USERNAME/BU_FILL_PASSWORD env only
  bu_session.py fill-code <browser_id> [--submit]   # fill authenticator code from BU_FILL_CODE (+BU_FILL_CODE_SITE) env only; safe sites only; BU_CODE_FILL=off disables
  bu_session.py stop-all               # stop every active browser in the project (cleanup / safety net)
  bu_session.py stop-mine [--owner X] [--include-handover]  # stop every still-active browser this PC started (ledger)
  bu_session.py stop-idle [--idle-minutes 45] [--owner X] [--dry-run]  # stop genuinely idle/orphaned browsers (keeps handover:true & active <45m)
  bu_session.py watch <browser_id> [--grace 75]  # internal: stop just before timeout so cookies are saved
Exit codes: 0 ok, 1 error (message on stderr-style exit text). Output is JSON.
"""
import contextlib, ipaddress, json, os, re, sys, time, argparse, pathlib, urllib.request, urllib.error, urllib.parse, socket, ssl, base64, struct, threading
from datetime import datetime, timedelta, timezone

API = "https://api.browser-use.com"
PROFILE_NAME = "josh-shared"
PROFILE_ID = "38acbc2e-fe4e-4e8a-8208-14789d43a39a"  # fixed; start never creates profiles
PROFILE_CHOICES = {  # only these two may be chosen with --profile
    "josh-shared": PROFILE_ID,
    "ephemeral-clean": "e2c444f5-c18e-4d94-9808-97246d0812fa",  # no saved sign-ins; untrusted public pages
}
DEFAULT_OP_VAULT_ID = "fgp4sytzn7gzj7ssc5q66wna4e"  # Agent Browser Logins
DEFAULT_NETWORK_POLICY_ID = "2e0ef631-5390-44b1-b7f4-e82b7563d61b"  # sensitive-site-block

_SUPPRESS_HTTP_EXIT = False
_RETRYABLE_HTTP_CODES = frozenset({429, 502, 503, 504})
_RETRY_DELAYS = (0.5, 1.5)
_ERR_URL_RE = re.compile(r"(?:https?|wss?)://[^\s\"'<>]+", re.IGNORECASE)
_ERR_TOKEN_RE = re.compile(r"\bbu_[A-Za-z0-9_-]{8,}\b")
_ERR_BEARER_RE = re.compile(r"\bBearer\s+[A-Za-z0-9._~+/=-]+", re.IGNORECASE)
_ERR_SECRET_KV_RE = re.compile(
    r"([?&](?:token|key|api_key|apikey|secret|password|sig|signature|x-amz-signature)=)[^&\s\"'<>]+",
    re.IGNORECASE,
)


def _sanitize_error_detail(val, api_key=None):
    """Strip URLs, API keys, and tokens from error text before logging or exiting."""
    s = str(val or "")
    if api_key and isinstance(api_key, str) and len(api_key) >= 4:
        s = s.replace(api_key, "[redacted-key]")
    s = _ERR_URL_RE.sub("[redacted-url]", s)
    s = _ERR_SECRET_KV_RE.sub(r"\1[redacted]", s)
    s = _ERR_BEARER_RE.sub("Bearer [redacted]", s)
    s = _ERR_TOKEN_RE.sub("[redacted-token]", s)
    return s[:300]


def _is_retryable_call(method, path, body):
    """Allow transient retries only for idempotent GETs or browser stop PATCHes."""
    m = (method or "").upper()
    if m == "GET":
        return True
    return (
        m == "PATCH"
        and isinstance(path, str)
        and path.startswith("/api/v4/browsers/")
        and body == {"action": "stop"}
    )


@contextlib.contextmanager
def _allow_http_error():
    global _SUPPRESS_HTTP_EXIT
    prev = _SUPPRESS_HTTP_EXIT
    _SUPPRESS_HTTP_EXIT = True
    try:
        yield
    finally:
        _SUPPRESS_HTTP_EXIT = prev


def _http_error_msg(e, method, path, api_key=None):
    try:
        raw = e.read() if getattr(e, "fp", None) is not None else b""
    except Exception:
        raw = b""
    detail = raw[:500].decode(errors="replace") if raw else str(getattr(e, "reason", "") or "")
    safe_detail = _sanitize_error_detail(detail, api_key=api_key)
    safe_path = _sanitize_error_detail(path, api_key=api_key)
    return f"HTTP {e.code} {method} {safe_path}: {safe_detail}"


def _network_error_msg(e, method, path, api_key=None):
    raw_detail = getattr(e, "reason", None) if isinstance(e, urllib.error.URLError) else str(e)
    safe_detail = _sanitize_error_detail(raw_detail, api_key=api_key) or type(e).__name__
    safe_path = _sanitize_error_detail(path, api_key=api_key)
    return f"Network error {method} {safe_path}: {safe_detail}"


def key():
    k = os.environ.get("BROWSER_USE_API_KEY")
    if k: return k
    p = pathlib.Path(os.environ.get("BH_AUTH_PATH") or pathlib.Path.home() / ".config/browser-harness/auth.json")
    try: k = json.loads(p.read_text()).get("browser_use", {}).get("api_key")
    except Exception: k = None
    if not k: sys.exit("No Browser Use key: set BROWSER_USE_API_KEY or run `browser-use auth login` (Josh approves).")
    return k


def call(method, path, body=None):
    api_key = key()
    payload = json.dumps(body).encode() if body is not None else None
    headers = {
        "X-Browser-Use-API-Key": api_key,
        "Content-Type": "application/json",
        "User-Agent": "grok-bot-shared/1",
    }
    retryable = _is_retryable_call(method, path, body)
    max_attempts = 1 + len(_RETRY_DELAYS) if retryable else 1
    for attempt in range(max_attempts):
        req = urllib.request.Request(API + path, method=method, data=payload, headers=headers)
        try:
            with urllib.request.urlopen(req, timeout=40) as r:
                t = r.read()
                return json.loads(t) if t else {}
        except urllib.error.HTTPError as e:
            if retryable and e.code in _RETRYABLE_HTTP_CODES and attempt < max_attempts - 1:
                time.sleep(_RETRY_DELAYS[attempt])
                continue
            if _SUPPRESS_HTTP_EXIT:
                raise
            sys.exit(_http_error_msg(e, method, path, api_key=api_key))
        except (urllib.error.URLError, TimeoutError) as e:
            if retryable and attempt < max_attempts - 1:
                time.sleep(_RETRY_DELAYS[attempt])
                continue
            if _SUPPRESS_HTTP_EXIT:
                if isinstance(e, urllib.error.URLError):
                    raise urllib.error.URLError(
                        _sanitize_error_detail(e.reason, api_key=api_key) or "URLError"
                    ) from None
                raise TimeoutError(
                    _sanitize_error_detail(str(e), api_key=api_key) or "TimeoutError"
                ) from None
            sys.exit(_network_error_msg(e, method, path, api_key=api_key))

def whoami():
    a = call("GET", "/api/v2/billing/account")
    keep = {k: a.get(k) for k in ("projectId", "name", "concurrentSessionLimit", "activeSessionCount",
            "apiKeyId", "isFreeTier", "totalCreditsBalanceUsd", "monthlyCreditsBalanceUsd", "additionalCreditsBalanceUsd", "planInfo") if k in a}
    print(json.dumps(keep, indent=2))

def profile_ensure(*, quiet=False):
    page, found = 1, []
    while True:
        r = call("GET", f"/api/v4/profiles?pageSize=100&pageNumber={page}")
        found += [p for p in r.get("items", []) if p.get("name") == PROFILE_NAME]
        if page * r.get("pageSize", 100) >= r.get("totalItems", 0): break
        page += 1
    if len(found) > 1: sys.exit(f"{len(found)} profiles named {PROFILE_NAME}; Josh must pick one (do not delete).")
    p = found[0] if found else call("POST", "/api/v4/profiles", {"name": PROFILE_NAME})
    if not quiet:
        print(json.dumps({"profile_id": p["id"], "name": p["name"], "created_now": not found}))
    return p["id"]

def _load_cf_access_auth():
    try:
        import cf_access_browser_auth
        return cf_access_browser_auth
    except ImportError:
        here = os.path.dirname(os.path.abspath(__file__))
        if here not in sys.path:
            sys.path.insert(0, here)
        try:
            import cf_access_browser_auth
            return cf_access_browser_auth
        except ImportError:
            return None


def _get_cdp_url(browser, browser_id):
    cdp_url = (browser.get("cdpUrl") or "").strip() if isinstance(browser, dict) else ""
    if not cdp_url:
        fresh = call("GET", f"/api/v4/browsers/{browser_id}")
        if not isinstance(fresh, dict):
            raise RuntimeError(f"Invalid browser response for {browser_id}.")
        b_status = fresh.get("status")
        if b_status is not None and b_status != "active":
            raise RuntimeError(f"Browser {browser_id} is not active (status={b_status!r}).")
        cdp_url = (fresh.get("cdpUrl") or "").strip()
    if not cdp_url:
        raise RuntimeError(f"Browser {browser_id} has no cdpUrl.")
    return cdp_url.rstrip("/")


def _navigate_active_page(browser, url, timeout=10.0):
    browser_id = browser.get("id")
    profile_id = (browser.get("profileId") or browser.get("profile_id")) if isinstance(browser, dict) else None
    cf_auth = _load_cf_access_auth()
    cdp_url = _get_cdp_url(browser, browser_id)
    s = _connect_cdp_ws(cdp_url, browser_id, page_only=True)
    try:
        auth_ctx = (
            cf_auth.page_fetch_auth_session(s, url, profile_id=profile_id)
            if cf_auth is not None
            else contextlib.nullcontext((None, 1))
        )
        with auth_ctx as (auth_cmd, start_id):
            _page_cmd = auth_cmd or cmd
            cmd_id = start_id
            en_res = _page_cmd(s, cmd_id, "Page.enable")
            cmd_id += 1
            if isinstance(en_res, dict) and "error" in en_res:
                msg = (en_res.get("error") or {}).get("message", "Page.enable failed")
                raise RuntimeError(f"CDP Page.enable error: {msg}")
            nav_res = _page_cmd(s, cmd_id, "Page.navigate", {"url": url})
            cmd_id += 1
            if isinstance(nav_res, dict) and "error" in nav_res:
                msg = (nav_res.get("error") or {}).get("message", "Page.navigate failed")
                raise RuntimeError(f"CDP Page.navigate error: {msg}")
            nav_err = ((nav_res.get("result") or {}).get("errorText")) if isinstance(nav_res, dict) else None
            if nav_err:
                raise RuntimeError(f"CDP Page.navigate failed: {nav_err}")
            deadline = time.monotonic() + timeout
            want_non_blank = not url.strip().lower().startswith("about:")
            while True:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    break
                time.sleep(min(0.5, remaining))
                res = _page_cmd(
                    s,
                    cmd_id,
                    "Runtime.evaluate",
                    {"expression": "({readyState: document.readyState, url: location.href})", "returnByValue": True},
                )
                cmd_id += 1
                if not isinstance(res, dict) or "error" in res:
                    continue
                result = res.get("result") or {}
                if "exceptionDetails" in result:
                    continue
                val = (result.get("result") or {}).get("value")
                if isinstance(val, dict) and val.get("readyState") == "complete":
                    cur_url = val.get("url") or ""
                    if not want_non_blank or (cur_url and cur_url != "about:blank"):
                        break
    finally:
        s.close()


_AWST = timezone(timedelta(hours=8))
_DEFAULT_PHONE_WIDTH = 430
_DEFAULT_PHONE_HEIGHT = 844
_DEFAULT_DESKTOP_WIDTH = 1280
_DEFAULT_DESKTOP_HEIGHT = 800


def _rewrite_fit_param(live_url, *, include_fit=True):
    """Ensure a leading / path and either set or strip fit=1 cleanly."""
    u = urllib.parse.urlsplit(live_url.strip())
    q = [(k, v) for k, v in urllib.parse.parse_qsl(u.query, keep_blank_values=True) if k != "fit"]
    if include_fit:
        q.append(("fit", "1"))
    path = u.path or "/"
    return urllib.parse.urlunsplit(u._replace(path=path, query=urllib.parse.urlencode(q)))


def _with_fit_param(live_url):
    """Append fit=1 (deduplicated) and ensure a leading / path for RFC-clean mobile URLs."""
    return _rewrite_fit_param(live_url, include_fit=True)


def _format_awst(iso_utc, now=None):
    """Convert a UTC ISO8601 timestamp to ('HH:MM AWST', remaining_minutes) in UTC+8."""
    if not iso_utc or not isinstance(iso_utc, str):
        return None, None
    s = iso_utc.strip()
    if not s:
        return None, None
    try:
        if s.endswith(("Z", "z")):
            s = s[:-1] + "+00:00"
        dt = datetime.fromisoformat(s)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        awst_dt = dt.astimezone(_AWST)
        ref_now = now if now is not None else datetime.now(timezone.utc)
        if ref_now.tzinfo is None:
            ref_now = ref_now.replace(tzinfo=timezone.utc)
        delta_seconds = (dt - ref_now).total_seconds()
        remaining_minutes = max(0, int(round(delta_seconds / 60)))
        return f"{awst_dt.strftime('%H:%M')} AWST", remaining_minutes
    except Exception:
        return None, None


def _is_http_status(exc, codes):
    if isinstance(exc, urllib.error.HTTPError):
        return exc.code in codes
    if isinstance(exc, SystemExit):
        m = re.match(r"^HTTP (\d{3})\b", str(exc.code))
        return bool(m and int(m.group(1)) in codes)
    return False


def _resize_active_page(cdp_url, mode, width=None, height=None, *, browser_id=None):
    """Resize or reset the active CDP page viewport for phone or desktop mode."""
    if mode not in ("phone", "desktop"):
        raise ValueError(f"Unsupported resize mode: {mode!r}")
    if (width is not None and width <= 0) or (height is not None and height <= 0):
        raise ValueError("Viewport width and height must be positive integers.")
    s = _connect_cdp_ws(cdp_url, browser_id or "session", page_only=True)
    try:
        if mode == "phone":
            w = width if width is not None else _DEFAULT_PHONE_WIDTH
            h = height if height is not None else _DEFAULT_PHONE_HEIGHT
            method = "Emulation.setDeviceMetricsOverride"
            res = cmd(
                s,
                1,
                method,
                {"width": w, "height": h, "deviceScaleFactor": 2, "mobile": True},
            )
        elif width is not None or height is not None:
            w = width if width is not None else _DEFAULT_DESKTOP_WIDTH
            h = height if height is not None else _DEFAULT_DESKTOP_HEIGHT
            method = "Emulation.setDeviceMetricsOverride"
            res = cmd(
                s,
                1,
                method,
                {"width": w, "height": h, "deviceScaleFactor": 1, "mobile": False},
            )
        else:
            w, h = None, None
            method = "Emulation.clearDeviceMetricsOverride"
            res = cmd(s, 1, method, {})
        if isinstance(res, dict) and "error" in res:
            msg = (res.get("error") or {}).get("message", f"{method} failed")
            raise RuntimeError(f"CDP {method} error: {msg}")
        return w, h
    finally:
        s.close()


# ---- session ledger + pre-timeout saver (Grok Bot fix, 9 Dec 2026) ----
def _no_side_effects():
    return os.environ.get("BU_TEST_NO_SIDE_EFFECTS") == "1"


def _ledger_path():
    return pathlib.Path(os.environ.get("BU_LEDGER_PATH") or pathlib.Path.home() / ".config/browser-harness/bu-started.jsonl")


def _owner():
    return (os.environ.get("BU_OWNER") or "pc").strip() or "pc"


def _ledger_add(browser_id, via="bu-session", owner=None, **extra):
    if _no_side_effects() or not browser_id:
        return
    rec = {"id": browser_id, "owner": owner or _owner(), "via": via,
           "at": datetime.now(timezone.utc).isoformat(timespec="seconds")}
    rec.update(extra)
    try:
        lp = _ledger_path()
        lp.parent.mkdir(parents=True, exist_ok=True)
        with lp.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps(rec) + "\n")
    except OSError:
        pass


def _ledger_read():
    out = {}
    try:
        lines = _ledger_path().read_text(encoding="utf-8").splitlines()
    except OSError:
        return out
    for ln in lines:
        try:
            r = json.loads(ln)
        except ValueError:
            continue
        if isinstance(r, dict) and r.get("id"):
            cur = out.setdefault(r["id"], {})
            cur.update(r)
    return out


def _spawn_watch(browser_id):
    """Detached watcher: stops the browser ~75 s before its timeout so cookies/logins save to josh-shared
    (a browser that simply times out does not save state). Best effort; never blocks the caller."""
    if _no_side_effects() or not browser_id or os.environ.get("BU_NO_WATCH") == "1":
        return False
    import subprocess
    exe = sys.executable
    if os.name == "nt":
        w = pathlib.Path(exe).with_name("pythonw.exe")
        if w.exists():
            exe = str(w)
    args = [exe, os.path.abspath(__file__), "watch", str(browser_id)]
    kw = {"stdin": subprocess.DEVNULL, "stdout": subprocess.DEVNULL, "stderr": subprocess.DEVNULL, "close_fds": True}
    if os.name == "nt":
        flags = 0x00000008 | 0x00000200 | 0x08000000  # DETACHED_PROCESS | NEW_PROCESS_GROUP | NO_WINDOW
        for extra in (0x01000000, 0):  # try CREATE_BREAKAWAY_FROM_JOB first
            try:
                subprocess.Popen(args, creationflags=flags | extra, **kw)
                return True
            except OSError:
                continue
        return False
    try:
        subprocess.Popen(args, start_new_session=True, **kw)
        return True
    except OSError:
        return False


def _parse_iso(ts):
    try:
        return datetime.fromisoformat(str(ts).replace("Z", "+00:00"))
    except (TypeError, ValueError):
        return None


def _start_watch_cf_auth(cdp_url, stop_event, cf_auth, credentials):
    """Run persistent browser-level CDP Fetch auth on a daemon thread until stop_event."""
    def _runner():
        while not stop_event.is_set():
            try:
                cf_auth.attach_cdp_auth_listener(
                    cdp_url,
                    credentials=credentials,
                    stop_event=stop_event,
                )
            except Exception:
                pass
            if stop_event.is_set():
                break
            stop_event.wait(2.0)

    t = threading.Thread(target=_runner, name="bu-cf-access-auth", daemon=True)
    t.start()
    return t


def watch(i, grace=75):
    lock_dir = pathlib.Path.home() / ".config/browser-harness/bu-watch"
    lock = lock_dir / f"{i}.lock"
    try:
        lock_dir.mkdir(parents=True, exist_ok=True)
        try:
            fd = os.open(str(lock), os.O_CREAT | os.O_EXCL | os.O_WRONLY)
        except FileExistsError:
            try:
                existing_pid = lock.read_text(encoding="utf-8").strip()
            except OSError:
                existing_pid = ""
            if _pid_is_alive(existing_pid):
                return  # another live watcher already owns this browser
            try:
                lock.unlink()
            except FileNotFoundError:
                pass
            try:
                fd = os.open(str(lock), os.O_CREAT | os.O_EXCL | os.O_WRONLY)
            except FileExistsError:
                return  # racing watcher acquired the lock first
        try:
            os.write(fd, str(os.getpid()).encode())
        finally:
            os.close(fd)
    except OSError:
        lock = None
    auth_stop = threading.Event()
    auth_thread = None
    auth_unavailable = False
    try:
        while True:
            with _allow_http_error():
                try:
                    b = call("GET", f"/api/v4/browsers/{i}")
                except Exception:
                    time.sleep(30); continue
            if not isinstance(b, dict) or b.get("status") != "active":
                return
            t = _parse_iso(b.get("timeoutAt"))
            if t is None:
                return
            left = (t - datetime.now(timezone.utc)).total_seconds()
            if left <= grace:
                with _allow_http_error():
                    try:
                        call("PATCH", f"/api/v4/browsers/{i}", {"action": "stop"})
                        _ledger_add(i, via="watch", stopped="pre-timeout-save")
                    except Exception:
                        pass
                return
            if (
                not auth_unavailable
                and b.get("profileId") == PROFILE_ID
                and os.environ.get("BU_DISABLE_CF_AUTH") != "1"
            ):
                cdp_url = (b.get("cdpUrl") or "").strip()
                if cdp_url and (auth_thread is None or not auth_thread.is_alive()):
                    cf_auth = _load_cf_access_auth()
                    if cf_auth is None:
                        auth_unavailable = True
                    else:
                        try:
                            creds = cf_auth.load_cf_access_credentials()
                            auth_thread = _start_watch_cf_auth(cdp_url, auth_stop, cf_auth, creds)
                        except Exception:
                            auth_unavailable = True
            time.sleep(max(5, min(60, left - grace)))
    finally:
        auth_stop.set()
        if auth_thread is not None:
            auth_thread.join(timeout=2.0)
        if lock is not None:
            try: lock.unlink()
            except OSError: pass


def _pid_is_alive(pid):
    """Return True if an OS process with integer pid is currently running."""
    try:
        pid = int(pid)
    except (TypeError, ValueError):
        return False
    if pid <= 0:
        return False
    if os.name == "nt":
        import ctypes
        kernel32 = ctypes.windll.kernel32
        PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
        STILL_ACTIVE = 259
        handle = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
        if not handle:
            return False
        try:
            code = ctypes.c_ulong(0)
            if kernel32.GetExitCodeProcess(handle, ctypes.byref(code)):
                return code.value == STILL_ACTIVE
            return True
        finally:
            kernel32.CloseHandle(handle)
    try:
        os.kill(pid, 0)
        return True
    except PermissionError:
        return True
    except OSError:
        return False


def _extract_owner_pid(rec):
    if not isinstance(rec, dict):
        return None
    if rec.get("pid") is not None:
        try:
            return int(rec["pid"])
        except (TypeError, ValueError):
            pass
    owner_val = str(rec.get("owner") or "")
    m = re.match(r"^mcp-(\d+)$", owner_val)
    return int(m.group(1)) if m else None


def stop_mine(owner=None, include_handover=False):
    led = _ledger_read()
    active = {b["id"] for b in _browsers(True)}
    out = []
    for bid, rec in led.items():
        if bid not in active:
            continue
        if owner and rec.get("owner") != owner:
            continue
        if rec.get("handover") and not include_handover:
            continue
        r = call("PATCH", f"/api/v4/browsers/{bid}", {"action": "stop"})
        out.append({k: r.get(k) for k in ("id", "status", "browserCost", "proxyCost")})
    print(json.dumps({"stopped": out, "count": len(out),
                      "note": "browsers handed over to Josh are kept unless --include-handover"}, indent=2))
    return out


def stop_idle(idle_minutes=45, owner=None, dry_run=False, now=None, pid_alive_fn=None):
    """Stop only orphaned/idle active browsers beyond idle_minutes (zero spend logic)."""
    idle_min = max(1, int(idle_minutes))
    now_dt = now or datetime.now(timezone.utc)
    is_alive = pid_alive_fn or _pid_is_alive
    led = _ledger_read()
    active_browsers = _browsers(True)
    stopped = []
    skipped = []

    for b in active_browsers:
        bid = b.get("id")
        if not bid:
            continue
        rec = led.get(bid, {})
        rec_owner = rec.get("owner")
        if owner and rec_owner != owner:
            skipped.append({"id": bid, "reason": "owner_mismatch", "owner": rec_owner})
            continue

        timeout_dt = _parse_iso(b.get("timeoutAt"))
        if rec.get("handover") and (timeout_dt is None or timeout_dt > now_dt):
            skipped.append({"id": bid, "reason": "handover_protected", "owner": rec_owner})
            continue

        started_dt = _parse_iso(b.get("startedAt")) or _parse_iso(rec.get("at"))
        age_min = round((now_dt - started_dt).total_seconds() / 60.0, 2) if started_dt else None

        hb_dt = _parse_iso(rec.get("heartbeat_at") or rec.get("last_activity_at"))
        hb_age_min = round((now_dt - hb_dt).total_seconds() / 60.0, 2) if hb_dt else None
        if hb_age_min is not None and hb_age_min < idle_min:
            skipped.append({"id": bid, "reason": "recent_heartbeat_protected", "owner": rec_owner, "age_minutes": age_min})
            continue

        owner_pid = _extract_owner_pid(rec)
        pid_alive = bool(owner_pid and is_alive(owner_pid))
        if pid_alive and (age_min is None or age_min < idle_min):
            skipped.append({"id": bid, "reason": "live_pid_protected", "owner": rec_owner, "pid": owner_pid, "age_minutes": age_min})
            continue

        if age_min is None or age_min < idle_min:
            skipped.append({"id": bid, "reason": "below_idle_threshold", "owner": rec_owner, "age_minutes": age_min})
            continue

        if dry_run:
            stopped.append({"id": bid, "status": "would_stop_idle", "owner": rec_owner, "age_minutes": age_min})
        else:
            r = call("PATCH", f"/api/v4/browsers/{bid}", {"action": "stop"})
            _ledger_add(bid, via="stop-idle", stopped="idle-cleanup")
            stopped.append({"id": r.get("id", bid), "status": r.get("status", "stopped"), "owner": rec_owner, "age_minutes": age_min})

    out = {
        "ok": True,
        "level": "INFO",
        "idle_minutes": idle_min,
        "dry_run": bool(dry_run),
        "stopped": stopped,
        "skipped": skipped,
        "count": len(stopped),
    }
    print(json.dumps(out, indent=2))
    return out


def _agent_cloud_profile_id(name, dry_run=False):
    """Find (or create, once) the per-agent cloud profile by name. No sign-in data is touched."""
    if dry_run:
        return f"(per-agent profile {name}; resolved at start)"
    page, found = 1, []
    while True:
        r = call("GET", f"/api/v4/profiles?pageSize=100&pageNumber={page}")
        found += [p for p in r.get("items", []) if p.get("name") == name]
        if page * r.get("pageSize", 100) >= r.get("totalItems", 0): break
        page += 1
    if len(found) > 1: sys.exit(f"{len(found)} profiles named {name}; Josh must pick one (do not delete).")
    return (found[0] if found else call("POST", "/api/v4/profiles", {"name": name}))["id"]


def _profile_id_for(a):
    """F168. An agent id (--agent-id / BU_AGENT_ID) selects that agent's own profile; it cannot be combined with --profile.
    Else --profile (josh-shared | ephemeral-clean) wins; else BU_PROFILE_ID env; else josh-shared.
    No agent id with BU_AGENT_PROFILE_COMPAT_SHARED=0 refuses (default is 1: old shared behaviour)."""
    import bu_agent_profiles as bap
    name = getattr(a, "profile", None)
    try:
        kind, pname, aid = bap.cloud_profile_decision(getattr(a, "agent_id", None))
    except bap.AgentProfileError as e:
        if name == "ephemeral-clean":  # no sign-ins involved; always allowed
            return PROFILE_CHOICES[name]
        sys.exit(f"Refusing: {e}")
    if kind == "agent":
        if name:
            sys.exit("Refusing: --profile cannot be combined with an agent id (each agent keeps its own profile).")
        return _agent_cloud_profile_id(pname, bool(getattr(a, "dry_run", False)))
    if name:
        return PROFILE_CHOICES[name]
    return os.environ.get("BU_PROFILE_ID") or PROFILE_ID


def start(a):
    url = getattr(a, "url", None)
    if url is not None:
        _validate_url_origin(url, "start")
        url = url.strip()
    # handover --extend-to passes the original browser's profileId so a renewal never changes profile.
    pid = getattr(a, "profile_id", None) or _profile_id_for(a)
    phone = bool(getattr(a, "phone", False))
    width = getattr(a, "width", None)
    height = getattr(a, "height", None)
    if (width is not None and width <= 0) or (height is not None and height <= 0):
        sys.exit("Refusing start: --width and --height must be positive integers.")
    minutes = int(getattr(a, "minutes", 15))
    if minutes < 1 or minutes > 240:
        sys.exit("Refusing start: --minutes must be 1-240 (Browser Use maximum is 240).")
    agent = (getattr(a, "agent", None) or _owner()).strip() or _owner()
    task_label = (getattr(a, "task_label", None) or os.environ.get("BU_TASK_LABEL") or "unspecified").strip() or "unspecified"
    body = {"profileId": pid, "timeout": minutes, "allowResizing": True,
            "enableRecording": bool(getattr(a, "record", False)),
            "metadata": {"agent": agent[:60], "startedBy": agent[:60], "task": task_label[:60], "via": "bu-session"}}
    if a.proxy == "none": body["proxyCountryCode"] = None
    elif a.proxy: body["proxyCountryCode"] = a.proxy
    net_policy = _resolve_network_policy_id(
        getattr(a, "network_policy", None),
        bool(getattr(a, "no_network_policy", False)),
    )
    if net_policy:
        body["networkPolicyId"] = net_policy

    req_w = width if width is not None else (_DEFAULT_PHONE_WIDTH if phone else None)
    req_h = height if height is not None else (_DEFAULT_PHONE_HEIGHT if phone else None)
    if req_w is not None:
        body["browserScreenWidth"] = req_w
    if req_h is not None:
        body["browserScreenHeight"] = req_h
    if getattr(a, "dry_run", False):
        print(json.dumps(body, indent=2))
        return body

    b = None
    screen_fallback = False
    if req_w is not None or req_h is not None:
        with _allow_http_error():
            try:
                b = call("POST", "/api/v4/browsers", body)
            except (urllib.error.HTTPError, SystemExit) as e:
                if _is_http_status(e, (400, 422)):
                    screen_fallback = True
                elif isinstance(e, urllib.error.HTTPError):
                    sys.exit(_http_error_msg(e, "POST", "/api/v4/browsers"))
                else:
                    raise
        if screen_fallback:
            fallback_body = {
                k: v for k, v in body.items() if k not in ("browserScreenWidth", "browserScreenHeight")
            }
            b = call("POST", "/api/v4/browsers", fallback_body)
    else:
        b = call("POST", "/api/v4/browsers", body)

    _ledger_add(b["id"], via="bu-session-start")
    live = b["liveUrl"]
    live_fit = _with_fit_param(live)
    timeout_at = b.get("timeoutAt")
    timeout_awst, remaining_minutes = _format_awst(timeout_at)
    out = {
        "id": b["id"],
        "browser_id": b["id"],
        "live_url": live,
        "live_url_phone": live_fit,
        "timeout_at": timeout_at,
        "timeout_awst": timeout_awst,
        "remaining_minutes": remaining_minutes,
        "profile_id": pid,
    }
    out["pre_timeout_save"] = _spawn_watch(b["id"])
    if url:
        try:
            nav_browser = dict(b)
            nav_browser.setdefault("profileId", pid)
            _navigate_active_page(nav_browser, url)
        except Exception as e:
            out["open_url_error"] = str(e)[:120]
    if phone or (screen_fallback and (req_w is not None or req_h is not None)):
        resize_mode = "phone" if phone else "desktop"
        try:
            cdp_url = _get_cdp_url(b, b["id"])
            _resize_active_page(cdp_url, resize_mode, req_w, req_h, browser_id=b["id"])
        except Exception:
            pass
    if (phone or getattr(a, "show_live", False)) and os.name == "nt" and not _no_side_effects():
        import bu_viewer
        link = bu_viewer.launch(b, "phone" if phone else "desktop")
        if link:
            out.update(live_url=link, live_url_phone=link, handback="button",
                       wait_command=f"bu-session wait-handover {b['id']}")
    shown = dict(out)
    if not (phone or getattr(a, "show_live", False)):
        shown.pop("live_url", None)
        shown.pop("live_url_phone", None)
        shown["live_url_available"] = bool(live)
        shown["handover_hint"] = f"bu-session handover {b['id']} --site ... --action ..."
    print(json.dumps(shown, indent=2))
    return out

def downloads(i):
    r = call("GET", f"/api/v4/browsers/{i}/downloads")
    print(json.dumps(r, indent=2))

def status(i):
    b = call("GET", f"/api/v4/browsers/{i}")
    print(json.dumps({k: b.get(k) for k in ("id", "status", "startedAt", "finishedAt", "timeoutAt", "browserCost", "proxyCost", "proxyUsedMb")}, indent=2))

def stop(i):
    b = call("PATCH", f"/api/v4/browsers/{i}", {"action": "stop"})
    if b.get("status") == "stopped" and _ledger_read().get(i, {}).get("viewer"):
        _ledger_add(i, via="stop", stopped="manual", handover=False, control="stopped")
    print(json.dumps({k: b.get(k) for k in ("id", "status", "startedAt", "finishedAt", "browserCost", "proxyCost", "proxyUsedMb")}, indent=2))

def _browsers(active_only=True, max_pages=10):
    items, page = [], 1
    while page <= max_pages:
        r = call("GET", f"/api/v4/browsers?pageSize=100&pageNumber={page}")
        items += r.get("items", [])
        if page * r.get("pageSize", 100) >= r.get("totalItems", 0): break
        page += 1
    return [b for b in items if b.get("status") == "active"] if active_only else items

def list_(all_=False):
    keys = ("id", "status", "profileId", "startedAt", "finishedAt", "timeoutAt", "browserCost", "proxyCost")
    print(json.dumps([{k: b.get(k) for k in keys} for b in _browsers(not all_)][:50], indent=2))

def stop_all():
    out = []
    for b in _browsers(True):
        r = call("PATCH", f"/api/v4/browsers/{b['id']}", {"action": "stop"})
        out.append({k: r.get(k) for k in ("id", "status", "browserCost", "proxyCost")})
    print(json.dumps({"stopped": out, "count": len(out)}, indent=2))

# ---- minimal stdlib CDP websocket client (no extra installs) ----
def ws_connect(url):
    u = urllib.parse.urlsplit(url)
    port = u.port or (443 if u.scheme == "wss" else 80)
    s = socket.create_connection((u.hostname, port), timeout=20)
    if u.scheme == "wss":
        s = ssl.create_default_context().wrap_socket(s, server_hostname=u.hostname)
    k = base64.b64encode(os.urandom(16)).decode()
    path = (u.path or "/") + ("?" + u.query if u.query else "")
    s.sendall((
        f"GET {path} HTTP/1.1\r\n"
        f"Host: {u.netloc}\r\n"
        f"Upgrade: websocket\r\n"
        f"Connection: Upgrade\r\n"
        f"Sec-WebSocket-Key: {k}\r\n"
        f"Sec-WebSocket-Version: 13\r\n\r\n"
    ).encode())
    buf = b""
    while not buf.endswith(b"\r\n\r\n"):
        c = s.recv(1)
        if not c:
            raise EOFError("WebSocket handshake EOF")
        buf += c
        if len(buf) > 16384:
            raise ValueError("WebSocket handshake headers too large")
    assert b" 101 " in buf.split(b"\r\n")[0], buf[:50]
    return s

def _send_frame(s, opcode, payload):
    m = os.urandom(4)
    n = len(payload)
    first = 0x80 | (opcode & 0x0f)
    if n < 126:
        h = bytes([first, 0x80 | n])
    elif n < 65536:
        h = bytes([first, 0xFE]) + struct.pack(">H", n)
    else:
        h = bytes([first, 0xFF]) + struct.pack(">Q", n)
    masked = bytes(b ^ m[i % 4] for i, b in enumerate(payload))
    s.sendall(h + m + masked)

def send(s, obj):
    _send_frame(s, 0x1, json.dumps(obj).encode())

def recv(s):
    def rd(n):
        chunks = []
        got = 0
        while got < n:
            c = s.recv(n - got)
            if not c:
                raise EOFError
            chunks.append(c)
            got += len(c)
        return b"".join(chunks)

    msg_chunks = []
    while True:
        h = rd(2)
        fin = bool(h[0] & 0x80)
        opcode = h[0] & 0x0f
        masked = bool(h[1] & 0x80)
        n = h[1] & 0x7f
        if n == 126:
            n = struct.unpack(">H", rd(2))[0]
        elif n == 127:
            n = struct.unpack(">Q", rd(8))[0]
        mask = rd(4) if masked else b""
        payload = rd(n)
        if masked:
            payload = bytes(b ^ mask[i % 4] for i, b in enumerate(payload))
        if opcode == 0x8:
            raise EOFError("WebSocket closed")
        if opcode == 0x9:
            if hasattr(s, "sendall"):
                _send_frame(s, 0xA, payload)
            continue
        if opcode == 0xA:
            continue
        msg_chunks.append(payload)
        if fin:
            return json.loads(b"".join(msg_chunks).decode("utf-8"))

def cmd(s, i, method, params=None, sid=None):
    m = {"id": i, "method": method, "params": params or {}}
    if sid:
        m["sessionId"] = sid
    send(s, m)
    while True:
        r = recv(s)
        if isinstance(r, dict) and r.get("id") == i:
            return r


_AUTH_HOSTS = {"accounts.google.com", "login.microsoftonline.com"}
_AUTH_PATH_RE = re.compile(
    r"(?:^|/)(?:login|signin|sign-in|oauth2?|authorize|consent)(?:[/?#.]|$)",
    re.IGNORECASE,
)

_NEEDS_LOGIN_JS = r"""(() => {
  function isVisible(el) {
    if (!el || !el.getBoundingClientRect) return false;
    var cur = el;
    while (cur && cur.nodeType === 1) {
      var cs = getComputedStyle(cur);
      if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) return false;
      cur = cur.parentElement;
    }
    var r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    var ecs = getComputedStyle(el);
    if (ecs.position !== 'fixed' && el.offsetParent === null && el.getClientRects().length === 0) return false;
    return true;
  }
  function normText(s) {
    return (s || '').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
  }
  var reasons = [];
  var inputs = Array.prototype.slice.call(document.querySelectorAll('input'));
  if (inputs.some(function(el) {
    return ((el.type || el.getAttribute('type') || '').toLowerCase() === 'password') && isVisible(el);
  })) {
    reasons.push('password_field');
  }
  var otpAttrRe = /\b(otp|totp|2fa|mfa|passcode|verification[\s_-]*code|two[\s_-]*factor|one[\s_-]*time[\s_-]*(?:code|password))\b/i;
  var otpLooseRe = /(2fa|totp|passcode)/i;
  var otpPromptRe = /\b(two[- ]factor|2[- ]step verification|two[- ]step verification|authenticator app|use a passkey|sign in with a passkey|passkey|security key|enter(?: the)?(?: \d+-digit)? (?:verification|security|one-time) code|approve(?: this)? sign[- ]in)\b/i;
  var hasOtpInput = inputs.some(function(el) {
    if (!isVisible(el)) return false;
    var ac = (el.getAttribute('autocomplete') || el.autocomplete || '').trim().toLowerCase();
    if (ac === 'one-time-code' || ac === 'webauthn') return true;
    var fields = [el.name, el.id, el.placeholder, el.getAttribute('aria-label')];
    return fields.some(function(v) {
      if (!v) return false;
      return otpAttrRe.test(normText(v)) || otpLooseRe.test(String(v));
    });
  });
  var hasOtpPrompt = false;
  if (!hasOtpInput) {
    var promptEls = document.querySelectorAll('h1,h2,h3,h4,p,label,legend,button,[role="heading"],[role="dialog"],[role="alert"]');
    hasOtpPrompt = Array.prototype.some.call(promptEls, function(el) {
      if (!isVisible(el)) return false;
      var txt = (el.innerText || el.textContent || '').trim();
      return txt.length > 0 && txt.length < 400 && otpPromptRe.test(txt);
    });
  }
  if (hasOtpInput || hasOtpPrompt) {
    reasons.push('otp_or_2fa');
  }
  var challengeTitleRe = /(just a moment|verify you are human|attention required|are you a robot|human verification|checking your browser)/i;
  var challengeIframeRe = /(turnstile|recaptcha|hcaptcha|cf-turnstile|g-recaptcha|h-captcha|arkoselabs|funcaptcha|geetest|captcha)/i;
  var challengeTextRe = /(verify you are human|just a moment|checking your browser|i am not a robot|complete the security check)/i;
  var hasCaptcha = challengeTitleRe.test(document.title || '');
  if (!hasCaptcha) {
    var iframes = document.querySelectorAll('iframe');
    hasCaptcha = Array.prototype.some.call(iframes, function(f) {
      var meta = [f.src, f.title, f.id, f.className].join(' ');
      return challengeIframeRe.test(meta);
    });
  }
  if (!hasCaptcha) {
    hasCaptcha = !!document.querySelector('.cf-turnstile,.g-recaptcha,.h-captcha,[id*="turnstile" i],[id*="recaptcha" i],[id*="hcaptcha" i],[name="cf-turnstile-response"],[name="g-recaptcha-response"],[name="h-captcha-response"],[data-sitekey]');
  }
  if (!hasCaptcha && document.body) {
    hasCaptcha = challengeTextRe.test((document.body.innerText || '').slice(0, 4000));
  }
  if (hasCaptcha) {
    reasons.push('captcha_or_challenge');
  }
  var host = (location.hostname || '').toLowerCase();
  var path = (location.pathname || '').toLowerCase();
  var authPathRe = /(?:^|\/)(login|signin|sign-in|oauth2?|authorize|consent)(?:[/?#.]|$)/i;
  if (host === 'accounts.google.com' || host === 'login.microsoftonline.com' || authPathRe.test(path)) {
    reasons.push('auth_url');
  }
  return {url: location.href, title: document.title, reasons: reasons};
})()"""

def _has_auth_url(url):
    if not url:
        return False
    u = urllib.parse.urlsplit(url)
    host = (u.hostname or "").lower()
    if host in _AUTH_HOSTS:
        return True
    return bool(_AUTH_PATH_RE.search((u.path or "").lower()))

def _select_cdp_target(targets, *, page_only=False):
    if not isinstance(targets, list):
        return None
    for t in targets:
        if isinstance(t, dict) and t.get("type") == "page" and t.get("webSocketDebuggerUrl"):
            return t
    if page_only:
        return None
    for t in targets:
        if isinstance(t, dict) and t.get("webSocketDebuggerUrl"):
            return t
    return None

def _connect_cdp_ws(cdp_url, i, *, page_only=False, timeout=15, return_meta=False):
    try:
        with urllib.request.urlopen(cdp_url.rstrip("/") + "/json/list", timeout=timeout) as r:
            targets = json.load(r)
    except Exception as e:
        raise RuntimeError(f"Failed to query CDP target list for browser {i}: {type(e).__name__}")
    target = _select_cdp_target(targets, page_only=page_only)
    if not target:
        raise RuntimeError(f"No active CDP page target found for browser {i}.")
    try:
        sock = ws_connect(target["webSocketDebuggerUrl"])
    except Exception as e:
        raise RuntimeError(f"Failed to connect to CDP target for browser {i}: {type(e).__name__}")
    if return_meta:
        return sock, target, targets
    return sock

def _open_active_page_ws(i, *, page_only=False, return_meta=False):
    b = call("GET", f"/api/v4/browsers/{i}")
    if not isinstance(b, dict):
        sys.exit(f"Invalid browser response for {i}.")
    b_status = b.get("status")
    if b_status is not None and b_status != "active":
        sys.exit(f"Browser {i} is not active (status={b_status!r}).")
    cdp_url = (b.get("cdpUrl") or "").rstrip("/")
    if not cdp_url:
        sys.exit(f"Browser {i} has no cdpUrl.")
    try:
        res = _connect_cdp_ws(cdp_url, i, page_only=page_only, return_meta=return_meta)
    except RuntimeError as e:
        sys.exit(str(e))
    browser_id = b.get("id") or i
    if return_meta:
        sock, target, targets = res
        return browser_id, sock, target, targets
    return browser_id, res

def _redact_secrets(text, redact=()):
    s = str(text or "")
    for secret in redact or ():
        if secret and isinstance(secret, str):
            # An error can echo the expression, where the secret is JSON-escaped.
            for form in {secret, json.dumps(secret)[1:-1]}:
                s = s.replace(form, "[redacted]")
    return _sanitize_error_detail(s)

def _eval_ws(s, cmd_id, i, expression, *, redact=()):
    res = cmd(s, cmd_id, "Runtime.evaluate", {"expression": expression, "returnByValue": True})
    if isinstance(res, dict) and "error" in res:
        msg = _redact_secrets((res.get("error") or {}).get("message", "unknown error"), redact=redact)
        sys.exit(f"CDP Runtime.evaluate error for browser {i}: {msg}")
    result = (res.get("result") or {}) if isinstance(res, dict) else {}
    if "exceptionDetails" in result:
        desc = _redact_secrets((result.get("exceptionDetails") or {}).get("text") or "JS evaluation exception", redact=redact)
        sys.exit(f"CDP page evaluation failed for browser {i}: {desc}")
    return (result.get("result") or {}).get("value")

def _active_page_eval(i, expression):
    browser_id, s = _open_active_page_ws(i)
    try:
        val = _eval_ws(s, 1, i, expression)
    finally:
        s.close()
    return browser_id, val

_PHONE_PREP_JS = r"""(() => {
  try {
    function isVisible(el) {
      if (!el || !el.getBoundingClientRect) return false;
      if (el.disabled || el.readOnly) return false;
      var cur = el;
      while (cur && cur.nodeType === 1) {
        var cs = getComputedStyle(cur);
        if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) return false;
        cur = cur.parentElement;
      }
      var r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return false;
      var ecs = getComputedStyle(el);
      if (ecs.position !== 'fixed' && el.offsetParent === null && el.getClientRects().length === 0) return false;
      return true;
    }
    function isVisibleFrame(el) {
      if (!el || !el.getBoundingClientRect) return false;
      var cur = el;
      while (cur && cur.nodeType === 1) {
        var cs = getComputedStyle(cur);
        if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) return false;
        cur = cur.parentElement;
      }
      var r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    }
    function isEmptyInput(el) {
      if (!el) return false;
      var attrVal = el.getAttribute('value');
      if (attrVal && attrVal.trim().length > 0) return false;
      return true;
    }
    var inputs = Array.prototype.slice.call(document.querySelectorAll('input'));
    var otpAttrRe = /\b(otp|totp|2fa|mfa|passcode|verification[\s_-]*code|two[\s_-]*factor|one[\s_-]*time[\s_-]*(?:code|password))\b/i;
    var otpLooseRe = /(2fa|totp|passcode)/i;
    var otpEl = null;
    var pwEl = null;
    var emailEl = null;
    var userEl = null;
    for (var i = 0; i < inputs.length; i++) {
      var el = inputs[i];
      if (!isVisible(el)) continue;
      var t = (el.type || el.getAttribute('type') || 'text').toLowerCase();
      var ac = (el.getAttribute('autocomplete') || el.autocomplete || '').trim().toLowerCase();
      var meta = [el.name, el.id, el.placeholder, el.getAttribute('aria-label')].filter(Boolean).join(' ');
      if (!otpEl) {
        if (ac === 'one-time-code' || (meta && (otpAttrRe.test(meta) || otpLooseRe.test(meta)))) {
          otpEl = el;
        }
      }
      if (!pwEl && t === 'password') {
        pwEl = el;
      }
      if (!emailEl && t === 'email') {
        emailEl = el;
      }
      if (!userEl && (ac === 'username' || /user|login|email|account/i.test(meta))) {
        if (t === 'text' || t === 'email' || t === 'tel' || t === '') {
          userEl = el;
        }
      }
    }
    var captchaEl = null;
    var iframes = document.querySelectorAll('iframe');
    var capRe = /(turnstile|recaptcha|hcaptcha|cf-turnstile|g-recaptcha|h-captcha|arkoselabs|funcaptcha|geetest|captcha)/i;
    for (var f = 0; f < iframes.length; f++) {
      var fr = iframes[f];
      var fmeta = [fr.src, fr.title, fr.id, fr.className].join(' ');
      if (capRe.test(fmeta) && isVisibleFrame(fr)) {
        captchaEl = fr;
        break;
      }
    }
    if (!captchaEl) {
      var capWidget = document.querySelector('.cf-turnstile,.g-recaptcha,.h-captcha,[id*="turnstile" i],[id*="recaptcha" i],[id*="hcaptcha" i]');
      if (capWidget && isVisibleFrame(capWidget)) captchaEl = capWidget;
    }
    var targetEl = pwEl || otpEl || emailEl || userEl || captchaEl;
    var scrolled = false;
    if (targetEl && typeof targetEl.scrollIntoView === 'function') {
      targetEl.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'center' });
      scrolled = true;
    }
    var focusCandidates = [otpEl, emailEl, userEl, pwEl];
    var focusEl = null;
    for (var c = 0; c < focusCandidates.length; c++) {
      var cand = focusCandidates[c];
      if (cand && isEmptyInput(cand)) {
        focusEl = cand;
        break;
      }
    }
    var focused = false;
    if (focusEl && typeof focusEl.focus === 'function') {
      focusEl.focus({ preventScroll: true });
      focused = true;
    }
    return { scrolled: scrolled, focused: focused };
  } catch (e) {
    return { scrolled: false, focused: false };
  }
})()"""


def _prep_phone_page(cdp_url, browser_id):
    """Best-effort CDP page focus and scroll prep for iOS AutoFill."""
    s = _connect_cdp_ws(cdp_url, browser_id, page_only=True, timeout=5)
    try:
        btf = cmd(s, 1, "Page.bringToFront")
        if isinstance(btf, dict) and "error" in btf:
            return False
        res = cmd(s, 2, "Runtime.evaluate", {"expression": _PHONE_PREP_JS, "returnByValue": True})
        if not isinstance(res, dict) or "error" in res:
            return False
        result = res.get("result") or {}
        if "exceptionDetails" in result:
            return False
        return True
    finally:
        s.close()


def resize(i, mode="phone", width=None, height=None):
    """Resize the active browser page viewport to phone or desktop dimensions."""
    if mode not in ("phone", "desktop"):
        sys.exit(f"Invalid resize mode {mode!r}; expected 'phone' or 'desktop'.")
    if (width is not None and width <= 0) or (height is not None and height <= 0):
        sys.exit("Refusing resize: --width and --height must be positive integers.")
    try:
        cdp_url = _get_cdp_url(None, i)
        w, h = _resize_active_page(cdp_url, mode, width, height, browser_id=i)
    except (RuntimeError, ValueError) as e:
        sys.exit(str(e))
    out = {
        "browser_id": i,
        "mode": mode,
        "width": w,
        "height": h,
        "ok": True,
    }
    print(json.dumps(out, indent=2))
    return out


def handover(i, site=None, action=None, no_prep=False, extend_to=None, mode="phone"):
    if mode not in ("phone", "desktop"):
        sys.exit(f"Invalid handover mode {mode!r}; expected 'phone' or 'desktop'.")
    b = call("GET", f"/api/v4/browsers/{i}")
    renewed_from = None
    if extend_to and isinstance(b, dict) and b.get("status") == "active":
        _t = _parse_iso(b.get("timeoutAt"))
        _left = (_t - datetime.now(timezone.utc)).total_seconds() / 60 if _t else 0
        if _left < int(extend_to) - 1:
            # The API cannot extend a running browser: save cookies (stop) and reopen the same page in a
            # fresh josh-shared browser with the longer window. Page-local state (unsent form text) is lost.
            cur_url = None
            try:
                _bid, cur_url = _active_page_eval(i, "location.href")
            except Exception:
                cur_url = None
            call("PATCH", f"/api/v4/browsers/{i}", {"action": "stop"})
            # Keep the original browser's profile: start() would otherwise re-resolve it from this
            # process's environment (default josh-shared), losing an isolated/ephemeral profile.
            orig_profile = b.get("profileId") or b.get("profile_id")
            ns = argparse.Namespace(minutes=min(240, max(int(extend_to), 1)), url=cur_url if isinstance(cur_url, str) and cur_url.startswith("http") else None,
                                    proxy="au", phone=False, width=None, height=None, show_live=False,
                                    profile_id=orig_profile if isinstance(orig_profile, str) and orig_profile else None)
            with contextlib.redirect_stdout(open(os.devnull, "w")):
                nb = start(ns)
            renewed_from, i = i, nb["id"]
            b = call("GET", f"/api/v4/browsers/{i}")
    if not isinstance(b, dict):
        sys.exit(f"Invalid browser response for {i}.")
    b_status = b.get("status")
    if b_status != "active":
        sys.exit(f"Browser {i} is not active (status={b_status!r}); cannot hand over.")
    live = b.get("liveUrl")
    if not live or not isinstance(live, str) or not live.strip():
        sys.exit(f"Browser {i} has no liveUrl; cannot hand over.")
    browser_id = b.get("id") or i
    live_url_phone = _with_fit_param(live)
    live_url_desktop = _rewrite_fit_param(live, include_fit=False)
    timeout_at = b.get("timeoutAt")
    timeout_awst, remaining_minutes = _format_awst(timeout_at)
    prep_ok = False
    if not no_prep:
        cdp_url = (b.get("cdpUrl") or "").strip().rstrip("/")
        if cdp_url:
            if mode == "desktop":
                try:
                    _resize_active_page(cdp_url, "desktop", browser_id=browser_id)
                except Exception:
                    pass
            try:
                prep_ok = _prep_phone_page(cdp_url, browser_id)
            except Exception:
                prep_ok = False
    viewer = None
    if os.name == "nt" and not _no_side_effects() and not no_prep:
        import bu_viewer
        viewer = bu_viewer.launch(b, mode)
    if viewer:
        live_url_desktop = live_url_phone = viewer
    site_label = (site or "").strip() or "Browser session"
    action_label = (action or "").strip() or "Complete this step and reply done"
    line1 = f"{site_label} \u2014 {action_label}"
    line2 = live_url_phone
    if timeout_awst is not None and remaining_minutes is not None:
        line3 = f'Auto-closes at {timeout_awst} (~{remaining_minutes} min). Reply "done" when finished.'
        desktop_line3 = (
            f'Open in Chrome/Edge desktop tab (not an embedded preview). Auto-closes at {timeout_awst} (~{remaining_minutes} min). Reply "done" when finished.'
        )
    else:
        line3 = 'Reply "done" when finished.'
        desktop_line3 = 'Open in Chrome/Edge desktop tab (not an embedded preview). Reply "done" when finished.'
    if viewer:
        line1 = f"{site_label} \u2014 {(action or '').strip() or 'Complete this step'}"
        due = f" Browser closes by {timeout_awst}." if timeout_awst else ""
        if remaining_minutes and remaining_minutes > 60:
            due = " Viewer available for 60 minutes." + due
        line3 = desktop_line3 = "Choose Hand back when you finish." + due
    phone_card = "\n".join([line1, line2, line3])
    desktop_card = "\n".join([line1, live_url_desktop, desktop_line3])
    out = {
        "browser_id": browser_id,
        "status": b_status,
        "mode": mode,
        "timeout_at": timeout_at,
        "timeout_awst": timeout_awst,
        "remaining_minutes": remaining_minutes,
        "prep_ok": prep_ok,
        "live_url_phone": live_url_phone,
        "live_url_desktop": live_url_desktop,
        "phone_card": phone_card,
        "desktop_card": desktop_card,
        "note": "Private control link for Josh only; never log or save",
    }
    if renewed_from:
        out["renewed_from"] = renewed_from
    if viewer:
        out["handback"] = "button"
        out["wait_command"] = f"bu-session wait-handover {browser_id}"
    else:
        out["handback"] = "reply"
        _ledger_add(browser_id, via="handover", handover=True, viewer=None, control=None)
    print(json.dumps(out, indent=2))
    return out

def page(i):
    browser_id, val = _active_page_eval(
        i,
        "({url: location.href, title: document.title, readyState: document.readyState})",
    )
    if not isinstance(val, dict):
        sys.exit(f"Unexpected CDP response for browser {i}.")
    out = {
        "browser_id": browser_id,
        "url": val.get("url", ""),
        "title": val.get("title", ""),
        "readyState": val.get("readyState", ""),
    }
    print(json.dumps(out, indent=2))
    return out

def needs_login(i):
    browser_id, val = _active_page_eval(i, _NEEDS_LOGIN_JS)
    if not isinstance(val, dict):
        sys.exit(f"Unexpected CDP response for browser {i}.")
    url = val.get("url", "")
    title_val = val.get("title", "")
    reasons = []
    for r in val.get("reasons") or []:
        if r not in reasons:
            reasons.append(r)
    if _has_auth_url(url) and "auth_url" not in reasons:
        reasons.append("auth_url")
    out = {
        "browser_id": browser_id,
        "url": url,
        "title": title_val,
        "needs_human": len(reasons) > 0,
        "reasons": reasons,
    }
    print(json.dumps(out, indent=2))
    return out


_FORBIDDEN_VAULT_RE = re.compile(r"(?:personal|private|employee|primary)", re.IGNORECASE)
_VAULT_ID_RE = re.compile(r"^[a-z0-9]{26}$")
_ALIAS_PREFIX_RE = re.compile(r"^[A-Za-z][A-Za-z0-9_]{0,31}$")
_FIELD_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
_DOMAIN_LABEL_RE = re.compile(r"^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$")
_TERMINAL_RUN_STATUSES = ("completed", "failed", "cancelled", "stopped")
_V4_RUN_KEYS = ("id", "sessionId", "status", "opVaultId", "model", "stepCount", "totalCostUsd", "output", "error")
_V4_STATUS_KEYS = ("id", "sessionId", "status", "stepCount", "totalCostUsd", "output", "error")

_SENSITIVE_DOMAINS = (
    "health.wa.gov.au",
    "pocket-mail.joshsimpson.me",
    "1password.com",
    "my.gov.au",
    "ato.gov.au",
    "commbank.com.au",
    "nab.com.au",
    "anz.com",
    "anz.com.au",
    "westpac.com.au",
    "macquarie.com",
    "macquarie.com.au",
    "outlook.live.com",
    "outlook.office.com",
    "outlook.office365.com",
    "login.microsoftonline.com",
    "login.microsoft.com",
    "login.windows.net",
    "myaccount.microsoft.com",
    "mail.google.com",
)
_SENSITIVE_HOST_LABELS = ("webmail", "bank", "medicare")


_ASCII_CONTROL_RE = re.compile(r"[\x00-\x1f\x7f]")
_IPV4_NUM_LABEL_RE = re.compile(r"^(?:0[xX][0-9a-fA-F]+|0[0-7]*|[1-9][0-9]*)$")
_HOST_LABEL_RE = re.compile(r"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$")


def _is_ip_literal(host):
    """True for IPv4, IPv6 (bracketed or bare), or WHATWG numeric/octal/hex IPv4 literals."""
    if not host or not isinstance(host, str):
        return False
    h = host.strip()
    if not h:
        return False
    unb = h[1:-1] if (h.startswith("[") and h.endswith("]")) else h
    try:
        ipaddress.ip_address(unb)
        return True
    except ValueError:
        pass
    parts = h.rstrip(".").split(".")
    if 1 <= len(parts) <= 4 and all(_IPV4_NUM_LABEL_RE.fullmatch(p) for p in parts):
        return True
    if parts and parts[-1].isdigit():
        return True
    return False


def _normalize_hostname(host, *, allow_ip=False, allow_single_label=False):
    """Normalize a bare hostname to lowercase ASCII (IDNA/punycode validated) or return None."""
    if not host or not isinstance(host, str):
        return None
    raw = host.strip()
    if not raw or _ASCII_CONTROL_RE.search(raw) or any(ch.isspace() for ch in raw):
        return None
    if not raw.isascii():
        return None  # punycode only: Python's IDNA2003 and browsers can turn the same name into different hosts
    if any(ch in raw for ch in ("/", "\\", "?", "#", "@", "%")):
        return None
    if ":" in raw:
        if not allow_ip:
            return None
        unb = raw[1:-1] if (raw.startswith("[") and raw.endswith("]")) else raw
        try:
            ip = ipaddress.ip_address(unb)
        except ValueError:
            return None
        return ip.compressed.lower() if ip.version == 6 else None
    if "[" in raw or "]" in raw:
        return None
    if _is_ip_literal(raw):
        if not allow_ip:
            return None
        try:
            ip = ipaddress.ip_address(raw)
        except ValueError:
            return None
        return ip.compressed.lower()
    if raw.endswith("."):
        raw = raw[:-1]
    if not raw or raw.startswith(".") or raw.endswith(".") or ".." in raw:
        return None
    try:
        ascii_host = raw.encode("idna").decode("ascii").lower()
    except UnicodeError:
        return None
    if ascii_host.endswith("."):
        ascii_host = ascii_host[:-1]
    if (
        not ascii_host
        or len(ascii_host) > 253
        or ascii_host.startswith(".")
        or ascii_host.endswith(".")
        or ".." in ascii_host
    ):
        return None
    if _is_ip_literal(ascii_host):
        if not allow_ip:
            return None
        try:
            return ipaddress.ip_address(ascii_host).compressed.lower()
        except ValueError:
            return None
    labels = ascii_host.split(".")
    if not allow_single_label and len(labels) < 2:
        return None
    for lbl in labels:
        if not _HOST_LABEL_RE.fullmatch(lbl):
            return None
        if lbl.startswith("xn--"):
            try:
                lbl.encode("ascii").decode("idna")
            except UnicodeError:
                return None
    return ascii_host


def _parse_http_url(url, *, allowed_schemes=("http", "https"), allow_ip=True, allow_single_label=True):
    """Fail-closed parser for http(s) URLs. Returns (scheme, norm_host, port, split) or None."""
    if not url or not isinstance(url, str):
        return None
    s = url.strip()
    if not s or _ASCII_CONTROL_RE.search(s):
        return None
    try:
        u = urllib.parse.urlsplit(s)
    except ValueError:
        return None
    scheme = (u.scheme or "").lower()
    if scheme not in allowed_schemes or not u.netloc:
        return None
    if any(ch in u.netloc for ch in ("\\", "@", "%")) or any(ch.isspace() for ch in u.netloc):
        return None
    if u.netloc.endswith(":"):
        return None
    try:
        port = u.port
    except ValueError:
        return None
    if port is not None and not (1 <= port <= 65535):
        return None
    if ("[" in u.netloc or "]" in u.netloc) and not allow_ip:
        return None
    host = _normalize_hostname(u.hostname, allow_ip=allow_ip, allow_single_label=allow_single_label)
    if not host:
        return None
    return scheme, host, port, u


def _is_sensitive_origin(url):
    """Return True if URL is non-http(s), malformed, missing host/netloc, or on a sensitive domain/host label."""
    parsed = _parse_http_url(url, allowed_schemes=("http", "https"), allow_ip=True, allow_single_label=True)
    if parsed is None:
        return True
    _scheme, host, _port, _u = parsed
    for domain in _SENSITIVE_DOMAINS:
        if host == domain or host.endswith("." + domain):
            return True
    labels = [tok for part in host.split(".") for tok in part.split("-") if tok]
    for lbl in _SENSITIVE_HOST_LABELS:
        if lbl in labels:
            return True
    return False


def _validate_url_origin(url, action):
    """Validate that url uses http(s) with a host and is not a sensitive origin; exit on failure."""
    if not url or not isinstance(url, str) or not url.strip():
        sys.exit(f"Refusing {action}: URL is missing.")
    parsed = _parse_http_url(url, allowed_schemes=("http", "https"), allow_ip=True, allow_single_label=True)
    if parsed is None:
        sys.exit(f"Refusing {action}: invalid or unsupported URL.")
    scheme, host, port, _u = parsed
    if _is_sensitive_origin(url):
        sys.exit(f"Refusing {action}: sensitive origin ({host}).")
    host_fmt = f"[{host}]" if ":" in host else host
    return f"{scheme}://{host_fmt}" + (f":{port}" if port else "")

_FILL_LOGIN_JS = r"""(function(args) {
  try {
    function isVisible(el) {
      if (!el || !el.getBoundingClientRect) return false;
      if (el.disabled || el.readOnly) return false;
      var cur = el;
      while (cur && cur.nodeType === 1) {
        var cs = getComputedStyle(cur);
        if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) return false;
        cur = cur.parentElement;
      }
      var r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return false;
      var ecs = getComputedStyle(el);
      if (ecs.position !== 'fixed' && el.offsetParent === null && el.getClientRects().length === 0) return false;
      return true;
    }
    var valDesc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
    var nativeSetter = valDesc && valDesc.set;
    function setNativeValue(el, val) {
      if (typeof el.focus === 'function') el.focus();
      if (nativeSetter) {
        nativeSetter.call(el, val);
      } else {
        el.value = val;
      }
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }
    var allInputs = Array.prototype.slice.call(document.querySelectorAll('input'));
    var pwEl = null;
    for (var i = 0; i < allInputs.length; i++) {
      var t = (allInputs[i].type || allInputs[i].getAttribute('type') || '').toLowerCase();
      if (t === 'password' && isVisible(allInputs[i])) {
        pwEl = allInputs[i];
        break;
      }
    }
    function findUsernameInput() {
      var selectors = [
        'input[type="email"]',
        'input[autocomplete="username"]',
        'input[name*="user" i]',
        'input[name*="email" i]'
      ];
      for (var s = 0; s < selectors.length; s++) {
        var matches = document.querySelectorAll(selectors[s]);
        for (var j = 0; j < matches.length; j++) {
          if (isVisible(matches[j])) return matches[j];
        }
      }
      if (pwEl) {
        var pwIdx = allInputs.indexOf(pwEl);
        var pwForm = pwEl.form;
        for (var k = pwIdx - 1; k >= 0; k--) {
          var cand = allInputs[k];
          if (pwForm && cand.form && cand.form !== pwForm) continue;
          var ct = (cand.type || cand.getAttribute('type') || 'text').toLowerCase();
          if ((ct === 'text' || ct === 'email' || ct === 'tel' || ct === '') && isVisible(cand)) {
            return cand;
          }
        }
      }
      return null;
    }
    var userEl = args && args.u ? findUsernameInput() : null;
    var usernameFilled = false;
    var passwordFilled = false;
    if (args && args.u && userEl) {
      setNativeValue(userEl, args.u);
      usernameFilled = true;
    }
    if (args && args.p && pwEl) {
      setNativeValue(pwEl, args.p);
      passwordFilled = true;
    }
    var submitted = false;
    if (args && args.submit && (usernameFilled || passwordFilled)) {
      var targetEl = pwEl || userEl;
      var form = targetEl && targetEl.form ? targetEl.form : (targetEl && targetEl.closest ? targetEl.closest('form') : null);
      var scope = form || document;
      var submitSel = form ? 'button[type="submit"],input[type="submit"],button:not([type])' : 'button[type="submit"],input[type="submit"]';
      var btns = scope.querySelectorAll(submitSel);
      var submitBtn = null;
      for (var b = 0; b < btns.length; b++) {
        if (isVisible(btns[b]) && !btns[b].disabled) {
          submitBtn = btns[b];
          break;
        }
      }
      if (submitBtn) {
        submitBtn.click();
        submitted = true;
      } else if (targetEl) {
        var evOpts = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true };
        targetEl.dispatchEvent(new KeyboardEvent('keydown', evOpts));
        targetEl.dispatchEvent(new KeyboardEvent('keypress', evOpts));
        targetEl.dispatchEvent(new KeyboardEvent('keyup', evOpts));
        if (form && typeof form.requestSubmit === 'function') {
          form.requestSubmit();
        } else if (form && typeof form.submit === 'function') {
          form.submit();
        }
        submitted = true;
      }
    }
    return { username_filled: usernameFilled, password_filled: passwordFilled, submitted: submitted };
  } catch (e) {
    return { username_filled: false, password_filled: false, submitted: false };
  }
})"""


_CODE_ONLY_SENSITIVE_SUFFIXES = (".gov", ".gov.au", ".gov.uk", ".mil", ".health")
_CODE_ONLY_SENSITIVE_LABELS = frozenset((
    "bank", "banking", "pay", "payment", "payments", "paypal", "checkout", "health",
    "hospital", "clinic", "medicare", "mygov", "webmail", "mail", "1password", "ato", "centrelink",
))
# Exact dot-separated DNS labels (not hyphen sub-tokens) for Microsoft auth CDN and federated STS/ADFS hosts.
_CODE_ONLY_SENSITIVE_DOT_LABELS = frozenset(("aadcdn", "sts", "adfs"))
# Microsoft sign-in, Entra/Azure AD, Live, Office/M365, Outlook, and SharePoint surfaces: host or any subdomain.
_CODE_ONLY_SENSITIVE_DOMAINS = (
    "health.wa.gov.au",
    # Microsoft identity, Entra ID / Azure AD (commercial and sovereign clouds)
    "microsoft.com",
    "microsoftonline.com",
    "microsoftonline.us",
    "microsoftonline.cn",
    "microsoftonline.de",
    "microsoftonline-p.com",
    "microsoftonline-p.net",
    "login.windows.net",
    "sts.windows.net",
    "accesscontrol.windows.net",
    "login.usgovcloudapi.net",
    "login.chinacloudapi.cn",
    "microsoftazuread-sso.com",
    "msauth.net",
    "msftauth.net",
    "msauthimages.net",
    "msftauthimages.net",
    "msidentity.com",
    "b2clogin.com",
    "b2clogin.us",
    "b2clogin.cn",
    "ciamlogin.com",
    "portal.azure.com",
    "portal.azure.us",
    "portal.azure.cn",
    # Microsoft Live / consumer sign-in, account, mail, OneDrive, Teams, Office apps
    "login.live.com",
    "account.live.com",
    "signup.live.com",
    "auth.live.com",
    "outlook.live.com",
    "onedrive.live.com",
    "teams.live.com",
    "officeapps.live.com",
    "login.live.net",
    "account.live.net",
    # Office / Microsoft 365 / Outlook / OneDrive / Cloud Microsoft
    "office.com",
    "office365.com",
    "office365.us",
    "office.net",
    "microsoft365.com",
    "microsoft365.us",
    "cloud.microsoft",
    "outlook.com",
    "onedrive.com",
    # SharePoint (commercial, dogfood/preview, sovereign, online)
    "sharepoint.com",
    "sharepoint-df.com",
    "sharepoint.us",
    "sharepoint.cn",
    "sharepoint.de",
    "sharepointonline.com",
)
# Brand-style hosts: substring match on each host label (and hyphen token) for these stems.
# "pay" is the exception: it only matches as a label prefix or suffix (paypal, applepay,
# payments) so mid-word hits such as "display" are not refused.
_CODE_ONLY_SENSITIVE_SUBSTRINGS = (
    "bank", "health", "medic", "hospital", "clinic", "mygov", "centrelink", "webmail", "1password",
)
_CODE_PUBLIC_SUFFIXES = frozenset((
    "co.uk", "org.uk", "ac.uk", "gov.uk", "com.au", "net.au", "org.au", "gov.au", "edu.au", "asn.au", "id.au",
    "co.nz", "org.nz", "net.nz", "govt.nz", "ac.nz", "co.jp", "co.in", "co.za", "com.br", "com.cn", "com.sg",
    "com.hk", "co.kr", "com.mx", "com.tr", "com.ar", "co.id", "co.il",
))
_CODE_RE = re.compile(r"^[0-9]{6,8}$")
_CODE_OFF_VALUES = ("off", "0", "false", "no")
_REDIRECT_PARAM_NAMES = frozenset((
    "redirect", "redirect_uri", "redirect_url", "redirecturl", "return", "returnurl",
    "return_url", "returnto", "return_to", "next", "continue", "goto", "target",
    "relaystate", "wreply", "wtrealm", "whr", "ru", "rru", "callback", "callback_url",
    "url", "dest", "destination", "service", "resource", "reply", "post_logout_redirect_uri",
))
_FEDERATION_SENSITIVE_URNS = (
    "urn:federation:microsoftonline",
    "urn:microsoft:adfs",
    "urn:msft:",
)
_FILL_CODE_SAFE_ERRORS = frozenset((
    "origin changed",
    "embedded frame",
    "cross-site form action",
    "no single one-time-code field found",
    "fill failed",
))

_FILL_CODE_CONTEXT_JS = r"""(function() {
  var iframeUrls = [];
  try {
    var frames = document.querySelectorAll('iframe, frame');
    for (var i = 0; i < frames.length; i++) {
      var src = frames[i].getAttribute('src') || frames[i].src || '';
      if (src) {
        try { iframeUrls.push(new URL(src, document.baseURI || location.href).href); } catch (e) { iframeUrls.push(String(src)); }
      }
    }
  } catch (e) {}
  var formActions = [];
  try {
    var els = document.querySelectorAll('form[action], button[formaction], input[formaction]');
    for (var j = 0; j < els.length; j++) {
      var act = els[j].getAttribute('action') || els[j].getAttribute('formaction') || '';
      if (act) {
        try { formActions.push(new URL(act, document.baseURI || location.href).href); } catch (e) { formActions.push(String(act)); }
      }
    }
  } catch (e) {}
  var ancestorOrigins = [];
  try {
    if (location.ancestorOrigins) {
      for (var k = 0; k < location.ancestorOrigins.length; k++) {
        ancestorOrigins.push(String(location.ancestorOrigins[k]));
      }
    }
  } catch (e) {}
  var isTop = false;
  var topHref = '';
  try {
    isTop = (window.self === window.top);
    if (isTop) {
      topHref = String(location.href || '');
    } else {
      try { topHref = String(window.top.location.href || ''); } catch (e) { topHref = ''; }
    }
  } catch (e) {
    isTop = false;
  }
  return {
    href: location.href,  // raw: a page can replace String(), but not location.href
    documentUrl: String(document.URL || ''),
    baseUri: String(document.baseURI || ''),
    isTop: isTop,
    topHref: topHref,
    ancestorOrigins: ancestorOrigins,
    referrer: String(document.referrer || ''),
    iframeUrls: iframeUrls,
    formActions: formActions
  };
})()"""

_FILL_CODE_JS = r"""(function(args, guard) {
  try {
    if (typeof window === 'undefined' || window.self !== window.top) {
      return { code_filled: false, boxes: 0, submitted: false, error: 'embedded frame' };
    }
    if (location.ancestorOrigins && location.ancestorOrigins.length > 0) {
      return { code_filled: false, boxes: 0, submitted: false, error: 'embedded frame' };
    }
    var curHost = String(location.hostname || '').toLowerCase().replace(/\.$/, '');
    var expHost = String((args && args.host) || '').toLowerCase().replace(/\.$/, '');
    // Raw comparison: a page can replace String() and string methods, but not location.hostname.
    var rawExp = (args && args.host) || '';
    var rawOk = location.hostname === rawExp || location.hostname === rawExp + '.';
    if (location.protocol !== 'https:' || !expHost || curHost !== expHost || !rawOk) {
      return { code_filled: false, boxes: 0, submitted: false, error: 'origin changed' };
    }
    if (guard && typeof guard.port === 'string') {
      var curPort = String(location.port || '');
      if (curPort === '443') curPort = '';
      if (curPort !== guard.port) {
        return { code_filled: false, boxes: 0, submitted: false, error: 'origin changed' };
      }
    }
    function hostInSite(h, s) {
      h = String(h || '').toLowerCase().replace(/\.$/, '');
      s = String(s || '').toLowerCase().replace(/\.$/, '');
      return !!h && !!s && (h === s || (h.length > s.length + 1 && h.slice(-(s.length + 1)) === '.' + s));
    }
    function actionAllowed(rawAction) {
      if (!guard || !guard.site) return true;
      var base = String((typeof document !== 'undefined' && document.baseURI) || location.href || '');
      var target = rawAction ? String(rawAction) : base;
      if (!target) return true;
      try {
        var u = new URL(target, base || location.href);
        if (u.protocol !== 'https:' || u.username || u.password) return false;
        return hostInSite(u.hostname, guard.site);
      } catch (e) {
        return false;
      }
    }
    if (!actionAllowed('')) {
      return { code_filled: false, boxes: 0, submitted: false, error: 'cross-site form action' };
    }
    function isVisible(el) {
      if (!el || !el.getBoundingClientRect) return false;
      if (el.disabled || el.readOnly) return false;
      var cur = el;
      while (cur && cur.nodeType === 1) {
        var cs = getComputedStyle(cur);
        if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) return false;
        cur = cur.parentElement;
      }
      var r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return false;
      var ecs = getComputedStyle(el);
      if (ecs.position !== 'fixed' && el.offsetParent === null && el.getClientRects().length === 0) return false;
      return true;
    }
    var valDesc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
    var nativeSetter = valDesc && valDesc.set;
    function setNativeValue(el, val) {
      if (typeof el.focus === 'function') el.focus();
      if (nativeSetter) { nativeSetter.call(el, val); } else { el.value = val; }
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }
    var otpRe = new RegExp(args.re, 'i');
    var allInputs = Array.prototype.slice.call(document.querySelectorAll('input'));
    var visible = allInputs.filter(function(el) {
      var t = (el.type || el.getAttribute('type') || 'text').toLowerCase();
      return t !== 'password' && t !== 'hidden' && t !== 'checkbox' && t !== 'radio' && t !== 'submit' && t !== 'button' && isVisible(el);
    });
    var targets = visible.filter(function(el) {
      return (el.getAttribute('autocomplete') || '').toLowerCase().indexOf('one-time-code') !== -1;
    });
    if (targets.length === 0) {
      targets = visible.filter(function(el) {
        var fields = [el.name, el.id, el.getAttribute('aria-label'), el.getAttribute('placeholder')];
        for (var f = 0; f < fields.length; f++) {
          if (fields[f] && otpRe.test(fields[f])) return true;
        }
        return false;
      });
    }
    var code = String(args.c || '');
    var boxes = [];
    if (targets.length === 1) {
      var only = targets[0];
      var ml = parseInt(only.getAttribute('maxlength') || '0', 10);
      if (ml === 1) {
        boxes = [];
      } else {
        boxes = [only];
      }
    }
    if (boxes.length === 0) {
      var split = (targets.length > 1 ? targets : visible).filter(function(el) {
        return parseInt(el.getAttribute('maxlength') || '0', 10) === 1;
      });
      var groups = [];
      split.forEach(function(el) {
        var scope = el.form || (el.closest ? el.closest('form') : null) || document.body;
        for (var g = 0; g < groups.length; g++) {
          if (groups[g].scope === scope) { groups[g].els.push(el); return; }
        }
        groups.push({ scope: scope, els: [el] });
      });
      // Single-character boxes alone are not evidence of a code field: require a box marked as a code
      // field, or code wording on the box group's form/container (Codex P2 on PR 294).
      var evidenceRe = /authenticator|verification|security code|one[- ]?time|enter (the |your )?(6|six|8|eight)?[- ]?digit|enter (the |your )?code|2fa|two[- ]factor|otp/i;
      function marked(el) {
        if ((el.getAttribute('autocomplete') || '').toLowerCase().indexOf('one-time-code') !== -1) return true;
        var fs = [el.name, el.id, el.getAttribute('aria-label'), el.getAttribute('placeholder')];
        for (var q = 0; q < fs.length; q++) { if (fs[q] && otpRe.test(fs[q])) return true; }
        return false;
      }
      function hasEvidence(g) {
        for (var e = 0; e < g.els.length; e++) { if (marked(g.els[e])) return true; }
        var sc = g.scope;
        var lbl = (sc.getAttribute && (sc.getAttribute('aria-label') || '')) || '';
        var txt = String(sc.innerText || sc.textContent || '').slice(0, 3000);
        return evidenceRe.test(lbl) || evidenceRe.test(txt);
      }
      var fit = groups.filter(function(g) { return g.els.length >= 4 && g.els.length <= 8 && hasEvidence(g); });
      if (fit.length === 1 && fit[0].els.length === code.length) {
        boxes = fit[0].els;
      }
    }
    if (boxes.length === 0 || (boxes.length > 1 && boxes.length !== code.length)) {
      return { code_filled: false, boxes: 0, submitted: false, error: 'no single one-time-code field found' };
    }
    var anchor = boxes[boxes.length - 1];
    var form = anchor.form || (anchor.closest ? anchor.closest('form') : null);
    if (form) {
      var rawAct = form.getAttribute ? form.getAttribute('action') : '';
      if (!actionAllowed(rawAct)) {
        return { code_filled: false, boxes: 0, submitted: false, error: 'cross-site form action' };
      }
    }
    var badBtn = /resend|send again|new code|cancel|back/i;
    function submitButtons() {
      return Array.prototype.slice.call(form.querySelectorAll('button[type="submit"],input[type="submit"]')).filter(function(el) {
        return !badBtn.test(el.innerText || el.value || el.getAttribute('aria-label') || '');
      });
    }
    function buttonAllowed(el) {
      var rawFa = el.getAttribute ? el.getAttribute('formaction') : '';
      return !rawFa || actionAllowed(rawFa);
    }
    // Before the code goes in, no button that could send it may point off-site, greyed out or not.
    if (args.submit && form && !submitButtons().every(buttonAllowed)) {
      return { code_filled: false, boxes: 0, submitted: false, error: 'cross-site form action' };
    }
    if (boxes.length === 1) {
      setNativeValue(boxes[0], code);
    } else {
      for (var d = 0; d < boxes.length; d++) setNativeValue(boxes[d], code.charAt(d));
    }
    var submitted = false;
    if (args.submit && form) {
      // Chosen after filling: many forms enable the button only then. The page may also have changed, so check again.
      var ready = submitButtons().filter(function(el) { return !el.disabled && isVisible(el); });
      var actNow = form.getAttribute ? form.getAttribute('action') : '';
      if (ready.length && actionAllowed(actNow) && buttonAllowed(ready[0])) {
        ready[0].click();
        submitted = true;
      }
    }
    return { code_filled: true, boxes: boxes.length, submitted: submitted };
  } catch (e) {
    return { code_filled: false, boxes: 0, submitted: false, error: 'fill failed' };
  }
})"""
_FILL_CODE_OTP_REGEX = r"otp|totp|2fa|passcode|verification.?code|one.?time|auth.?code|security.?code"


def _code_fill_enabled():
    return (os.environ.get("BU_CODE_FILL") or "on").strip().lower() not in _CODE_OFF_VALUES


def _norm_host(host):
    return _normalize_hostname(host, allow_ip=False, allow_single_label=False) or ""


def _is_code_sensitive_host(host):
    """Stricter code-only sensitivity check on a bare hostname (True = refuse, fail closed)."""
    host = _norm_host(host)
    if not host:
        return True
    if _is_sensitive_origin(f"https://{host}/"):
        return True
    for suf in _CODE_ONLY_SENSITIVE_SUFFIXES:
        if host.endswith(suf):
            return True
    for dom in _CODE_ONLY_SENSITIVE_DOMAINS:
        if host == dom or host.endswith("." + dom):
            return True
    dot_labels = host.split(".")
    if set(dot_labels) & _CODE_ONLY_SENSITIVE_DOT_LABELS:
        return True
    toks = [tok for part in dot_labels for tok in [part] + part.split("-") if tok]
    if set(toks) & _CODE_ONLY_SENSITIVE_LABELS:
        return True
    for tok in toks:
        if any(stem in tok for stem in _CODE_ONLY_SENSITIVE_SUBSTRINGS):
            return True
        if tok.startswith("pay") or tok.endswith("pay"):
            return True
    return False


def _is_registrable_host(host):
    """True for a registrable domain (not a bare label, public suffix or IP literal)."""
    host = _norm_host(host)
    if not host:
        return False
    labels = host.split(".")
    if len(labels) < 2 or not all(labels):
        return False
    return host not in _CODE_PUBLIC_SUFFIXES


def _host_in_site(host, site):
    host, site = _norm_host(host), _norm_host(site)
    return bool(host) and bool(site) and (host == site or host.endswith("." + site))


def _check_redirect_value(val, param_name="", _depth=0):
    if not val or not isinstance(val, str):
        return False
    seen = set()
    cur = val.strip()
    for _ in range(3):
        if not cur or cur in seen:
            break
        seen.add(cur)
        low = cur.lower()
        if any(urn in low for urn in _FEDERATION_SENSITIVE_URNS):
            return True
        if low.startswith(("http://", "https://", "//", "blob:")):
            cand = "https:" + cur if low.startswith("//") else cur
            if cand.lower().startswith("blob:"):
                cand = cand[5:].strip()
            parsed = _parse_http_url(cand, allowed_schemes=("http", "https"), allow_ip=True, allow_single_label=True)
            if parsed is None:
                return True
            _scheme, host, _port, nested_u = parsed
            if _is_code_sensitive_host(host):
                return True
            if (nested_u.path or "").lower().startswith("/adfs/"):
                return True
            if _depth < 2 and _has_sensitive_redirect_target(nested_u, _depth=_depth + 1):
                return True
        elif param_name in _REDIRECT_PARAM_NAMES and not cur.startswith("/"):
            lead = cur.split("/", 1)[0].split("?", 1)[0].split("#", 1)[0]
            norm_lead = _norm_host(lead)
            if norm_lead and _is_code_sensitive_host(norm_lead):
                return True
        nxt = urllib.parse.unquote(cur).strip()
        if nxt == cur:
            break
        cur = nxt
    return False


def _has_sensitive_redirect_target(u, _depth=0):
    """True if URL query/fragment carries a redirect or federation target on a code-sensitive host."""
    for raw_part in (u.query, u.fragment):
        if not raw_part:
            continue
        if _check_redirect_value(raw_part, _depth=_depth):
            return True
        for k, v in urllib.parse.parse_qsl(raw_part, keep_blank_values=True):
            if _check_redirect_value(v, param_name=(k or "").strip().lower(), _depth=_depth):
                return True
    return False


def _url_references_code_sensitive_host(raw_url, *, fail_closed_on_non_web=False):
    """True if raw_url targets a code-sensitive host or malformed http(s)/protocol-relative URL."""
    if not raw_url or not isinstance(raw_url, str):
        return fail_closed_on_non_web
    s = raw_url.strip()
    if not s:
        return fail_closed_on_non_web
    if _ASCII_CONTROL_RE.search(s):
        return True
    low = s.lower()
    if any(urn in low for urn in _FEDERATION_SENSITIVE_URNS):
        return True
    if low.startswith("blob:"):
        s = s[5:].strip()
        low = s.lower()
    if low.startswith("//"):
        s = "https:" + s
        low = s.lower()
    if low.startswith(("http://", "https://")):
        parsed = _parse_http_url(s, allowed_schemes=("http", "https"), allow_ip=True, allow_single_label=True)
        if parsed is None:
            return True
        _scheme, host, _port, u = parsed
        if _is_code_sensitive_host(host):
            return True
        if (u.path or "").lower().startswith("/adfs/"):
            return True
        if _has_sensitive_redirect_target(u, _depth=1):
            return True
        return False
    return fail_closed_on_non_web


def _parse_and_validate_code_origin(url, site):
    """Validate an active page URL for fill-code; return (origin, host, norm_port). Never mentions the code."""
    if not url or not isinstance(url, str) or not url.strip():
        sys.exit("Refusing fill-code: URL is missing.")
    s = url.strip()
    if _ASCII_CONTROL_RE.search(s):
        sys.exit("Refusing fill-code: invalid URL.")
    try:
        u_raw = urllib.parse.urlsplit(s)
    except ValueError:
        sys.exit("Refusing fill-code: invalid URL.")
    if (u_raw.scheme or "").lower() != "https":
        sys.exit("Refusing fill-code: https pages only.")
    parsed = _parse_http_url(s, allowed_schemes=("https",), allow_ip=False, allow_single_label=False)
    if parsed is None:
        sys.exit("Refusing fill-code: invalid or unsupported URL host.")
    _scheme, host, port, u = parsed
    if _is_code_sensitive_host(host):
        sys.exit(f"Refusing fill-code: sensitive origin ({host}).")
    if (u.path or "").lower().startswith("/adfs/"):
        sys.exit(f"Refusing fill-code: federated sign-in path on ({host}).")
    if _has_sensitive_redirect_target(u):
        sys.exit(f"Refusing fill-code: page redirects to or federates with a sensitive origin ({host}).")
    if not _host_in_site(host, site):
        sys.exit(f"Refusing fill-code: page host ({host}) does not match BU_FILL_CODE_SITE.")
    origin = f"https://{host}" + (f":{port}" if port else "")
    norm_port = "" if port in (None, 443) else str(port)
    return origin, host, norm_port


def _validate_code_origin(url, site):
    """Validate the active page for fill-code; return origin. Never mentions the code."""
    origin, _host, _port = _parse_and_validate_code_origin(url, site)
    return origin


def _validate_code_page_context(page_ctx, site, *, target=None, targets=()):
    """Validate top-level page, iframe state, CDP targets, referrer, embedded iframes, and form actions."""
    target_id = target.get("id") if isinstance(target, dict) else None
    target_url = target.get("url") if isinstance(target, dict) else None
    if isinstance(target_url, str) and target_url.strip():
        if _url_references_code_sensitive_host(target_url, fail_closed_on_non_web=False):
            sys.exit("Refusing fill-code: CDP page target is a sensitive origin.")
    if isinstance(targets, list):
        for t in targets:
            if not isinstance(t, dict) or t.get("type") != "iframe":
                continue
            parent_id = t.get("parentId")
            if target_id and parent_id and parent_id != target_id:
                continue
            t_url = t.get("url")
            if isinstance(t_url, str) and t_url.strip():
                if _url_references_code_sensitive_host(t_url, fail_closed_on_non_web=False):
                    sys.exit("Refusing fill-code: page contains a sensitive iframe target.")

    if isinstance(page_ctx, str):
        origin, page_host, norm_port = _parse_and_validate_code_origin(page_ctx, site)
    elif isinstance(page_ctx, dict):
        if page_ctx.get("isTop") is not True:
            sys.exit("Refusing fill-code: active context is not a top-level window.")
        ancestors = page_ctx.get("ancestorOrigins")
        if ancestors is not None and (not isinstance(ancestors, list) or len(ancestors) > 0):
            sys.exit("Refusing fill-code: embedded iframe context is not allowed.")
        origin, page_host, norm_port = _parse_and_validate_code_origin(page_ctx.get("href"), site)
        for label, extra_url in (
            ("top-level", page_ctx.get("topHref")),
            ("document", page_ctx.get("documentUrl")),
            ("base", page_ctx.get("baseUri")),
        ):
            if extra_url is not None and str(extra_url).strip():
                _eo, extra_host, extra_port = _parse_and_validate_code_origin(extra_url, site)
                if extra_host != page_host or extra_port != norm_port:
                    sys.exit(f"Refusing fill-code: {label} URL does not match active origin.")
        referrer = page_ctx.get("referrer")
        if isinstance(referrer, str) and referrer.strip():
            if _url_references_code_sensitive_host(referrer, fail_closed_on_non_web=False):
                sys.exit("Refusing fill-code: page referrer is a sensitive origin.")
        iframe_urls = page_ctx.get("iframeUrls")
        if iframe_urls is not None:
            if not isinstance(iframe_urls, list):
                sys.exit("Refusing fill-code: invalid iframe metadata.")
            for f_url in iframe_urls:
                if isinstance(f_url, str) and f_url.strip():
                    if _url_references_code_sensitive_host(f_url, fail_closed_on_non_web=False):
                        sys.exit("Refusing fill-code: page embeds a sensitive iframe.")
        form_actions = page_ctx.get("formActions")
        if form_actions is not None:
            if not isinstance(form_actions, list):
                sys.exit("Refusing fill-code: invalid form metadata.")
            for act_url in form_actions:
                if isinstance(act_url, str) and act_url.strip():
                    if _url_references_code_sensitive_host(act_url, fail_closed_on_non_web=False):
                        sys.exit("Refusing fill-code: page form targets a sensitive origin.")
    else:
        sys.exit("Refusing fill-code: invalid page context.")

    if isinstance(target_url, str) and target_url.strip().lower().startswith(("http://", "https://")):
        _to, t_host, t_port = _parse_and_validate_code_origin(target_url, site)
        if t_host != page_host or t_port != norm_port:
            sys.exit("Refusing fill-code: CDP target URL does not match active page origin.")

    return origin, page_host, norm_port


def fill_code(i, submit=False):
    if not _code_fill_enabled():
        sys.exit("Refusing fill-code: disabled by BU_CODE_FILL=off. Use `handover`.")
    code = os.environ.get("BU_FILL_CODE") or ""
    if not _CODE_RE.fullmatch(code):
        sys.exit("Refusing fill-code: BU_FILL_CODE must be set to a numeric authenticator code.")
    site = _norm_host(os.environ.get("BU_FILL_CODE_SITE"))
    if not site or not _DOMAIN_LABEL_RE.fullmatch(site):
        sys.exit("Refusing fill-code: BU_FILL_CODE_SITE must be a bare hostname such as example.com.")
    if not _is_registrable_host(site):
        sys.exit("Refusing fill-code: BU_FILL_CODE_SITE must be a registrable domain, not a public suffix or IP.")
    if _is_code_sensitive_host(site):
        sys.exit(f"Refusing fill-code: BU_FILL_CODE_SITE is a sensitive site ({site}).")
    browser_id, s, target, targets = _open_active_page_ws(i, page_only=True, return_meta=True)
    try:
        page_ctx = _eval_ws(s, 1, i, _FILL_CODE_CONTEXT_JS)
        origin, page_host, norm_port = _validate_code_page_context(page_ctx, site, target=target, targets=targets)
        args_json = json.dumps({"c": code, "submit": bool(submit), "re": _FILL_CODE_OTP_REGEX, "host": page_host})
        guard_json = json.dumps({"port": norm_port, "site": site})
        val = _eval_ws(s, 2, i, f"{_FILL_CODE_JS}({args_json}, {guard_json})", redact=(code,))
    finally:
        s.close()
    if not isinstance(val, dict):
        sys.exit(f"Unexpected CDP response for browser {i}.")
    if not val.get("code_filled"):
        err = val.get("error") if isinstance(val.get("error"), str) else ""
        reason = err if err in _FILL_CODE_SAFE_ERRORS else "no single one-time-code field found"
        sys.exit(f"Refusing fill-code: {reason}.")
    out = {
        "browser_id": browser_id,
        "origin": origin,
        "code_filled": True,
        "boxes": int(val.get("boxes") or 0),
        "submitted": bool(val.get("submitted")),
    }
    print(json.dumps(out, indent=2))
    return out


def integrations():
    r = call("GET", "/api/v4/integrations")
    if isinstance(r, list):
        items = r
    elif isinstance(r, dict):
        items = r.get("items") or r.get("integrations") or []
    else:
        items = []
    connected = []
    onepassword_connected = False
    for item in items:
        if not isinstance(item, dict):
            continue
        is_conn = item.get("is_connected") is True or (
            "is_connected" not in item and item.get("isConnected") is True
        )
        if not is_conn:
            continue
        provider = item.get("provider")
        if provider == "_1password":
            onepassword_connected = True
        connected.append({
            "provider": provider,
            "display_name": item.get("display_name") if "display_name" in item else item.get("displayName"),
            "category": item.get("category"),
            "auth_type": item.get("auth_type") if "auth_type" in item else item.get("authType"),
        })
    out = {
        "onepassword_connected": onepassword_connected,
        "integrations": connected,
    }
    print(json.dumps(out, indent=2))
    return out


def _parse_allowed_domains(raw, action):
    """Parse comma-separated bare hostnames (1..20) and reject sensitive origins."""
    if not raw or not isinstance(raw, str) or not raw.strip():
        sys.exit(f"Refusing {action}: at least one allowed domain is required.")
    domains = []
    seen = set()
    for part in raw.split(","):
        raw_part = part.strip()
        if not raw_part:
            sys.exit(f"Refusing {action}: empty domain entry.")
        host = _normalize_hostname(raw_part, allow_ip=False, allow_single_label=False)
        if not host or not _DOMAIN_LABEL_RE.fullmatch(host):
            sys.exit(f"Refusing {action}: invalid bare hostname {raw_part!r} (no scheme, port, wildcard, or path).")
        if _is_sensitive_origin(f"https://{host}/"):
            sys.exit(f"Refusing {action}: sensitive origin ({host}).")
        if host not in seen:
            seen.add(host)
            domains.append(host)
    if len(domains) > 20:
        sys.exit(f"Refusing {action}: at most 20 domains allowed per run/binding.")
    return domains


def _parse_v4_fields(raw):
    """Parse comma-separated 1Password field IDs (1..20, deduped preserving order)."""
    if not raw or not isinstance(raw, str) or not raw.strip():
        sys.exit("Refusing v4-run --fields: at least one field ID is required.")
    fields = []
    seen = set()
    for part in raw.split(","):
        fid = part.strip()
        if not fid or not _FIELD_ID_RE.fullmatch(fid):
            sys.exit(f"Refusing v4-run --fields: invalid field ID {fid!r}.")
        if fid not in seen:
            seen.add(fid)
            fields.append(fid)
    if len(fields) > 20:
        sys.exit("Refusing v4-run --fields: at most 20 secret bindings allowed per run.")
    return fields


def _load_v4_extras():
    try:
        import bu_v4_extras
        return bu_v4_extras
    except ImportError:
        here = os.path.dirname(os.path.abspath(__file__))
        if here not in sys.path:
            sys.path.insert(0, here)
        try:
            import bu_v4_extras
            return bu_v4_extras
        except ImportError:
            return None


def _resolve_network_policy_id(explicit=None, disabled=False):
    if disabled:
        raise SystemExit("Browser starts require sensitive-site-block; --no-network-policy is not supported.")
    if explicit is not None and explicit != DEFAULT_NETWORK_POLICY_ID:
        raise SystemExit("Browser starts require the sensitive-site-block policy.")
    return DEFAULT_NETWORK_POLICY_ID


def _validate_v4_uuid(val, label):
    extras = _load_v4_extras()
    if extras is not None:
        return extras._validate_uuid(val, label)
    s = (val or "").strip() if isinstance(val, str) else ""
    if not re.fullmatch(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", s, re.IGNORECASE):
        sys.exit(f"Refusing {label}: invalid UUID {val!r}.")
    return s.lower()


def _parse_output_schema(raw):
    if not raw or not isinstance(raw, str) or not raw.strip():
        sys.exit("Refusing v4-run --output-schema: schema must not be empty.")
    text = raw.strip()
    if text.startswith("@"):
        path_str = text[1:].strip()
        if not path_str:
            sys.exit("Refusing v4-run --output-schema: missing file path after @.")
        try:
            text = pathlib.Path(path_str).read_text(encoding="utf-8")
        except Exception as exc:
            sys.exit(f"Refusing v4-run --output-schema: could not read schema file ({exc}).")
    try:
        schema = json.loads(text)
    except Exception as exc:
        sys.exit(f"Refusing v4-run --output-schema: invalid JSON ({exc}).")
    if not isinstance(schema, dict):
        sys.exit("Refusing v4-run --output-schema: JSON schema root must be an object.")
    return schema



def _active_browser_ids():
    try:
        return {b.get("id") for b in _browsers(True) if b.get("id")}
    except BaseException:
        return None


def _stop_new_v4_browsers(before_ids, profile_id, run=None):
    """Stop only browsers owned by the completed run.

    Appearing after the run started is not ownership: a sibling agent may start a browser on the same
    shared profile meanwhile. A browser is stopped only when the Browser Use API ties it to this run
    (its sessionId/runId equals the run's sessionId/id, or it is the browser id the run reports).
    Browsers that merely appeared are left running (they time out on their own)."""
    stopped = []
    if before_ids is None or not isinstance(run, dict):
        return stopped
    owner_keys = {v for v in (run.get("sessionId"), run.get("id")) if v}
    owned_ids = {v for v in (run.get("browserId"), (run.get("browser") or {}).get("id") if isinstance(run.get("browser"), dict) else None) if v}
    if not owner_keys and not owned_ids:
        return stopped
    try:
        for br in _browsers(True):
            bid = br.get("id")
            if not bid or bid in before_ids:
                continue
            if profile_id and br.get("profileId") and br.get("profileId") != profile_id:
                continue
            linked = {br.get("sessionId"), br.get("runId"), br.get("session_id")} & owner_keys
            if not linked and bid not in owned_ids:
                continue
            r = call("PATCH", f"/api/v4/browsers/{bid}", {"action": "stop"})
            stopped.append({"id": bid, "status": (r or {}).get("status") if isinstance(r, dict) else None})
    except BaseException:
        pass
    return stopped


def v4_run(a):
    if not a.task or not a.task.strip():
        sys.exit("Refusing v4-run: --task must not be empty.")
    if a.max_wait < 0:
        sys.exit("Refusing v4-run: --max-wait must be >= 0.")
    vault_id = None if a.no_vault else a.vault
    if vault_id is not None:
        if _FORBIDDEN_VAULT_RE.search(vault_id):
            sys.exit("Refusing v4-run: forbidden vault identifier (personal/private/employee/primary).")
        if not _VAULT_ID_RE.fullmatch(vault_id):
            sys.exit("Refusing v4-run: --vault must be a 26-char lowercase alphanumeric ID.")
    raw_sid = getattr(a, "session_id", None)
    session_id = _validate_v4_uuid(raw_sid, "v4-run --session-id") if raw_sid is not None else None
    pid = _profile_id_for(a)
    browser_settings = {"profileId": pid}
    if a.proxy and a.proxy != "none":
        browser_settings["proxyCountryCode"] = a.proxy
    explicit_np = getattr(a, "network_policy", None)
    net_policy = _resolve_network_policy_id(explicit_np, bool(getattr(a, "no_network_policy", False)))
    if net_policy and (not session_id or explicit_np is not None):
        browser_settings["networkPolicyId"] = net_policy
    if getattr(a, "record", False):
        browser_settings["record"] = True
    payload = {
        "task": a.task,
        "model": a.model or "gpt-6-luna",
        "browserSettings": browser_settings,
    }
    if session_id is not None:
        payload["sessionId"] = session_id
    if getattr(a, "agentmail", False):
        payload["agentmail"] = True
    raw_schema = getattr(a, "output_schema", None)
    if raw_schema is not None:
        payload["outputSchema"] = _parse_output_schema(raw_schema)
    max_cost = getattr(a, "max_cost", None)
    if max_cost is not None:
        if max_cost <= 0:
            sys.exit("Refusing v4-run --max-cost: must be > 0.")
        payload["maxCostUsd"] = max_cost
    keep_alive = getattr(a, "keep_alive", None)
    if keep_alive is not None:
        if keep_alive < 120 or keep_alive > 14400:
            sys.exit("Refusing v4-run --keep-alive: must be between 120 and 14400 seconds.")
        payload["keepAlive"] = keep_alive
    raw_wid = getattr(a, "workspace_id", None)
    if raw_wid is not None:
        payload["workspaceId"] = _validate_v4_uuid(raw_wid, "v4-run --workspace-id")
    raw_attach = getattr(a, "attach_file", None)
    if raw_attach:
        extras = _load_v4_extras()
        if extras is None:
            sys.exit("Refusing v4-run --attach-file: bu_v4_extras module unavailable.")
        payload["attachedFileIds"] = extras.parse_uuid_list(raw_attach, "v4-run --attach-file")
    if getattr(a, "judge", False):
        payload["judge"] = {}
    if getattr(a, "item", None) is not None:
        if a.no_vault:
            sys.exit("Refusing v4-run: --item cannot be combined with --no-vault.")
        if getattr(a, "allowed_domains", None) is not None:
            sys.exit("Refusing v4-run: use --domains with --item (not --allowed-domains).")
        item_id = a.item.strip()
        if not _VAULT_ID_RE.fullmatch(item_id):
            sys.exit("Refusing v4-run: --item must be a 26-char lowercase alphanumeric ID.")
        domains = _parse_allowed_domains(getattr(a, "domains", None), "v4-run --domains")
        fields = _parse_v4_fields(getattr(a, "fields", "username,password"))
        alias_prefix = (getattr(a, "alias_prefix", "login") or "").strip()
        if not _ALIAS_PREFIX_RE.fullmatch(alias_prefix):
            sys.exit(f"Refusing v4-run --alias-prefix: invalid prefix {alias_prefix!r}.")
        raw_integration = getattr(a, "integration_id", None)
        integration_id = None
        if raw_integration is not None:
            integration_id = raw_integration.strip()
            if not integration_id or any(ch.isspace() for ch in integration_id):
                sys.exit("Refusing v4-run --integration-id: must be a non-empty identifier without spaces.")
        bindings = []
        seen_aliases = set()
        for fid in fields:
            norm_fid = re.sub(r"[^A-Za-z0-9]+", "_", fid).strip("_")
            alias = f"{alias_prefix}_{norm_fid}"
            if alias in seen_aliases:
                sys.exit(f"Refusing v4-run: duplicate secret binding alias {alias!r}.")
            seen_aliases.add(alias)
            src = {
                "type": "onepassword",
                "vaultId": vault_id,
                "itemId": item_id,
                "fieldId": fid,
            }
            if integration_id:
                src["integrationId"] = integration_id
            bindings.append({
                "alias": alias,
                "source": src,
                "allowedDomains": domains,
            })
        payload["secretBindings"] = bindings
    else:
        if getattr(a, "domains", None) is not None:
            sys.exit("Refusing v4-run: --domains requires --item.")
        if getattr(a, "integration_id", None) is not None:
            sys.exit("Refusing v4-run: --integration-id requires --item.")
        if getattr(a, "allowed_domains", None) is not None:
            if vault_id is None:
                sys.exit("Refusing v4-run: --allowed-domains cannot be combined with --no-vault.")
            payload["opVaultAllowedDomains"] = _parse_allowed_domains(a.allowed_domains, "v4-run --allowed-domains")
        if vault_id is not None:
            payload["opVaultId"] = vault_id
    auto_stop = bool(a.wait) and getattr(a, "keep_alive", None) is None and session_id is None
    before_ids = _active_browser_ids() if auto_stop else None
    run = call("POST", "/api/v4/runs", payload)
    if not isinstance(run, dict):
        sys.exit("Invalid v4-run response.")
    run_id = run.get("id")
    if a.wait and run_id and run.get("status") not in _TERMINAL_RUN_STATUSES:
        deadline = time.monotonic() + a.max_wait
        while run.get("status") not in _TERMINAL_RUN_STATUSES:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                break
            time.sleep(min(3, remaining))
            run = call("GET", f"/api/v4/runs/{run_id}")
            if not isinstance(run, dict):
                sys.exit(f"Invalid v4-run status response for {run_id}.")
    out = {k: run.get(k) for k in _V4_RUN_KEYS}
    if auto_stop and isinstance(run, dict) and run.get("status") in _TERMINAL_RUN_STATUSES:
        stopped = _stop_new_v4_browsers(before_ids, pid, run)
        if stopped:
            out["stoppedBrowsers"] = stopped
    print(json.dumps(out, indent=2))
    return out


def v4_status(run_id):
    if not run_id or not run_id.strip() or "/" in run_id:
        sys.exit("Invalid run_id.")
    r = call("GET", f"/api/v4/runs/{run_id}")
    if not isinstance(r, dict):
        sys.exit(f"Invalid v4-status response for {run_id}.")
    out = {k: r.get(k) for k in _V4_STATUS_KEYS}
    print(json.dumps(out, indent=2))
    return out


def v4_stop(run_id):
    if not run_id or not run_id.strip() or "/" in run_id:
        sys.exit("Invalid run_id.")
    attempts = [
        ("PATCH", f"/api/v4/runs/{run_id}", {"action": "stop"}),
        ("POST", f"/api/v4/runs/{run_id}/cancel", None),
        ("DELETE", f"/api/v4/runs/{run_id}", None),
    ]
    r = None
    last_err = None
    with _allow_http_error():
        for idx, (method, path, body) in enumerate(attempts):
            try:
                r = call(method, path, body)
                break
            except urllib.error.HTTPError as e:
                msg = _http_error_msg(e, method, path)
                if e.code in (404, 405, 422) and idx < len(attempts) - 1:
                    last_err = msg
                    continue
                sys.exit(msg)
            except SystemExit as e:
                code_str = str(e.code)
                m = re.match(r"^HTTP (\d{3})\b", code_str)
                if m and int(m.group(1)) in (404, 405, 422) and idx < len(attempts) - 1:
                    last_err = code_str
                    continue
                raise
    if r is None:
        sys.exit(last_err or f"Failed to stop run {run_id}.")
    if not isinstance(r, dict):
        sys.exit(f"Invalid v4-stop response for {run_id}.")
    out = {k: r.get(k) for k in ("id", "status", "totalCostUsd")}
    if out["id"] is None:
        out["id"] = run_id
    print(json.dumps(out, indent=2))
    return out


def _validate_fill_origin(url):
    """Validate active page origin before filling login credentials."""
    return _validate_url_origin(url, "fill-login")


def fill_login(i, submit=False):
    username = os.environ.get("BU_FILL_USERNAME") or ""
    password = os.environ.get("BU_FILL_PASSWORD") or ""
    if not username and not password:
        sys.exit("BU_FILL_USERNAME and BU_FILL_PASSWORD are both empty; refusing fill-login.")
    browser_id, s = _open_active_page_ws(i, page_only=True)
    try:
        current_url = _eval_ws(s, 1, i, "location.href")
        origin = _validate_fill_origin(current_url)
        args_json = json.dumps({"u": username, "p": password, "submit": bool(submit)})
        val = _eval_ws(s, 2, i, f"{_FILL_LOGIN_JS}({args_json})", redact=(username, password))
    finally:
        s.close()
    if not isinstance(val, dict):
        sys.exit(f"Unexpected CDP response for browser {i}.")
    out = {
        "browser_id": browser_id,
        "origin": origin,
        "username_filled": bool(val.get("username_filled")),
        "password_filled": bool(val.get("password_filled")),
        "submitted": bool(val.get("submitted")),
    }
    print(json.dumps(out, indent=2))
    return out


def title(i, url="https://example.com"):
    _validate_url_origin(url, "title")
    nav_url = url.strip()
    b = call("GET", f"/api/v4/browsers/{i}")
    cdp = b["cdpUrl"].rstrip("/")
    cf_auth = _load_cf_access_auth()
    use_cf = (
        isinstance(b, dict)
        and b.get("profileId") == PROFILE_ID
        and cf_auth is not None
        and cf_auth.is_allowed_cf_host(nav_url)
        and os.environ.get("BU_DISABLE_CF_AUTH") != "1"
    )
    if use_cf:
        _navigate_active_page(b, nav_url)
        _, page_title = _active_page_eval(i, "document.title")
        return page_title
    ws = json.load(urllib.request.urlopen(cdp + "/json/version", timeout=15))["webSocketDebuggerUrl"]
    s = ws_connect(ws)
    t = cmd(s, 1, "Target.createTarget", {"url": nav_url})["result"]["targetId"]
    a = cmd(s, 2, "Target.attachToTarget", {"targetId": t, "flatten": True})["result"]["sessionId"]
    v = None
    for n in range(10):
        time.sleep(1.5)
        v = cmd(s, 10 + n, "Runtime.evaluate", {"expression": "document.readyState==='complete' && document.title"}, a)["result"]["result"].get("value")
        if v: break
    s.close()
    return v

def test():
    pid = os.environ.get("BU_PROFILE_ID") or PROFILE_ID
    body = {
        "profileId": pid, "timeout": 3, "allowResizing": True, "enableRecording": False,
        "metadata": {"startedBy": _owner()[:60], "task": "test", "via": "bu-session"},
        "networkPolicyId": _resolve_network_policy_id(),
    }
    acct = call("GET", "/api/v2/billing/account")
    b = call("POST", "/api/v4/browsers", body)
    _ledger_add(b["id"], via="bu-session-test")
    out = {"projectId": acct.get("projectId"), "profile_id": pid, "browser_id": b["id"]}
    try:
        out["title"] = title(b["id"])
    except Exception as e:
        out["error"] = str(e)[:200]
    finally:
        out["stop_status"] = call("PATCH", f"/api/v4/browsers/{b['id']}", {"action": "stop"}).get("status")
    print(json.dumps(out, indent=2))

def build_parser():
    """Build the CLI parser and subcommand handler map, optionally loading extensions."""
    ap = argparse.ArgumentParser()
    sp = ap.add_subparsers(dest="c", required=True)
    sp.add_parser("whoami")
    sp.add_parser("profile-ensure")
    s = sp.add_parser("start")
    s.add_argument("--timeout", "--minutes", dest="minutes", type=int, default=15, help="browser timeout in minutes")
    s.add_argument("--agent", help="non-sensitive agent label (defaults to BU_OWNER)")
    s.add_argument("--agent-id", dest="agent_id", default=None,
                   help="F168: agent id; uses this agent's own profile josh-agent-<id> (defaults to BU_AGENT_ID)")
    s.add_argument("--task-label", "--task", dest="task_label",
                   help="non-sensitive task label (defaults to BU_TASK_LABEL or unspecified)")
    s.add_argument("--dry-run", action="store_true", help="show launch settings without contacting Browser Use")
    s.add_argument("--profile", choices=sorted(PROFILE_CHOICES), default=None,
                   help="josh-shared (default; signed-in work) or ephemeral-clean (untrusted public pages, no sign-ins)")
    s.add_argument("--url")
    s.add_argument("--proxy", default="none")
    s.add_argument("--phone", action="store_true")
    s.add_argument("--width", type=int)
    s.add_argument("--height", type=int)
    s.add_argument("--record", action="store_true")
    s.add_argument("--network-policy", default=None)
    s.add_argument("--no-network-policy", action="store_true")
    s.add_argument("--show-live", action="store_true", help="also print live URLs (normally only handover/--phone do)")
    for n in ("status", "stop", "page", "needs-login"):
        sp.add_parser(n).add_argument("id")
    ho = sp.add_parser("handover")
    ho.add_argument("id")
    ho.add_argument("--site")
    ho.add_argument("--action")
    ho.add_argument("--mode", choices=("phone", "desktop"), default="phone")
    ho.add_argument("--no-prep", action="store_true")
    ho.add_argument("--extend-to", type=int, help="ensure at least N minutes remain (reopens the page in a fresh josh-shared browser if needed)")
    rs = sp.add_parser("resize")
    rs.add_argument("id")
    rs.add_argument("--mode", choices=("phone", "desktop"), required=True)
    rs.add_argument("--width", type=int)
    rs.add_argument("--height", type=int)
    sp.add_parser("list").add_argument("--all", action="store_true")
    sp.add_parser("stop-all")
    sm = sp.add_parser("stop-mine")
    sm.add_argument("--owner")
    sm.add_argument("--include-handover", action="store_true")
    si = sp.add_parser("stop-idle")
    si.add_argument("--idle-minutes", type=int, default=45)
    si.add_argument("--owner")
    si.add_argument("--dry-run", action="store_true")
    wt = sp.add_parser("watch")
    wt.add_argument("id")
    wt.add_argument("--grace", type=int, default=75)
    sp.add_parser("test")
    t = sp.add_parser("title")
    t.add_argument("id")
    t.add_argument("--url", default="https://example.com")
    sp.add_parser("integrations")
    vr = sp.add_parser("v4-run")
    vr.add_argument("--task", required=True, nargs="+", action=_JoinTask)  # tolerate a caller (.cmd/shell) that splits the quoted task on spaces
    vr.add_argument("--vault", default=DEFAULT_OP_VAULT_ID)
    vr.add_argument("--no-vault", action="store_true")
    vr.add_argument("--item", default=None)
    vr.add_argument("--domains", default=None)
    vr.add_argument("--fields", default="username,password")
    vr.add_argument("--alias-prefix", default="login")
    vr.add_argument("--integration-id", default=None)
    vr.add_argument("--allowed-domains", default=None)
    vr.add_argument("--model", default=None)
    vr.add_argument("--proxy", default="none")
    vr.add_argument("--profile", choices=sorted(PROFILE_CHOICES), default=None, help="josh-shared (default) or ephemeral-clean")
    vr.add_argument("--agent-id", dest="agent_id", default=None, help="F168: agent id; uses profile josh-agent-<id> (defaults to BU_AGENT_ID)")
    vr.add_argument("--agentmail", action="store_true")
    vr.add_argument("--output-schema", default=None)
    vr.add_argument("--max-cost", type=float, default=None)
    vr.add_argument("--keep-alive", type=int, default=None)
    vr.add_argument("--session-id", default=None)
    vr.add_argument("--workspace-id", default=None)
    vr.add_argument("--attach-file", action="append", default=None)
    vr.add_argument("--judge", action="store_true")
    vr.add_argument("--record", action="store_true")
    vr.add_argument("--network-policy", default=None)
    vr.add_argument("--no-network-policy", action="store_true")
    vr.add_argument("--wait", action="store_true")
    vr.add_argument("--max-wait", type=int, default=120)
    sp.add_parser("v4-status").add_argument("id")
    sp.add_parser("v4-stop").add_argument("id")
    fl = sp.add_parser("fill-login")
    fl.add_argument("id")
    fl.add_argument("--submit", action="store_true")
    fc = sp.add_parser("fill-code")
    fc.add_argument("id")
    fc.add_argument("--submit", action="store_true")

    handlers = {
        "whoami": lambda a: whoami(),
        "profile-ensure": lambda a: profile_ensure(),
        "start": start,
        "status": lambda a: status(a.id),
        "stop": lambda a: stop(a.id),
        "page": lambda a: page(a.id),
        "needs-login": lambda a: needs_login(a.id),
        "handover": lambda a: handover(a.id, site=a.site, action=a.action, no_prep=a.no_prep, extend_to=getattr(a, "extend_to", None), mode=getattr(a, "mode", "phone")),
        "resize": lambda a: resize(a.id, mode=a.mode, width=a.width, height=a.height),
        "list": lambda a: list_(a.all),
        "stop-all": lambda a: stop_all(),
        "stop-mine": lambda a: stop_mine(a.owner, a.include_handover),
        "stop-idle": lambda a: stop_idle(a.idle_minutes, a.owner, a.dry_run),
        "watch": lambda a: watch(a.id, a.grace),
        "test": lambda a: test(),
        "title": lambda a: print(json.dumps({"title": title(a.id, a.url)})),
        "integrations": lambda a: integrations(),
        "v4-run": v4_run,
        "v4-status": lambda a: v4_status(a.id),
        "v4-stop": lambda a: v4_stop(a.id),
        "fill-login": lambda a: fill_login(a.id, a.submit),
        "fill-code": lambda a: fill_code(a.id, a.submit),
    }

    here = os.path.dirname(os.path.abspath(__file__))
    if here not in sys.path:
        sys.path.insert(0, here)
    try:
        import bu_autonomy
        bu_autonomy.register_autonomy_commands(sp, handlers)
    except ImportError:
        pass
    try:
        import bu_doctor
        bu_doctor.register_doctor_command(sp, handlers)
    except ImportError:
        pass
    try:
        import bu_v4_extras
        bu_v4_extras.register_v4_extras_commands(sp, handlers)
    except ImportError:
        pass

    return ap, sp, handlers


class _JoinTask(argparse.Action):
    """Join --task tokens back into one string (a quoted task survives .cmd wrappers that split it)."""
    def __call__(self, parser, namespace, values, option_string=None):
        setattr(namespace, self.dest, " ".join(values) if isinstance(values, list) else values)

def main(argv=None):
    ap, _sp, handlers = build_parser()
    a = ap.parse_args(argv)
    return handlers[a.c](a)


if __name__ == "__main__":
    main()
