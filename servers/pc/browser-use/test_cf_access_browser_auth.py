import os as _os_guard
_os_guard.environ.setdefault("BU_TEST_NO_SIDE_EFFECTS", "1")
import argparse
import contextlib
import ctypes
from ctypes import wintypes
import datetime as dt
import io
import json
import os
import pathlib
import struct
import sys
import tempfile
import threading
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import bu_autonomy
import bu_session
import cf_access_browser_auth as cfa


def _dpapi_protect_for_test(raw: bytes) -> bytes:
    if os.name != "nt":
        raise unittest.SkipTest("Windows DPAPI test only runs on Windows")

    class DATA_BLOB(ctypes.Structure):
        _fields_ = [("cbData", wintypes.DWORD), ("pbData", ctypes.POINTER(ctypes.c_ubyte))]

    c32 = ctypes.WinDLL("Crypt32.dll", use_last_error=True)
    k32 = ctypes.WinDLL("Kernel32.dll", use_last_error=True)
    c32.CryptProtectData.argtypes = [
        ctypes.POINTER(DATA_BLOB),
        wintypes.LPCWSTR,
        ctypes.POINTER(DATA_BLOB),
        ctypes.c_void_p,
        ctypes.c_void_p,
        wintypes.DWORD,
        ctypes.POINTER(DATA_BLOB),
    ]
    c32.CryptProtectData.restype = wintypes.BOOL
    k32.LocalFree.argtypes = [wintypes.HLOCAL]
    k32.LocalFree.restype = wintypes.HLOCAL

    buf = (ctypes.c_ubyte * len(raw)).from_buffer_copy(raw)
    in_blob = DATA_BLOB(len(raw), buf)
    out_blob = DATA_BLOB()
    if not c32.CryptProtectData(ctypes.byref(in_blob), "test", None, None, None, 0x01, ctypes.byref(out_blob)):
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        return ctypes.string_at(out_blob.pbData, out_blob.cbData)
    finally:
        if out_blob.pbData:
            k32.LocalFree(out_blob.pbData)


def make_ws_frame(payload_bytes: bytes, opcode: int = 0x1, fin: bool = True) -> bytes:
    first = (0x80 if fin else 0x00) | (opcode & 0x0F)
    n = len(payload_bytes)
    if n < 126:
        header = bytes([first, n])
    elif n < 65536:
        header = bytes([first, 126]) + struct.pack(">H", n)
    else:
        header = bytes([first, 127]) + struct.pack(">Q", n)
    return header + payload_bytes


class FakeCDPSocket:
    def __init__(self, incoming_msgs=None, *, script_fn=None):
        self._queue = [make_ws_frame(json.dumps(m).encode("utf-8")) for m in (incoming_msgs or [])]
        self._buf = b""
        self._script_fn = script_fn
        self.sent = []
        self.closed = False

    def settimeout(self, t):
        pass

    def sendall(self, data: bytes):
        self.sent.append(data)
        if self._script_fn is not None:
            msg = self._decode_client_frame(data)
            for reply in self._script_fn(msg) or []:
                self._queue.append(make_ws_frame(json.dumps(reply).encode("utf-8")))

    def recv(self, n: int) -> bytes:
        while not self._buf:
            if not self._queue:
                return b""
            self._buf = self._queue.pop(0)
        out = self._buf[:n]
        self._buf = self._buf[n:]
        return out

    def close(self):
        self.closed = True

    @staticmethod
    def _decode_client_frame(frame: bytes) -> dict:
        b1 = frame[1] & 0x7F
        idx = 2
        if b1 == 126:
            length = struct.unpack(">H", frame[2:4])[0]
            idx = 4
        elif b1 == 127:
            length = struct.unpack(">Q", frame[2:10])[0]
            idx = 10
        else:
            length = b1
        mask = frame[idx : idx + 4]
        payload = frame[idx + 4 : idx + 4 + length]
        unmasked = bytes(b ^ mask[i % 4] for i, b in enumerate(payload))
        return json.loads(unmasked.decode("utf-8"))

    def sent_messages(self) -> list[dict]:
        return [self._decode_client_frame(raw) for raw in self.sent]


class FakeHTTPResponse:
    def __init__(self, data):
        self._raw = json.dumps(data).encode("utf-8")
        self._pos = 0

    def read(self, n=-1):
        if n is None or n < 0:
            out = self._raw[self._pos :]
            self._pos = len(self._raw)
            return out
        out = self._raw[self._pos : self._pos + n]
        self._pos += len(out)
        return out

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False


class AllowlistAndHeaderTests(unittest.TestCase):
    def test_allowed_cf_hosts_exact_match_and_strict_rejections(self):
        expected_hosts = {
            "paperclip.joshsimpson.me",
            "edge.joshsimpson.me",
            "ward-flow-review.joshsimpson.me",
        }
        self.assertEqual(cfa.ALLOWED_CF_HOSTS, expected_hosts)

        creds = ("synthetic-client-id.access", "synthetic-secret-value-12345")
        for host in expected_hosts:
            for url in (f"https://{host}/", f"https://{host.upper()}:443/dashboard?a=1"):
                with self.subTest(allowed=url):
                    self.assertTrue(cfa.is_allowed_cf_host(url))
                    hdrs = cfa.get_cf_access_headers(url, credentials=creds)
                    self.assertEqual(
                        hdrs,
                        {
                            "CF-Access-Client-Id": "synthetic-client-id.access",
                            "CF-Access-Client-Secret": "synthetic-secret-value-12345",
                        },
                    )

        denied_urls = [
            "https://pocket-mail.joshsimpson.me/",
            "https://pocket-mail.joshsimpson.me/health",
            "https://mail-mcp.joshsimpson.me/",
            "https://clinical-rag.joshsimpson.me/",
            "https://mcp-portal.joshsimpson.me/mcp",
            "https://zotero-mcp.joshsimpson.me/",
            "https://notion-v4.joshsimpson.me/josa-528/mcp",
            "https://mcp.joshsimpson.me/authorize",
            "https://browser.joshsimpson.me/p/1455/",
            "https://desktop.joshsimpson.me/",
            "https://evil.edge.joshsimpson.me/dashboard",
            "https://edge.joshsimpson.me.evil.com/",
            "https://my-paperclip.joshsimpson.me/",
            "http://edge.joshsimpson.me/dashboard",
            "https://postman-echo.com/headers",
            "https://httpbin.org/headers",
            "https://young-star-3948.cloudflareaccess.com/cdn-cgi/access/login",
            "ws://edge.joshsimpson.me/",
            "about:blank",
            "",
        ]
        for url in denied_urls:
            with self.subTest(denied=url):
                self.assertFalse(cfa.is_allowed_cf_host(url))
                # Must return {} without even touching DPAPI
                with mock.patch.object(cfa, "load_cf_access_credentials", side_effect=AssertionError("DPAPI read on denied host!")):
                    self.assertEqual(cfa.get_cf_access_headers(url), {})

        self.assertTrue(bu_session._is_sensitive_origin("https://pocket-mail.joshsimpson.me/"))
        self.assertTrue(bu_session._is_sensitive_origin("https://pocket-mail.joshsimpson.me/health"))

    def test_dpapi_roundtrip_load_and_missing_or_corrupt_errors(self):
        cfa.clear_credential_cache()
        secret = "ZXQ_SYNTH_CF_SECRET_9988"
        payload = json.dumps(
            {"id": "tok-1", "client_id": "cid-1.access", "client_secret": secret}
        ).encode("utf-8")
        cipher = _dpapi_protect_for_test(payload)

        with tempfile.TemporaryDirectory() as td:
            p = pathlib.Path(td) / ".cf-access-browser.dpapi"
            p.write_bytes(cipher)
            cid, csec = cfa.load_cf_access_credentials(p)
            self.assertEqual((cid, csec), ("cid-1.access", secret))
            hdrs = cfa.get_cf_access_headers("https://paperclip.joshsimpson.me/", dpapi_path=p)
            self.assertEqual(hdrs, {"CF-Access-Client-Id": "cid-1.access", "CF-Access-Client-Secret": secret})

            missing = pathlib.Path(td) / "missing.dpapi"
            with self.assertRaises(FileNotFoundError):
                cfa.load_cf_access_credentials(missing)

            corrupt = pathlib.Path(td) / "corrupt.dpapi"
            corrupt.write_bytes(b"not-valid-dpapi-bytes")
            with self.assertRaises(RuntimeError):
                cfa.load_cf_access_credentials(corrupt)


class FetchContinueAndListenerTests(unittest.TestCase):
    def test_build_fetch_continue_params_injects_only_for_allowed_and_preserves_headers(self):
        creds = ("cid.access", "csec-12345678")
        paused_allowed = {
            "requestId": "req-1",
            "request": {
                "url": "https://edge.joshsimpson.me/dashboard-api/status",
                "headers": {
                    "User-Agent": "TestBrowser/1.0",
                    "Cookie": "session=abc",
                    "cf-access-client-id": "stale-id",
                    "CF-Access-Client-Secret": "stale-secret",
                },
            },
        }
        res = cfa.build_fetch_continue_params(paused_allowed, credentials=creds)
        self.assertEqual(res["requestId"], "req-1")
        hdr_map = [(h["name"], h["value"]) for h in res["headers"]]
        self.assertIn(("User-Agent", "TestBrowser/1.0"), hdr_map)
        self.assertIn(("Cookie", "session=abc"), hdr_map)
        self.assertIn(("CF-Access-Client-Id", "cid.access"), hdr_map)
        self.assertIn(("CF-Access-Client-Secret", "csec-12345678"), hdr_map)
        self.assertNotIn(("cf-access-client-id", "stale-id"), hdr_map)
        self.assertEqual(sum(1 for k, _ in hdr_map if k.lower() == "cf-access-client-id"), 1)
        self.assertEqual(sum(1 for k, _ in hdr_map if k.lower() == "cf-access-client-secret"), 1)

        for non_allowed in (
            "https://browser.joshsimpson.me/p/1455/",
            "https://desktop.joshsimpson.me/",
            "https://mcp.joshsimpson.me/authorize",
            "https://postman-echo.com/headers",
        ):
            paused = {
                "requestId": "req-deny",
                "request": {"url": non_allowed, "headers": {"User-Agent": "Test"}},
            }
            self.assertEqual(
                cfa.build_fetch_continue_params(paused, credentials=creds),
                {"requestId": "req-deny"},
            )

        paused_resp = {
            "requestId": "req-resp",
            "responseStatusCode": 302,
            "request": {"url": "https://edge.joshsimpson.me/dashboard", "headers": {}},
        }
        self.assertEqual(
            cfa.build_fetch_continue_params(paused_resp, credentials=creds),
            {"requestId": "req-resp"},
        )

    def test_attach_cdp_auth_listener_autoattach_fetch_and_cli(self):
        creds = ("cid-cdp.access", "csec-cdp-secret-99")
        incoming = [
            {"id": 1, "result": {}},
            {"id": 2, "result": {"targetInfos": [{"targetId": "t1", "type": "page"}]}},
            {
                "method": "Target.attachedToTarget",
                "params": {"sessionId": "s1", "targetInfo": {"targetId": "t1", "type": "page"}},
            },
            {
                "method": "Fetch.requestPaused",
                "sessionId": "s1",
                "params": {
                    "requestId": "r-allow",
                    "request": {"url": "https://paperclip.joshsimpson.me/", "headers": {"Accept": "text/html"}},
                },
            },
            {
                "method": "Fetch.requestPaused",
                "sessionId": "s1",
                "params": {
                    "requestId": "r-owner-only",
                    "request": {"url": "https://browser.joshsimpson.me/cb", "headers": {"Accept": "text/html"}},
                },
            },
            {
                "method": "Fetch.requestPaused",
                "sessionId": "s1",
                "params": {
                    "requestId": "r-thirdparty",
                    "request": {"url": "https://postman-echo.com/headers", "headers": {"Accept": "*/*"}},
                },
            },
        ]
        sock = FakeCDPSocket(incoming)
        ready = threading.Event()
        with (
            mock.patch.object(cfa, "ws_connect", return_value=sock),
            mock.patch.object(cfa, "load_cf_access_credentials", return_value=creds),
        ):
            stats = cfa.attach_cdp_auth_listener("wss://cdp.example.test/devtools/browser/1", ready_event=ready)

        self.assertTrue(sock.closed)
        self.assertTrue(ready.is_set())
        self.assertEqual(stats["sessions_enabled"], 1)
        self.assertEqual(stats["requests_paused"], 3)
        self.assertEqual(stats["requests_injected"], 1)

        sent = sock.sent_messages()
        methods = [m["method"] for m in sent]
        self.assertIn("Target.setAutoAttach", methods)
        self.assertIn("Target.getTargets", methods)
        fetch_en = [m for m in sent if m["method"] == "Fetch.enable"]
        self.assertEqual(len(fetch_en), 1)
        self.assertEqual(fetch_en[0]["sessionId"], "s1")
        self.assertEqual(
            fetch_en[0]["params"]["patterns"],
            [{"urlPattern": "https://*.joshsimpson.me/*", "requestStage": "Request"}],
        )
        conts = {m["params"]["requestId"]: m["params"] for m in sent if m["method"] == "Fetch.continueRequest"}
        self.assertIn("headers", conts["r-allow"])
        self.assertEqual(
            {(h["name"], h["value"]) for h in conts["r-allow"]["headers"]},
            {
                ("Accept", "text/html"),
                ("CF-Access-Client-Id", "cid-cdp.access"),
                ("CF-Access-Client-Secret", "csec-cdp-secret-99"),
            },
        )
        self.assertEqual(conts["r-owner-only"], {"requestId": "r-owner-only"})
        self.assertEqual(conts["r-thirdparty"], {"requestId": "r-thirdparty"})

        # CLI `attach --cdp-url <ws>` test
        sock2 = FakeCDPSocket(incoming)
        buf = io.StringIO()
        with (
            mock.patch.object(cfa, "ws_connect", return_value=sock2),
            mock.patch.object(cfa, "load_cf_access_credentials", return_value=creds),
            contextlib.redirect_stdout(buf),
        ):
            rc = cfa.main(["attach", "--cdp-url", "wss://cdp.example.test/devtools/browser/2"])
        self.assertEqual(rc, 0)
        cli_out = json.loads(buf.getvalue())
        self.assertTrue(cli_out["ok"])
        self.assertNotIn("csec-cdp-secret-99", buf.getvalue())


class IntegrationWiringTests(unittest.TestCase):
    def test_watch_attaches_cf_auth_only_for_josh_shared_never_ephemeral(self):
        soon = (dt.datetime.now(dt.timezone.utc) + dt.timedelta(seconds=30)).isoformat()
        later = (dt.datetime.now(dt.timezone.utc) + dt.timedelta(seconds=300)).isoformat()
        creds = ("cid-w.access", "csec-w-secret-123")

        # 1. ephemeral-clean MUST NEVER attach CDP Access auth
        ephem_calls = [0]

        def fake_ephem_call(method, path, body=None):
            if method == "GET":
                ephem_calls[0] += 1
                return {
                    "id": "b-ephem",
                    "status": "active",
                    "profileId": bu_session.PROFILE_CHOICES["ephemeral-clean"],
                    "cdpUrl": "https://cdp.example.test/ephem",
                    "timeoutAt": later if ephem_calls[0] == 1 else soon,
                }
            return {"status": "stopped"}

        with (
            mock.patch.object(bu_session, "call", side_effect=fake_ephem_call),
            mock.patch.object(bu_session.pathlib.Path, "home", return_value=pathlib.Path(tempfile.mkdtemp())),
            mock.patch.object(bu_session.time, "sleep"),
            mock.patch.object(bu_session, "_start_watch_cf_auth") as m_start_auth,
        ):
            bu_session.watch("b-ephem", grace=75)
        m_start_auth.assert_not_called()

        # 2. josh-shared attaches CDP Access auth and stops thread on exit
        js_calls = [0]

        def fake_js_call(method, path, body=None):
            if method == "GET":
                js_calls[0] += 1
                return {
                    "id": "b-js",
                    "status": "active",
                    "profileId": bu_session.PROFILE_ID,
                    "cdpUrl": "https://cdp.example.test/js",
                    "timeoutAt": later if js_calls[0] == 1 else soon,
                }
            return {"status": "stopped"}

        fake_thread = mock.MagicMock()
        fake_thread.is_alive.return_value = True
        with (
            mock.patch.object(bu_session, "call", side_effect=fake_js_call),
            mock.patch.object(bu_session.pathlib.Path, "home", return_value=pathlib.Path(tempfile.mkdtemp())),
            mock.patch.object(bu_session.time, "sleep"),
            mock.patch.object(cfa, "load_cf_access_credentials", return_value=creds),
            mock.patch.object(bu_session, "_start_watch_cf_auth", return_value=fake_thread) as m_start_auth2,
        ):
            bu_session.watch("b-js", grace=75)
        m_start_auth2.assert_called_once()
        stop_ev = m_start_auth2.call_args[0][1]
        self.assertTrue(stop_ev.is_set())
        fake_thread.join.assert_called_once()

    def test_watch_reclaims_stale_pid_lock_and_respects_live_pid_lock(self):
        soon = (dt.datetime.now(dt.timezone.utc) + dt.timedelta(seconds=30)).isoformat()
        later = (dt.datetime.now(dt.timezone.utc) + dt.timedelta(seconds=300)).isoformat()
        creds = ("cid-lock.access", "csec-lock-secret-123")

        with tempfile.TemporaryDirectory() as td:
            home_dir = pathlib.Path(td)
            lock_dir = home_dir / ".config" / "browser-harness" / "bu-watch"
            lock_dir.mkdir(parents=True, exist_ok=True)

            # 1. Live PID lock -> watch returns immediately without calling API or starting auth
            live_lock = lock_dir / "b-live.lock"
            live_lock.write_text("4242", encoding="utf-8")
            with (
                mock.patch.object(bu_session.pathlib.Path, "home", return_value=home_dir),
                mock.patch.object(bu_session, "_pid_is_alive", return_value=True) as m_alive,
                mock.patch.object(bu_session, "call", side_effect=AssertionError("should not poll when live lock exists")),
                mock.patch.object(bu_session, "_start_watch_cf_auth", side_effect=AssertionError("should not attach auth when live lock exists")),
            ):
                bu_session.watch("b-live", grace=75)
            m_alive.assert_called_once_with("4242")
            self.assertTrue(live_lock.exists())

            # 2. Stale (dead PID) lock -> watch unlinks, acquires lock, attaches CF auth, and cleans lock on exit
            stale_lock = lock_dir / "b-stale.lock"
            stale_lock.write_text("999999", encoding="utf-8")
            calls = [0]

            def fake_call(method, path, body=None):
                if method == "GET":
                    calls[0] += 1
                    return {
                        "id": "b-stale",
                        "status": "active",
                        "profileId": bu_session.PROFILE_ID,
                        "cdpUrl": "https://cdp.example.test/stale",
                        "timeoutAt": later if calls[0] == 1 else soon,
                    }
                return {"status": "stopped"}

            fake_thread = mock.MagicMock()
            fake_thread.is_alive.return_value = True
            with (
                mock.patch.object(bu_session.pathlib.Path, "home", return_value=home_dir),
                mock.patch.object(bu_session, "_pid_is_alive", return_value=False) as m_dead,
                mock.patch.object(bu_session, "call", side_effect=fake_call),
                mock.patch.object(bu_session.time, "sleep"),
                mock.patch.object(cfa, "load_cf_access_credentials", return_value=creds),
                mock.patch.object(bu_session, "_start_watch_cf_auth", return_value=fake_thread) as m_auth,
            ):
                bu_session.watch("b-stale", grace=75)
            m_dead.assert_called_once_with("999999")
            m_auth.assert_called_once()
            self.assertFalse(stale_lock.exists())

    def test_navigate_active_page_injects_only_for_josh_shared_allowed_host(self):
        creds = ("cid-nav.access", "csec-nav-secret-123")

        def script(msg):
            mid = msg.get("id")
            m = msg.get("method")
            if m == "Fetch.enable":
                return [{"id": mid, "result": {}}]
            if m == "Page.enable":
                return [{"id": mid, "result": {}}]
            if m == "Page.navigate":
                return [
                    {
                        "method": "Fetch.requestPaused",
                        "params": {
                            "requestId": "nav-1",
                            "request": {"url": msg["params"]["url"], "headers": {"Accept": "text/html"}},
                        },
                    },
                    {"id": mid, "result": {"frameId": "f1"}},
                ]
            if m == "Runtime.evaluate":
                return [{"id": mid, "result": {"result": {"value": {"readyState": "complete", "url": "https://edge.joshsimpson.me/dashboard"}}}}]
            if m == "Fetch.disable":
                return [{"id": mid, "result": {}}]
            return []

        sock = FakeCDPSocket(script_fn=script)
        browser = {
            "id": "b-nav-js",
            "profileId": bu_session.PROFILE_ID,
            "cdpUrl": "https://cdp.example.test/nav",
        }
        with (
            mock.patch.object(bu_session.urllib.request, "urlopen", return_value=FakeHTTPResponse([{"type": "page", "webSocketDebuggerUrl": "wss://cdp.example.test/p1"}])),
            mock.patch.object(bu_session, "ws_connect", return_value=sock),
            mock.patch.object(bu_session.time, "sleep"),
            mock.patch.object(cfa, "load_cf_access_credentials", return_value=creds),
        ):
            bu_session._navigate_active_page(browser, "https://edge.joshsimpson.me/dashboard")

        sent = sock.sent_messages()
        self.assertEqual(sent[0]["method"], "Fetch.enable")
        conts = [m for m in sent if m["method"] == "Fetch.continueRequest"]
        self.assertEqual(len(conts), 1)
        self.assertIn(("CF-Access-Client-Id", "cid-nav.access"), [(h["name"], h["value"]) for h in conts[0]["params"]["headers"]])
        self.assertEqual(sent[-1]["method"], "Fetch.disable")

        # ephemeral-clean must NEVER send Fetch.enable
        sock_ephem = FakeCDPSocket(script_fn=script)
        browser_ephem = {
            "id": "b-nav-ephem",
            "profileId": bu_session.PROFILE_CHOICES["ephemeral-clean"],
            "cdpUrl": "https://cdp.example.test/nav2",
        }
        with (
            mock.patch.object(bu_session.urllib.request, "urlopen", return_value=FakeHTTPResponse([{"type": "page", "webSocketDebuggerUrl": "wss://cdp.example.test/p2"}])),
            mock.patch.object(bu_session, "ws_connect", return_value=sock_ephem),
            mock.patch.object(bu_session.time, "sleep"),
        ):
            bu_session._navigate_active_page(browser_ephem, "https://edge.joshsimpson.me/dashboard")
        self.assertEqual([m["method"] for m in sock_ephem.sent_messages()[:2]], ["Page.enable", "Page.navigate"])

    def test_act_goto_injects_only_for_josh_shared_allowed_host(self):
        creds = ("cid-act.access", "csec-act-secret-123")

        def script(msg):
            mid = msg.get("id")
            m = msg.get("method")
            if m in ("Fetch.enable", "Page.enable", "Fetch.disable"):
                return [{"id": mid, "result": {}}]
            if m == "Page.navigate":
                return [
                    {
                        "method": "Fetch.requestPaused",
                        "params": {
                            "requestId": "act-1",
                            "request": {"url": msg["params"]["url"], "headers": {"Accept": "text/html"}},
                        },
                    },
                    {"id": mid, "result": {"frameId": "f1"}},
                ]
            if m == "Runtime.evaluate":
                return [{"id": mid, "result": {"result": {"value": {"url": "https://paperclip.joshsimpson.me/", "title": "Paperclip", "readyState": "complete"}}}}]
            return []

        sock = FakeCDPSocket(script_fn=script)
        browser = {
            "id": "b-act-js",
            "status": "active",
            "profileId": bu_session.PROFILE_ID,
            "cdpUrl": "https://cdp.example.test/act",
        }
        args = argparse.Namespace(id="b-act-js", action="goto", url="https://paperclip.joshsimpson.me/", target=None, timeout=1.0)
        buf = io.StringIO()
        with (
            mock.patch.object(bu_session, "call", return_value=browser),
            mock.patch.object(bu_session.urllib.request, "urlopen", return_value=FakeHTTPResponse([{"type": "page", "webSocketDebuggerUrl": "wss://cdp.example.test/pa"}])),
            mock.patch.object(bu_session, "ws_connect", return_value=sock),
            mock.patch.object(bu_autonomy.time, "sleep"),
            mock.patch.object(cfa, "load_cf_access_credentials", return_value=creds),
            contextlib.redirect_stdout(buf),
        ):
            out = bu_autonomy.act(args)
        self.assertEqual(out["title"], "Paperclip")
        sent = sock.sent_messages()
        self.assertEqual(sent[0]["method"], "Fetch.enable")
        conts = [m for m in sent if m["method"] == "Fetch.continueRequest"]
        self.assertEqual(len(conts), 1)
        self.assertNotIn("csec-act-secret-123", buf.getvalue())


if __name__ == "__main__":
    unittest.main()
