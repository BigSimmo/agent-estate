#!/usr/bin/env python3
"""Zero-leakage Cloudflare Access service-token CDP auth for josh-shared agent browsers.

Decrypts the CurrentUser DPAPI bundle (`.cf-access-browser.dpapi`) in memory and
attaches a browser-level CDP `Fetch.enable` listener (`https://*.joshsimpson.me/*`,
`requestStage: "Request"`, `Target.setAutoAttach`) that injects `CF-Access-Client-Id`
and `CF-Access-Client-Secret` ONLY when `urlparse(url).hostname` is in `ALLOWED_CF_HOSTS`.
All other hosts (including owner-only `*.joshsimpson.me` hosts and third-party sites)
pass completely untouched. Stdlib only; never logs or prints secrets or CDP URLs.
"""
from __future__ import annotations

import argparse
import base64
import contextlib
import ctypes
from ctypes import wintypes
import itertools
import json
import os
import pathlib
import socket
import ssl
import struct
import sys
import threading
import time
import urllib.parse
import urllib.request

ALLOWED_CF_HOSTS = frozenset({
    "paperclip.joshsimpson.me",
    "edge.joshsimpson.me",
    "ward-flow-review.joshsimpson.me",
})

JOSH_SHARED_PROFILE_ID = "38acbc2e-fe4e-4e8a-8208-14789d43a39a"
FETCH_URL_PATTERN = "https://*.joshsimpson.me/*"
DEFAULT_DPAPI_PATH = pathlib.Path(__file__).resolve().with_name(".cf-access-browser.dpapi")

_CRYPTPROTECT_UI_FORBIDDEN = 0x01
_CRED_CACHE_LOCK = threading.Lock()
_CRED_CACHE: dict[tuple[str, int, int], tuple[str, str]] = {}

if os.name == "nt":
    class _DATA_BLOB(ctypes.Structure):
        _fields_ = [
            ("cbData", wintypes.DWORD),
            ("pbData", ctypes.POINTER(ctypes.c_ubyte)),
        ]

    _crypt32 = ctypes.WinDLL("Crypt32.dll", use_last_error=True)
    _kernel32 = ctypes.WinDLL("Kernel32.dll", use_last_error=True)
    _crypt32.CryptUnprotectData.argtypes = [
        ctypes.POINTER(_DATA_BLOB),
        ctypes.POINTER(wintypes.LPWSTR),
        ctypes.POINTER(_DATA_BLOB),
        ctypes.c_void_p,
        ctypes.c_void_p,
        wintypes.DWORD,
        ctypes.POINTER(_DATA_BLOB),
    ]
    _crypt32.CryptUnprotectData.restype = wintypes.BOOL
    _kernel32.LocalFree.argtypes = [wintypes.HLOCAL]
    _kernel32.LocalFree.restype = wintypes.HLOCAL
else:
    _DATA_BLOB = None
    _crypt32 = None
    _kernel32 = None


class _WSIdleTimeout(TimeoutError):
    """Raised when waiting for the start of the next WebSocket frame times out."""


def _dpapi_path(dpapi_path: str | os.PathLike[str] | None = None) -> pathlib.Path:
    if dpapi_path is not None:
        return pathlib.Path(dpapi_path)
    env_p = (os.environ.get("CF_ACCESS_BROWSER_DPAPI_PATH") or "").strip()
    if env_p:
        return pathlib.Path(env_p)
    return DEFAULT_DPAPI_PATH


def dpapi_unprotect(cipher_bytes: bytes) -> bytes:
    """Decrypt CurrentUser Windows DPAPI bytes without UI prompts."""
    if os.name != "nt" or _crypt32 is None or _kernel32 is None or _DATA_BLOB is None:
        raise RuntimeError("Windows DPAPI CryptUnprotectData is only available on Windows.")
    if not cipher_bytes:
        raise ValueError("DPAPI payload is empty.")
    buf = (ctypes.c_ubyte * len(cipher_bytes)).from_buffer_copy(cipher_bytes)
    in_blob = _DATA_BLOB(len(cipher_bytes), buf)
    out_blob = _DATA_BLOB()
    ok = _crypt32.CryptUnprotectData(
        ctypes.byref(in_blob),
        None,
        None,
        None,
        None,
        _CRYPTPROTECT_UI_FORBIDDEN,
        ctypes.byref(out_blob),
    )
    if not ok:
        err = ctypes.get_last_error()
        raise RuntimeError(f"CryptUnprotectData failed (win32 error {err}).")
    try:
        return ctypes.string_at(out_blob.pbData, out_blob.cbData)
    finally:
        if out_blob.pbData:
            _kernel32.LocalFree(out_blob.pbData)


def clear_credential_cache() -> None:
    """Clear the in-memory credential cache (primarily for tests)."""
    with _CRED_CACHE_LOCK:
        _CRED_CACHE.clear()


def load_cf_access_credentials(
    dpapi_path: str | os.PathLike[str] | None = None,
) -> tuple[str, str]:
    """Load (client_id, client_secret) from the CurrentUser DPAPI JSON file."""
    path = _dpapi_path(dpapi_path)
    if not path.is_file():
        raise FileNotFoundError(f"Cloudflare Access DPAPI file not found: {path.name}")
    st = path.stat()
    cache_key = (str(path.resolve()), int(getattr(st, "st_mtime_ns", int(st.st_mtime * 1e9))), int(st.st_size))
    with _CRED_CACHE_LOCK:
        cached = _CRED_CACHE.get(cache_key)
        if cached is not None:
            return cached

    plain = dpapi_unprotect(path.read_bytes())
    try:
        data = json.loads(plain.decode("utf-8"))
    except Exception as exc:
        raise RuntimeError(f"Invalid DPAPI JSON payload ({type(exc).__name__}).") from None
    if not isinstance(data, dict):
        raise RuntimeError("DPAPI JSON payload must be an object.")
    client_id = str(data.get("client_id") or "").strip()
    client_secret = str(data.get("client_secret") or "").strip()
    if not client_id or not client_secret:
        raise RuntimeError("DPAPI payload missing client_id or client_secret.")

    pair = (client_id, client_secret)
    with _CRED_CACHE_LOCK:
        _CRED_CACHE.clear()
        _CRED_CACHE[cache_key] = pair
    return pair


def is_allowed_cf_host(url: str) -> bool:
    """Return True strictly for https:// URLs whose exact hostname is in ALLOWED_CF_HOSTS."""
    if not url or not isinstance(url, str):
        return False
    parsed = urllib.parse.urlparse(url.strip())
    if (parsed.scheme or "").lower() != "https":
        return False
    host = (parsed.hostname or "").strip().lower().rstrip(".")
    return bool(host and host in ALLOWED_CF_HOSTS)


def get_cf_access_headers(
    url: str,
    *,
    dpapi_path: str | os.PathLike[str] | None = None,
    credentials: tuple[str, str] | None = None,
) -> dict[str, str]:
    """Return Cloudflare Access headers ONLY for allowlisted HTTPS hosts; {} otherwise."""
    if not is_allowed_cf_host(url):
        return {}
    if credentials is not None:
        client_id, client_secret = credentials
    else:
        client_id, client_secret = load_cf_access_credentials(dpapi_path)
    if not client_id or not client_secret:
        return {}
    return {
        "CF-Access-Client-Id": client_id,
        "CF-Access-Client-Secret": client_secret,
    }


def build_fetch_continue_params(
    request_paused_params: dict,
    *,
    dpapi_path: str | os.PathLike[str] | None = None,
    credentials: tuple[str, str] | None = None,
) -> dict:
    """Build CDP Fetch.continueRequest params, preserving headers or passing untouched."""
    request_id = request_paused_params.get("requestId")
    base = {"requestId": request_id}
    if (
        request_paused_params.get("responseStatusCode") is not None
        or request_paused_params.get("responseErrorReason")
    ):
        return base

    req = request_paused_params.get("request")
    req_url = req.get("url") if isinstance(req, dict) else ""
    access_headers = get_cf_access_headers(
        req_url or "",
        dpapi_path=dpapi_path,
        credentials=credentials,
    )
    if not access_headers:
        return base

    orig_headers = req.get("headers") if isinstance(req, dict) else None
    header_entries: list[dict[str, str]] = []
    if isinstance(orig_headers, dict):
        for k, v in orig_headers.items():
            if str(k).lower() in ("cf-access-client-id", "cf-access-client-secret"):
                continue
            header_entries.append({"name": str(k), "value": str(v)})
    elif isinstance(orig_headers, list):
        for item in orig_headers:
            if not isinstance(item, dict):
                continue
            k = str(item.get("name") or "")
            if not k or k.lower() in ("cf-access-client-id", "cf-access-client-secret"):
                continue
            header_entries.append({"name": k, "value": str(item.get("value") or "")})

    for hk, hv in access_headers.items():
        header_entries.append({"name": hk, "value": hv})
    return {"requestId": request_id, "headers": header_entries}


# ---- Minimal stdlib RFC 6455 WebSocket client with idle-timeout support ----

def ws_connect(url: str, *, timeout: float = 20.0):
    u = urllib.parse.urlsplit(url)
    if u.scheme not in ("ws", "wss") or not u.hostname:
        raise ValueError("CDP WebSocket URL must use ws:// or wss:// with a host.")
    port = u.port or (443 if u.scheme == "wss" else 80)
    s = socket.create_connection((u.hostname, port), timeout=timeout)
    if u.scheme == "wss":
        s = ssl.create_default_context().wrap_socket(s, server_hostname=u.hostname)
    key = base64.b64encode(os.urandom(16)).decode("ascii")
    path = (u.path or "/") + ("?" + u.query if u.query else "")
    s.sendall(
        (
            f"GET {path} HTTP/1.1\r\n"
            f"Host: {u.netloc}\r\n"
            f"Upgrade: websocket\r\n"
            f"Connection: Upgrade\r\n"
            f"Sec-WebSocket-Key: {key}\r\n"
            f"Sec-WebSocket-Version: 13\r\n\r\n"
        ).encode("ascii")
    )
    buf = b""
    while not buf.endswith(b"\r\n\r\n"):
        c = s.recv(1)
        if not c:
            s.close()
            raise EOFError("WebSocket handshake EOF")
        buf += c
        if len(buf) > 16384:
            s.close()
            raise ValueError("WebSocket handshake headers too large")
    status_line = buf.split(b"\r\n", 1)[0]
    if b" 101 " not in status_line:
        s.close()
        raise RuntimeError(f"WebSocket upgrade failed ({status_line[:40]!r})")
    return s


def _send_frame(s, opcode: int, payload: bytes) -> None:
    mask = os.urandom(4)
    n = len(payload)
    first = 0x80 | (opcode & 0x0F)
    if n < 126:
        hdr = bytes([first, 0x80 | n])
    elif n < 65536:
        hdr = bytes([first, 0xFE]) + struct.pack(">H", n)
    else:
        hdr = bytes([first, 0xFF]) + struct.pack(">Q", n)
    masked = bytes(b ^ mask[i % 4] for i, b in enumerate(payload))
    s.sendall(hdr + mask + masked)


def ws_send(s, obj: dict) -> None:
    _send_frame(s, 0x1, json.dumps(obj).encode("utf-8"))


def ws_recv(s, *, idle_timeout: float | None = None, frame_timeout: float = 20.0) -> dict:
    """Receive one JSON WebSocket message, raising _WSIdleTimeout only if idle before frame start."""
    def rd(n: int, *, allow_idle: bool = False) -> bytes:
        chunks = []
        got = 0
        while got < n:
            if hasattr(s, "settimeout"):
                s.settimeout(idle_timeout if (allow_idle and got == 0 and idle_timeout is not None) else frame_timeout)
            try:
                c = s.recv(n - got)
            except (TimeoutError, socket.timeout):
                if allow_idle and got == 0:
                    raise _WSIdleTimeout() from None
                raise
            if not c:
                raise EOFError("WebSocket closed")
            chunks.append(c)
            got += len(c)
        return b"".join(chunks)

    msg_chunks = []
    while True:
        h = rd(2, allow_idle=not msg_chunks)
        fin = bool(h[0] & 0x80)
        opcode = h[0] & 0x0F
        masked = bool(h[1] & 0x80)
        n = h[1] & 0x7F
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


def resolve_browser_ws_url(cdp_url: str, *, timeout: float = 15.0) -> str:
    """Resolve an http(s) CDP base URL or direct ws(s) URL to the browser WebSocket URL."""
    raw = (cdp_url or "").strip().rstrip("/")
    if not raw:
        raise ValueError("CDP URL is empty.")
    u = urllib.parse.urlsplit(raw)
    scheme = (u.scheme or "").lower()
    if scheme in ("ws", "wss"):
        return raw
    if scheme not in ("http", "https"):
        raise ValueError(f"Unsupported CDP URL scheme: {scheme!r}")
    with urllib.request.urlopen(raw + "/json/version", timeout=timeout) as resp:
        ver = json.load(resp)
    ws_url = (ver.get("webSocketDebuggerUrl") or "").strip() if isinstance(ver, dict) else ""
    if not ws_url:
        raise RuntimeError("CDP /json/version did not return webSocketDebuggerUrl.")
    return ws_url


def _send_cdp(
    s,
    cmd_ids,
    method: str,
    params: dict | None = None,
    *,
    session_id: str | None = None,
) -> int:
    cid = next(cmd_ids)
    msg: dict = {"id": cid, "method": method, "params": params or {}}
    if session_id:
        msg["sessionId"] = session_id
    ws_send(s, msg)
    return cid


def attach_cdp_auth_listener(
    cdp_url: str,
    *,
    dpapi_path: str | os.PathLike[str] | None = None,
    credentials: tuple[str, str] | None = None,
    stop_event: threading.Event | None = None,
    ready_event: threading.Event | None = None,
    poll_interval: float = 1.0,
    ping_interval: float = 25.0,
) -> dict:
    """Attach browser-level CDP Fetch.enable listener until stop_event or WebSocket EOF."""
    creds = credentials if credentials is not None else load_cf_access_credentials(dpapi_path)
    ws_url = resolve_browser_ws_url(cdp_url)
    s = ws_connect(ws_url)
    cmd_ids = itertools.count(1)
    attached_sessions: set[str] = set()
    attached_targets: set[str] = set()
    pending_attaches: dict[int, str] = {}
    stats = {"sessions_enabled": 0, "requests_paused": 0, "requests_injected": 0}
    target_types = frozenset({"page", "iframe", "worker", "service_worker", "shared_worker"})

    def enable_fetch_on_session(sid: str) -> None:
        if not sid or sid in attached_sessions:
            return
        attached_sessions.add(sid)
        _send_cdp(
            s,
            cmd_ids,
            "Fetch.enable",
            {"patterns": [{"urlPattern": FETCH_URL_PATTERN, "requestStage": "Request"}]},
            session_id=sid,
        )
        stats["sessions_enabled"] += 1

    try:
        auto_attach_id = _send_cdp(
            s,
            cmd_ids,
            "Target.setAutoAttach",
            {"autoAttach": True, "waitForDebuggerOnStart": False, "flatten": True},
        )
        get_targets_id = _send_cdp(s, cmd_ids, "Target.getTargets", {})
        auto_attach_acked = False
        get_targets_acked = False
        last_ping = time.monotonic()

        while stop_event is None or not stop_event.is_set():
            try:
                msg = ws_recv(s, idle_timeout=poll_interval)
            except _WSIdleTimeout:
                now = time.monotonic()
                if ping_interval > 0 and (now - last_ping) >= ping_interval:
                    try:
                        _send_frame(s, 0x9, b"")
                        last_ping = now
                    except OSError:
                        break
                continue
            except EOFError:
                break

            if not isinstance(msg, dict):
                continue

            mid = msg.get("id")
            if mid is not None:
                if mid == auto_attach_id:
                    auto_attach_acked = True
                elif mid == get_targets_id:
                    get_targets_acked = True
                    tinfos = (msg.get("result") or {}).get("targetInfos") or []
                    for ti in tinfos:
                        if not isinstance(ti, dict):
                            continue
                        tid = ti.get("targetId")
                        if tid and ti.get("type") in target_types and tid not in attached_targets:
                            cid = _send_cdp(
                                s,
                                cmd_ids,
                                "Target.attachToTarget",
                                {"targetId": tid, "flatten": True},
                            )
                            pending_attaches[cid] = tid
                elif mid in pending_attaches:
                    tid = pending_attaches.pop(mid)
                    sid = (msg.get("result") or {}).get("sessionId")
                    if sid:
                        attached_targets.add(tid)
                        enable_fetch_on_session(sid)

                if ready_event is not None and auto_attach_acked and get_targets_acked and not pending_attaches:
                    ready_event.set()
                continue

            method = msg.get("method")
            params = msg.get("params") or {}
            if method == "Target.attachedToTarget":
                sid = params.get("sessionId")
                tinfo = params.get("targetInfo") or {}
                tid = tinfo.get("targetId")
                if tid:
                    attached_targets.add(tid)
                if sid:
                    enable_fetch_on_session(sid)
                    if tid:
                        for pcid in [k for k, v in pending_attaches.items() if v == tid]:
                            pending_attaches.pop(pcid, None)
                    if params.get("waitingForDebugger"):
                        _send_cdp(s, cmd_ids, "Runtime.runIfWaitingForDebugger", {}, session_id=sid)
                if ready_event is not None and auto_attach_acked and get_targets_acked and not pending_attaches:
                    ready_event.set()
            elif method == "Target.detachedFromTarget":
                attached_sessions.discard(params.get("sessionId") or "")
            elif method == "Fetch.requestPaused":
                stats["requests_paused"] += 1
                sid = msg.get("sessionId")
                cont_params = build_fetch_continue_params(params, credentials=creds)
                if "headers" in cont_params:
                    stats["requests_injected"] += 1
                try:
                    _send_cdp(s, cmd_ids, "Fetch.continueRequest", cont_params, session_id=sid)
                except OSError:
                    break
    finally:
        try:
            s.close()
        except OSError:
            pass
    return stats


def page_ws_cmd_with_auth(
    s,
    cmd_id: int,
    method: str,
    params: dict | None = None,
    *,
    sid: str | None = None,
    credentials: tuple[str, str] | None = None,
    dpapi_path: str | os.PathLike[str] | None = None,
    auth_cmd_ids=None,
) -> dict:
    """Send one CDP command on a page socket while continuing any paused CF Access requests."""
    m: dict = {"id": cmd_id, "method": method, "params": params or {}}
    if sid:
        m["sessionId"] = sid
    ws_send(s, m)
    next_auth_ids = auth_cmd_ids if auth_cmd_ids is not None else itertools.count(100000)
    while True:
        r = ws_recv(s)
        if not isinstance(r, dict):
            continue
        if r.get("id") == cmd_id:
            return r
        if r.get("method") == "Fetch.requestPaused":
            req_sid = r.get("sessionId")
            cont_params = build_fetch_continue_params(
                r.get("params") or {},
                dpapi_path=dpapi_path,
                credentials=credentials,
            )
            _send_cdp(s, next_auth_ids, "Fetch.continueRequest", cont_params, session_id=req_sid)


@contextlib.contextmanager
def page_fetch_auth_session(
    s,
    url: str,
    *,
    profile_id: str | None,
    dpapi_path: str | os.PathLike[str] | None = None,
):
    """Enable per-request CDP Fetch auth on `s` strictly for josh-shared + ALLOWED_CF_HOSTS.

    Yields `(cmd_fn, next_cmd_id)` where `cmd_fn` is `None` when Access auth is inactive.
    """
    if (
        profile_id != JOSH_SHARED_PROFILE_ID
        or not is_allowed_cf_host(url)
        or os.environ.get("BU_DISABLE_CF_AUTH") == "1"
    ):
        yield None, 1
        return

    try:
        creds = load_cf_access_credentials(dpapi_path)
    except Exception:
        yield None, 1
        return

    auth_cmd_ids = itertools.count(100000)

    def _auth_cmd(sock, cmd_id: int, method: str, params: dict | None = None, sid: str | None = None) -> dict:
        return page_ws_cmd_with_auth(
            sock,
            cmd_id,
            method,
            params,
            sid=sid,
            credentials=creds,
            auth_cmd_ids=auth_cmd_ids,
        )

    fetch_enabled = False
    try:
        fe_res = _auth_cmd(
            s,
            1,
            "Fetch.enable",
            {"patterns": [{"urlPattern": FETCH_URL_PATTERN, "requestStage": "Request"}]},
        )
        fetch_enabled = not (isinstance(fe_res, dict) and "error" in fe_res)
        yield _auth_cmd, 2
    finally:
        if fetch_enabled:
            try:
                _auth_cmd(s, 999999, "Fetch.disable", {})
            except Exception:
                pass


def _build_parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(
        prog="cf_access_browser_auth",
        description="Attach zero-leakage Cloudflare Access auth listener to a browser CDP endpoint.",
    )
    sp = ap.add_subparsers(dest="cmd", required=True)
    att = sp.add_parser("attach", help="Attach browser-level CDP Fetch.enable listener")
    att.add_argument("--cdp-url", required=True, help="Browser CDP http(s) base URL or ws(s) debugger URL")
    att.add_argument("--dpapi-path", default=None, help="Optional override path for .cf-access-browser.dpapi")
    return ap


def main(argv: list[str] | None = None) -> int:
    ap = _build_parser()
    args = ap.parse_args(argv)
    if args.cmd == "attach":
        try:
            stats = attach_cdp_auth_listener(args.cdp_url, dpapi_path=args.dpapi_path)
            print(json.dumps({"ok": True, "allowed_hosts_count": len(ALLOWED_CF_HOSTS), **stats}))
            return 0
        except KeyboardInterrupt:
            return 0
        except Exception as exc:
            print(json.dumps({"ok": False, "error": str(exc)[:200]}), file=sys.stderr)
            return 1
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
