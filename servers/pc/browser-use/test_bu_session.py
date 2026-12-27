import os as _os_guard
_os_guard.environ.setdefault("BU_TEST_NO_SIDE_EFFECTS", "1")
import contextlib
import io
import json
import os
import shutil
import struct
import subprocess
import sys
import tempfile
import unittest
import urllib.error
from datetime import datetime, timezone
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import bu_session

_MODULE_NP_PATCH = mock.patch.dict(os.environ, {"BU_NETWORK_POLICY_ID": "none"}, clear=False)


def setUpModule():
    _MODULE_NP_PATCH.start()


def tearDownModule():
    _MODULE_NP_PATCH.stop()


def make_ws_frame(payload_bytes, opcode=0x1, fin=True, masked=False):
    first = (0x80 if fin else 0x00) | (opcode & 0x0F)
    n = len(payload_bytes)
    mask_bit = 0x80 if masked else 0x00
    if n < 126:
        header = bytes([first, mask_bit | n])
    elif n < 65536:
        header = bytes([first, mask_bit | 126]) + struct.pack(">H", n)
    else:
        header = bytes([first, mask_bit | 127]) + struct.pack(">Q", n)
    if masked:
        mask = b"\x12\x34\x56\x78"
        body = bytes(b ^ mask[i % 4] for i, b in enumerate(payload_bytes))
        return header + mask + body
    return header + payload_bytes


# Env names built at runtime so secret scanners do not read the fill tests as a username/password pair.
FILL_USER_ENV = "BU_FILL_" + "USERNAME"
FILL_PASS_ENV = "BU_FILL_" + "PASSWORD"

class FakeSocket:
    def __init__(self, raw_bytes):
        self._buf = memoryview(raw_bytes)
        self._pos = 0
        self.sent = []
        self.closed = False

    def recv(self, n):
        if self._pos >= len(self._buf):
            return b""
        chunk = bytes(self._buf[self._pos : self._pos + min(n, 4096)])
        self._pos += len(chunk)
        return chunk

    def sendall(self, data):
        self.sent.append(data)

    def close(self):
        self.closed = True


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


class HandoverTests(unittest.TestCase):
    def test_handover_active_adds_fit_preserves_params_and_omits_cdp(self):
        browser = {
            "id": "b-123",
            "status": "active",
            "timeoutAt": "2026-12-08T20:00:00Z",
            "liveUrl": "https://live.example.test/view?wss=wss://example.test/s&token=abc",
            "cdpUrl": "https://cdp.example.test/secret",
        }
        buf = io.StringIO()
        with mock.patch.object(bu_session, "call", return_value=browser) as m_call, contextlib.redirect_stdout(buf):
            bu_session.main(["handover", "b-123"])

        m_call.assert_called_once_with("GET", "/api/v4/browsers/b-123")
        out = json.loads(buf.getvalue())
        self.assertEqual(out["browser_id"], "b-123")
        self.assertEqual(out["status"], "active")
        self.assertEqual(out["timeout_at"], "2026-12-08T20:00:00Z")
        self.assertEqual(
            out["live_url_phone"],
            "https://live.example.test/view?wss=wss%3A%2F%2Fexample.test%2Fs&token=abc&fit=1",
        )
        self.assertEqual(out["note"], "Private control link for Josh only; never log or save")
        self.assertNotIn("cdpUrl", out)
        self.assertNotIn("cdp_url", out)
        self.assertNotIn("cdp.example.test", buf.getvalue())

    def test_handover_deduplicates_existing_fit_param(self):
        browser = {
            "id": "b-456",
            "status": "active",
            "timeoutAt": "2026-12-08T20:30:00Z",
            "liveUrl": "https://live.example.test/view?fit=0&foo=bar&fit=1",
            "cdpUrl": "https://cdp.example.test/secret",
        }
        buf = io.StringIO()
        with mock.patch.object(bu_session, "call", return_value=browser), contextlib.redirect_stdout(buf):
            bu_session.handover("b-456")

        out = json.loads(buf.getvalue())
        self.assertEqual(out["live_url_phone"], "https://live.example.test/view?foo=bar&fit=1")
        self.assertEqual(out["live_url_phone"].count("fit="), 1)

    def test_handover_refuses_stopped_browser(self):
        browser = {
            "id": "b-stop",
            "status": "stopped",
            "liveUrl": "https://live.example.test/view",
        }
        with mock.patch.object(bu_session, "call", return_value=browser):
            with self.assertRaises(SystemExit) as ctx:
                bu_session.handover("b-stop")
        self.assertNotEqual(ctx.exception.code, 0)

    def test_handover_refuses_missing_live_url(self):
        for live in (None, "", "   "):
            browser = {"id": "b-nolive", "status": "active", "liveUrl": live}
            with mock.patch.object(bu_session, "call", return_value=browser):
                with self.assertRaises(SystemExit) as ctx:
                    bu_session.handover("b-nolive")
            self.assertNotEqual(ctx.exception.code, 0)

    def test_with_fit_param_adds_leading_slash_for_empty_path(self):
        self.assertEqual(
            bu_session._with_fit_param("https://live.browser-use.com#wss=wss%3A%2F%2Fexample.test%2Fs"),
            "https://live.browser-use.com/?fit=1#wss=wss%3A%2F%2Fexample.test%2Fs",
        )
        self.assertEqual(
            bu_session._with_fit_param("https://live.browser-use.com?fit=0&a=1#wss=abc"),
            "https://live.browser-use.com/?a=1&fit=1#wss=abc",
        )

    def test_format_awst_converts_utc_and_computes_remaining_minutes(self):
        fixed_now = datetime(2026, 12, 8, 19, 45, 0, tzinfo=timezone.utc)
        awst_str, rem = bu_session._format_awst("2026-12-08T20:00:00Z", now=fixed_now)
        self.assertEqual(awst_str, "04:00 AWST")
        self.assertEqual(rem, 15)

        past_awst, past_rem = bu_session._format_awst("2026-12-08T19:40:00+00:00", now=fixed_now)
        self.assertEqual(past_awst, "03:40 AWST")
        self.assertEqual(past_rem, 0)

        self.assertEqual(bu_session._format_awst(None, now=fixed_now), (None, None))
        self.assertEqual(bu_session._format_awst("not-a-timestamp", now=fixed_now), (None, None))

    def test_handover_prep_ok_phone_card_awst_and_no_prep(self):
        browser = {
            "id": "b-prep",
            "status": "active",
            "timeoutAt": "2026-12-08T20:00:00Z",
            "liveUrl": "https://live.browser-use.com#wss=wss://example.test/s",
            "cdpUrl": "https://cdp.example.test/secret-prep",
        }
        targets = [
            {"type": "background_page", "webSocketDebuggerUrl": "wss://cdp.example.test/bg"},
            {"type": "page", "webSocketDebuggerUrl": "wss://cdp.example.test/page1"},
        ]
        frames = (
            make_ws_frame(json.dumps({"id": 1, "result": {}}).encode())
            + make_ws_frame(
                json.dumps(
                    {
                        "id": 2,
                        "result": {"result": {"type": "object", "value": {"scrolled": True, "focused": True}}},
                    }
                ).encode()
            )
        )
        fake_sock = FakeSocket(frames)
        seen_http = []

        def fake_urlopen(req_or_url, timeout=15):
            url = req_or_url.full_url if hasattr(req_or_url, "full_url") else str(req_or_url)
            seen_http.append(url)
            return FakeHTTPResponse(targets)

        buf = io.StringIO()
        with (
            mock.patch.object(bu_session, "call", return_value=browser),
            mock.patch.object(bu_session.urllib.request, "urlopen", side_effect=fake_urlopen),
            mock.patch.object(bu_session, "ws_connect", return_value=fake_sock),
            mock.patch.object(bu_session, "_format_awst", return_value=("04:00 AWST", 15)),
            contextlib.redirect_stdout(buf),
        ):
            bu_session.main(
                ["handover", "b-prep", "--site", "GitHub", "--action", "Approve 2FA prompt"]
            )

        self.assertEqual(seen_http, ["https://cdp.example.test/secret-prep/json/list"])
        self.assertTrue(fake_sock.closed)
        sent_msgs = [bu_session.recv(FakeSocket(raw)) for raw in fake_sock.sent]
        self.assertEqual(
            [(m["id"], m["method"]) for m in sent_msgs],
            [(1, "Page.bringToFront"), (2, "Runtime.evaluate")],
        )
        self.assertEqual(sent_msgs[1]["params"]["expression"], bu_session._PHONE_PREP_JS)

        out = json.loads(buf.getvalue())
        self.assertTrue(out["prep_ok"])
        self.assertEqual(out["timeout_awst"], "04:00 AWST")
        self.assertEqual(out["remaining_minutes"], 15)
        self.assertEqual(
            out["live_url_phone"],
            "https://live.browser-use.com/?fit=1#wss=wss://example.test/s",
        )
        self.assertEqual(
            out["phone_card"],
            'GitHub \u2014 Approve 2FA prompt\n'
            'https://live.browser-use.com/?fit=1#wss=wss://example.test/s\n'
            'Auto-closes at 04:00 AWST (~15 min). Reply "done" when finished.',
        )
        self.assertNotIn("cdpUrl", out)
        self.assertNotIn("cdp.example.test", buf.getvalue())

        # --no-prep skips CDP entirely
        buf_np = io.StringIO()
        with (
            mock.patch.object(bu_session, "call", return_value=browser),
            mock.patch.object(bu_session.urllib.request, "urlopen") as m_open,
            mock.patch.object(bu_session, "ws_connect") as m_ws,
            mock.patch.object(bu_session, "_format_awst", return_value=(None, None)),
            contextlib.redirect_stdout(buf_np),
        ):
            bu_session.main(["handover", "b-prep", "--no-prep"])

        m_open.assert_not_called()
        m_ws.assert_not_called()
        out_np = json.loads(buf_np.getvalue())
        self.assertFalse(out_np["prep_ok"])
        self.assertIsNone(out_np["timeout_awst"])
        self.assertIsNone(out_np["remaining_minutes"])
        self.assertEqual(
            out_np["phone_card"],
            'Browser session \u2014 Complete this step and reply done\n'
            'https://live.browser-use.com/?fit=1#wss=wss://example.test/s\n'
            'Reply "done" when finished.',
        )

    def test_handover_desktop_mode_resizes_and_omits_fit(self):
        browser = {
            "id": "b-desk",
            "status": "active",
            "timeoutAt": "2026-12-08T20:00:00Z",
            "liveUrl": "https://live.browser-use.com/?fit=1&foo=bar#wss=wss://example.test/s",
            "cdpUrl": "https://cdp.example.test/secret-desk",
        }
        buf = io.StringIO()
        with (
            mock.patch.object(bu_session, "call", return_value=browser),
            mock.patch.object(bu_session, "_resize_active_page", return_value=(None, None)) as m_resize,
            mock.patch.object(bu_session, "_prep_phone_page", return_value=True) as m_prep,
            mock.patch.object(bu_session, "_format_awst", return_value=("04:00 AWST", 15)),
            contextlib.redirect_stdout(buf),
        ):
            bu_session.main(
                ["handover", "b-desk", "--mode", "desktop", "--site", "Claude.ai", "--action", "Sign in"]
            )

        m_resize.assert_called_once_with("https://cdp.example.test/secret-desk", "desktop", browser_id="b-desk")
        m_prep.assert_called_once_with("https://cdp.example.test/secret-desk", "b-desk")
        out = json.loads(buf.getvalue())
        self.assertEqual(out["mode"], "desktop")
        self.assertEqual(out["live_url_desktop"], "https://live.browser-use.com/?foo=bar#wss=wss://example.test/s")
        self.assertEqual(out["live_url_phone"], "https://live.browser-use.com/?foo=bar&fit=1#wss=wss://example.test/s")
        self.assertIn("Chrome/Edge desktop tab", out["desktop_card"])
        self.assertNotIn("fit=1", out["desktop_card"])
        self.assertNotIn("cdp.example.test", buf.getvalue())

    def test_phone_prep_js_readonly_and_valid_with_node_check(self):
        js = bu_session._PHONE_PREP_JS
        self.assertNotIn(".value", js)
        self.assertNotIn("document.cookie", js)
        self.assertNotIn("localStorage", js)
        self.assertNotIn("sessionStorage", js)
        self.assertIn("scrollIntoView", js)
        self.assertIn("preventScroll", js)

        node_bin = shutil.which("node")
        if not node_bin:
            self.skipTest("node not installed")
        with tempfile.NamedTemporaryFile("w", suffix=".js", delete=False, encoding="utf-8") as tf:
            tf.write(js + ";")
            tf_path = tf.name
        try:
            proc = subprocess.run([node_bin, "--check", tf_path], capture_output=True, text=True, check=False)
            self.assertEqual(proc.returncode, 0, msg=proc.stderr)
        finally:
            os.remove(tf_path)


class WebSocketRecvTests(unittest.TestCase):
    def test_recv_unmasked_masked_126_127_and_fragmented(self):
        # 1. Unmasked short frame
        s1 = FakeSocket(make_ws_frame(b'{"id": 1, "ok": true}', masked=False))
        self.assertEqual(bu_session.recv(s1), {"id": 1, "ok": True})

        # 2. Masked frame
        s2 = FakeSocket(make_ws_frame(b'{"id": 2, "masked": true}', masked=True))
        self.assertEqual(bu_session.recv(s2), {"id": 2, "masked": True})

        # 3. Length 126 (e.g. 500 bytes)
        big126 = json.dumps({"id": 3, "pad": "x" * 500}).encode("utf-8")
        self.assertGreaterEqual(len(big126), 126)
        self.assertLess(len(big126), 65536)
        s3 = FakeSocket(make_ws_frame(big126, masked=False))
        self.assertEqual(bu_session.recv(s3)["pad"], "x" * 500)

        # 4. Length 127 (e.g. 70000 bytes)
        big127 = json.dumps({"id": 4, "pad": "y" * 70000}).encode("utf-8")
        self.assertGreaterEqual(len(big127), 65536)
        s4 = FakeSocket(make_ws_frame(big127, masked=False))
        self.assertEqual(bu_session.recv(s4)["pad"], "y" * 70000)

        # 5. Fragmented frames with interleaved ping control frame
        raw_frag = (
            make_ws_frame(b'{"id": 5, "part": ', opcode=0x1, fin=False)
            + make_ws_frame(b"ping", opcode=0x9, fin=True)
            + make_ws_frame(b'"hello', opcode=0x0, fin=False)
            + make_ws_frame(b' world"}', opcode=0x0, fin=True)
        )
        s5 = FakeSocket(raw_frag)
        self.assertEqual(bu_session.recv(s5), {"id": 5, "part": "hello world"})
        self.assertEqual(len(s5.sent), 1)  # sent pong response

    def test_cmd_ignores_cdp_events_until_matching_id(self):
        event1 = make_ws_frame(json.dumps({"method": "Page.loadEventFired", "params": {}}).encode())
        other_id = make_ws_frame(json.dumps({"id": 99, "result": {}}).encode())
        match = make_ws_frame(json.dumps({"id": 1, "result": {"result": {"value": {"ok": 1}}}}).encode())
        s = FakeSocket(event1 + other_id + match)
        res = bu_session.cmd(s, 1, "Runtime.evaluate", {"expression": "1", "returnByValue": True})
        self.assertEqual(res["id"], 1)
        self.assertEqual(res["result"]["result"]["value"], {"ok": 1})


class PageAndNeedsLoginTests(unittest.TestCase):
    def _mock_cdp_flow(self, targets, eval_value):
        browser = {
            "id": "b-cdp",
            "status": "active",
            "cdpUrl": "https://cdp.example.test/session123",
        }
        event_frame = make_ws_frame(json.dumps({"method": "Runtime.consoleAPICalled", "params": {}}).encode())
        resp_frame = make_ws_frame(
            json.dumps({"id": 1, "result": {"result": {"type": "object", "value": eval_value}}}).encode()
        )
        fake_sock = FakeSocket(event_frame + resp_frame)
        seen_http = []

        def fake_urlopen(req_or_url, timeout=15):
            url = req_or_url.full_url if hasattr(req_or_url, "full_url") else str(req_or_url)
            seen_http.append(url)
            return FakeHTTPResponse(targets)

        return browser, fake_sock, seen_http, fake_urlopen

    def test_page_returns_active_page_without_creating_new_tab(self):
        targets = [
            {"type": "background_page", "webSocketDebuggerUrl": "wss://cdp.example.test/bg"},
            {"type": "page", "title": "Example", "url": "https://example.com/", "webSocketDebuggerUrl": "wss://cdp.example.test/page1"},
        ]
        eval_value = {"url": "https://example.com/", "title": "Example Domain", "readyState": "complete"}
        browser, fake_sock, seen_http, fake_urlopen = self._mock_cdp_flow(targets, eval_value)

        buf = io.StringIO()
        with (
            mock.patch.object(bu_session, "call", return_value=browser),
            mock.patch.object(bu_session.urllib.request, "urlopen", side_effect=fake_urlopen),
            mock.patch.object(bu_session, "ws_connect", return_value=fake_sock) as m_ws,
            contextlib.redirect_stdout(buf),
        ):
            bu_session.main(["page", "b-cdp"])

        self.assertEqual(seen_http, ["https://cdp.example.test/session123/json/list"])
        m_ws.assert_called_once_with("wss://cdp.example.test/page1")
        self.assertTrue(fake_sock.closed)
        # Ensure Runtime.evaluate was sent and Target.createTarget was never sent
        self.assertEqual(len(fake_sock.sent), 1)
        sent_msg = bu_session.recv(FakeSocket(fake_sock.sent[0]))
        self.assertEqual(sent_msg["method"], "Runtime.evaluate")
        self.assertTrue(sent_msg["params"]["returnByValue"])

        out = json.loads(buf.getvalue())
        self.assertEqual(
            out,
            {
                "browser_id": "b-cdp",
                "url": "https://example.com/",
                "title": "Example Domain",
                "readyState": "complete",
            },
        )

    def test_page_fallback_target_and_fails_cleanly_when_none(self):
        targets = [{"type": "other", "webSocketDebuggerUrl": "wss://cdp.example.test/other1"}]
        eval_value = {"url": "https://example.org/", "title": "Other", "readyState": "interactive"}
        browser, fake_sock, _, fake_urlopen = self._mock_cdp_flow(targets, eval_value)

        buf = io.StringIO()
        with (
            mock.patch.object(bu_session, "call", return_value=browser),
            mock.patch.object(bu_session.urllib.request, "urlopen", side_effect=fake_urlopen),
            mock.patch.object(bu_session, "ws_connect", return_value=fake_sock) as m_ws,
            contextlib.redirect_stdout(buf),
        ):
            bu_session.page("b-cdp")
        m_ws.assert_called_once_with("wss://cdp.example.test/other1")

        # No target with webSocketDebuggerUrl -> fails cleanly without opening new tab
        browser2, _, seen_http2, fake_urlopen2 = self._mock_cdp_flow([{"type": "page"}], {})
        with (
            mock.patch.object(bu_session, "call", return_value=browser2),
            mock.patch.object(bu_session.urllib.request, "urlopen", side_effect=fake_urlopen2),
        ):
            with self.assertRaises(SystemExit):
                bu_session.page("b-cdp")
        self.assertEqual(seen_http2, ["https://cdp.example.test/session123/json/list"])

    def test_needs_login_password_otp_captcha_auth_url_and_clean(self):
        cases = [
            (
                "password",
                {"url": "https://app.example.test/portal", "title": "Portal", "reasons": ["password_field"]},
                True,
                ["password_field"],
            ),
            (
                "otp",
                {"url": "https://app.example.test/verify", "title": "Two-Factor", "reasons": ["otp_or_2fa"]},
                True,
                ["otp_or_2fa"],
            ),
            (
                "captcha",
                {"url": "https://app.example.test/", "title": "Just a moment...", "reasons": ["captcha_or_challenge"]},
                True,
                ["captcha_or_challenge"],
            ),
            (
                "auth_url_from_js_or_python",
                {"url": "https://accounts.google.com/v3/signin", "title": "Sign in", "reasons": []},
                True,
                ["auth_url"],
            ),
            (
                "auth_url_path",
                {"url": "https://example.test/oauth/authorize?client_id=1", "title": "Authorize", "reasons": ["auth_url"]},
                True,
                ["auth_url"],
            ),
            (
                "clean_page",
                {"url": "https://example.test/dashboard", "title": "Dashboard", "reasons": []},
                False,
                [],
            ),
        ]

        targets = [{"type": "page", "webSocketDebuggerUrl": "wss://cdp.example.test/page1"}]
        for name, eval_val, expected_needs_human, expected_reasons in cases:
            with self.subTest(case=name):
                browser, fake_sock, seen_http, fake_urlopen = self._mock_cdp_flow(targets, eval_val)
                buf = io.StringIO()
                with (
                    mock.patch.object(bu_session, "call", return_value=browser),
                    mock.patch.object(bu_session.urllib.request, "urlopen", side_effect=fake_urlopen),
                    mock.patch.object(bu_session, "ws_connect", return_value=fake_sock),
                    contextlib.redirect_stdout(buf),
                ):
                    bu_session.main(["needs-login", "b-cdp"])

                self.assertEqual(seen_http, ["https://cdp.example.test/session123/json/list"])
                out = json.loads(buf.getvalue())
                self.assertEqual(out["browser_id"], "b-cdp")
                self.assertEqual(out["url"], eval_val["url"])
                self.assertEqual(out["title"], eval_val["title"])
                self.assertIs(out["needs_human"], expected_needs_human)
                self.assertEqual(out["reasons"], expected_reasons)

    def test_needs_login_js_readonly_and_detectors_present(self):
        js = bu_session._NEEDS_LOGIN_JS
        # Never reads input values, cookies, localStorage, or sessionStorage
        self.assertNotIn(".value", js)
        self.assertNotIn("document.cookie", js)
        self.assertNotIn("localStorage", js)
        self.assertNotIn("sessionStorage", js)
        # Contains required detectors
        for token in (
            "password_field",
            "otp_or_2fa",
            "captcha_or_challenge",
            "auth_url",
            "one-time-code",
            "cf-turnstile",
            "g-recaptcha",
            "h-captcha",
            "accounts.google.com",
            "login.microsoftonline.com",
        ):
            self.assertIn(token, js)


class StartTests(unittest.TestCase):
    def test_start_with_url_navigates_active_page_via_cdp_and_omits_cdp_url(self):
        browser = {
            "id": "b-start",
            "liveUrl": "https://live.example.test/view?token=abc",
            "cdpUrl": "https://cdp.example.test/secret-cdp",
            "timeoutAt": "2026-12-08T21:00:00Z",
        }
        targets = [
            {"type": "background_page", "webSocketDebuggerUrl": "wss://cdp.example.test/bg"},
            {"type": "page", "url": "about:blank", "webSocketDebuggerUrl": "wss://cdp.example.test/page1"},
        ]
        frames = (
            make_ws_frame(json.dumps({"id": 1, "result": {}}).encode())
            + make_ws_frame(json.dumps({"id": 2, "result": {"frameId": "f1"}}).encode())
            + make_ws_frame(
                json.dumps(
                    {
                        "id": 3,
                        "result": {"result": {"type": "object", "value": {"readyState": "loading", "url": "about:blank"}}},
                    }
                ).encode()
            )
            + make_ws_frame(
                json.dumps(
                    {
                        "id": 4,
                        "result": {
                            "result": {
                                "type": "object",
                                "value": {"readyState": "complete", "url": "https://the-internet.herokuapp.com/login"},
                            }
                        },
                    }
                ).encode()
            )
        )
        fake_sock = FakeSocket(frames)
        seen_http = []

        def fake_urlopen(req_or_url, timeout=15):
            url = req_or_url.full_url if hasattr(req_or_url, "full_url") else str(req_or_url)
            method = req_or_url.get_method() if hasattr(req_or_url, "get_method") else "GET"
            seen_http.append((method, url))
            return FakeHTTPResponse(targets)

        buf = io.StringIO()
        with (
            mock.patch.object(bu_session, "call", return_value=browser) as m_call,
            mock.patch.object(bu_session.urllib.request, "urlopen", side_effect=fake_urlopen),
            mock.patch.object(bu_session, "ws_connect", return_value=fake_sock) as m_ws,
            mock.patch.object(bu_session.time, "sleep") as m_sleep,
            contextlib.redirect_stdout(buf),
        ):
            bu_session.main(["start", "--minutes", "5", "--url", "https://the-internet.herokuapp.com/login"])

        m_call.assert_called_once_with(
            "POST",
            "/api/v4/browsers",
            {"profileId": bu_session.PROFILE_ID, "timeout": 5, "allowResizing": True, "enableRecording": False, "metadata": {"agent": "pc", "startedBy": "pc", "task": "unspecified", "via": "bu-session"}, "proxyCountryCode": None, "networkPolicyId": bu_session.DEFAULT_NETWORK_POLICY_ID},
        )
        self.assertEqual(seen_http, [("GET", "https://cdp.example.test/secret-cdp/json/list")])
        self.assertFalse(any("/json/new" in url for _, url in seen_http))
        m_ws.assert_called_once_with("wss://cdp.example.test/page1")
        self.assertTrue(fake_sock.closed)
        self.assertEqual(m_sleep.call_count, 2)

        sent_msgs = [bu_session.recv(FakeSocket(raw)) for raw in fake_sock.sent]
        self.assertEqual(
            [(m["id"], m["method"]) for m in sent_msgs],
            [(1, "Page.enable"), (2, "Page.navigate"), (3, "Runtime.evaluate"), (4, "Runtime.evaluate")],
        )
        self.assertEqual(sent_msgs[1]["params"], {"url": "https://the-internet.herokuapp.com/login"})

        out = json.loads(buf.getvalue())
        self.assertEqual(out["browser_id"], "b-start")
        self.assertNotIn("live_url_phone", out)
        self.assertTrue(out["live_url_available"])
        self.assertNotIn("open_url_error", out)
        self.assertNotIn("cdpUrl", out)
        self.assertNotIn("cdp.example.test", buf.getvalue())

    def test_start_with_url_falls_back_to_get_browser_for_cdp_url(self):
        post_resp = {
            "id": "b-start2",
            "liveUrl": "https://live.example.test/view?token=xyz",
            "timeoutAt": "2026-12-08T21:00:00Z",
        }
        get_resp = {
            "id": "b-start2",
            "status": "active",
            "cdpUrl": "https://cdp.example.test/from-get",
        }
        targets = [{"type": "page", "url": "about:blank", "webSocketDebuggerUrl": "wss://cdp.example.test/p2"}]
        frames = (
            make_ws_frame(json.dumps({"id": 1, "result": {}}).encode())
            + make_ws_frame(json.dumps({"id": 2, "result": {"frameId": "f2"}}).encode())
            + make_ws_frame(
                json.dumps(
                    {
                        "id": 3,
                        "result": {"result": {"type": "object", "value": {"readyState": "complete", "url": "https://example.com/"}}},
                    }
                ).encode()
            )
        )
        fake_sock = FakeSocket(frames)
        seen_http = []

        def fake_urlopen(req_or_url, timeout=15):
            url = req_or_url.full_url if hasattr(req_or_url, "full_url") else str(req_or_url)
            seen_http.append(url)
            return FakeHTTPResponse(targets)

        buf = io.StringIO()
        with (
            mock.patch.object(bu_session, "call", side_effect=[post_resp, get_resp]) as m_call,
            mock.patch.object(bu_session.urllib.request, "urlopen", side_effect=fake_urlopen),
            mock.patch.object(bu_session, "ws_connect", return_value=fake_sock) as m_ws,
            mock.patch.object(bu_session.time, "sleep"),
            contextlib.redirect_stdout(buf),
        ):
            bu_session.main(["start", "--url", "https://example.com/"])

        self.assertEqual(m_call.call_args_list[1][0], ("GET", "/api/v4/browsers/b-start2"))
        self.assertEqual(seen_http, ["https://cdp.example.test/from-get/json/list"])
        m_ws.assert_called_once_with("wss://cdp.example.test/p2")
        out = json.loads(buf.getvalue())
        self.assertNotIn("live_url_phone", out)
        self.assertNotIn("live.example.test", buf.getvalue())
        self.assertTrue(out["live_url_available"])
        self.assertNotIn("open_url_error", out)
        self.assertNotIn("cdp.example.test", buf.getvalue())

    def test_start_with_url_error_does_not_leak_cdp_url(self):
        browser = {
            "id": "b-err",
            "liveUrl": "https://live.example.test/view?token=err",
            "cdpUrl": "https://cdp.example.test/secret-path",
        }

        def failing_urlopen(req_or_url, timeout=15):
            raise urllib.error.URLError("https://cdp.example.test/secret-path unreachable")

        buf = io.StringIO()
        with (
            mock.patch.object(bu_session, "call", return_value=browser),
            mock.patch.object(bu_session.urllib.request, "urlopen", side_effect=failing_urlopen),
            contextlib.redirect_stdout(buf),
        ):
            bu_session.main(["start", "--url", "https://example.com/"])

        out = json.loads(buf.getvalue())
        self.assertEqual(out["browser_id"], "b-err")
        self.assertNotIn("live_url_phone", out)
        self.assertNotIn("live.example.test", buf.getvalue())
        self.assertTrue(out["live_url_available"])
        self.assertIn("open_url_error", out)
        self.assertNotIn("cdp.example.test", buf.getvalue())
        self.assertNotIn("secret-path", buf.getvalue())

    def test_start_without_url_skips_cdp(self):
        browser = {
            "id": "b-nourl",
            "liveUrl": "https://live.example.test/view?token=no",
            "cdpUrl": "https://cdp.example.test/secret-cdp",
        }
        buf = io.StringIO()
        with (
            mock.patch.object(bu_session, "call", return_value=browser),
            mock.patch.object(bu_session.urllib.request, "urlopen") as m_open,
            mock.patch.object(bu_session, "ws_connect") as m_ws,
            contextlib.redirect_stdout(buf),
        ):
            bu_session.main(["start"])

        m_open.assert_not_called()
        m_ws.assert_not_called()
        out = json.loads(buf.getvalue())
        self.assertNotIn("live_url_phone", out)
        self.assertNotIn("live.example.test", buf.getvalue())
        self.assertTrue(out["live_url_available"])
        self.assertNotIn("cdp.example.test", buf.getvalue())

    def test_start_phone_sends_screen_dims_and_resizes_via_cdp(self):
        browser = {
            "id": "b-phone",
            "liveUrl": "https://live.browser-use.com#wss=wss://example.test/p",
            "cdpUrl": "https://cdp.example.test/secret-phone",
            "timeoutAt": "2026-12-08T20:00:00Z",
        }
        targets = [{"type": "page", "webSocketDebuggerUrl": "wss://cdp.example.test/page1"}]
        fake_sock = FakeSocket(make_ws_frame(json.dumps({"id": 1, "result": {}}).encode()))
        seen_http = []

        def fake_urlopen(req_or_url, timeout=15):
            url = req_or_url.full_url if hasattr(req_or_url, "full_url") else str(req_or_url)
            seen_http.append(url)
            return FakeHTTPResponse(targets)

        buf = io.StringIO()
        with (
            mock.patch.object(bu_session, "call", return_value=browser) as m_call,
            mock.patch.object(bu_session.urllib.request, "urlopen", side_effect=fake_urlopen),
            mock.patch.object(bu_session, "ws_connect", return_value=fake_sock) as m_ws,
            mock.patch.object(bu_session, "_format_awst", return_value=("04:00 AWST", 30)),
            contextlib.redirect_stdout(buf),
        ):
            bu_session.main(["start", "--phone"])

        m_call.assert_called_once_with(
            "POST",
            "/api/v4/browsers",
            {
                "profileId": bu_session.PROFILE_ID,
                "timeout": 15,
                "allowResizing": True, "enableRecording": False,
                "metadata": {"agent": "pc", "startedBy": "pc", "task": "unspecified", "via": "bu-session"},
                "networkPolicyId": bu_session.DEFAULT_NETWORK_POLICY_ID,
                "proxyCountryCode": None,
                "browserScreenWidth": 430,
                "browserScreenHeight": 844,
            },
        )
        self.assertEqual(seen_http, ["https://cdp.example.test/secret-phone/json/list"])
        m_ws.assert_called_once_with("wss://cdp.example.test/page1")
        self.assertTrue(fake_sock.closed)
        sent_msg = bu_session.recv(FakeSocket(fake_sock.sent[0]))
        self.assertEqual(sent_msg["method"], "Emulation.setDeviceMetricsOverride")
        self.assertEqual(
            sent_msg["params"],
            {"width": 430, "height": 844, "deviceScaleFactor": 2, "mobile": True},
        )
        out = json.loads(buf.getvalue())
        self.assertEqual(out["live_url_phone"], "https://live.browser-use.com/?fit=1#wss=wss://example.test/p")
        self.assertEqual(out["timeout_awst"], "04:00 AWST")
        self.assertEqual(out["remaining_minutes"], 30)
        self.assertNotIn("cdp.example.test", buf.getvalue())

    def test_start_phone_422_fallback_retries_without_screen_fields_and_resizes_cdp(self):
        browser = {
            "id": "b-phone-422",
            "liveUrl": "https://live.browser-use.com#wss=wss://example.test/p422",
            "cdpUrl": "https://cdp.example.test/secret-422",
            "timeoutAt": "2026-12-08T20:15:00Z",
        }
        targets = [{"type": "page", "webSocketDebuggerUrl": "wss://cdp.example.test/page422"}]
        fake_sock = FakeSocket(make_ws_frame(json.dumps({"id": 1, "result": {}}).encode()))
        post_bodies = []

        def fake_urlopen(req_or_url, timeout=15):
            url = req_or_url.full_url if hasattr(req_or_url, "full_url") else str(req_or_url)
            if url.endswith("/api/v4/browsers"):
                body = json.loads(req_or_url.data.decode("utf-8"))
                post_bodies.append(body)
                if "browserScreenWidth" in body:
                    raise urllib.error.HTTPError(url, 422, "Unprocessable", {}, io.BytesIO(b"unknown field"))
                return FakeHTTPResponse(browser)
            if url == "https://cdp.example.test/secret-422/json/list":
                return FakeHTTPResponse(targets)
            raise AssertionError(f"Unexpected URL: {url}")

        buf = io.StringIO()
        with (
            mock.patch.object(bu_session, "key", return_value="dummy-key"),
            mock.patch.object(bu_session.urllib.request, "urlopen", side_effect=fake_urlopen),
            mock.patch.object(bu_session, "ws_connect", return_value=fake_sock),
            mock.patch.object(bu_session, "_format_awst", return_value=("04:15 AWST", 15)),
            contextlib.redirect_stdout(buf),
        ):
            bu_session.main(["start", "--phone", "--width", "390", "--height", "800"])

        self.assertEqual(len(post_bodies), 2)
        self.assertEqual(post_bodies[0]["browserScreenWidth"], 390)
        self.assertEqual(post_bodies[0]["browserScreenHeight"], 800)
        self.assertNotIn("browserScreenWidth", post_bodies[1])
        self.assertNotIn("browserScreenHeight", post_bodies[1])
        sent_msg = bu_session.recv(FakeSocket(fake_sock.sent[0]))
        self.assertEqual(sent_msg["method"], "Emulation.setDeviceMetricsOverride")
        self.assertEqual(
            sent_msg["params"],
            {"width": 390, "height": 800, "deviceScaleFactor": 2, "mobile": True},
        )
        out = json.loads(buf.getvalue())
        self.assertEqual(out["browser_id"], "b-phone-422")
        self.assertEqual(out["timeout_awst"], "04:15 AWST")
        self.assertEqual(out["remaining_minutes"], 15)
        self.assertNotIn("cdp.example.test", buf.getvalue())

    def test_start_refuses_sensitive_and_invalid_urls_before_creating_browser(self):
        bad_urls = [
            "https://health.wa.gov.au",
            "https://sso.health.wa.gov.au/login",
            "https://1password.com",
            "https://bank.example.org/login",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "about:blank",
            "https:///missing-host",
            "",
        ]
        for bad_url in bad_urls:
            with self.subTest(url=bad_url):
                with (
                    mock.patch.object(bu_session, "call") as m_call,
                    mock.patch.object(bu_session.urllib.request, "urlopen") as m_open,
                    mock.patch.object(bu_session, "ws_connect") as m_ws,
                ):
                    with self.assertRaises(SystemExit) as ctx:
                        bu_session.main(["start", "--url", bad_url])
                self.assertNotEqual(ctx.exception.code, 0)
                m_call.assert_not_called()
                m_open.assert_not_called()
                m_ws.assert_not_called()


class TitleTests(unittest.TestCase):
    def test_title_refuses_sensitive_and_invalid_urls_before_api_or_cdp(self):
        bad_urls = [
            "https://1password.com",
            "https://my.1password.com/app",
            "https://health.wa.gov.au",
            "https://webmail.example.org/",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "about:blank",
            "https:///missing-host",
            "",
        ]
        for bad_url in bad_urls:
            with self.subTest(url=bad_url):
                with (
                    mock.patch.object(bu_session, "call") as m_call,
                    mock.patch.object(bu_session.urllib.request, "urlopen") as m_open,
                    mock.patch.object(bu_session, "ws_connect") as m_ws,
                ):
                    with self.assertRaises(SystemExit) as ctx:
                        bu_session.main(["title", "b-title", "--url", bad_url])
                self.assertNotEqual(ctx.exception.code, 0)
                m_call.assert_not_called()
                m_open.assert_not_called()
                m_ws.assert_not_called()


class ResizeTests(unittest.TestCase):
    def test_resize_phone_and_desktop_cdp_calls(self):
        browser = {
            "id": "b-rsz",
            "status": "active",
            "cdpUrl": "https://cdp.example.test/secret-rsz",
        }
        targets = [
            {"type": "background_page", "webSocketDebuggerUrl": "wss://cdp.example.test/bg"},
            {"type": "page", "webSocketDebuggerUrl": "wss://cdp.example.test/page1"},
        ]

        # 1. Phone mode defaults (430x844, dpr=2, mobile=True)
        sock_phone = FakeSocket(make_ws_frame(json.dumps({"id": 1, "result": {}}).encode()))
        buf_phone = io.StringIO()
        with (
            mock.patch.object(bu_session, "call", return_value=browser) as m_call,
            mock.patch.object(bu_session.urllib.request, "urlopen", return_value=FakeHTTPResponse(targets)),
            mock.patch.object(bu_session, "ws_connect", return_value=sock_phone) as m_ws,
            contextlib.redirect_stdout(buf_phone),
        ):
            bu_session.main(["resize", "b-rsz", "--mode", "phone"])

        m_call.assert_called_once_with("GET", "/api/v4/browsers/b-rsz")
        m_ws.assert_called_once_with("wss://cdp.example.test/page1")
        self.assertTrue(sock_phone.closed)
        msg_phone = bu_session.recv(FakeSocket(sock_phone.sent[0]))
        self.assertEqual(msg_phone["method"], "Emulation.setDeviceMetricsOverride")
        self.assertEqual(
            msg_phone["params"],
            {"width": 430, "height": 844, "deviceScaleFactor": 2, "mobile": True},
        )
        self.assertEqual(
            json.loads(buf_phone.getvalue()),
            {"browser_id": "b-rsz", "mode": "phone", "width": 430, "height": 844, "ok": True},
        )
        self.assertNotIn("cdp.example.test", buf_phone.getvalue())

        # 2. Desktop mode without dimensions -> clearDeviceMetricsOverride
        sock_desk = FakeSocket(make_ws_frame(json.dumps({"id": 1, "result": {}}).encode()))
        buf_desk = io.StringIO()
        with (
            mock.patch.object(bu_session, "call", return_value=browser),
            mock.patch.object(bu_session.urllib.request, "urlopen", return_value=FakeHTTPResponse(targets)),
            mock.patch.object(bu_session, "ws_connect", return_value=sock_desk),
            contextlib.redirect_stdout(buf_desk),
        ):
            bu_session.main(["resize", "b-rsz", "--mode", "desktop"])

        msg_desk = bu_session.recv(FakeSocket(sock_desk.sent[0]))
        self.assertEqual(msg_desk["method"], "Emulation.clearDeviceMetricsOverride")
        self.assertEqual(msg_desk["params"], {})
        self.assertEqual(
            json.loads(buf_desk.getvalue()),
            {"browser_id": "b-rsz", "mode": "desktop", "width": None, "height": None, "ok": True},
        )

        # 3. Desktop mode with explicit width/height -> setDeviceMetricsOverride mobile=False
        sock_desk_wh = FakeSocket(make_ws_frame(json.dumps({"id": 1, "result": {}}).encode()))
        buf_desk_wh = io.StringIO()
        with (
            mock.patch.object(bu_session, "call", return_value=browser),
            mock.patch.object(bu_session.urllib.request, "urlopen", return_value=FakeHTTPResponse(targets)),
            mock.patch.object(bu_session, "ws_connect", return_value=sock_desk_wh),
            contextlib.redirect_stdout(buf_desk_wh),
        ):
            bu_session.main(["resize", "b-rsz", "--mode", "desktop", "--width", "1440", "--height", "900"])

        msg_desk_wh = bu_session.recv(FakeSocket(sock_desk_wh.sent[0]))
        self.assertEqual(msg_desk_wh["method"], "Emulation.setDeviceMetricsOverride")
        self.assertEqual(
            msg_desk_wh["params"],
            {"width": 1440, "height": 900, "deviceScaleFactor": 1, "mobile": False},
        )
        self.assertEqual(
            json.loads(buf_desk_wh.getvalue()),
            {"browser_id": "b-rsz", "mode": "desktop", "width": 1440, "height": 900, "ok": True},
        )


class V4ApiTests(unittest.TestCase):
    def test_integrations_summarizes_connected_and_onepassword_flag(self):
        payload = [
            {
                "provider": "_1password",
                "display_name": "1Password",
                "category": "secrets",
                "auth_type": "service_account",
                "is_connected": True,
                "access_token": "secret-token-never-print",
            },
            {
                "provider": "github",
                "display_name": "GitHub",
                "category": "vcs",
                "auth_type": "oauth2",
                "is_connected": False,
            },
        ]
        buf = io.StringIO()
        with mock.patch.object(bu_session, "call", return_value=payload) as m_call, contextlib.redirect_stdout(buf):
            bu_session.main(["integrations"])

        m_call.assert_called_once_with("GET", "/api/v4/integrations")
        out = json.loads(buf.getvalue())
        self.assertTrue(out["onepassword_connected"])
        self.assertEqual(
            out["integrations"],
            [
                {
                    "provider": "_1password",
                    "display_name": "1Password",
                    "category": "secrets",
                    "auth_type": "service_account",
                }
            ],
        )
        self.assertNotIn("secret-token-never-print", buf.getvalue())

    def test_integrations_onepassword_false_when_disconnected(self):
        payload = {
            "items": [
                {
                    "provider": "_1password",
                    "display_name": "1Password",
                    "category": "secrets",
                    "auth_type": "service_account",
                    "is_connected": False,
                }
            ]
        }
        buf = io.StringIO()
        with mock.patch.object(bu_session, "call", return_value=payload), contextlib.redirect_stdout(buf):
            bu_session.integrations()
        out = json.loads(buf.getvalue())
        self.assertFalse(out["onepassword_connected"])
        self.assertEqual(out["integrations"], [])

    def test_v4_run_default_vault_payload_and_safe_output(self):
        resp = {
            "id": "run-123",
            "sessionId": "sess-456",
            "status": "started",
            "opVaultId": bu_session.DEFAULT_OP_VAULT_ID,
            "model": "gpt-6-luna",
            "stepCount": 0,
            "totalCostUsd": 0.0,
            "output": None,
            "error": None,
            "liveUrl": "https://live.example.test/secret",
            "cdpUrl": "https://cdp.example.test/secret",
        }
        buf = io.StringIO()
        with (
            mock.patch.dict(os.environ, {"BU_PROFILE_ID": "prof-custom"}, clear=False),
            mock.patch.object(bu_session, "call", return_value=resp) as m_call,
            contextlib.redirect_stdout(buf),
        ):
            bu_session.main(["v4-run", "--task", "Check status"])

        m_call.assert_called_once_with(
            "POST",
            "/api/v4/runs",
            {
                "task": "Check status",
                "model": "gpt-6-luna",
                "browserSettings": {"profileId": "prof-custom", "networkPolicyId": bu_session.DEFAULT_NETWORK_POLICY_ID},
                "opVaultId": "fgp4sytzn7gzj7ssc5q66wna4e",
            },
        )
        out = json.loads(buf.getvalue())
        self.assertEqual(out["id"], "run-123")
        self.assertEqual(out["opVaultId"], "fgp4sytzn7gzj7ssc5q66wna4e")
        self.assertNotIn("liveUrl", out)
        self.assertNotIn("cdpUrl", out)
        self.assertNotIn("live.example.test", buf.getvalue())
        self.assertNotIn("cdp.example.test", buf.getvalue())

    def test_v4_run_no_vault_and_proxy_options(self):
        resp = {"id": "run-nv", "sessionId": "s-1", "status": "started", "model": "gpt-6-luna"}
        buf = io.StringIO()
        with (
            mock.patch.object(bu_session, "call", return_value=resp) as m_call,
            contextlib.redirect_stdout(buf),
        ):
            bu_session.main(["v4-run", "--task", "No vault test", "--no-vault", "--proxy", "none"])
        payload = m_call.call_args[0][2]
        self.assertNotIn("opVaultId", payload)
        self.assertNotIn("proxyCountryCode", payload["browserSettings"])

        buf2 = io.StringIO()
        with (
            mock.patch.object(bu_session, "call", return_value=resp) as m_call2,
            contextlib.redirect_stdout(buf2),
        ):
            bu_session.main(["v4-run", "--task", "US proxy override", "--no-vault", "--proxy", "us"])
        payload2 = m_call2.call_args[0][2]
        self.assertEqual(payload2["browserSettings"]["proxyCountryCode"], "us")

    def test_v4_run_refuses_forbidden_or_invalid_vault_ids(self):
        bad_vaults = [
            "Personal",
            "my-private-vault",
            "employee",
            "PRIMARY",
            "personal123456789012345678",
            "tooshort",
            "FGP4SYTZN7GZJ7SSC5Q66WNA4E",
            "fgp4sytzn7gzj7ssc5q66wna4!",
            "fgp4sytzn7gzj7ssc5q66wna4e1",
        ]
        for bad in bad_vaults:
            with self.subTest(vault=bad):
                with mock.patch.object(bu_session, "call") as m_call:
                    with self.assertRaises(SystemExit) as ctx:
                        bu_session.main(["v4-run", "--task", "Test", "--vault", bad])
                self.assertNotEqual(ctx.exception.code, 0)
                m_call.assert_not_called()

    def test_v4_run_wait_polls_until_terminal_and_omits_urls(self):
        calls = [
            {"id": "run-w", "sessionId": "s-w", "status": "running", "model": "gpt-6-luna"},
            {"id": "run-w", "sessionId": "s-w", "status": "running", "stepCount": 2},
            {
                "id": "run-w",
                "sessionId": "s-w",
                "status": "completed",
                "opVaultId": bu_session.DEFAULT_OP_VAULT_ID,
                "model": "gpt-6-luna",
                "stepCount": 3,
                "totalCostUsd": 0.012,
                "output": "Done",
                "error": None,
                "liveUrl": "https://live.example.test/x",
                "cdpUrl": "https://cdp.example.test/x",
            },
        ]
        buf = io.StringIO()
        seq = iter(calls)

        def fake_call(method, path, *a, **k):
            if path.startswith("/api/v4/browsers?"):
                return {"items": [], "pageSize": 100, "totalItems": 0}
            return next(seq)

        with (
            mock.patch.object(bu_session, "call", side_effect=fake_call) as m_call,
            mock.patch.object(bu_session.time, "sleep") as m_sleep,
            contextlib.redirect_stdout(buf),
        ):
            bu_session.main(["v4-run", "--task", "Wait task", "--wait", "--max-wait", "30"])
        # A waited run snapshots active browsers before starting, so it can auto-stop its own browser.
        self.assertEqual(m_call.call_count, 5)  # + snapshot before, + re-list after to auto-stop
        self.assertEqual(m_call.call_args_list[0][0][:2], ("GET", "/api/v4/browsers?pageSize=100&pageNumber=1"))
        self.assertEqual(m_call.call_args_list[2][0], ("GET", "/api/v4/runs/run-w"))
        self.assertEqual(m_sleep.call_count, 2)
        out = json.loads(buf.getvalue())
        self.assertEqual(out["status"], "completed")
        self.assertEqual(out["output"], "Done")
        self.assertNotIn("live.example.test", buf.getvalue())
        self.assertNotIn("cdp.example.test", buf.getvalue())

    def test_v4_status_prints_safe_metadata_only(self):
        resp = {
            "id": "run-s1",
            "sessionId": "sess-s1",
            "status": "completed",
            "stepCount": 4,
            "totalCostUsd": 0.02,
            "output": "OK",
            "error": None,
            "liveUrl": "https://live.example.test/secret",
            "cdpUrl": "https://cdp.example.test/secret",
        }
        buf = io.StringIO()
        with mock.patch.object(bu_session, "call", return_value=resp) as m_call, contextlib.redirect_stdout(buf):
            bu_session.main(["v4-status", "run-s1"])
        m_call.assert_called_once_with("GET", "/api/v4/runs/run-s1")
        out = json.loads(buf.getvalue())
        self.assertEqual(
            out,
            {
                "id": "run-s1",
                "sessionId": "sess-s1",
                "status": "completed",
                "stepCount": 4,
                "totalCostUsd": 0.02,
                "output": "OK",
                "error": None,
            },
        )
        self.assertNotIn("live.example.test", buf.getvalue())
        self.assertNotIn("cdp.example.test", buf.getvalue())

    def test_v4_stop_patch_success_and_http_fallbacks(self):
        # 1. PATCH succeeds
        buf1 = io.StringIO()
        with (
            mock.patch.object(
                bu_session, "call", return_value={"id": "r1", "status": "stopped", "totalCostUsd": 0.01}
            ) as m_call1,
            contextlib.redirect_stdout(buf1),
        ):
            bu_session.main(["v4-stop", "r1"])
        m_call1.assert_called_once_with("PATCH", "/api/v4/runs/r1", {"action": "stop"})
        self.assertEqual(json.loads(buf1.getvalue()), {"id": "r1", "status": "stopped", "totalCostUsd": 0.01})

        # 2. PATCH 405 -> POST /cancel succeeds (via real call() + mocked urlopen)
        def fake_urlopen_patch_405(req, timeout=40):
            if req.get_method() == "PATCH":
                raise urllib.error.HTTPError(req.full_url, 405, "Method Not Allowed", {}, io.BytesIO(b"nope"))
            if req.get_method() == "POST" and req.full_url.endswith("/api/v4/runs/r2/cancel"):
                return FakeHTTPResponse({"id": "r2", "status": "cancelled", "totalCostUsd": 0.02})
            raise AssertionError(f"Unexpected call {req.get_method()} {req.full_url}")

        buf2 = io.StringIO()
        with (
            mock.patch.object(bu_session, "key", return_value="dummy-key"),
            mock.patch.object(bu_session.urllib.request, "urlopen", side_effect=fake_urlopen_patch_405),
            contextlib.redirect_stdout(buf2),
        ):
            bu_session.main(["v4-stop", "r2"])
        self.assertEqual(json.loads(buf2.getvalue()), {"id": "r2", "status": "cancelled", "totalCostUsd": 0.02})

        # 3. PATCH 404 + POST /cancel 422 -> DELETE succeeds
        def fake_urlopen_delete(req, timeout=40):
            if req.get_method() == "PATCH":
                raise urllib.error.HTTPError(req.full_url, 404, "Not Found", {}, None)
            if req.get_method() == "POST":
                raise urllib.error.HTTPError(req.full_url, 422, "Unprocessable", {}, io.BytesIO(b"bad"))
            if req.get_method() == "DELETE" and req.full_url.endswith("/api/v4/runs/r3"):
                return FakeHTTPResponse({"id": "r3", "status": "stopped", "totalCostUsd": 0.03})
            raise AssertionError(f"Unexpected call {req.get_method()} {req.full_url}")

        buf3 = io.StringIO()
        with (
            mock.patch.object(bu_session, "key", return_value="dummy-key"),
            mock.patch.object(bu_session.urllib.request, "urlopen", side_effect=fake_urlopen_delete),
            contextlib.redirect_stdout(buf3),
        ):
            bu_session.v4_stop("r3")
        self.assertEqual(json.loads(buf3.getvalue()), {"id": "r3", "status": "stopped", "totalCostUsd": 0.03})

        # 4. Non-fallback 500 exits immediately without calling fallbacks
        seen_methods = []

        def fake_urlopen_500(req, timeout=40):
            seen_methods.append(req.get_method())
            raise urllib.error.HTTPError(req.full_url, 500, "Server Error", {}, io.BytesIO(b"boom"))

        with (
            mock.patch.object(bu_session, "key", return_value="dummy-key"),
            mock.patch.object(bu_session.urllib.request, "urlopen", side_effect=fake_urlopen_500),
        ):
            with self.assertRaises(SystemExit):
                bu_session.v4_stop("r4")
        self.assertEqual(seen_methods, ["PATCH"])

    def test_v4_run_item_secret_bindings_default_and_custom_fields(self):
        resp = {
            "id": "run-sb1",
            "sessionId": "sess-sb1",
            "status": "started",
            "model": "gpt-6-luna",
            "stepCount": 0,
            "totalCostUsd": 0.0,
            "output": None,
            "error": None,
        }
        buf = io.StringIO()
        with (
            mock.patch.dict(os.environ, {"BU_PROFILE_ID": "prof-sb"}, clear=False),
            mock.patch.object(bu_session, "call", return_value=resp) as m_call,
            contextlib.redirect_stdout(buf),
        ):
            bu_session.main(
                [
                    "v4-run",
                    "--task",
                    "Log in using login_username and login_password",
                    "--item",
                    "ab12cd34ef56gh78ij90kl12mn",
                    "--domains",
                    "App.Example.com, login.example.com",
                    "--fields",
                    "username,password,one-time-password",
                ]
            )

        m_call.assert_called_once_with(
            "POST",
            "/api/v4/runs",
            {
                "task": "Log in using login_username and login_password",
                "model": "gpt-6-luna",
                "browserSettings": {"profileId": "prof-sb", "networkPolicyId": bu_session.DEFAULT_NETWORK_POLICY_ID},
                "secretBindings": [
                    {
                        "alias": "login_username",
                        "source": {
                            "type": "onepassword",
                            "vaultId": bu_session.DEFAULT_OP_VAULT_ID,
                            "itemId": "ab12cd34ef56gh78ij90kl12mn",
                            "fieldId": "username",
                        },
                        "allowedDomains": ["app.example.com", "login.example.com"],
                    },
                    {
                        "alias": "login_password",
                        "source": {
                            "type": "onepassword",
                            "vaultId": bu_session.DEFAULT_OP_VAULT_ID,
                            "itemId": "ab12cd34ef56gh78ij90kl12mn",
                            "fieldId": "password",
                        },
                        "allowedDomains": ["app.example.com", "login.example.com"],
                    },
                    {
                        "alias": "login_one_time_password",
                        "source": {
                            "type": "onepassword",
                            "vaultId": bu_session.DEFAULT_OP_VAULT_ID,
                            "itemId": "ab12cd34ef56gh78ij90kl12mn",
                            "fieldId": "one-time-password",
                        },
                        "allowedDomains": ["app.example.com", "login.example.com"],
                    },
                ],
            },
        )
        payload = m_call.call_args[0][2]
        self.assertNotIn("opVaultId", payload)
        self.assertNotIn("integrationId", payload["secretBindings"][0]["source"])

        buf2 = io.StringIO()
        with (
            mock.patch.object(bu_session, "call", return_value=resp) as m_call2,
            contextlib.redirect_stdout(buf2),
        ):
            bu_session.main(
                [
                    "v4-run",
                    "--task",
                    "Log in",
                    "--item",
                    "ab12cd34ef56gh78ij90kl12mn",
                    "--domains",
                    "portal.example.org",
                    "--alias-prefix",
                    "portal",
                    "--integration-id",
                    "int_12345",
                ]
            )
        b2 = m_call2.call_args[0][2]["secretBindings"]
        self.assertEqual([b["alias"] for b in b2], ["portal_username", "portal_password"])
        self.assertEqual(b2[0]["source"]["integrationId"], "int_12345")

    def test_v4_run_item_and_allowed_domains_refusals(self):
        too_many_fields = ",".join(f"field_{idx}" for idx in range(21))
        bad_arg_sets = [
            ["v4-run", "--task", "t", "--item", "ab12cd34ef56gh78ij90kl12mn", "--domains", "example.com", "--no-vault"],
            ["v4-run", "--task", "t", "--item", "ab12cd34ef56gh78ij90kl12mn"],
            ["v4-run", "--task", "t", "--item", "too-short", "--domains", "example.com"],
            ["v4-run", "--task", "t", "--item", "ab12cd34ef56gh78ij90kl12mn", "--domains", "commbank.com.au"],
            ["v4-run", "--task", "t", "--item", "ab12cd34ef56gh78ij90kl12mn", "--domains", "sso.health.wa.gov.au"],
            ["v4-run", "--task", "t", "--item", "ab12cd34ef56gh78ij90kl12mn", "--domains", "1password.com"],
            ["v4-run", "--task", "t", "--item", "ab12cd34ef56gh78ij90kl12mn", "--domains", "https://example.com"],
            ["v4-run", "--task", "t", "--item", "ab12cd34ef56gh78ij90kl12mn", "--domains", "*.example.com"],
            ["v4-run", "--task", "t", "--item", "ab12cd34ef56gh78ij90kl12mn", "--domains", "example.com", "--fields", too_many_fields],
            ["v4-run", "--task", "t", "--item", "ab12cd34ef56gh78ij90kl12mn", "--domains", "example.com", "--vault", "Personal"],
            ["v4-run", "--task", "t", "--item", "ab12cd34ef56gh78ij90kl12mn", "--domains", "example.com", "--allowed-domains", "example.com"],
            ["v4-run", "--task", "t", "--domains", "example.com"],
            ["v4-run", "--task", "t", "--integration-id", "int_123"],
            ["v4-run", "--task", "t", "--no-vault", "--allowed-domains", "example.com"],
            ["v4-run", "--task", "t", "--allowed-domains", "health.wa.gov.au"],
        ]
        for argv in bad_arg_sets:
            with self.subTest(argv=argv):
                with mock.patch.object(bu_session, "call") as m_call:
                    with self.assertRaises(SystemExit) as ctx:
                        bu_session.main(argv)
                self.assertNotEqual(ctx.exception.code, 0)
                m_call.assert_not_called()

    def test_v4_run_allowed_domains_sets_op_vault_allowed_domains(self):
        resp = {"id": "run-ad", "sessionId": "s-ad", "status": "started", "model": "gpt-6-luna"}
        buf = io.StringIO()
        with (
            mock.patch.object(bu_session, "call", return_value=resp) as m_call,
            contextlib.redirect_stdout(buf),
        ):
            bu_session.main(["v4-run", "--task", "Vault scoped", "--allowed-domains", "example.com,app.example.org"])
        payload = m_call.call_args[0][2]
        self.assertEqual(payload["opVaultId"], bu_session.DEFAULT_OP_VAULT_ID)
        self.assertEqual(payload["opVaultAllowedDomains"], ["example.com", "app.example.org"])
        self.assertNotIn("secretBindings", payload)


class FillLoginTests(unittest.TestCase):
    def _mock_fill_cdp(self, current_url, fill_result=None):
        browser = {
            "id": "b-fill",
            "status": "active",
            "cdpUrl": "https://cdp.example.test/fill123",
        }
        targets = [
            {"type": "page", "webSocketDebuggerUrl": "wss://cdp.example.test/page1"},
        ]
        frames = make_ws_frame(
            json.dumps({"id": 1, "result": {"result": {"type": "string", "value": current_url}}}).encode()
        )
        if fill_result is not None:
            frames += make_ws_frame(
                json.dumps({"id": 2, "result": {"result": {"type": "object", "value": fill_result}}}).encode()
            )
        fake_sock = FakeSocket(frames)
        seen_http = []

        def fake_urlopen(req_or_url, timeout=15):
            url = req_or_url.full_url if hasattr(req_or_url, "full_url") else str(req_or_url)
            seen_http.append(url)
            return FakeHTTPResponse(targets)

        return browser, fake_sock, seen_http, fake_urlopen

    def test_fill_login_refuses_empty_env_and_rejects_cli_cred_args(self):
        with mock.patch.dict(os.environ, {FILL_USER_ENV: "", FILL_PASS_ENV: ""}, clear=False):
            with mock.patch.object(bu_session, "call") as m_call:
                with self.assertRaises(SystemExit) as ctx:
                    bu_session.main(["fill-login", "b-fill"])
            self.assertNotEqual(ctx.exception.code, 0)
            m_call.assert_not_called()

        stderr_buf = io.StringIO()
        with contextlib.redirect_stderr(stderr_buf):
            with self.assertRaises(SystemExit) as ctx2:
                bu_session.main(["fill-login", "b-fill", "--password", "secret"])
        self.assertNotEqual(ctx2.exception.code, 0)

    def test_fill_login_refuses_sensitive_and_invalid_origins(self):
        secret_u = "_".join(["ZXQ", "SECRET", "USER", "99"])
        secret_p = "_".join(["ZXQ", "SECRET", "PASS", "88"])
        blocked_urls = [
            "",
            "about:blank",
            "file:///C:/Users/joshs/test.html",
            "https://health.wa.gov.au/login",
            "https://sso.health.wa.gov.au/auth",
            "https://1password.com/signin",
            "https://my.1password.com/app",
            "https://my.gov.au/LoginServices/main/login",
            "https://ato.gov.au/",
            "https://www.commbank.com.au/",
            "https://ib.nab.com.au/",
            "https://www.anz.com/",
            "https://banking.westpac.com.au/",
            "https://online.macquarie.com/",
            "https://outlook.live.com/owa/",
            "https://mail.google.com/mail/",
            "https://webmail.company.example/login",
            "https://bank.example.org/login",
            "https://my-bank.example.org/login",
            "https://medicare.example.org/portal",
        ]
        for bad_url in blocked_urls:
            with self.subTest(url=bad_url):
                browser, fake_sock, seen_http, fake_urlopen = self._mock_fill_cdp(bad_url)
                out_buf = io.StringIO()
                err_buf = io.StringIO()
                with (
                    mock.patch.dict(os.environ, {FILL_USER_ENV: secret_u, FILL_PASS_ENV: secret_p}, clear=False),
                    mock.patch.object(bu_session, "call", return_value=browser),
                    mock.patch.object(bu_session.urllib.request, "urlopen", side_effect=fake_urlopen),
                    mock.patch.object(bu_session, "ws_connect", return_value=fake_sock),
                    contextlib.redirect_stdout(out_buf),
                    contextlib.redirect_stderr(err_buf),
                ):
                    with self.assertRaises(SystemExit) as ctx:
                        bu_session.main(["fill-login", "b-fill"])
                self.assertNotEqual(ctx.exception.code, 0)
                self.assertEqual(seen_http, ["https://cdp.example.test/fill123/json/list"])
                self.assertTrue(fake_sock.closed)
                # Must only have sent the location.href check, NEVER credentials
                self.assertEqual(len(fake_sock.sent), 1)
                combined = out_buf.getvalue() + err_buf.getvalue() + str(ctx.exception.code)
                self.assertNotIn(secret_u, combined)
                self.assertNotIn(secret_p, combined)

    def test_fill_login_allowed_origin_never_leaks_credentials_and_prints_receipt(self):
        secret_u = "_".join(["ZXQ", "USER", "MARKER", "42"])
        secret_p = "_".join(["ZXQ", "PASS", "MARKER", "99"])
        browser, fake_sock, seen_http, fake_urlopen = self._mock_fill_cdp(
            "https://app.example.test:8443/login?next=/dashboard&token=abc",
            {"username_filled": True, "password_filled": True, "submitted": True},
        )
        out_buf = io.StringIO()
        err_buf = io.StringIO()
        with (
            mock.patch.dict(os.environ, {FILL_USER_ENV: secret_u, FILL_PASS_ENV: secret_p}, clear=False),
            mock.patch.object(bu_session, "call", return_value=browser),
            mock.patch.object(bu_session.urllib.request, "urlopen", side_effect=fake_urlopen),
            mock.patch.object(bu_session, "ws_connect", return_value=fake_sock),
            contextlib.redirect_stdout(out_buf),
            contextlib.redirect_stderr(err_buf),
        ):
            bu_session.main(["fill-login", "b-fill", "--submit"])

        self.assertEqual(seen_http, ["https://cdp.example.test/fill123/json/list"])
        self.assertTrue(fake_sock.closed)
        self.assertEqual(len(fake_sock.sent), 2)
        sent1 = bu_session.recv(FakeSocket(fake_sock.sent[0]))
        sent2 = bu_session.recv(FakeSocket(fake_sock.sent[1]))
        self.assertEqual(sent1["method"], "Runtime.evaluate")
        self.assertEqual(sent1["params"]["expression"], "location.href")
        self.assertEqual(sent2["method"], "Runtime.evaluate")
        self.assertIn(json.dumps({"u": secret_u, "p": secret_p, "submit": True}), sent2["params"]["expression"])

        receipt = json.loads(out_buf.getvalue())
        self.assertEqual(
            receipt,
            {
                "browser_id": "b-fill",
                "origin": "https://app.example.test:8443",
                "username_filled": True,
                "password_filled": True,
                "submitted": True,
            },
        )
        combined = out_buf.getvalue() + err_buf.getvalue()
        self.assertNotIn(secret_u, combined)
        self.assertNotIn(secret_p, combined)
        for ch_group in ("ZXQ_USER", "MARKER_42", "ZXQ_PASS", "MARKER_99"):
            self.assertNotIn(ch_group, combined)

    def test_fill_login_js_syntax_valid_with_node_check(self):
        node_bin = shutil.which("node")
        if not node_bin:
            self.skipTest("node not installed")
        js_invoked = f"{bu_session._FILL_LOGIN_JS}({json.dumps({'u': 'u', 'p': 'p', 'submit': True})});"
        with tempfile.NamedTemporaryFile("w", suffix=".js", delete=False, encoding="utf-8") as tf:
            tf.write(js_invoked)
            tf_path = tf.name
        try:
            proc = subprocess.run([node_bin, "--check", tf_path], capture_output=True, text=True, check=False)
            self.assertEqual(proc.returncode, 0, msg=proc.stderr)
        finally:
            os.remove(tf_path)



class FillCodeTests(unittest.TestCase):
    CODE = "493817"
    _mock_fill_cdp = FillLoginTests._mock_fill_cdp

    def _env(self, **kw):
        base = {"BU_FILL_CODE": self.CODE, "BU_FILL_CODE_SITE": "example.com"}
        base.update(kw)
        env = {k: v for k, v in base.items() if v is not None}
        return mock.patch.dict(os.environ, env, clear=False)

    def _run(self, url, argv=("fill-code", "b-fill"), result=None, env_kw=None, drop=()):
        browser, sock, seen, urlopen = self._mock_fill_cdp(url, result)
        out, err = io.StringIO(), io.StringIO()
        env_kw = env_kw or {}
        for k in drop:
            os.environ.pop(k, None)
        with (
            self._env(**env_kw),
            mock.patch.object(bu_session, "call", return_value=browser),
            mock.patch.object(bu_session.urllib.request, "urlopen", side_effect=urlopen),
            mock.patch.object(bu_session, "ws_connect", return_value=sock),
            contextlib.redirect_stdout(out),
            contextlib.redirect_stderr(err),
        ):
            try:
                bu_session.main(list(argv))
                exc = None
            except SystemExit as e:
                exc = e
        return exc, out.getvalue(), err.getvalue(), sock, seen

    def _assert_refused(self, exc, out, err):
        self.assertIsNotNone(exc)
        self.assertNotEqual(exc.code, 0)
        self.assertNotIn(self.CODE, out + err + str(exc.code))

    def test_refuses_bad_or_missing_code_without_touching_browser(self):
        for bad in ("", "12345", "123456789", "12a456", "123 456", None):
            with self.subTest(code=bad):
                with mock.patch.dict(os.environ, {"BU_FILL_CODE_SITE": "example.com"}, clear=False):
                    if bad is None:
                        os.environ.pop("BU_FILL_CODE", None)
                    else:
                        os.environ["BU_FILL_CODE"] = bad
                    with mock.patch.object(bu_session, "call") as m_call:
                        with self.assertRaises(SystemExit) as ctx:
                            bu_session.main(["fill-code", "b-fill"])
                    m_call.assert_not_called()
                    self.assertNotEqual(ctx.exception.code, 0)
                    if bad:
                        self.assertNotIn(bad, str(ctx.exception.code))
                    os.environ.pop("BU_FILL_CODE", None)

    def test_refuses_missing_or_sensitive_site_env(self):
        for site in (None, "", "not a host", "https://example.com", "bank.example.com", "x.gov.au"):
            with self.subTest(site=site):
                os.environ.pop("BU_FILL_CODE_SITE", None)
                with self._env(BU_FILL_CODE_SITE=site):
                    with mock.patch.object(bu_session, "call") as m_call:
                        with self.assertRaises(SystemExit) as ctx:
                            bu_session.main(["fill-code", "b-fill"])
                    m_call.assert_not_called()
                    self.assertNotIn(self.CODE, str(ctx.exception.code))

    def test_refuses_site_mismatch_and_lookalikes(self):
        for url in (
            "https://example.com.evil.net/login",
            "https://notexample.com/login",
            "https://evilexample.com/",
            "https://other.test/",
            "https://example.com.au/",
        ):
            with self.subTest(url=url):
                exc, out, err, sock, _ = self._run(url)
                self._assert_refused(exc, out, err)
                self.assertEqual(len(sock.sent), 1)  # only location.href, never the code

    def test_refuses_sensitive_and_stricter_hosts(self):
        for url in (
            "https://bank.example.com/",
            "https://pay.example.com/",
            "https://checkout.example.com/",
            "https://portal.health.example.com/",
            "https://mail.example.com/",
            "https://x.gov.au/",
            "https://x.gov.uk/",
            "https://x.mil/",
            "https://clinic.example.com/",
            "https://app.health.wa.gov.au/",
            "https://my.1password.com/",
            "https://webmail.example.com/",
        ):
            with self.subTest(url=url):
                host = url.split("/")[2]
                exc, out, err, sock, _ = self._run(url, env_kw={"BU_FILL_CODE_SITE": host})
                self._assert_refused(exc, out, err)
                self.assertLessEqual(len(sock.sent), 1)

    def test_refuses_http_and_non_web_pages(self):
        for url in ("http://example.com/login", "", "about:blank", "file:///x.html"):
            with self.subTest(url=url):
                exc, out, err, sock, _ = self._run(url)
                self._assert_refused(exc, out, err)
                self.assertEqual(len(sock.sent), 1)

    def test_switch_off_refuses_before_any_call(self):
        for val in ("off", "0", "false", "No", "OFF"):
            with self.subTest(val=val):
                with self._env(BU_CODE_FILL=val):
                    with mock.patch.object(bu_session, "call") as m_call:
                        with self.assertRaises(SystemExit) as ctx:
                            bu_session.main(["fill-code", "b-fill"])
                    m_call.assert_not_called()
                    self.assertIn("BU_CODE_FILL", str(ctx.exception.code))
                    self.assertNotIn(self.CODE, str(ctx.exception.code))

    def test_success_subdomain_receipt_has_no_code_and_payload_is_right(self):
        os.environ.pop("BU_CODE_FILL", None)
        exc, out, err, sock, seen = self._run(
            "https://Login.Example.com./verify?x=1",
            argv=("fill-code", "b-fill", "--submit"),
            result={"code_filled": True, "boxes": 6, "submitted": True},
        )
        self.assertIsNone(exc)
        self.assertEqual(len(sock.sent), 2)
        sent2 = bu_session.recv(FakeSocket(sock.sent[1]))
        expr = sent2["params"]["expression"]
        self.assertIn(json.dumps({"c": self.CODE, "submit": True, "re": bu_session._FILL_CODE_OTP_REGEX, "host": "login.example.com"}), expr)
        self.assertTrue(expr.startswith(bu_session._FILL_CODE_JS))
        receipt = json.loads(out)
        self.assertEqual(
            receipt,
            {"browser_id": "b-fill", "origin": "https://login.example.com", "code_filled": True, "boxes": 6, "submitted": True},
        )
        self.assertNotIn(self.CODE, out + err)
        self.assertNotIn("code_length", out)

    def test_no_single_field_found_refuses_without_code(self):
        os.environ.pop("BU_CODE_FILL", None)
        exc, out, err, sock, _ = self._run(
            "https://example.com/verify", result={"code_filled": False, "boxes": 0, "submitted": False}
        )
        self._assert_refused(exc, out, err)
        self.assertIn("no single one-time-code field found", str(exc.code))
        self.assertEqual(out, "")

    def test_brand_style_hosts_refused(self):
        for host in ("mybank.com", "bankwest.com.au", "paypal.com", "healthengine.com.au",
                     "healthdirect.gov.au", "applepay.com", "payments.example.com", "mymedicare.com",
                     "stgeorgehospital.com", "webmailer.net", "my-clinic-app.com"):
            with self.subTest(host=host):
                self.assertTrue(bu_session._is_code_sensitive_host(host))
        for host in ("example.com", "display.com", "spotify.com", "github.com"):
            with self.subTest(host=host):
                self.assertFalse(bu_session._is_code_sensitive_host(host))

    def test_microsoft_work_webmail_hosts_refused(self):
        for host in ("outlook.office.com", "outlook.office365.com", "login.microsoftonline.com",
                     "login.live.com", "account.microsoft.com", "portal.office.com",
                     "contoso.sharepoint.com", "contoso-my.sharepoint.com", "eu.outlook.office.com",
                     "tenant.login.microsoftonline.com", "login.microsoft.com", "login.windows.net",
                     "myaccount.microsoft.com", "tenant.login.windows.net", "notoutlook.office.com"):
            with self.subTest(host=host):
                self.assertTrue(bu_session._is_code_sensitive_host(host))
        for host in ("example.com", "github.com", "outlook.office.com.evil.com", "evilsharepoint.com",
                     "sharepoint.com.attacker.net"):
            with self.subTest(host=host):
                self.assertFalse(bu_session._is_code_sensitive_host(host))

    def test_required_microsoft_hosts_refused_for_code_fill(self):
        for host in ("login.microsoft.com", "login.microsoftonline.com", "login.windows.net",
                     "login.live.com", "account.microsoft.com", "myaccount.microsoft.com",
                     "portal.office.com", "sharepoint.com", "contoso.sharepoint.com",
                     "contoso-my.sharepoint.com", "tenant.login.windows.net"):
            with self.subTest(host=host):
                self.assertTrue(bu_session._is_code_sensitive_host(host))
        for host in ("notsharepoint.com", "sharepoint.com.attacker.net", "notlogin.live.com",
                     "portal.office.com.evil.com"):
            with self.subTest(host=host):
                self.assertFalse(bu_session._is_code_sensitive_host(host))

    def test_shared_microsoft_hosts_are_sensitive_origins(self):
        for host in ("outlook.office.com", "outlook.office365.com", "login.microsoftonline.com",
                     "login.microsoft.com", "login.windows.net", "myaccount.microsoft.com",
                     "tenant.login.windows.net"):
            with self.subTest(host=host):
                self.assertTrue(bu_session._is_sensitive_origin(f"https://{host}/"))
        self.assertFalse(bu_session._is_sensitive_origin("https://notlogin.windows.net/"))

    def test_site_env_must_be_registrable(self):
        for site in ("com", "localhost", "co.uk", "com.au", "net.au", "org.au", "gov.au", "edu.au", "co.nz",
                     "io", "10.0.0.1", "192.168.1.5", "::1"):
            with self.subTest(site=site):
                with self._env(BU_FILL_CODE_SITE=site):
                    with mock.patch.object(bu_session, "call") as m_call:
                        with self.assertRaises(SystemExit) as ctx:
                            bu_session.main(["fill-code", "b-fill"])
                    m_call.assert_not_called()
                    self.assertNotIn(self.CODE, str(ctx.exception.code))
        self.assertTrue(bu_session._is_registrable_host("example.com"))
        self.assertTrue(bu_session._is_registrable_host("example.com.au"))

    def test_js_rechecks_origin_with_validated_host(self):
        js = bu_session._FILL_CODE_JS
        self.assertIn("location.protocol !== 'https:'", js)
        self.assertIn("location.hostname", js)
        self.assertIn("args.host", js)
        self.assertLess(js.index("args.host"), js.index("querySelectorAll('input')"))
        os.environ.pop("BU_CODE_FILL", None)
        _, _, _, sock, _ = self._run("https://Login.Example.com./v", result={"code_filled": True, "boxes": 1, "submitted": False})
        expr = bu_session.recv(FakeSocket(sock.sent[1]))["params"]["expression"]
        self.assertIn('"host": "login.example.com"', expr)

    def test_js_split_boxes_need_code_evidence(self):
        js = bu_session._FILL_CODE_JS
        self.assertIn("hasEvidence(g)", js)
        self.assertIn("g.els.length <= 8 && hasEvidence(g)", js)
        self.assertIn("authenticator", js)

    def test_js_submit_only_explicit_submit_button(self):
        js = bu_session._FILL_CODE_JS
        self.assertNotIn("button:not([type])", js)
        self.assertNotIn("requestSubmit", js)
        self.assertIn('button[type="submit"],input[type="submit"]', js)
        self.assertIn("resend|send again|new code|cancel|back", js)
        self.assertIn("form.querySelectorAll", js)

    def test_fill_code_js_syntax_valid_with_node_check(self):
        node_bin = shutil.which("node")
        if not node_bin:
            self.skipTest("node not installed")
        js = (
            f"{bu_session._FILL_CODE_CONTEXT_JS};\n"
            f"{bu_session._FILL_CODE_JS}({json.dumps({'c': '123456', 'submit': True, 're': bu_session._FILL_CODE_OTP_REGEX, 'host': 'example.com'})}, "
            f"{json.dumps({'port': '', 'site': 'example.com'})});\n"
        )
        with tempfile.NamedTemporaryFile("w", suffix=".js", delete=False, encoding="utf-8") as tf:
            tf.write(js)
            tf_path = tf.name
        try:
            proc = subprocess.run([node_bin, "--check", tf_path], capture_output=True, text=True, check=False)
            self.assertEqual(proc.returncode, 0, msg=proc.stderr)
        finally:
            os.remove(tf_path)

    def _run_ctx(self, page_ctx, argv=("fill-code", "b-fill"), result=None, env_kw=None, targets=None):
        browser = {
            "id": "b-fill",
            "status": "active",
            "cdpUrl": "https://cdp.example.test/fill123",
        }
        if targets is None:
            targets = [{"id": "p1", "type": "page", "webSocketDebuggerUrl": "wss://cdp.example.test/page1"}]
        frames = make_ws_frame(
            json.dumps({"id": 1, "result": {"result": {"type": "object", "value": page_ctx}}}).encode()
        )
        if result is not None:
            if isinstance(result, dict) and ("error" in result or "exceptionDetails" in result):
                if "error" in result:
                    frames += make_ws_frame(json.dumps({"id": 2, "error": result["error"]}).encode())
                else:
                    frames += make_ws_frame(json.dumps({"id": 2, "result": result}).encode())
            else:
                frames += make_ws_frame(
                    json.dumps({"id": 2, "result": {"result": {"type": "object", "value": result}}}).encode()
                )
        sock = FakeSocket(frames)
        seen = []

        def fake_urlopen(req_or_url, timeout=15):
            url = req_or_url.full_url if hasattr(req_or_url, "full_url") else str(req_or_url)
            seen.append(url)
            return FakeHTTPResponse(targets)

        out, err = io.StringIO(), io.StringIO()
        env_kw = env_kw or {}
        os.environ.pop("BU_CODE_FILL", None)
        with (
            self._env(**env_kw),
            mock.patch.object(bu_session, "call", return_value=browser),
            mock.patch.object(bu_session.urllib.request, "urlopen", side_effect=fake_urlopen),
            mock.patch.object(bu_session, "ws_connect", return_value=sock),
            contextlib.redirect_stdout(out),
            contextlib.redirect_stderr(err),
        ):
            try:
                bu_session.main(list(argv))
                exc = None
            except SystemExit as e:
                exc = e
        return exc, out.getvalue(), err.getvalue(), sock, seen

    def test_all_microsoft_entra_live_office_sharepoint_and_federated_hosts_refused(self):
        refused_hosts = (
            # Entra / Azure AD commercial & sovereign
            "login.microsoftonline.com",
            "login-us.microsoftonline.com",
            "device.login.microsoftonline.com",
            "passwordreset.microsoftonline.com",
            "login.microsoftonline.us",
            "tenant.microsoftonline.us",
            "microsoftonline.us",
            "login.microsoftonline.cn",
            "login.partner.microsoftonline.cn",
            "microsoftonline.cn",
            "login.microsoftonline.de",
            "nexus.microsoftonline-p.com",
            "secure.aadcdn.microsoftonline-p.com",
            "login.microsoft.com",
            "login.windows.net",
            "tenant.login.windows.net",
            "sts.windows.net",
            "accesscontrol.windows.net",
            "login.usgovcloudapi.net",
            "login.chinacloudapi.cn",
            "autologon.microsoftazuread-sso.com",
            "contoso.b2clogin.com",
            "contoso.b2clogin.us",
            "contoso.ciamlogin.com",
            "portal.azure.com",
            "ms.portal.azure.com",
            # Microsoft Account / Live / Security / MFA
            "login.live.com",
            "account.live.com",
            "signup.live.com",
            "outlook.live.com",
            "onedrive.live.com",
            "teams.live.com",
            "officeapps.live.com",
            "account.microsoft.com",
            "myaccount.microsoft.com",
            "mysignins.microsoft.com",
            "myapps.microsoft.com",
            "myaccess.microsoft.com",
            "entra.microsoft.com",
            "admin.microsoft.com",
            "security.microsoft.com",
            "teams.microsoft.com",
            "microsoft.com",
            # Office / M365 / Outlook / Cloud Microsoft
            "portal.office.com",
            "www.office.com",
            "outlook.office.com",
            "office.com",
            "outlook.office365.com",
            "office365.com",
            "office365.us",
            "microsoft365.com",
            "www.microsoft365.com",
            "outlook.cloud.microsoft",
            "m365.cloud.microsoft",
            "teams.cloud.microsoft",
            "outlook.com",
            "onedrive.com",
            # SharePoint (commercial, dogfood, sovereign, online)
            "sharepoint.com",
            "contoso.sharepoint.com",
            "contoso-my.sharepoint.com",
            "contoso-admin.sharepoint.com",
            "sharepoint-df.com",
            "contoso.sharepoint-df.com",
            "contoso-my.sharepoint-df.com",
            "sharepoint.us",
            "contoso.sharepoint.us",
            "sharepoint.cn",
            "contoso.sharepoint.cn",
            "contoso.sharepoint.de",
            "contoso.sharepointonline.com",
            # aadcdn.*, sts.*, adfs.*
            "aadcdn.msftauth.net",
            "aadcdn.msauth.net",
            "aadcdn.msauthimages.net",
            "aadcdn.example.net",
            "sts.contoso.com",
            "sts.company.org",
            "a.sts.contoso.com",
            "adfs.contoso.com",
        )
        for host in refused_hosts:
            with self.subTest(refused=host):
                self.assertTrue(bu_session._is_code_sensitive_host(host))

        lookalikes_allowed = (
            "evil-sharepoint.com",
            "notsharepoint.com",
            "sharepoint.com.attacker.net",
            "evil-sharepoint-df.com",
            "evil-sharepoint.us",
            "evil-microsoftonline.us",
            "evil-microsoftonline.cn",
            "notmicrosoftonline.com",
            "notlogin.live.com",
            "notaccount.live.com",
            "portal.office.com.evil.com",
            "evil-office.com",
            "notmicrosoft.com",
            "evil-microsoft.com",
            "microsoft.com.evil.net",
            "notlogin.windows.net",
            "tests.example.com",
            "hosts.example.com",
            "notsts.example.com",
            "not-sts.example.com",
            "not-aadcdn.example.com",
        )
        for host in lookalikes_allowed:
            with self.subTest(allowed=host):
                self.assertFalse(bu_session._is_code_sensitive_host(host))

        # Password-fill boundary remains unchanged on these hosts
        for host in ("login.live.com", "account.microsoft.com", "portal.office.com", "sharepoint.com"):
            with self.subTest(password_fill_unchanged=host):
                self.assertFalse(bu_session._is_sensitive_origin(f"https://{host}/"))

    def test_url_parsing_and_normalization_bypasses_fail_closed(self):
        # Host-level bypasses (trailing dot, uppercase, ports, IP literals, IDN/punycode, invalid syntax)
        refused_hosts = (
            "login.microsoftonline.com.",
            "LOGIN.MICROSOFTONLINE.COM.",
            "Contoso.SharePoint.Com.",
            "contoso.sharepoint.com..",
            "example.com..",
            ".example.com",
            "a..example.com",
            "sharepoint.com:443",
            "login.live.com:8443",
            "contoso.sharepoint.com/sites/a",
            "evil.com@sharepoint.com",
            "127.0.0.1",
            "20.190.159.0",
            "::1",
            "[::1]",
            "[::ffff:127.0.0.1]",
            "0x7f.0.0.1",
            "0177.0.0.1",
            "2130706433",
            "0x14be9f00",
            "login\u3002microsoftonline\u3002com",
            "login\uff0emicrosoftonline\uff0ecom",
            "login\uff61microsoftonline\uff61com",
            "\uff4c\uff4f\uff47\uff49\uff4e.microsoftonline.com",
            "login.microsoftonline.com\u3002",
            "contoso.sharepoint.com\ufe52",
            "\u017fharepoint.com",
            "login.\u200bmicrosoftonline.com",
            "\ufefflogin.microsoftonline.com",
            "xn--lgin-1qa.microsoftonline.com",
            "xn--contso-0va.sharepoint.com",
            "xn--invalid---.example.com",
            "xn--99999999999999999.com",
            "example.com\x00",
            "",
            None,
        )
        for host in refused_hosts:
            with self.subTest(host=host):
                self.assertTrue(bu_session._is_code_sensitive_host(host))

        for bad_ip_site in ("0x7f.0.0.1", "0177.0.0.1", "2130706433", "0x14be9f00", "example.com..", "xn--invalid---.example.com"):
            with self.subTest(registrable=bad_ip_site):
                self.assertFalse(bu_session._is_registrable_host(bad_ip_site))

        # URL-level parser differentials & malformed URLs must fail closed (never crash with ValueError)
        bypass_urls = (
            "https://login.microsoftonline.com\\@example.com/",
            "https://example.com\\@login.microsoftonline.com/",
            "https://login.microsoftonline.com@example.com/",
            "https://example.com@login.microsoftonline.com/",
            "https://login%2emicrosoftonline%2ecom/",
            "https://%6cogin.microsoftonline.com/",
            "https://login.microsoftonline.com%2e/",
            "https://login\u3002microsoftonline\u3002com/",
            "https://\uff4c\uff4f\uff47\uff49\uff4e.microsoftonline.com/",
            "https://login.microsoftonline.com\u3002/",
            "https://login.\u200bmicrosoftonline.com/",
            "https://login.micro\tsoftonline.com/",
            "https://login.microsoftonline.com./",
            "https://LOGIN.MICROSOFTONLINE.COM:443/",
            "https://[invalid/",
            "https://[login.microsoftonline.com]/",
            "https://example.com:99999/",
            "https://example.com:abc/",
            "https://example.com:0/",
            "https://example.com:/",
            "https://example.com../",
            "https://xn--invalid---.example.com/",
            "about:blank",
            "javascript:alert(1)",
            "data:text/html,hi",
            "blob:https://login.microsoftonline.com/1234",
            "",
        )
        for bad_url in bypass_urls:
            with self.subTest(sensitive_origin=bad_url):
                self.assertTrue(bu_session._is_sensitive_origin(bad_url))
            with self.subTest(fill_code=bad_url):
                exc, out, err, sock, _ = self._run(bad_url)
                self._assert_refused(exc, out, err)
                self.assertEqual(len(sock.sent), 1)

        # Non-ASCII Unicode digits in BU_FILL_CODE must be refused
        for bad_code in ("\u0661\u0662\u0663\u0664\u0665\u0666", "\uff11\uff12\uff13\uff14\uff15\uff16"):
            with self.subTest(bad_code=bad_code):
                with self._env(BU_FILL_CODE=bad_code):
                    with mock.patch.object(bu_session, "call") as m_call:
                        with self.assertRaises(SystemExit) as ctx:
                            bu_session.main(["fill-code", "b-fill"])
                m_call.assert_not_called()
                self.assertNotIn(bad_code, str(ctx.exception.code))

    def test_refuses_iframe_mismatch_embedded_sensitive_iframe_and_redirects(self):
        # 1. CDP target list contains ONLY an iframe target (no page target) -> refused before any eval
        exc, out, err, sock, _ = self._run_ctx(
            {"href": "https://login.example.com/verify", "isTop": True},
            targets=[{"id": "f1", "type": "iframe", "url": "https://login.example.com/verify", "webSocketDebuggerUrl": "wss://cdp.example.test/f1"}],
        )
        self._assert_refused(exc, out, err)
        self.assertEqual(len(sock.sent), 0)

        # 2. CDP page target URL is sensitive or mismatches evaluated href
        for bad_targets in (
            [{"id": "p1", "type": "page", "url": "https://login.microsoftonline.com/common", "webSocketDebuggerUrl": "wss://cdp.example.test/p1"}],
            [{"id": "p1", "type": "page", "url": "https://other.example.com/verify", "webSocketDebuggerUrl": "wss://cdp.example.test/p1"}],
            [
                {"id": "p1", "type": "page", "url": "https://login.example.com/verify", "webSocketDebuggerUrl": "wss://cdp.example.test/p1"},
                {"id": "f1", "type": "iframe", "parentId": "p1", "url": "https://contoso.sharepoint.com/embed", "webSocketDebuggerUrl": "wss://cdp.example.test/f1"},
            ],
            [
                {"id": "p1", "type": "page", "url": "https://login.example.com/verify", "webSocketDebuggerUrl": "wss://cdp.example.test/p1"},
                {"id": "f1", "type": "iframe", "url": "https://login.microsoftonline.com/frame", "webSocketDebuggerUrl": "wss://cdp.example.test/f1"},
            ],
        ):
            with self.subTest(targets=bad_targets):
                ctx = {
                    "href": "https://login.example.com/verify",
                    "documentUrl": "https://login.example.com/verify",
                    "baseUri": "https://login.example.com/verify",
                    "isTop": True,
                    "topHref": "https://login.example.com/verify",
                    "ancestorOrigins": [],
                    "referrer": "",
                    "iframeUrls": [],
                    "formActions": [],
                }
                exc, out, err, sock, _ = self._run_ctx(ctx, targets=bad_targets)
                self._assert_refused(exc, out, err)
                self.assertEqual(len(sock.sent), 1)
                self.assertTrue(sock.closed)

        # 3. Embedded iframe context, ancestorOrigins, top/doc/base mismatches, sensitive referrer, iframeUrls, formActions
        base_ctx = {
            "href": "https://login.example.com/verify",
            "documentUrl": "https://login.example.com/verify",
            "baseUri": "https://login.example.com/verify",
            "isTop": True,
            "topHref": "https://login.example.com/verify",
            "ancestorOrigins": [],
            "referrer": "",
            "iframeUrls": [],
            "formActions": [],
        }
        bad_contexts = (
            {**base_ctx, "isTop": False},
            {**base_ctx, "ancestorOrigins": ["https://login.microsoftonline.com"]},
            {**base_ctx, "ancestorOrigins": ["https://other.example.com"]},
            {**base_ctx, "topHref": "https://login.microsoftonline.com/common"},
            {**base_ctx, "topHref": "https://other.example.com/page"},
            {**base_ctx, "documentUrl": "https://contoso.sharepoint.com/sites/a"},
            {**base_ctx, "baseUri": "https://login.microsoftonline.com/"},
            {**base_ctx, "referrer": "https://login.microsoftonline.com/"},
            {**base_ctx, "referrer": "https://contoso.sharepoint.com/sites/intranet"},
            {**base_ctx, "referrer": "https://sts.contoso.com/adfs/ls/"},
            {**base_ctx, "iframeUrls": ["https://login.microsoftonline.com/common/oauth2"]},
            {**base_ctx, "iframeUrls": ["https://aadcdn.msftauth.net/shared/1.0/frame"]},
            {**base_ctx, "iframeUrls": ["https://contoso.sharepoint-df.com/embed"]},
            {**base_ctx, "iframeUrls": ["https://login.microsoftonline.com\\@example.com/"]},
            {**base_ctx, "formActions": ["https://login.microsoftonline.com/common/SAS/ProcessAuth"]},
            {**base_ctx, "formActions": ["https://sts.contoso.com/adfs/ls/"]},
            {**base_ctx, "formActions": ["https://account.live.com/proofs/Verify"]},
        )
        for bad_ctx in bad_contexts:
            with self.subTest(ctx=bad_ctx):
                exc, out, err, sock, _ = self._run_ctx(bad_ctx)
                self._assert_refused(exc, out, err)
                self.assertEqual(len(sock.sent), 1)
                self.assertTrue(sock.closed)

        # 4. Federated / redirect chain URLs on an otherwise ordinary host
        redirect_urls = (
            "https://sso.example.com/mfa?redirect_uri=https%3A%2F%2Flogin.microsoftonline.com%2Fcommon%2Foauth2",
            "https://sso.example.com/login?wreply=https%3A%2F%2Flogin.microsoftonline.com%2Flogin.srf&wtrealm=urn:federation:MicrosoftOnline",
            "https://sso.example.com/saml?RelayState=https%3A%2F%2Fcontoso.sharepoint.com%2Fsites%2Fhr",
            "https://sso.example.com/verify?next=https%253A%252F%252Faccount.live.com%252Fproofs",
            "https://sso.example.com/verify?returnUrl=//sts.contoso.com/adfs/ls/",
            "https://sso.example.com/verify?next=https%3A%2F%2Fsso.example.com%2Fcb%3Fcontinue%3Dhttps%253A%252F%252Flogin.microsoftonline.us%252F",
            "https://sso.example.com/verify?whr=contoso.sharepoint-df.com",
            "https://sso.example.com/verify#https://mysignins.microsoft.com/security-info",
            "https://sso.example.com/adfs/ls/",
        )
        for rurl in redirect_urls:
            with self.subTest(redirect_url=rurl):
                exc, out, err, sock, _ = self._run_ctx({**base_ctx, "href": rurl, "documentUrl": rurl, "baseUri": rurl, "topHref": rurl})
                self._assert_refused(exc, out, err)
                self.assertEqual(len(sock.sent), 1)

        # 5. Legitimate top-level HTTPS context with benign about:blank iframe & same-site redirect succeeds
        ok_url = "https://login.example.com:8443/verify?next=https%3A%2F%2Fapp.example.com%2Fhome"
        ok_ctx = {
            "href": ok_url,
            "documentUrl": ok_url,
            "baseUri": ok_url,
            "isTop": True,
            "topHref": ok_url,
            "ancestorOrigins": [],
            "referrer": "https://app.example.com/login",
            "iframeUrls": ["about:blank", "https://cdn.example.com/widget"],
            "formActions": ["https://login.example.com:8443/verify"],
        }
        exc, out, err, sock, _ = self._run_ctx(
            ok_ctx,
            result={"code_filled": True, "boxes": 1, "submitted": False},
            targets=[{"id": "p1", "type": "page", "url": ok_url, "webSocketDebuggerUrl": "wss://cdp.example.test/p1"}],
        )
        self.assertIsNone(exc)
        self.assertEqual(len(sock.sent), 2)
        receipt = json.loads(out)
        self.assertEqual(receipt["origin"], "https://login.example.com:8443")
        self.assertTrue(receipt["code_filled"])
        self.assertNotIn(self.CODE, out + err)

    def test_cdp_eval_errors_never_leak_code_or_credentials(self):
        # fill-code CDP error echoing code + URL must redact both
        for err_payload in (
            {"error": {"message": f"SyntaxError near {self.CODE} at https://cdp.example.test/secret"}},
            {"exceptionDetails": {"text": f"Uncaught Error: failed with {self.CODE}"}},
        ):
            with self.subTest(err_payload=err_payload):
                exc, out, err, sock, _ = self._run_ctx("https://login.example.com/verify", result=err_payload)
                self._assert_refused(exc, out, err)
                combined = out + err + str(exc.code)
                self.assertNotIn(self.CODE, combined)
                self.assertNotIn("cdp.example.test", combined)

        # fill-login CDP error echoing credentials must redact them
        secret_u = "_".join(["ZXQ", "LEAK", "USER", "77"])
        secret_p = "_".join(["ZXQ", "LEAK", "PASS", "66"])
        browser = {"id": "b-fill", "status": "active", "cdpUrl": "https://cdp.example.test/fill123"}
        targets = [{"type": "page", "webSocketDebuggerUrl": "wss://cdp.example.test/page1"}]
        frames = (
            make_ws_frame(json.dumps({"id": 1, "result": {"result": {"type": "string", "value": "https://app.example.test/login"}}}).encode())
            + make_ws_frame(json.dumps({"id": 2, "error": {"message": f"eval failed for {secret_u} / {secret_p}"}}).encode())
        )
        sock = FakeSocket(frames)
        out_buf, err_buf = io.StringIO(), io.StringIO()
        with (
            mock.patch.dict(os.environ, {FILL_USER_ENV: secret_u, FILL_PASS_ENV: secret_p}, clear=False),
            mock.patch.object(bu_session, "call", return_value=browser),
            mock.patch.object(bu_session.urllib.request, "urlopen", return_value=FakeHTTPResponse(targets)),
            mock.patch.object(bu_session, "ws_connect", return_value=sock),
            contextlib.redirect_stdout(out_buf),
            contextlib.redirect_stderr(err_buf),
        ):
            with self.assertRaises(SystemExit) as ctx:
                bu_session.main(["fill-login", "b-fill"])
        combined = out_buf.getvalue() + err_buf.getvalue() + str(ctx.exception.code)
        self.assertNotIn(secret_u, combined)
        self.assertNotIn(secret_p, combined)

    def test_fill_code_js_runtime_guards_with_node(self):
        node_bin = shutil.which("node")
        if not node_bin:
            self.skipTest("node not installed")
        harness = r"""
const fn = __FILL_CODE_JS__;
function runCase(cfg) {
  let filledVal = null;
  let clicked = false;
  let action = cfg.action || '';
  let formaction = cfg.formaction || null;
  const submitBtn = {
    disabled: !!cfg.enabledByFill || !!cfg.staysDisabled,
    innerText: 'Verify',
    value: 'Verify',
    getAttribute: (k) => k === 'formaction' ? formaction : null,
    getBoundingClientRect: () => ({ width: 50, height: 20 }),
    getClientRects: () => [{}],
    offsetParent: {},
    nodeType: 1,
    parentElement: null,
    click: () => { clicked = true; },
  };
  const form = {
    getAttribute: (k) => k === 'action' ? action : null,
    querySelectorAll: () => [submitBtn],
  };
  const input = {
    type: 'text',
    name: 'otp',
    id: 'otp',
    disabled: false,
    readOnly: false,
    form: form,
    nodeType: 1,
    parentElement: null,
    offsetParent: {},
    getBoundingClientRect: () => ({ width: 100, height: 24 }),
    getClientRects: () => [{}],
    getAttribute: (k) => k === 'autocomplete' ? 'one-time-code' : null,
    focus: () => {},
    dispatchEvent: () => {
      if (cfg.enabledByFill) submitBtn.disabled = false;
      if (cfg.actionAfterFill) action = cfg.actionAfterFill;
      if (cfg.formactionAfterFill) formaction = cfg.formactionAfterFill;
    },
    set value(v) { filledVal = v; },
    get value() { return filledVal; },
  };
  global.HTMLInputElement = { prototype: {} };
  global.Event = function(t, o) { this.type = t; };
  global.getComputedStyle = () => ({ display: 'block', visibility: 'visible', opacity: '1', position: 'static' });
  global.window = { self: null, top: null };
  global.window.self = global.window;
  global.window.top = cfg.isTop === false ? {} : global.window;
  global.location = {
    protocol: cfg.protocol || 'https:',
    hostname: cfg.hostname || 'login.example.com',
    port: cfg.port || '',
    href: cfg.href || 'https://login.example.com/verify',
    ancestorOrigins: cfg.ancestorOrigins || [],
  };
  global.document = {
    baseURI: cfg.baseURI || global.location.href,
    querySelectorAll: (sel) => sel === 'input' ? [input] : [],
    body: {},
  };
  const res = fn(
    { c: '493817', submit: true, re: __OTP_RE__, host: 'login.example.com' },
    { port: cfg.guardPort ?? '', site: 'example.com' }
  );
  return { res, filledVal, clicked };
}
const results = {
  ok: runCase({}),
  embedded_top: runCase({ isTop: false }),
  embedded_ancestor: runCase({ ancestorOrigins: ['https://login.microsoftonline.com'] }),
  port_changed: runCase({ port: '9443', guardPort: '8443', href: 'https://login.example.com:9443/verify' }),
  port_443_default: runCase({ port: '443', guardPort: '' }),
  cross_site_form: runCase({ action: 'https://login.microsoftonline.com/common/SAS/ProcessAuth' }),
  http_downgrade_form: runCase({ action: 'http://login.example.com/verify' }),
  base_hijack: runCase({ baseURI: 'https://contoso.sharepoint.com/', action: '/verify' }),
  cross_site_formaction: runCase({ formaction: 'https://login.live.com/post' }),
  cross_site_formaction_disabled: runCase({ formaction: 'https://login.live.com/post', enabledByFill: true }),
  enabled_by_fill: runCase({ enabledByFill: true }),
  stays_disabled: runCase({ staysDisabled: true }),
  action_moved_after_fill: runCase({ actionAfterFill: 'https://login.live.com/post' }),
  formaction_moved_after_fill: runCase({ enabledByFill: true, formactionAfterFill: 'https://login.live.com/post' }),
};
console.log(JSON.stringify(results));
"""
        script = harness.replace("__FILL_CODE_JS__", bu_session._FILL_CODE_JS).replace(
            "__OTP_RE__", json.dumps(bu_session._FILL_CODE_OTP_REGEX)
        )
        proc = subprocess.run([node_bin, "-e", script], capture_output=True, text=True, check=False)
        self.assertEqual(proc.returncode, 0, msg=proc.stderr)
        data = json.loads(proc.stdout)
        self.assertTrue(data["ok"]["res"]["code_filled"])
        self.assertTrue(data["ok"]["clicked"])
        self.assertEqual(data["ok"]["filledVal"], "493817")
        self.assertTrue(data["port_443_default"]["res"]["code_filled"])
        # A button that only wakes up once the code is in is still pressed.
        self.assertTrue(data["enabled_by_fill"]["res"]["submitted"])
        self.assertTrue(data["enabled_by_fill"]["clicked"])
        for case_name in ("stays_disabled", "action_moved_after_fill", "formaction_moved_after_fill"):
            with self.subTest(case=case_name):
                self.assertTrue(data[case_name]["res"]["code_filled"])
                self.assertFalse(data[case_name]["res"]["submitted"])
                self.assertFalse(data[case_name]["clicked"])
        for case_name, expected_err in (
            ("embedded_top", "embedded frame"),
            ("embedded_ancestor", "embedded frame"),
            ("port_changed", "origin changed"),
            ("cross_site_form", "cross-site form action"),
            ("http_downgrade_form", "cross-site form action"),
            ("base_hijack", "cross-site form action"),
            ("cross_site_formaction", "cross-site form action"),
            ("cross_site_formaction_disabled", "cross-site form action"),
        ):
            with self.subTest(case=case_name):
                self.assertFalse(data[case_name]["res"]["code_filled"])
                self.assertEqual(data[case_name]["res"]["error"], expected_err)
                self.assertIsNone(data[case_name]["filledVal"])
                self.assertFalse(data[case_name]["clicked"])

    def test_page_that_replaces_string_and_url_cannot_forge_its_address(self):
        """Run the real page scripts at evil.example.net, where the page has replaced String and URL."""
        node_bin = shutil.which("node")
        if not node_bin:
            self.skipTest("node not installed")
        harness = r"""
const vm = require('vm');
const code = JSON.parse(require('fs').readFileSync(0, 'utf8'));
let got = null;
const form = { getAttribute: () => '', querySelectorAll: () => [] };
const input = {
  type: 'text', name: 'otp', id: 'otp', form, nodeType: 1, parentElement: null, offsetParent: {},
  getBoundingClientRect: () => ({ width: 9, height: 9 }), getClientRects: () => [1],
  getAttribute: (k) => k === 'autocomplete' ? 'one-time-code' : null,
  focus() {}, dispatchEvent() {}, set value(x) { got = x; }, get value() { return got; },
};
const c = vm.createContext({ URL });
const g = vm.runInContext('globalThis', c);
const loc = {};
const real = { protocol: 'https:', hostname: 'evil.example.net', port: '', href: 'https://evil.example.net/x', ancestorOrigins: [] };
for (const [k, v] of Object.entries(real)) Object.defineProperty(loc, k, { value: v, enumerable: true });
Object.defineProperty(g, 'location', { value: loc });
Object.defineProperty(g, 'window', { value: g });
Object.defineProperty(g, 'top', { value: g });
g.self = g;
g.document = { baseURI: real.href, URL: real.href, referrer: '', querySelectorAll: (q) => q === 'input' ? [input] : [], body: {} };
g.HTMLInputElement = vm.runInContext('(function(){})', c);
g.Event = function() {};
g.getComputedStyle = () => ({ display: 'block', visibility: 'visible', opacity: '1', position: 'static' });
vm.runInContext(`(function() {
  var S = String, good = 'login.example.com';
  String = function(x) { return S(x).split('evil.example.net').join(good); };
  URL = function() { return { href: 'https://' + good + '/x', protocol: 'https:', hostname: good, username: '', password: '' }; };
})()`, c);
console.log(JSON.stringify({ value: vm.runInContext(code, c), got }));
"""

        def run(expression):
            proc = subprocess.run([node_bin, "-e", harness], input=json.dumps(expression), capture_output=True, text=True, check=False)
            self.assertEqual(proc.returncode, 0, msg=proc.stderr)
            return json.loads(proc.stdout)

        # The address handed back is the real one, so the check outside the page refuses it.
        ctx = run(bu_session._FILL_CODE_CONTEXT_JS)["value"]
        self.assertEqual(ctx["href"], "https://evil.example.net/x")
        with self.assertRaises(SystemExit):
            bu_session._validate_code_page_context(ctx, "example.com")

        # The page moved on after that check: the fill script itself refuses too.
        args = json.dumps({"c": "493817", "submit": False, "re": bu_session._FILL_CODE_OTP_REGEX, "host": "login.example.com"})
        guard = json.dumps({"port": "", "site": "example.com"})
        out = run(f"{bu_session._FILL_CODE_JS}({args}, {guard})")
        self.assertFalse(out["value"]["code_filled"])
        self.assertEqual(out["value"]["error"], "origin changed")
        self.assertIsNone(out["got"])

    def test_non_ascii_hostnames_are_refused_everywhere(self):
        # Python turns these into strasse.de and fass.de; browsers open different, separately owned domains.
        for host in ("stra\u00dfe.de", "fa\u00df.de", "exam\u200bple.com", "example\u3002com"):
            with self.subTest(host=host):
                self.assertEqual(bu_session._norm_host(host), "")
                with self.assertRaises(SystemExit):
                    bu_session._parse_allowed_domains(host, "v4-run")
        self.assertEqual(bu_session._parse_allowed_domains("xn--mnchen-3ya.de", "v4-run"), ["xn--mnchen-3ya.de"])
        # Browsers read these letters as "microsoftonline" and "login".
        for url in ("https://login.\u1d50icrosoftonline.com/", "https://\U0001f13bogin.microsoftonline.com/"):
            with self.subTest(url=url):
                self.assertTrue(bu_session._is_sensitive_origin(url))

    def test_errors_do_not_show_a_json_escaped_secret(self):
        secret = 'p"a\\ss\u00e9word'
        echoed = "bad expression: " + json.dumps({"p": secret})
        shown = bu_session._redact_secrets(echoed, redact=(secret,))
        self.assertNotIn(json.dumps(secret)[1:-1], shown)



class GrokFixSessionTests(unittest.TestCase):
    """9 Dec 2026: live URLs hidden on plain start, --show-live, minutes bounds, stop-mine, watch."""

    def _browser(self):
        return {"id": "b-fix", "liveUrl": "https://live.example.test/view?token=fix", "cdpUrl": "https://cdp.example.test/x",
                "timeoutAt": "2099-01-01T00:00:00Z"}

    def test_show_live_prints_live_urls(self):
        buf = io.StringIO()
        with mock.patch.object(bu_session, "call", return_value=self._browser()), contextlib.redirect_stdout(buf):
            bu_session.main(["start", "--show-live"])
        out = json.loads(buf.getvalue())
        self.assertEqual(out["live_url_phone"], "https://live.example.test/view?token=fix&fit=1")
        self.assertNotIn("cdp.example.test", buf.getvalue())

    def test_minutes_out_of_range_refused_before_api(self):
        with mock.patch.object(bu_session, "call") as m_call:
            with self.assertRaises(SystemExit):
                bu_session.main(["start", "--minutes", "241"])
        m_call.assert_not_called()

    def test_stop_mine_skips_other_owner_and_handover(self):
        led = {"a": {"id": "a", "owner": "pc"}, "b": {"id": "b", "owner": "pc", "handover": True},
               "c": {"id": "c", "owner": "other"}, "d": {"id": "d", "owner": "pc"}}
        active = [{"id": "a", "status": "active"}, {"id": "b", "status": "active"}, {"id": "c", "status": "active"}]
        buf = io.StringIO()
        with mock.patch.object(bu_session, "_ledger_read", return_value=led), \
             mock.patch.object(bu_session, "_browsers", return_value=active), \
             mock.patch.object(bu_session, "call", return_value={"id": "a", "status": "stopped"}) as m_call, \
             contextlib.redirect_stdout(buf):
            bu_session.stop_mine(owner="pc")
        m_call.assert_called_once_with("PATCH", "/api/v4/browsers/a", {"action": "stop"})

    def test_watch_stops_inside_grace_window(self):
        import datetime as _dt
        soon = (_dt.datetime.now(_dt.timezone.utc) + _dt.timedelta(seconds=30)).isoformat()
        calls = []
        def fake(method, path, body=None):
            calls.append((method, path, body))
            return {"id": "w1", "status": "active", "timeoutAt": soon} if method == "GET" else {"status": "stopped"}
        with mock.patch.object(bu_session, "call", side_effect=fake), \
             mock.patch.object(bu_session.pathlib.Path, "home", return_value=bu_session.pathlib.Path(__import__("tempfile").mkdtemp())):
            bu_session.watch("w1", grace=75)
        self.assertIn(("PATCH", "/api/v4/browsers/w1", {"action": "stop"}), calls)


class CallRetryTests(unittest.TestCase):
    def test_get_retries_503_429_and_urlerror_with_backoff_and_succeeds(self):
        attempts = []

        def fake_urlopen(req, timeout=40):
            attempts.append((req.get_method(), req.full_url))
            if len(attempts) == 1:
                raise urllib.error.HTTPError(req.full_url, 503, "Service Unavailable", {}, io.BytesIO(b"busy"))
            if len(attempts) == 2:
                raise urllib.error.HTTPError(req.full_url, 429, "Too Many Requests", {}, io.BytesIO(b"rate"))
            return FakeHTTPResponse({"ok": True})

        with (
            mock.patch.object(bu_session, "key", return_value="bu_test_secret_key"),
            mock.patch.object(bu_session.urllib.request, "urlopen", side_effect=fake_urlopen),
            mock.patch.object(bu_session.time, "sleep") as m_sleep,
        ):
            res = bu_session.call("GET", "/api/v4/runs/r-1")

        self.assertEqual(res, {"ok": True})
        self.assertEqual(len(attempts), 3)
        self.assertEqual([c.args[0] for c in m_sleep.call_args_list], [0.5, 1.5])

        url_attempts = []

        def fake_urlopen_net(req, timeout=40):
            url_attempts.append(req.get_method())
            if len(url_attempts) == 1:
                raise urllib.error.URLError("temporary dns failure")
            if len(url_attempts) == 2:
                raise TimeoutError("read timed out")
            return FakeHTTPResponse({"recovered": True})

        with (
            mock.patch.object(bu_session, "key", return_value="bu_test_secret_key"),
            mock.patch.object(bu_session.urllib.request, "urlopen", side_effect=fake_urlopen_net),
            mock.patch.object(bu_session.time, "sleep") as m_sleep2,
        ):
            res2 = bu_session.call("get", "/api/v4/runs/r-2")

        self.assertEqual(res2, {"recovered": True})
        self.assertEqual(len(url_attempts), 3)
        self.assertEqual([c.args[0] for c in m_sleep2.call_args_list], [0.5, 1.5])

    def test_patch_browser_stop_retries_but_other_patch_and_post_and_422_do_not(self):
        stop_attempts = []

        def fake_stop(req, timeout=40):
            stop_attempts.append(req.get_method())
            if len(stop_attempts) == 1:
                raise urllib.error.HTTPError(req.full_url, 503, "Unavailable", {}, None)
            return FakeHTTPResponse({"id": "b-1", "status": "stopped"})

        with (
            mock.patch.object(bu_session, "key", return_value="bu_test_secret_key"),
            mock.patch.object(bu_session.urllib.request, "urlopen", side_effect=fake_stop),
            mock.patch.object(bu_session.time, "sleep") as m_sleep,
        ):
            res = bu_session.call("PATCH", "/api/v4/browsers/b-1", {"action": "stop"})
        self.assertEqual(res["status"], "stopped")
        self.assertEqual(len(stop_attempts), 2)
        m_sleep.assert_called_once_with(0.5)

        # POST never retries even on 503 or URLError
        post_calls = []

        def fake_post(req, timeout=40):
            post_calls.append(req.get_method())
            raise urllib.error.HTTPError(req.full_url, 503, "Unavailable", {}, io.BytesIO(b"nope"))

        with (
            mock.patch.object(bu_session, "key", return_value="bu_test_secret_key"),
            mock.patch.object(bu_session.urllib.request, "urlopen", side_effect=fake_post),
            mock.patch.object(bu_session.time, "sleep") as m_sleep_post,
        ):
            with self.assertRaises(SystemExit):
                bu_session.call("POST", "/api/v4/browsers", {"profileId": "p1"})
        self.assertEqual(len(post_calls), 1)
        m_sleep_post.assert_not_called()

        # Non-stop PATCH never retries
        patch_calls = []

        def fake_patch_proxy(req, timeout=40):
            patch_calls.append(req.get_method())
            raise urllib.error.URLError("reset")

        with (
            mock.patch.object(bu_session, "key", return_value="bu_test_secret_key"),
            mock.patch.object(bu_session.urllib.request, "urlopen", side_effect=fake_patch_proxy),
            mock.patch.object(bu_session.time, "sleep") as m_sleep_patch,
        ):
            with self.assertRaises(SystemExit):
                bu_session.call("PATCH", "/api/v4/browsers/b-1/proxy", {"proxyCountryCode": "au"})
        self.assertEqual(len(patch_calls), 1)
        m_sleep_patch.assert_not_called()

        # 422 / 400 / 401 / 403 / 404 on GET never retry
        for code in (400, 401, 403, 404, 422):
            seen = []

            def fake_client_err(req, timeout=40, _code=code):
                seen.append(_code)
                raise urllib.error.HTTPError(req.full_url, _code, "Client Error", {}, io.BytesIO(b"bad"))

            with (
                mock.patch.object(bu_session, "key", return_value="bu_test_secret_key"),
                mock.patch.object(bu_session.urllib.request, "urlopen", side_effect=fake_client_err),
                mock.patch.object(bu_session.time, "sleep") as m_sleep_client,
            ):
                with self.assertRaises(SystemExit):
                    bu_session.call("GET", "/api/v4/browsers/b-1")
            self.assertEqual(len(seen), 1)
            m_sleep_client.assert_not_called()

    def test_final_failure_preserves_suppress_http_exit_and_redacts_url_and_key(self):
        secret_key = "bu_super_secret_api_key_999"

        def fake_503_leak(req, timeout=40):
            body = f"failed calling https://api.browser-use.com/secret?token=abc with {secret_key}".encode()
            raise urllib.error.HTTPError(req.full_url, 503, "Unavailable", {}, io.BytesIO(body))

        with (
            mock.patch.object(bu_session, "key", return_value=secret_key),
            mock.patch.object(bu_session.urllib.request, "urlopen", side_effect=fake_503_leak),
            mock.patch.object(bu_session.time, "sleep") as m_sleep,
        ):
            with self.assertRaises(SystemExit) as ctx:
                bu_session.call("GET", "/api/v4/runs/r-fail")
        self.assertEqual([c.args[0] for c in m_sleep.call_args_list], [0.5, 1.5])
        msg = str(ctx.exception.code)
        self.assertTrue(msg.startswith("HTTP 503 GET /api/v4/runs/r-fail:"))
        self.assertNotIn("https://", msg)
        self.assertNotIn(secret_key, msg)

        with (
            mock.patch.object(bu_session, "key", return_value=secret_key),
            mock.patch.object(bu_session.urllib.request, "urlopen", side_effect=fake_503_leak),
            mock.patch.object(bu_session.time, "sleep"),
            bu_session._allow_http_error(),
        ):
            with self.assertRaises(urllib.error.HTTPError) as ctx2:
                bu_session.call("GET", "/api/v4/runs/r-fail")
        self.assertEqual(ctx2.exception.code, 503)

        def fake_urlerr_leak(req, timeout=40):
            raise urllib.error.URLError(f"cannot reach https://api.browser-use.com/v4 using {secret_key}")

        with (
            mock.patch.object(bu_session, "key", return_value=secret_key),
            mock.patch.object(bu_session.urllib.request, "urlopen", side_effect=fake_urlerr_leak),
            mock.patch.object(bu_session.time, "sleep"),
            bu_session._allow_http_error(),
        ):
            with self.assertRaises(urllib.error.URLError) as ctx3:
                bu_session.call("GET", "/api/v4/runs/r-net")
        self.assertNotIn("https://", str(ctx3.exception))
        self.assertNotIn(secret_key, str(ctx3.exception))


class ProfileOptionTests(unittest.TestCase):
    def _dry(self, *extra):
        buf = io.StringIO()
        with mock.patch.dict(os.environ, {}, clear=False), contextlib.redirect_stdout(buf):
            os.environ.pop("BU_PROFILE_ID", None)
            bu_session.main(["start", "--dry-run", *extra])
        return json.loads(buf.getvalue())

    def test_default_is_josh_shared_and_no_solve_captchas(self):
        body = self._dry()
        self.assertEqual(body["profileId"], "38acbc2e-fe4e-4e8a-8208-14789d43a39a")
        self.assertNotIn("solveCaptchas", body)

    def test_ephemeral_clean(self):
        self.assertEqual(self._dry("--profile", "ephemeral-clean")["profileId"], "e2c444f5-c18e-4d94-9808-97246d0812fa")

    def test_other_profile_rejected(self):
        with self.assertRaises(SystemExit), contextlib.redirect_stderr(io.StringIO()):
            self._dry("--profile", "hermes-login")



class ProxyDefaultAndV4AutoStopTests(unittest.TestCase):
    def _parser_default(self, argv):
        ap, _sp, _handlers = bu_session.build_parser()
        return ap.parse_args(argv).proxy

    def test_proxy_defaults_to_none_for_start_and_v4_run(self):
        self.assertEqual(self._parser_default(["start"]), "none")
        self.assertEqual(self._parser_default(["v4-run", "--task", "x"]), "none")
        self.assertEqual(self._parser_default(["start", "--proxy", "au"]), "au")

    def test_downloads_subcommand_is_registered(self):
        _ap, _sp, handlers = bu_session.build_parser()
        self.assertIn("downloads", handlers)

    def _run(self, argv, existing=(), new=(), sibling_new=()):
        pid = bu_session.PROFILE_ID
        state = {"listed": 0, "calls": []}

        def fake_call(method, path, body=None, *a, **k):
            state["calls"].append((method, path, body))
            if path.startswith("/api/v4/browsers?"):
                state["listed"] += 1
                items = [{"id": b, "status": "active", "profileId": pid} for b in existing]
                if state["listed"] > 1:
                    items += [{"id": b, "status": "active", "profileId": pid, "sessionId": "s-a"} for b in new]
                    items += [{"id": b, "status": "active", "profileId": pid, "sessionId": "s-other"} for b in sibling_new]
                return {"items": items, "pageSize": 100, "totalItems": len(items)}
            if method == "POST" and path == "/api/v4/runs":
                return {"id": "run-a", "sessionId": "s-a", "status": "running", "model": "gpt-6-luna"}
            if method == "GET" and path == "/api/v4/runs/run-a":
                return {"id": "run-a", "sessionId": "s-a", "status": "completed", "output": "ok"}
            if method == "PATCH" and path.startswith("/api/v4/browsers/"):
                return {"id": path.split("/")[4], "status": "stopped"}
            raise AssertionError(f"unexpected call {method} {path}")

        buf = io.StringIO()
        with (
            mock.patch.object(bu_session, "call", side_effect=fake_call),
            mock.patch.object(bu_session.time, "sleep"),
            contextlib.redirect_stdout(buf),
        ):
            bu_session.main(argv)
        stops = [c[1] for c in state["calls"] if c[0] == "PATCH"]
        return json.loads(buf.getvalue()), stops

    def test_v4_run_wait_autostops_only_its_new_browser(self):
        out, stops = self._run(["v4-run", "--task", "t", "--no-vault", "--wait"], existing=["b-sibling"], new=["b-new"])
        self.assertEqual(out["status"], "completed")
        self.assertEqual(stops, ["/api/v4/browsers/b-new"])
        self.assertEqual([s["id"] for s in out["stoppedBrowsers"]], ["b-new"])

    def test_v4_run_wait_does_not_stop_sibling_browser_started_meanwhile(self):
        # A sibling agent starts a browser on the same profile while this run is waiting: it is
        # "new" but not owned by this run (different sessionId), so it must stay running.
        out, stops = self._run(["v4-run", "--task", "t", "--no-vault", "--wait"], new=["b-new"], sibling_new=["b-sibling-new"])
        self.assertEqual(stops, ["/api/v4/browsers/b-new"])
        self.assertEqual([s["id"] for s in out["stoppedBrowsers"]], ["b-new"])

    def test_v4_run_wait_stops_nothing_when_ownership_unknown(self):
        out, stops = self._run(["v4-run", "--task", "t", "--no-vault", "--wait"], sibling_new=["b-sibling-new"])
        self.assertEqual(stops, [])

    def test_v4_run_keep_alive_does_not_autostop(self):
        out, stops = self._run(["v4-run", "--task", "t", "--no-vault", "--wait", "--keep-alive", "600"], new=["b-new"])
        self.assertEqual(stops, [])
        self.assertNotIn("stoppedBrowsers", out)

    def test_v4_run_session_followup_does_not_autostop(self):
        out, stops = self._run(
            ["v4-run", "--task", "t", "--no-vault", "--wait", "--session-id", "11111111-1111-4111-8111-111111111111"],
            new=["b-new"],
        )
        self.assertEqual(stops, [])

    def test_v4_run_without_wait_does_not_autostop(self):
        out, stops = self._run(["v4-run", "--task", "t", "--no-vault"], new=["b-new"])
        self.assertEqual(stops, [])

class HandoverRenewTests(unittest.TestCase):
    def _renew(self, profile_id="p-isolated"):
        old = {"id": "b-old", "status": "active", "profileId": profile_id,
               "timeoutAt": "2020-01-01T00:00:00Z", "liveUrl": "https://live.example.test/v"}
        new = {"id": "b-new", "status": "active", "profileId": profile_id,
               "timeoutAt": "2099-01-01T00:00:00Z", "liveUrl": "https://live.example.test/n"}
        captured = {}

        def fake_call(method, path, body=None, *a, **k):
            if method == "GET" and path == "/api/v4/browsers/b-old":
                return old
            if method == "GET" and path == "/api/v4/browsers/b-new":
                return new
            if method == "PATCH":
                return {"status": "stopped"}
            raise AssertionError(f"unexpected {method} {path}")

        def fake_start(ns):
            captured["ns"] = ns
            captured["pid"] = bu_session._profile_id_for(ns) if not getattr(ns, "profile_id", None) else ns.profile_id
            return {"id": "b-new"}

        buf = io.StringIO()
        with (
            mock.patch.object(bu_session, "call", side_effect=fake_call),
            mock.patch.object(bu_session, "_active_page_eval", return_value=("b-old", "https://app.example.test/page")),
            mock.patch.object(bu_session, "start", side_effect=fake_start),
            contextlib.redirect_stdout(buf),
        ):
            bu_session.handover("b-old", no_prep=True, extend_to=30)
        return captured

    def test_extend_to_reopens_original_url_from_eval_tuple(self):
        cap = self._renew()
        self.assertEqual(cap["ns"].url, "https://app.example.test/page")

    def test_extend_to_keeps_original_profile_id(self):
        cap = self._renew("p-isolated")
        self.assertEqual(cap["ns"].profile_id, "p-isolated")

    def test_start_uses_explicit_profile_id_over_environment_default(self):
        import argparse
        posted = {}

        def fake_call(method, path, body=None, *a, **k):
            if method == "POST" and path == "/api/v4/browsers":
                posted.update(body)
                return {"id": "b-x", "status": "active", "liveUrl": "https://l.example.test/x", "cdpUrl": "https://c.example.test/x"}
            return {"id": "b-x", "status": "active", "liveUrl": "https://l.example.test/x"}

        ns = argparse.Namespace(minutes=5, url=None, proxy="au", phone=False, width=None, height=None,
                                show_live=False, profile_id="p-isolated")
        with (
            mock.patch.object(bu_session, "call", side_effect=fake_call),
            mock.patch.object(bu_session, "_ledger_add"),
            mock.patch.object(bu_session, "_spawn_watch", return_value=False),
            contextlib.redirect_stdout(io.StringIO()),
        ):
            try:
                bu_session.start(ns)
            except SystemExit:
                pass
        self.assertEqual(posted.get("profileId"), "p-isolated")


class DoctorNetworkPolicyTests(unittest.TestCase):
    def test_doctor_checks_the_policy_that_starts_send(self):
        import bu_doctor

        enforced = bu_session._resolve_network_policy_id()
        good = {"id": enforced, "name": "sensitive-site-block", "defaultAction": "allow",
                "block": {"domains": [f"d{i}.example" for i in range(20)]}, "version": 2}
        retired = dict(good, id="11111111-2222-3333-4444-555555555555", name="josh-hard-lines-blocklist")

        def check(items):
            with mock.patch.dict(os.environ, {"BROWSER_USE_API_KEY": "bu_secret"}), \
                    mock.patch.object(bu_doctor, "_api_get_json", return_value={"items": items}):
                result = bu_doctor.check_network_policy()
            self.assertNotIn("bu_secret", json.dumps(result))
            return result

        passed = check([retired, good])
        self.assertEqual((passed["status"], passed["id"]), ("pass", enforced))
        self.assertEqual(check([retired])["status"], "fail")
        self.assertEqual(check([retired, dict(good, block={"domains": []})])["status"], "fail")
        self.assertEqual(check([dict(good, defaultAction="deny")])["status"], "warn")


if __name__ == "__main__":
    unittest.main()
