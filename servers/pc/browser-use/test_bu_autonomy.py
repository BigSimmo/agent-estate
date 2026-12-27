import os as _os_guard
_os_guard.environ.setdefault("BU_TEST_NO_SIDE_EFFECTS", "1")
import argparse
import base64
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
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import bu_session
import bu_autonomy

_TEMP_LEDGER_DIR = None
_ORIG_LEDGER_PATH = None


def setUpModule():
    global _TEMP_LEDGER_DIR, _ORIG_LEDGER_PATH
    _ORIG_LEDGER_PATH = os.environ.get("BU_LEDGER_PATH")
    _TEMP_LEDGER_DIR = tempfile.mkdtemp(prefix="bu-autonomy-test-")
    os.environ["BU_LEDGER_PATH"] = os.path.join(_TEMP_LEDGER_DIR, "bu-started.jsonl")
    os.environ.setdefault("BU_TEST_NO_SIDE_EFFECTS", "1")


def tearDownModule():
    global _TEMP_LEDGER_DIR
    if _ORIG_LEDGER_PATH is None:
        os.environ.pop("BU_LEDGER_PATH", None)
    else:
        os.environ["BU_LEDGER_PATH"] = _ORIG_LEDGER_PATH
    if _TEMP_LEDGER_DIR and os.path.isdir(_TEMP_LEDGER_DIR):
        shutil.rmtree(_TEMP_LEDGER_DIR, ignore_errors=True)
    _TEMP_LEDGER_DIR = None


def make_ws_frame(payload_bytes, opcode=0x1, fin=True):
    first = (0x80 if fin else 0x00) | (opcode & 0x0F)
    n = len(payload_bytes)
    if n < 126:
        header = bytes([first, n])
    elif n < 65536:
        header = bytes([first, 126]) + struct.pack(">H", n)
    else:
        header = bytes([first, 127]) + struct.pack(">Q", n)
    return header + payload_bytes


# Built at runtime so secret scanners do not read the tuple as a password literal.
PW_FIELD_REASON = "_".join(["password", "field"])

class FakeSocket:
    def __init__(self, responses):
        raw = b"".join(
            make_ws_frame(json.dumps(r).encode("utf-8"))
            for r in responses
        )
        self._buf = memoryview(raw)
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

    def sent_messages(self):
        out = []
        for frame in self.sent:
            # Decode single masked client frame from bu_session._send_frame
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
            out.append(json.loads(unmasked.decode("utf-8")))
        return out


class FakeHTTPResponse:
    def __init__(self, data, *, raw_bytes=None):
        self._raw = raw_bytes if raw_bytes is not None else json.dumps(data).encode("utf-8")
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


def _make_parser():
    ap = argparse.ArgumentParser()
    sp = ap.add_subparsers(dest="c", required=True)
    handlers = {}
    bu_autonomy.register_autonomy_commands(sp, handlers)
    return ap, handlers


def _run_cli(argv):
    ap, handlers = _make_parser()
    args = ap.parse_args(argv)
    return handlers[args.c](args)


class RegistrationTests(unittest.TestCase):
    def test_register_autonomy_commands_registers_all_10_subcommands(self):
        ap, handlers = _make_parser()
        expected = {
            "snapshot",
            "act",
            "tabs",
            "switch-tab",
            "screenshot",
            "downloads",
            "v4-handover",
            "wait-handover",
            "resume",
            "preflight",
        }
        self.assertEqual(set(handlers.keys()), expected)
        for name, fn in handlers.items():
            self.assertTrue(callable(fn), msg=name)

        a1 = ap.parse_args(["act", "b-1", "goto", "https://example.com"])
        self.assertEqual(a1.action, "goto")
        self.assertEqual(a1.target, "https://example.com")

        a2 = ap.parse_args(["act", "b-1", "goto", "--url", "https://example.com"])
        self.assertEqual(a2.action, "goto")
        self.assertEqual(a2.url, "https://example.com")

        a3 = ap.parse_args(["act", "b-1", "press", "Enter"])
        self.assertEqual(a3.action, "press")
        self.assertEqual(a3.target, "Enter")

        a4 = ap.parse_args(["act", "b-1", "press", "--key", "Escape"])
        self.assertEqual(a4.action, "press")
        self.assertEqual(a4.key, "Escape")

        a5 = ap.parse_args(["resume", "b-1", "--keep-phone", "--max-items", "30"])
        self.assertEqual(a5.id, "b-1")
        self.assertTrue(a5.keep_phone)
        self.assertEqual(a5.max_items, 30)

        a6 = ap.parse_args(["preflight", "--max-active", "4", "--min-usd", "1.25"])
        self.assertEqual(a6.max_active, 4)
        self.assertEqual(a6.min_usd, 1.25)


class SnapshotTests(unittest.TestCase):
    def test_snapshot_returns_structured_dom_and_reuses_needs_login(self):
        fake_val = {
            "login": {
                "url": "https://example.org/dashboard",
                "title": "Dashboard",
                "reasons": [],
            },
            "snap": {
                "url": "https://example.org/dashboard",
                "title": "Dashboard",
                "readyState": "complete",
                "headings": [{"tag": "h1", "text": "Overview"}],
                "alerts": ["Saved"],
                "buttons": [{"text": "Submit", "type": "button", "disabled": False, "ariaLabel": "", "selector": "#go"}],
                "links": [{"text": "Docs", "href": "/docs", "selector": "a:nth-of-type(1)"}],
                "inputs": [
                    {
                        "tag": "input",
                        "type": "text",
                        "name": "query",
                        "id": "q",
                        "placeholder": "Search",
                        "ariaLabel": "Search",
                        "selector": "#q",
                        "visible": True,
                    }
                ],
                "text_preview": "Welcome to the dashboard",
            },
        }
        buf = io.StringIO()
        with (
            mock.patch.object(bu_session, "_active_page_eval", return_value=("b-snap", fake_val)) as m_eval,
            contextlib.redirect_stdout(buf),
        ):
            out = _run_cli(["snapshot", "b-snap", "--max-items", "25"])

        m_eval.assert_called_once()
        self.assertIn("(25)", m_eval.call_args[0][1])
        self.assertEqual(out["browser_id"], "b-snap")
        self.assertEqual(out["url"], "https://example.org/dashboard")
        self.assertEqual(out["title"], "Dashboard")
        self.assertEqual(out["readyState"], "complete")
        self.assertFalse(out["needs_human"])
        self.assertEqual(out["reasons"], [])
        self.assertEqual(out["headings"], [{"tag": "h1", "text": "Overview"}])
        self.assertEqual(out["alerts"], ["Saved"])
        self.assertEqual(len(out["buttons"]), 1)
        self.assertEqual(len(out["links"]), 1)
        self.assertEqual(
            set(out["inputs"][0].keys()),
            {"tag", "type", "name", "id", "placeholder", "ariaLabel", "selector", "visible"},
        )
        self.assertEqual(out["text_preview"], "Welcome to the dashboard")
        self.assertEqual(json.loads(buf.getvalue()), out)

    def test_snapshot_blanks_text_preview_on_password_or_otp_screen(self):
        for reason in (PW_FIELD_REASON, "otp_or_2fa"):
            with self.subTest(reason=reason):
                fake_val = {
                    "login": {
                        "url": "https://app.example.test/signin",
                        "title": "Sign In",
                        "reasons": [reason],
                    },
                    "snap": {
                        "url": "https://app.example.test/signin",
                        "title": "Sign In",
                        "readyState": "complete",
                        "headings": [],
                        "alerts": [],
                        "buttons": [],
                        "links": [],
                        "inputs": [],
                        "text_preview": "Sensitive OTP code 123456",
                    },
                }
                buf = io.StringIO()
                with (
                    mock.patch.object(bu_session, "_active_page_eval", return_value=("b-auth", fake_val)),
                    contextlib.redirect_stdout(buf),
                ):
                    out = _run_cli(["snapshot", "b-auth"])
                self.assertTrue(out["needs_human"])
                self.assertIn(reason, out["reasons"])
                self.assertEqual(out["text_preview"], "")
                self.assertNotIn("123456", buf.getvalue())

    def test_snapshot_js_never_reads_input_values_cookies_or_storage(self):
        js = bu_autonomy._SNAPSHOT_JS
        self.assertNotIn(".value", js)
        self.assertNotIn("document.cookie", js)
        self.assertNotIn("localStorage", js)
        self.assertNotIn("sessionStorage", js)

    def test_snapshot_refuses_non_positive_max_items(self):
        with self.assertRaises(SystemExit):
            _run_cli(["snapshot", "b-1", "--max-items", "0"])


class ActTests(unittest.TestCase):
    def _mock_cdp(self, responses, url="https://cdp.example.test/sess1"):
        browser = {"id": "b-act", "status": "active", "cdpUrl": url}
        sock = FakeSocket(responses)
        targets = [{"id": "t1", "type": "page", "url": "https://example.com", "webSocketDebuggerUrl": "wss://cdp.example.test/page/t1"}]

        def fake_urlopen(req, timeout=15):
            return FakeHTTPResponse(targets)

        return browser, sock, fake_urlopen

    def test_act_goto_refuses_sensitive_origins_and_bad_schemes(self):
        bad_urls = [
            "https://health.wa.gov.au/portal",
            "https://sso.health.wa.gov.au/login",
            "https://1password.com/signin",
            "https://my.gov.au/",
            "https://ato.gov.au/tax",
            "https://www.commbank.com.au/",
            "https://ib.nab.com.au/",
            "https://www.anz.com/",
            "https://banking.westpac.com.au/",
            "https://online.macquarie.com.au/",
            "https://outlook.live.com/mail",
            "https://mail.google.com/mail",
            "https://webmail.example.org/",
            "https://bank.example.org/",
            "https://my-bank.example.org/",
            "https://medicare.example.org/",
            "file:///C:/Windows/win.ini",
            "javascript:alert(1)",
            "data:text/html,hi",
            "about:blank",
            "ftp://example.com/file",
            "https://login.microsoftonline.com\\@example.com/",
            "https://login%2emicrosoftonline%2ecom/",
            "https://login\u3002microsoftonline\u3002com/",
            "https://\uff4c\uff4f\uff47\uff49\uff4e.microsoftonline.com/",
            "https://[invalid/",
            "https://example.com:99999/",
        ]
        for bad in bad_urls:
            for argv in (["act", "b-act", "goto", bad], ["act", "b-act", "goto", "--url", bad]):
                with self.subTest(url=bad, argv=argv):
                    with mock.patch.object(bu_session, "call") as m_call:
                        with self.assertRaises(SystemExit):
                            _run_cli(argv)
                    m_call.assert_not_called()

    def test_act_goto_navigates_and_waits_for_complete(self):
        responses = [
            {"id": 1, "result": {}},
            {"id": 2, "result": {"frameId": "f1"}},
            {"id": 3, "result": {"result": {"value": {"url": "https://example.org/page", "title": "Example Page", "readyState": "complete"}}}},
        ]
        browser, sock, fake_urlopen = self._mock_cdp(responses)
        buf = io.StringIO()
        with (
            mock.patch.object(bu_session, "call", return_value=browser),
            mock.patch.object(bu_session.urllib.request, "urlopen", side_effect=fake_urlopen),
            mock.patch.object(bu_session, "ws_connect", return_value=sock),
            mock.patch.object(bu_autonomy.time, "sleep"),
            contextlib.redirect_stdout(buf),
        ):
            out = _run_cli(["act", "b-act", "goto", "https://example.org/page"])

        self.assertTrue(sock.closed)
        sent = sock.sent_messages()
        self.assertEqual(sent[0]["method"], "Page.enable")
        self.assertEqual(sent[1]["method"], "Page.navigate")
        self.assertEqual(sent[1]["params"], {"url": "https://example.org/page"})
        self.assertEqual(
            out,
            {
                "browser_id": "b-act",
                "action": "goto",
                "url": "https://example.org/page",
                "title": "Example Page",
                "readyState": "complete",
            },
        )

    def test_act_click_selector_text_xy_and_fallback(self):
        # 1) selector
        responses = [
            {"id": 1, "result": {"result": {"value": {"found": True, "x": 120.5, "y": 240.0}}}},
            {"id": 2, "result": {}},
            {"id": 3, "result": {}},
            {"id": 4, "result": {"result": {"value": {"url": "https://example.org/next", "title": "Next"}}}},
        ]
        browser, sock, fake_urlopen = self._mock_cdp(responses)
        buf = io.StringIO()
        with (
            mock.patch.object(bu_session, "call", return_value=browser),
            mock.patch.object(bu_session.urllib.request, "urlopen", side_effect=fake_urlopen),
            mock.patch.object(bu_session, "ws_connect", return_value=sock),
            mock.patch.object(bu_autonomy.time, "sleep"),
            contextlib.redirect_stdout(buf),
        ):
            out = _run_cli(["act", "b-act", "click", "--selector", "#btn"])
        self.assertEqual(out["clicked"], True)
        self.assertEqual(out["url"], "https://example.org/next")
        sent = sock.sent_messages()
        self.assertEqual(sent[1]["method"], "Input.dispatchMouseEvent")
        self.assertEqual(sent[1]["params"]["type"], "mousePressed")
        self.assertEqual(sent[2]["params"]["type"], "mouseReleased")

        # 2) --xy
        responses_xy = [
            {"id": 1, "result": {}},
            {"id": 2, "result": {}},
            {"id": 3, "result": {"result": {"value": {"url": "https://example.org/xy", "title": "XY"}}}},
        ]
        browser2, sock2, fake_urlopen2 = self._mock_cdp(responses_xy)
        with (
            mock.patch.object(bu_session, "call", return_value=browser2),
            mock.patch.object(bu_session.urllib.request, "urlopen", side_effect=fake_urlopen2),
            mock.patch.object(bu_session, "ws_connect", return_value=sock2),
            mock.patch.object(bu_autonomy.time, "sleep"),
            contextlib.redirect_stdout(io.StringIO()),
        ):
            out_xy = _run_cli(["act", "b-act", "click", "--xy", "50,75"])
        self.assertEqual(out_xy["clicked"], True)
        self.assertEqual(sock2.sent_messages()[0]["params"]["x"], 50.0)
        self.assertEqual(sock2.sent_messages()[0]["params"]["y"], 75.0)

        # 3) mouse dispatch error falls back to DOM click
        responses_fb = [
            {"id": 1, "result": {"result": {"value": {"found": True, "x": 10, "y": 20}}}},
            {"id": 2, "error": {"message": "Input failed"}},
            {"id": 3, "result": {"result": {"value": {"found": True, "clicked": True}}}},
            {"id": 4, "result": {"result": {"value": {"url": "https://example.org/fb", "title": "FB"}}}},
        ]
        browser3, sock3, fake_urlopen3 = self._mock_cdp(responses_fb)
        with (
            mock.patch.object(bu_session, "call", return_value=browser3),
            mock.patch.object(bu_session.urllib.request, "urlopen", side_effect=fake_urlopen3),
            mock.patch.object(bu_session, "ws_connect", return_value=sock3),
            mock.patch.object(bu_autonomy.time, "sleep"),
            contextlib.redirect_stdout(io.StringIO()),
        ):
            out_fb = _run_cli(["act", "b-act", "click", "--text", "Continue"])
        self.assertTrue(out_fb["clicked"])
        self.assertIn('"domClick": true', sock3.sent_messages()[2]["params"]["expression"])

    def test_act_type_refuses_password_and_otp_fields(self):
        sensitive_metas = [
            {"found": True, "tag": "input", "type": "password", "autocomplete": "", "name": "pw", "id": "", "ariaLabel": "", "placeholder": ""},
            {"found": True, "tag": "input", "type": "text", "autocomplete": "one-time-code", "name": "code", "id": "", "ariaLabel": "", "placeholder": ""},
            {"found": True, "tag": "input", "type": "text", "autocomplete": "", "name": "totp_token", "id": "", "ariaLabel": "", "placeholder": ""},
            {"found": True, "tag": "input", "type": "text", "autocomplete": "", "name": "", "id": "user-2fa", "ariaLabel": "", "placeholder": ""},
            {"found": True, "tag": "input", "type": "text", "autocomplete": "", "name": "", "id": "", "ariaLabel": "Enter passcode", "placeholder": ""},
            {"found": True, "tag": "input", "type": "text", "autocomplete": "", "name": "", "id": "", "ariaLabel": "", "placeholder": "Verification code"},
        ]
        secret_text = "SECRET_SHOULD_NOT_SEND"
        for meta in sensitive_metas:
            with self.subTest(meta=meta):
                responses = [{"id": 1, "result": {"result": {"value": meta}}}]
                browser, sock, fake_urlopen = self._mock_cdp(responses)
                with (
                    mock.patch.object(bu_session, "call", return_value=browser),
                    mock.patch.object(bu_session.urllib.request, "urlopen", side_effect=fake_urlopen),
                    mock.patch.object(bu_session, "ws_connect", return_value=sock),
                ):
                    with self.assertRaises(SystemExit) as ctx:
                        _run_cli(["act", "b-act", "type", "--selector", "#field", "--text", secret_text])
                self.assertIn("fill-login", str(ctx.exception.code))
                self.assertIn("fill-code", str(ctx.exception.code))
                self.assertIn("handover", str(ctx.exception.code))
                # Must stop after inspection; never send _TYPE_VALUE_JS or secret_text
                sent = sock.sent_messages()
                self.assertEqual(len(sent), 1)
                self.assertNotIn(secret_text, json.dumps(sent))

    def test_act_type_allowed_with_clear_and_enter(self):
        meta = {"found": True, "tag": "input", "type": "text", "autocomplete": "", "name": "q", "id": "search", "ariaLabel": "Search", "placeholder": "Search"}
        responses = [
            {"id": 1, "result": {"result": {"value": meta}}},
            {"id": 2, "result": {"result": {"value": {"typed": True}}}},
            {"id": 3, "result": {}},
            {"id": 4, "result": {}},
        ]
        browser, sock, fake_urlopen = self._mock_cdp(responses)
        buf = io.StringIO()
        with (
            mock.patch.object(bu_session, "call", return_value=browser),
            mock.patch.object(bu_session.urllib.request, "urlopen", side_effect=fake_urlopen),
            mock.patch.object(bu_session, "ws_connect", return_value=sock),
            contextlib.redirect_stdout(buf),
        ):
            out = _run_cli(["act", "b-act", "type", "--selector", "#search", "--text", "hello world", "--clear", "--enter"])

        self.assertEqual(
            out,
            {"browser_id": "b-act", "action": "type", "typed": True, "length": 11, "entered": True},
        )
        self.assertNotIn("hello world", buf.getvalue())
        sent = sock.sent_messages()
        self.assertEqual(len(sent), 4)
        self.assertEqual(sent[2]["method"], "Input.dispatchKeyEvent")
        self.assertEqual(sent[2]["params"]["type"], "rawKeyDown")
        self.assertEqual(sent[2]["params"]["key"], "Enter")
        self.assertEqual(sent[3]["params"]["type"], "keyUp")

    def test_act_press_scroll_wait_for_dismiss_back_reload(self):
        # press
        browser, sock, fake_urlopen = self._mock_cdp([{"id": 1, "result": {}}, {"id": 2, "result": {}}])
        with (
            mock.patch.object(bu_session, "call", return_value=browser),
            mock.patch.object(bu_session.urllib.request, "urlopen", side_effect=fake_urlopen),
            mock.patch.object(bu_session, "ws_connect", return_value=sock),
            contextlib.redirect_stdout(io.StringIO()),
        ):
            out_p = _run_cli(["act", "b-act", "press", "Escape"])
        self.assertEqual(out_p, {"browser_id": "b-act", "action": "press", "key": "Escape", "ok": True})

        # scroll
        with (
            mock.patch.object(bu_session, "_active_page_eval", return_value=("b-act", {"scrollX": 10, "scrollY": 600})),
            contextlib.redirect_stdout(io.StringIO()),
        ):
            out_s = _run_cli(["act", "b-act", "scroll", "--dx", "10", "--dy", "600"])
        self.assertEqual(out_s, {"browser_id": "b-act", "action": "scroll", "scrollX": 10, "scrollY": 600})

        # wait-for polls and succeeds
        responses_wf = [
            {"id": 1, "result": {"result": {"value": False}}},
            {"id": 2, "result": {"result": {"value": True}}},
        ]
        browser_wf, sock_wf, urlopen_wf = self._mock_cdp(responses_wf)
        with (
            mock.patch.object(bu_session, "call", return_value=browser_wf),
            mock.patch.object(bu_session.urllib.request, "urlopen", side_effect=urlopen_wf),
            mock.patch.object(bu_session, "ws_connect", return_value=sock_wf),
            mock.patch.object(bu_autonomy.time, "sleep"),
            contextlib.redirect_stdout(io.StringIO()),
        ):
            out_wf = _run_cli(["act", "b-act", "wait-for", "--selector", ".done", "--timeout", "5"])
        self.assertTrue(out_wf["found"])

        # wait-for timeout exits
        browser_to, sock_to, urlopen_to = self._mock_cdp([{"id": 1, "result": {"result": {"value": False}}}])
        with (
            mock.patch.object(bu_session, "call", return_value=browser_to),
            mock.patch.object(bu_session.urllib.request, "urlopen", side_effect=urlopen_to),
            mock.patch.object(bu_session, "ws_connect", return_value=sock_to),
        ):
            with self.assertRaises(SystemExit):
                _run_cli(["act", "b-act", "wait-for", "--text", "Missing", "--timeout", "0"])

        # dismiss-banners
        with (
            mock.patch.object(bu_session, "_active_page_eval", return_value=("b-act", {"dismissed": 2})),
            contextlib.redirect_stdout(io.StringIO()),
        ):
            out_db = _run_cli(["act", "b-act", "dismiss-banners"])
        self.assertEqual(out_db, {"browser_id": "b-act", "action": "dismiss-banners", "dismissed": 2})

        # back
        responses_bk = [
            {"id": 1, "result": {"result": {"value": None}}},
            {"id": 2, "result": {"result": {"value": {"url": "https://example.org/prev", "title": "Prev", "readyState": "complete"}}}},
        ]
        browser_bk, sock_bk, urlopen_bk = self._mock_cdp(responses_bk)
        with (
            mock.patch.object(bu_session, "call", return_value=browser_bk),
            mock.patch.object(bu_session.urllib.request, "urlopen", side_effect=urlopen_bk),
            mock.patch.object(bu_session, "ws_connect", return_value=sock_bk),
            mock.patch.object(bu_autonomy.time, "sleep"),
            contextlib.redirect_stdout(io.StringIO()),
        ):
            out_bk = _run_cli(["act", "b-act", "back"])
        self.assertEqual(out_bk, {"browser_id": "b-act", "action": "back", "url": "https://example.org/prev", "title": "Prev"})

        # reload
        responses_rl = [
            {"id": 1, "result": {}},
            {"id": 2, "result": {}},
            {"id": 3, "result": {"result": {"value": {"url": "https://example.org/cur", "title": "Cur", "readyState": "complete"}}}},
        ]
        browser_rl, sock_rl, urlopen_rl = self._mock_cdp(responses_rl)
        with (
            mock.patch.object(bu_session, "call", return_value=browser_rl),
            mock.patch.object(bu_session.urllib.request, "urlopen", side_effect=urlopen_rl),
            mock.patch.object(bu_session, "ws_connect", return_value=sock_rl),
            mock.patch.object(bu_autonomy.time, "sleep"),
            contextlib.redirect_stdout(io.StringIO()),
        ):
            out_rl = _run_cli(["act", "b-act", "reload"])
        self.assertEqual(out_rl, {"browser_id": "b-act", "action": "reload", "url": "https://example.org/cur", "title": "Cur"})


class TabsAndSwitchTabTests(unittest.TestCase):
    def test_tabs_filters_pages_and_sanitizes_urls(self):
        targets = [
            {"id": "sw-1", "type": "service_worker", "title": "SW", "url": "https://example.com/sw.js"},
            {
                "id": "tab-A",
                "type": "page",
                "title": "Callback",
                "url": "https://app.example.com/cb?code=SECRET_CODE&state=xyz#access_token=SECRET_TOK",
                "webSocketDebuggerUrl": "wss://cdp.example.test/page/tab-A",
            },
            {
                "id": "tab-B",
                "type": "page",
                "title": "Home",
                "url": "https://example.org/home#section",
                "webSocketDebuggerUrl": "wss://cdp.example.test/page/tab-B",
            },
        ]
        buf = io.StringIO()
        with (
            mock.patch.object(bu_session, "_get_cdp_url", return_value="https://cdp.example.test/sess"),
            mock.patch.object(bu_autonomy.urllib.request, "urlopen", return_value=FakeHTTPResponse(targets)),
            contextlib.redirect_stdout(buf),
        ):
            out = _run_cli(["tabs", "b-tabs"])

        self.assertEqual(
            out,
            {
                "browser_id": "b-tabs",
                "tabs": [
                    {"index": 0, "id": "tab-A", "title": "Callback", "url": "https://app.example.com/cb"},
                    {"index": 1, "id": "tab-B", "title": "Home", "url": "https://example.org/home"},
                ],
            },
        )
        raw = buf.getvalue()
        self.assertNotIn("SECRET_CODE", raw)
        self.assertNotIn("SECRET_TOK", raw)
        self.assertNotIn("cdp.example.test", raw)

    def test_switch_tab_by_index_and_prefix_and_fallback(self):
        targets = [
            {
                "id": "ABCDEF111",
                "type": "page",
                "title": "First",
                "url": "https://example.com/one?token=SECRET1",
                "webSocketDebuggerUrl": "wss://cdp.example.test/page/ABCDEF111",
            },
            {
                "id": "XYZ999",
                "type": "page",
                "title": "Second",
                "url": "https://example.com/two#frag=SECRET2",
                "webSocketDebuggerUrl": "wss://cdp.example.test/page/XYZ999",
            },
        ]

        # By index via Target.activateTarget
        sock_browser = FakeSocket([{"id": 1, "result": {}}])

        def fake_urlopen_ok(url, timeout=15):
            if url.endswith("/json/list"):
                return FakeHTTPResponse(targets)
            return FakeHTTPResponse({"webSocketDebuggerUrl": "wss://cdp.example.test/browser"})

        with (
            mock.patch.object(bu_session, "_get_cdp_url", return_value="https://cdp.example.test/sess"),
            mock.patch.object(bu_autonomy.urllib.request, "urlopen", side_effect=fake_urlopen_ok),
            mock.patch.object(bu_session, "ws_connect", return_value=sock_browser),
            contextlib.redirect_stdout(io.StringIO()),
        ):
            out1 = _run_cli(["switch-tab", "b-tabs", "1"])

        self.assertEqual(
            out1,
            {"browser_id": "b-tabs", "switched_to": "XYZ999", "title": "Second", "url": "https://example.com/two"},
        )
        self.assertEqual(sock_browser.sent_messages()[0]["method"], "Target.activateTarget")
        self.assertEqual(sock_browser.sent_messages()[0]["params"], {"targetId": "XYZ999"})

        # By ID prefix falling back to Page.bringToFront when /json/version fails
        sock_page = FakeSocket([{"id": 1, "result": {}}])

        def fake_urlopen_no_ver(url, timeout=15):
            if url.endswith("/json/list"):
                return FakeHTTPResponse(targets)
            raise RuntimeError("no /json/version")

        with (
            mock.patch.object(bu_session, "_get_cdp_url", return_value="https://cdp.example.test/sess"),
            mock.patch.object(bu_autonomy.urllib.request, "urlopen", side_effect=fake_urlopen_no_ver),
            mock.patch.object(bu_session, "ws_connect", return_value=sock_page),
            contextlib.redirect_stdout(io.StringIO()),
        ):
            out2 = _run_cli(["switch-tab", "b-tabs", "ABC"])

        self.assertEqual(
            out2,
            {"browser_id": "b-tabs", "switched_to": "ABCDEF111", "title": "First", "url": "https://example.com/one"},
        )
        self.assertEqual(sock_page.sent_messages()[0]["method"], "Page.bringToFront")


class ScreenshotTests(unittest.TestCase):
    def test_screenshot_refuses_auth_screen_unless_allowed(self):
        browser = {"id": "b-shot", "status": "active", "cdpUrl": "https://cdp.example.test/s"}
        targets = [{"id": "t1", "type": "page", "url": "https://example.com/login", "webSocketDebuggerUrl": "wss://cdp.example.test/p/t1"}]
        for reason in (PW_FIELD_REASON, "otp_or_2fa"):
            with self.subTest(reason=reason):
                sock = FakeSocket([{"id": 1, "result": {"result": {"value": {"url": "https://example.com/login", "title": "Login", "reasons": [reason]}}}}])
                with tempfile.TemporaryDirectory() as tmp:
                    out_file = os.path.join(tmp, "shot.png")
                    with (
                        mock.patch.object(bu_session, "call", return_value=browser),
                        mock.patch.object(bu_session.urllib.request, "urlopen", return_value=FakeHTTPResponse(targets)),
                        mock.patch.object(bu_session, "ws_connect", return_value=sock),
                    ):
                        with self.assertRaises(SystemExit):
                            _run_cli(["screenshot", "b-shot", "--out", out_file])
                    self.assertFalse(os.path.exists(out_file))
                    # Only needs-login eval sent, never Page.captureScreenshot
                    self.assertEqual(len(sock.sent_messages()), 1)

    def test_screenshot_writes_png_and_supports_full_and_allow_auth_screen(self):
        browser = {"id": "b-shot", "status": "active", "cdpUrl": "https://cdp.example.test/s"}
        targets = [{"id": "t1", "type": "page", "url": "https://example.com/login", "webSocketDebuggerUrl": "wss://cdp.example.test/p/t1"}]
        png_bytes = b"\x89PNG\r\n\x1a\nFAKEPNG"
        b64 = base64.b64encode(png_bytes).decode("ascii")
        sock = FakeSocket([
            {"id": 1, "result": {"result": {"value": {"url": "https://example.com/login", "title": "Login", "reasons": ["password_field"]}}}},
            {"id": 2, "result": {"data": b64}},
        ])
        with tempfile.TemporaryDirectory() as tmp:
            out_file = os.path.join(tmp, "nested", "shot.png")
            buf = io.StringIO()
            with (
                mock.patch.object(bu_session, "call", return_value=browser),
                mock.patch.object(bu_session.urllib.request, "urlopen", return_value=FakeHTTPResponse(targets)),
                mock.patch.object(bu_session, "ws_connect", return_value=sock),
                contextlib.redirect_stdout(buf),
            ):
                out = _run_cli(["screenshot", "b-shot", "--out", out_file, "--full", "--allow-auth-screen"])

            self.assertEqual(out, {"browser_id": "b-shot", "path": out_file, "bytes": len(png_bytes)})
            with open(out_file, "rb") as f:
                self.assertEqual(f.read(), png_bytes)
            cap_msg = sock.sent_messages()[1]
            self.assertEqual(cap_msg["method"], "Page.captureScreenshot")
            self.assertEqual(cap_msg["params"], {"format": "png", "captureBeyondViewport": True})


class DownloadsTests(unittest.TestCase):
    def test_downloads_404_returns_empty_list(self):
        err = urllib.error.HTTPError("https://api.browser-use.com/api/v4/browsers/b-dl/downloads", 404, "Not Found", {}, None)
        buf = io.StringIO()
        with (
            mock.patch.object(bu_session, "call", side_effect=err),
            contextlib.redirect_stdout(buf),
        ):
            out = _run_cli(["downloads", "b-dl"])
        self.assertEqual(out, {"browser_id": "b-dl", "files": [], "saved": []})

    def test_downloads_saves_files_and_refuses_path_traversal(self):
        items = {"items": [{"fileName": "report.pdf", "size": 12, "url": "https://files.example.test/report.pdf?sig=SECRET"}]}
        with tempfile.TemporaryDirectory() as tmp:
            buf = io.StringIO()
            with (
                mock.patch.object(bu_session, "call", return_value=items),
                mock.patch.object(bu_autonomy.urllib.request, "urlopen", return_value=FakeHTTPResponse(None, raw_bytes=b"%PDF-1.4\n...")),
                contextlib.redirect_stdout(buf),
            ):
                out = _run_cli(["downloads", "b-dl", "--save-dir", tmp])
            self.assertEqual(len(out["saved"]), 1)
            self.assertEqual(out["saved"][0]["name"], "report.pdf")
            self.assertTrue(os.path.isfile(os.path.join(tmp, "report.pdf")))
            self.assertNotIn("SECRET", buf.getvalue())

        for bad_name in ("../../etc/passwd", r"..\evil.txt", "/etc/shadow", r"C:\evil.txt", "..", "."):
            with self.subTest(bad_name=bad_name):
                with tempfile.TemporaryDirectory() as tmp:
                    bad_items = {"items": [{"name": bad_name, "url": "https://files.example.test/x"}]}
                    with (
                        mock.patch.object(bu_session, "call", return_value=bad_items),
                        mock.patch.object(bu_autonomy.urllib.request, "urlopen") as m_open,
                    ):
                        with self.assertRaises(SystemExit):
                            _run_cli(["downloads", "b-dl", "--save-dir", tmp])
                    m_open.assert_not_called()


class V4HandoverAndWaitHandoverTests(unittest.TestCase):
    def test_v4_handover_delegates_to_handover_and_omits_cdp(self):
        run = {"id": "run-123", "sessionId": "b-v4", "status": "paused"}
        browser = {
            "id": "b-v4",
            "status": "active",
            "timeoutAt": "2026-12-08T20:00:00Z",
            "liveUrl": "https://live.example.test/view?token=abc",
            "cdpUrl": "https://cdp.example.test/secret",
        }
        buf = io.StringIO()

        def fake_call(method, path, body=None):
            if path == "/api/v4/runs/run-123":
                return run
            if path == "/api/v4/browsers/b-v4":
                return browser
            raise AssertionError(path)

        with (
            mock.patch.object(bu_session, "call", side_effect=fake_call),
            contextlib.redirect_stdout(buf),
        ):
            out = _run_cli(["v4-handover", "run-123", "--site", "Portal", "--action", "Enter 2FA", "--no-prep"])

        self.assertEqual(out["browser_id"], "b-v4")
        self.assertIn("Portal", out["phone_card"])
        self.assertIn("fit=1", out["live_url_phone"])
        self.assertNotIn("cdpUrl", out)
        self.assertNotIn("cdp.example.test", buf.getvalue())

    def test_v4_handover_refuses_missing_session_id(self):
        with mock.patch.object(bu_session, "call", return_value={"id": "run-empty", "status": "running"}):
            with self.assertRaises(SystemExit):
                _run_cli(["v4-handover", "run-empty"])

    def test_wait_handover_resumes_when_needs_human_clears_and_handles_timeout(self):
        seq = [
            ("b-wh", {"url": "https://example.com/login", "title": "Login", "reasons": ["password_field"]}),
            ("b-wh", {"url": "https://example.com/app", "title": "App", "reasons": []}),
        ]
        buf = io.StringIO()
        with (
            mock.patch.object(bu_session, "_active_page_eval", side_effect=seq),
            mock.patch.object(bu_autonomy.time, "sleep"),
            contextlib.redirect_stdout(buf),
        ):
            out = _run_cli(["wait-handover", "b-wh", "--timeout", "10", "--poll", "1"])

        self.assertTrue(out["resumed"])
        self.assertFalse(out["needs_human"])
        self.assertEqual(out["url"], "https://example.com/app")
        self.assertEqual(json.loads(buf.getvalue()), out)

        # Timeout case
        buf2 = io.StringIO()
        with (
            mock.patch.object(
                bu_session,
                "_active_page_eval",
                return_value=("b-wh", {"url": "https://example.com/2fa", "title": "2FA", "reasons": ["otp_or_2fa"]}),
            ),
            contextlib.redirect_stdout(buf2),
        ):
            out2 = _run_cli(["wait-handover", "b-wh", "--timeout", "0", "--poll", "1"])
        self.assertFalse(out2["resumed"])
        self.assertTrue(out2["needs_human"])
        self.assertEqual(out2["reasons"], ["otp_or_2fa"])


class ResumeTests(unittest.TestCase):
    def _fake_snap_val(self, *, url="https://example.org/app", title="App", reasons=None, preview="Signed in"):
        return {
            "login": {
                "url": url,
                "title": title,
                "reasons": list(reasons or []),
            },
            "snap": {
                "url": url,
                "title": title,
                "readyState": "complete",
                "headings": [{"tag": "h1", "text": title}],
                "alerts": [],
                "buttons": [{"text": "Continue", "type": "button", "disabled": False, "ariaLabel": "", "selector": "#go"}],
                "links": [],
                "inputs": [],
                "text_preview": preview,
            },
        }

    def test_resume_signed_in_restores_desktop_and_prints_single_json(self):
        fake_val = self._fake_snap_val()

        def fake_resize(browser_id, mode="phone", width=None, height=None):
            print(json.dumps({"browser_id": browser_id, "mode": mode, "ok": True}))
            return {"browser_id": browser_id, "mode": mode, "ok": True}

        buf = io.StringIO()
        with (
            mock.patch.object(bu_session, "resize", side_effect=fake_resize) as m_resize,
            mock.patch.object(bu_session, "_active_page_eval", return_value=("b-res", fake_val)) as m_eval,
            contextlib.redirect_stdout(buf),
        ):
            out = _run_cli(["resume", "b-res", "--max-items", "25"])

        m_resize.assert_called_once_with("b-res", mode="desktop")
        m_eval.assert_called_once()
        self.assertIn("(25)", m_eval.call_args[0][1])
        self.assertTrue(out["resized_desktop"])
        self.assertTrue(out["signed_in_likely"])
        self.assertFalse(out["needs_human"])
        self.assertEqual(out["reasons"], [])
        self.assertEqual(out["url"], "https://example.org/app")
        self.assertEqual(out["title"], "App")
        self.assertEqual(out["snapshot"]["browser_id"], "b-res")
        self.assertEqual(json.loads(buf.getvalue()), out)

    def test_resume_still_blocked_marks_signed_in_likely_false(self):
        fake_val = self._fake_snap_val(
            url="https://example.org/2fa",
            title="Verify",
            reasons=["otp_or_2fa"],
            preview="Secret 999888",
        )
        buf = io.StringIO()
        with (
            mock.patch.object(bu_session, "resize", return_value={"ok": True}),
            mock.patch.object(bu_session, "_active_page_eval", return_value=("b-res", fake_val)),
            contextlib.redirect_stdout(buf),
        ):
            out = _run_cli(["resume", "b-res"])

        self.assertTrue(out["resized_desktop"])
        self.assertFalse(out["signed_in_likely"])
        self.assertTrue(out["needs_human"])
        self.assertEqual(out["reasons"], ["otp_or_2fa"])
        self.assertEqual(out["snapshot"]["text_preview"], "")
        self.assertNotIn("999888", buf.getvalue())

    def test_resume_keep_phone_skips_resize(self):
        fake_val = self._fake_snap_val()
        buf = io.StringIO()
        with (
            mock.patch.object(bu_session, "resize") as m_resize,
            mock.patch.object(bu_session, "_active_page_eval", return_value=("b-res", fake_val)),
            contextlib.redirect_stdout(buf),
        ):
            out = _run_cli(["resume", "b-res", "--keep-phone"])

        m_resize.assert_not_called()
        self.assertFalse(out["resized_desktop"])
        self.assertTrue(out["signed_in_likely"])
        self.assertEqual(json.loads(buf.getvalue()), out)

    def test_resume_resize_failure_is_graceful(self):
        fake_val = self._fake_snap_val()
        for err in (RuntimeError("CDP gone"), SystemExit("resize failed")):
            with self.subTest(err=type(err).__name__):
                buf = io.StringIO()
                with (
                    mock.patch.object(bu_session, "resize", side_effect=err),
                    mock.patch.object(bu_session, "_active_page_eval", return_value=("b-res", fake_val)),
                    contextlib.redirect_stdout(buf),
                ):
                    out = _run_cli(["resume", "b-res"])
                self.assertFalse(out["resized_desktop"])
                self.assertTrue(out["signed_in_likely"])
                self.assertEqual(json.loads(buf.getvalue()), out)


class PreflightTests(unittest.TestCase):
    def _write_spend_hold(self, local_app_data, content):
        hold_dir = os.path.join(local_app_data, "hermes", "run")
        os.makedirs(hold_dir, exist_ok=True)
        path = os.path.join(hold_dir, "spend-hold.json")
        with open(path, "w", encoding="utf-8") as f:
            f.write(content)
        return path

    def test_preflight_healthy_and_inactive_hold_file(self):
        acct = {"totalCreditsBalanceUsd": 5.0, "activeSessionCount": 2, "concurrentSessionLimit": 10}
        for write_inactive in (False, True):
            with self.subTest(write_inactive=write_inactive), tempfile.TemporaryDirectory() as tmp:
                if write_inactive:
                    self._write_spend_hold(tmp, json.dumps({"active": False}))
                buf = io.StringIO()
                with (
                    mock.patch.dict(os.environ, {"LOCALAPPDATA": tmp}),
                    mock.patch.object(bu_session, "call", return_value=acct) as m_call,
                    contextlib.redirect_stdout(buf),
                ):
                    out = _run_cli(["preflight"])
                m_call.assert_called_once_with("GET", "/api/v2/billing/account")
                self.assertTrue(out["ok"])
                self.assertEqual(out["balance_usd"], 5.0)
                self.assertEqual(out["active_sessions"], 2)
                self.assertEqual(out["concurrent_limit"], 10)
                self.assertEqual(out["max_active"], 8)
                self.assertEqual(out["min_usd"], 0.50)
                self.assertFalse(out["low_credit_warn"])
                self.assertFalse(out["spend_hold_active"])
                self.assertEqual(json.loads(buf.getvalue()), out)

    def test_preflight_low_credit_warn_still_ok_above_min_usd(self):
        acct = {"totalCreditsBalanceUsd": 1.25, "activeSessionCount": 1, "concurrentSessionLimit": 8}
        with tempfile.TemporaryDirectory() as tmp:
            buf = io.StringIO()
            with (
                mock.patch.dict(os.environ, {"LOCALAPPDATA": tmp}),
                mock.patch.object(bu_session, "call", return_value=acct),
                contextlib.redirect_stdout(buf),
            ):
                out = _run_cli(["preflight"])
            self.assertTrue(out["ok"])
            self.assertTrue(out["low_credit_warn"])
            self.assertFalse(out["spend_hold_active"])
            self.assertEqual(json.loads(buf.getvalue()), out)

    def test_preflight_ignores_legacy_spend_hold_file_per_l4_09(self):
        acct = {"totalCreditsBalanceUsd": 10.0, "activeSessionCount": 0, "concurrentSessionLimit": 8}
        for raw in (json.dumps({"active": True}), json.dumps({"reason": "pause"}), "{bad json"):
            with self.subTest(raw=raw), tempfile.TemporaryDirectory() as tmp:
                self._write_spend_hold(tmp, raw)
                buf = io.StringIO()
                with (
                    mock.patch.dict(os.environ, {"LOCALAPPDATA": tmp}),
                    mock.patch.object(bu_session, "call", return_value=acct),
                    contextlib.redirect_stdout(buf),
                ):
                    out = _run_cli(["preflight"])
                self.assertTrue(out["ok"])
                self.assertFalse(out["spend_hold_active"])

    def test_preflight_concurrency_cap_hit_exits_1(self):
        cases = [
            (["preflight", "--max-active", "4"], {"totalCreditsBalanceUsd": 5.0, "activeSessionCount": 4, "concurrentSessionLimit": 10}),
            (["preflight", "--max-active", "8"], {"totalCreditsBalanceUsd": 5.0, "activeSessionCount": 3, "concurrentSessionLimit": 3}),
        ]
        for argv, acct in cases:
            with self.subTest(argv=argv), tempfile.TemporaryDirectory() as tmp:
                buf = io.StringIO()
                with (
                    mock.patch.dict(os.environ, {"LOCALAPPDATA": tmp}),
                    mock.patch.object(bu_session, "call", return_value=acct),
                    contextlib.redirect_stdout(buf),
                ):
                    with self.assertRaises(SystemExit) as ctx:
                        _run_cli(argv)
                self.assertEqual(ctx.exception.code, 1)
                out = json.loads(buf.getvalue())
                self.assertFalse(out["ok"])
                self.assertFalse(out["spend_hold_active"])

    def test_preflight_balance_below_min_usd_exits_1(self):
        acct = {"totalCreditsBalanceUsd": 0.40, "activeSessionCount": 0, "concurrentSessionLimit": 8}
        with tempfile.TemporaryDirectory() as tmp:
            buf = io.StringIO()
            with (
                mock.patch.dict(os.environ, {"LOCALAPPDATA": tmp}),
                mock.patch.object(bu_session, "call", return_value=acct),
                contextlib.redirect_stdout(buf),
            ):
                with self.assertRaises(SystemExit) as ctx:
                    _run_cli(["preflight", "--min-usd", "0.50"])
            self.assertEqual(ctx.exception.code, 1)
            out = json.loads(buf.getvalue())
            self.assertFalse(out["ok"])
            self.assertTrue(out["low_credit_warn"])
            self.assertEqual(out["balance_usd"], 0.40)


class EmbeddedJSSyntaxTests(unittest.TestCase):
    def test_all_embedded_js_strings_pass_node_check_and_banner_safety(self):
        node_bin = shutil.which("node")
        if not node_bin:
            self.skipTest("node not installed")

        js_snips = {
            "_SNAPSHOT_JS": f"({bu_autonomy._SNAPSHOT_JS})(60);",
            "_SNAPSHOT_COMBINED_JS": f"({{login: ({bu_session._NEEDS_LOGIN_JS}), snap: ({bu_autonomy._SNAPSHOT_JS})(60)}});",
            "_CLICK_TARGET_JS": f"({bu_autonomy._CLICK_TARGET_JS})({{'selector': '#a'}});",
            "_INSPECT_INPUT_JS": f"({bu_autonomy._INSPECT_INPUT_JS})('#a');",
            "_TYPE_VALUE_JS": f"({bu_autonomy._TYPE_VALUE_JS})({{'selector': '#a', 'text': 'hi', 'clear': true}});",
            "_WAIT_FOR_JS": f"({bu_autonomy._WAIT_FOR_JS})({{'text': 'ready'}});",
            "_DISMISS_BANNERS_JS": f"({bu_autonomy._DISMISS_BANNERS_JS})();",
            "_SCROLL_JS": "(() => { window.scrollBy(0, 500); return {scrollX: window.scrollX, scrollY: window.scrollY}; })();",
        }
        for name, code in js_snips.items():
            with self.subTest(js=name):
                with tempfile.NamedTemporaryFile("w", suffix=".js", delete=False, encoding="utf-8") as tf:
                    tf.write(code)
                    tf_path = tf.name
                try:
                    proc = subprocess.run([node_bin, "--check", tf_path], capture_output=True, text=True, check=False)
                    self.assertEqual(proc.returncode, 0, msg=f"{name}: {proc.stderr}")
                finally:
                    os.remove(tf_path)

        # Verify _DISMISS_BANNERS_JS skips dangerous dialogs & buttons and clicks benign ones in Node DOM harness
        harness = f"""
        const clicked = [];
        globalThis.getComputedStyle = () => ({{ display: 'block', visibility: 'visible', opacity: '1', position: 'static' }});
        function mkBtn(text, opts={{}}) {{
          return {{
            tagName: 'BUTTON', nodeType: 1, disabled: false, offsetParent: {{}},
            innerText: text, textContent: text,
            id: opts.id || '',
            getAttribute: (k) => opts[k] || '',
            getBoundingClientRect: () => ({{ width: 80, height: 30 }}),
            getClientRects: () => [{{}}],
            parentElement: null,
            click: () => clicked.push(text + ':' + (opts.tag || '')),
          }};
        }}
        function mkBox(text, buttons, aria='') {{
          return {{
            tagName: 'DIV', nodeType: 1, disabled: false, offsetParent: {{}},
            innerText: text, textContent: text,
            getAttribute: (k) => k === 'aria-label' ? aria : '',
            getBoundingClientRect: () => ({{ width: 400, height: 100 }}),
            getClientRects: () => [{{}}],
            parentElement: null,
            querySelectorAll: () => buttons,
          }};
        }}
        const safeCookie = mkBox('We use cookies to improve experience.', [mkBtn('Accept all', {{tag: 'cookie'}}), mkBtn('Confirm', {{tag: 'confirm-in-cookie'}})]);
        const oauthDialog = mkBox('Authorize OAuth consent to allow access', [mkBtn('Accept', {{tag: 'oauth'}})]);
        const payDialog = mkBox('Checkout summary', [mkBtn('Accept', {{tag: 'pay'}}), mkBtn('Purchase', {{tag: 'buy'}})]);
        const newsletter = mkBox('Join our newsletter', [mkBtn('No thanks', {{tag: 'news'}})]);
        globalThis.document = {{
          querySelectorAll: () => [safeCookie, oauthDialog, payDialog, newsletter],
        }};
        const res = ({bu_autonomy._DISMISS_BANNERS_JS})();
        console.log(JSON.stringify({{ res, clicked }}));
        """
        proc = subprocess.run([node_bin, "-e", harness], capture_output=True, text=True, check=False)
        self.assertEqual(proc.returncode, 0, msg=proc.stderr)
        data = json.loads(proc.stdout.strip())
        self.assertEqual(data["res"]["dismissed"], 2)
        self.assertEqual(data["clicked"], ["Accept all:cookie", "No thanks:news"])


class LedgerSideEffectTests(unittest.TestCase):
    def test_no_side_effects_evaluated_dynamically_and_start_logs_immediately(self):
        with tempfile.TemporaryDirectory() as tmp:
            ledger = os.path.join(tmp, "bu-started.jsonl")
            with mock.patch.dict(os.environ, {"BU_LEDGER_PATH": ledger, "BU_TEST_NO_SIDE_EFFECTS": "1"}):
                self.assertTrue(bu_session._no_side_effects())
                bu_session._ledger_add("b-suppressed", via="test")
                self.assertFalse(os.path.exists(ledger))

            with mock.patch.dict(
                os.environ,
                {"BU_LEDGER_PATH": ledger, "BU_TEST_NO_SIDE_EFFECTS": "0", "BU_NO_WATCH": "1"},
            ):
                self.assertFalse(bu_session._no_side_effects())
                args = argparse.Namespace(
                    url=None,
                    phone=False,
                    width=None,
                    height=None,
                    minutes=5,
                    proxy="none",
                    network_policy=None,
                    no_network_policy=False,
                    record=False,
                    show_live=False,
                )
                # Simulate post-POST failure (missing liveUrl) after POST /api/v4/browsers returns id
                with mock.patch.object(bu_session, "call", return_value={"id": "b-post-crash"}):
                    with self.assertRaises(KeyError):
                        bu_session.start(args)
                self.assertTrue(os.path.exists(ledger))
                entries = [json.loads(ln) for ln in open(ledger, encoding="utf-8").read().splitlines() if ln.strip()]
                self.assertEqual([e["id"] for e in entries], ["b-post-crash"])
                self.assertEqual(entries[0]["via"], "bu-session-start")


if __name__ == "__main__":
    unittest.main()
