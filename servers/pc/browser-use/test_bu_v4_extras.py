import contextlib
import io
import json
import os
import pathlib
import sys
import tempfile
import unittest
import urllib.error
from unittest import mock

os.environ.setdefault("BU_TEST_NO_SIDE_EFFECTS", "1")
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import bu_session
import bu_v4_extras

_SAMPLE_UUID = "11111111-2222-3333-4444-555555555555"
_SAMPLE_UUID_2 = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
_SAMPLE_UUID_3 = "99999999-8888-7777-6666-555555555555"


class FakeResp:
    def __init__(self, status=200, body=b"{}"):
        self.status = status
        self._body = body

    def read(self):
        return self._body

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        return False


class ConnectAndStatusTests(unittest.TestCase):
    def test_connect_already_connected_skips_authorize(self):
        buf = io.StringIO()
        with (
            mock.patch.object(bu_session, "call", return_value={"provider": "github", "is_connected": True}) as m_call,
            contextlib.redirect_stdout(buf),
        ):
            bu_session.main(["connect", "GitHub"])
        m_call.assert_called_once_with("GET", "/api/v4/integrations/github/status")
        out = json.loads(buf.getvalue())
        self.assertEqual(out, {"provider": "github", "is_connected": True, "already_connected": True})

    def test_connect_returns_authorize_url_when_disconnected(self):
        calls = [
            {"provider": "slack", "is_connected": False},
            {"provider": "slack", "redirect_url": "https://connect.composio.dev/link/xyz"},
        ]
        buf = io.StringIO()
        with (
            mock.patch.object(bu_session, "call", side_effect=calls) as m_call,
            contextlib.redirect_stdout(buf),
        ):
            bu_session.main(["connect", "slack"])
        self.assertEqual(
            m_call.call_args_list,
            [
                mock.call("GET", "/api/v4/integrations/slack/status"),
                mock.call("POST", "/api/v4/integrations/slack/authorize", {}),
            ],
        )
        out = json.loads(buf.getvalue())
        self.assertEqual(out["authorize_url"], "https://connect.composio.dev/link/xyz")

    def test_connect_rejects_bad_provider_and_http_redirect(self):
        with mock.patch.object(bu_session, "call") as m_call:
            with self.assertRaises(SystemExit):
                bu_session.main(["connect", "../bad/slug"])
        m_call.assert_not_called()

        with mock.patch.object(
            bu_session,
            "call",
            side_effect=[{"is_connected": False}, {"provider": "slack", "redirect_url": "http://insecure.test"}],
        ):
            with self.assertRaises(SystemExit):
                bu_session.main(["connect", "slack"])

    def test_integration_status(self):
        buf = io.StringIO()
        with (
            mock.patch.object(bu_session, "call", return_value={"provider": "outlook", "is_connected": True}),
            contextlib.redirect_stdout(buf),
        ):
            bu_session.main(["integration-status", "outlook"])
        self.assertEqual(json.loads(buf.getvalue()), {"provider": "outlook", "is_connected": True})

    def test_integrations_search_filters_and_sorts(self):
        fake = {
            "integrations": [
                {"provider": "zebra_slack", "display_name": "Zebra", "category": "messaging", "description": "Slack bridge", "is_connected": False, "auth_type": "api_key"},
                {"provider": "slack", "display_name": "Slack", "category": "messaging", "description": "Team chat", "is_connected": True, "auth_type": "oauth2"},
                {"provider": "notion", "display_name": "Notion", "category": "productivity", "description": "Docs", "is_connected": True, "auth_type": "oauth2"},
            ]
        }
        buf = io.StringIO()
        with (
            mock.patch.object(bu_session, "call", return_value=fake),
            contextlib.redirect_stdout(buf),
        ):
            bu_session.main(["integrations-search", "slack", "--limit", "5"])
        out = json.loads(buf.getvalue())
        self.assertEqual(out["total_matches"], 2)
        self.assertEqual([x["provider"] for x in out["integrations"]], ["slack", "zebra_slack"])

        buf_conn = io.StringIO()
        with (
            mock.patch.object(bu_session, "call", return_value=fake),
            contextlib.redirect_stdout(buf_conn),
        ):
            bu_session.main(["integrations-search", "--connected-only"])
        self.assertEqual([x["provider"] for x in json.loads(buf_conn.getvalue())["integrations"]], ["notion", "slack"])

        with self.assertRaises(SystemExit):
            bu_session.main(["integrations-search"])


class NetworkPolicyTests(unittest.TestCase):
    def test_network_policy_ensure_creates_caches_and_reuses(self):
        with tempfile.TemporaryDirectory() as tmp:
            cache = pathlib.Path(tmp) / "np.json"
            calls = [
                {"items": []},
                {
                    "id": _SAMPLE_UUID,
                    "name": "josh-hard-lines-blocklist",
                    "defaultAction": "allow",
                    "block": {"domains": list(bu_v4_extras.HARD_LINE_BLOCKED_DOMAINS)},
                    "version": 1,
                },
            ]
            buf = io.StringIO()
            with (
                mock.patch.dict(os.environ, {"BU_NETWORK_POLICY_CACHE": str(cache)}, clear=False),
                mock.patch.object(bu_session, "call", side_effect=calls) as m_call,
                contextlib.redirect_stdout(buf),
            ):
                os.environ.pop("BU_NETWORK_POLICY_ID", None)
                bu_session.main(["network-policy-ensure"])

            self.assertEqual(m_call.call_args_list[0][0], ("GET", "/api/v4/network-policies?pageSize=100&pageNumber=1"))
            self.assertEqual(m_call.call_args_list[1][0][0:2], ("POST", "/api/v4/network-policies"))
            out = json.loads(buf.getvalue())
            self.assertEqual(out["action"], "created")
            self.assertEqual(out["id"], _SAMPLE_UUID)
            self.assertTrue(cache.is_file())

            with mock.patch.dict(os.environ, {"BU_NETWORK_POLICY_CACHE": str(cache)}, clear=False):
                os.environ.pop("BU_NETWORK_POLICY_ID", None)
                self.assertEqual(bu_v4_extras.resolve_network_policy_id(), _SAMPLE_UUID)
                self.assertIsNone(bu_v4_extras.resolve_network_policy_id(disabled=True))
                self.assertEqual(bu_v4_extras.resolve_network_policy_id(explicit=_SAMPLE_UUID_2), _SAMPLE_UUID_2)

    def test_network_policy_ensure_updates_when_drift(self):
        with tempfile.TemporaryDirectory() as tmp:
            cache = pathlib.Path(tmp) / "np.json"
            existing = {
                "id": _SAMPLE_UUID,
                "name": "josh-hard-lines-blocklist",
                "defaultAction": "allow",
                "block": {"domains": ["health.wa.gov.au"]},
                "version": 1,
            }
            updated = dict(existing, block={"domains": list(bu_v4_extras.HARD_LINE_BLOCKED_DOMAINS)}, version=2)
            buf = io.StringIO()
            with (
                mock.patch.dict(os.environ, {"BU_NETWORK_POLICY_CACHE": str(cache)}, clear=False),
                mock.patch.object(bu_session, "call", side_effect=[{"items": [existing]}, updated]) as m_call,
                contextlib.redirect_stdout(buf),
            ):
                bu_session.main(["network-policy-ensure"])
            self.assertEqual(m_call.call_args_list[1][0][0:2], ("PATCH", f"/api/v4/network-policies/{_SAMPLE_UUID}"))
            self.assertEqual(json.loads(buf.getvalue())["action"], "updated")


class WorkspaceAndUploadTests(unittest.TestCase):
    def test_workspace_create_and_list(self):
        buf = io.StringIO()
        with (
            mock.patch.object(
                bu_session,
                "call",
                return_value={"id": _SAMPLE_UUID, "name": "demo-ws", "archived": False, "createdAt": "now", "updatedAt": "now"},
            ) as m_call,
            contextlib.redirect_stdout(buf),
        ):
            bu_session.main(["workspace-create", "--name", "demo-ws"])
        m_call.assert_called_once_with("POST", "/api/v4/workspaces", {"name": "demo-ws"})
        self.assertEqual(json.loads(buf.getvalue())["id"], _SAMPLE_UUID)

    def test_workspace_upload_puts_bytes_and_never_prints_presigned_url(self):
        with tempfile.TemporaryDirectory() as tmp:
            f = pathlib.Path(tmp) / "notes.csv"
            f.write_text("col1,col2\n1,2\n", encoding="utf-8")
            size = f.stat().st_size
            seen_reqs = []

            def fake_urlopen(req, timeout=60):
                seen_reqs.append((req.get_method(), req.full_url, dict(req.header_items()), req.data))
                return FakeResp(200)

            meta = {
                "files": [
                    {
                        "id": _SAMPLE_UUID_2,
                        "name": "notes.csv",
                        "storedName": "notes.csv",
                        "path": "uploads/notes.csv",
                        "willOverride": False,
                        "uploadUrl": "https://s3.example.test/presigned-put?sig=SECRET123",
                    }
                ]
            }
            buf = io.StringIO()
            with (
                mock.patch.object(bu_session, "call", return_value=meta) as m_call,
                mock.patch.object(bu_v4_extras.urllib.request, "urlopen", side_effect=fake_urlopen),
                contextlib.redirect_stdout(buf),
            ):
                bu_session.main(["workspace-upload", _SAMPLE_UUID, "--file", str(f)])

            m_call.assert_called_once_with(
                "POST",
                f"/api/v4/workspaces/{_SAMPLE_UUID}/files/upload",
                {"files": [{"name": "notes.csv", "contentType": "text/csv", "size": size}], "allowOverrides": True},
            )
            self.assertEqual(len(seen_reqs), 1)
            self.assertEqual(seen_reqs[0][0], "PUT")
            self.assertEqual(seen_reqs[0][1], "https://s3.example.test/presigned-put?sig=SECRET123")
            out = json.loads(buf.getvalue())
            self.assertTrue(out["uploaded"])
            self.assertEqual(out["file_id"], _SAMPLE_UUID_2)
            self.assertNotIn("SECRET123", buf.getvalue())
            self.assertNotIn("presigned-put", buf.getvalue())

    def test_browser_upload_multipart_and_mime_and_sensitive_guards(self):
        with tempfile.TemporaryDirectory() as tmp:
            good = pathlib.Path(tmp) / "doc.pdf"
            good.write_bytes(b"%PDF-1.4\n%test\n")
            seen_reqs = []

            def fake_urlopen(req, timeout=60):
                seen_reqs.append((req.get_method(), req.full_url, dict(req.header_items()), req.data))
                return FakeResp(204)

            meta = {
                "url": "https://s3.example.test/browser-post",
                "method": "POST",
                "fields": {"key": "k/doc.pdf", "x-amz-signature": "TOPSECRET"},
                "fileName": "doc.pdf",
                "expiresIn": 300,
            }
            buf = io.StringIO()
            with (
                mock.patch.object(bu_session, "call", return_value=meta),
                mock.patch.object(bu_v4_extras.urllib.request, "urlopen", side_effect=fake_urlopen),
                contextlib.redirect_stdout(buf),
            ):
                bu_session.main(["browser-upload", _SAMPLE_UUID, "--file", str(good)])
            self.assertEqual(seen_reqs[0][0], "POST")
            self.assertIn(b"TOPSECRET", seen_reqs[0][3])
            self.assertIn(b"%PDF-1.4", seen_reqs[0][3])
            self.assertNotIn("TOPSECRET", buf.getvalue())
            self.assertNotIn("browser-post", buf.getvalue())

            bad_ext = pathlib.Path(tmp) / "script.exe"
            bad_ext.write_bytes(b"MZ")
            with self.assertRaises(SystemExit):
                bu_session.main(["browser-upload", _SAMPLE_UUID, "--file", str(bad_ext)])

            env_file = pathlib.Path(tmp) / ".env.local"
            env_file.write_text("KEY=123", encoding="utf-8")
            with self.assertRaises(SystemExit):
                bu_session.main(["workspace-upload", _SAMPLE_UUID, "--file", str(env_file)])

            auth_file = pathlib.Path(tmp) / "auth.json"
            auth_file.write_text("{}", encoding="utf-8")
            with self.assertRaises(SystemExit):
                bu_session.main(["workspace-upload", _SAMPLE_UUID, "--file", str(auth_file)])

            with self.assertRaises(SystemExit):
                bu_v4_extras._validate_upload_file(r"D:\secrets\something.txt")

            err_404 = urllib.error.HTTPError(
                f"https://api.browser-use.com/api/v4/browsers/{_SAMPLE_UUID}/files",
                404,
                "Not Found",
                {},
                io.BytesIO(b"404 page not found"),
            )
            with mock.patch.object(bu_session, "call", side_effect=err_404):
                with self.assertRaises(SystemExit) as ctx_404:
                    bu_session.main(["browser-upload", _SAMPLE_UUID, "--file", str(good)])
            self.assertIn("workspace-upload", str(ctx_404.exception.code))


class SessionAndRunExpansionTests(unittest.TestCase):
    def test_session_queue_cost_and_cost_cap(self):
        buf = io.StringIO()
        with (
            mock.patch.object(
                bu_session,
                "call",
                return_value={"id": 42, "sessionId": _SAMPLE_UUID, "runId": _SAMPLE_UUID_2, "mode": "interrupt", "status": "pending"},
            ) as m_call,
            contextlib.redirect_stdout(buf),
        ):
            bu_session.main(
                ["session-queue", _SAMPLE_UUID, "--text", "Next step", "--interrupt", "--attach-file", _SAMPLE_UUID_3]
            )
        m_call.assert_called_once_with(
            "POST",
            f"/api/v4/sessions/{_SAMPLE_UUID}/queue",
            {"text": "Next step", "interrupt": True, "attachedFileIds": [_SAMPLE_UUID_3]},
        )

        buf2 = io.StringIO()
        with (
            mock.patch.object(bu_session, "call", return_value={"sessionId": _SAMPLE_UUID, "maxCostUsd": None}) as m_cap,
            contextlib.redirect_stdout(buf2),
        ):
            bu_session.main(["session-cost-cap", _SAMPLE_UUID])
        m_cap.assert_called_once_with("GET", f"/api/v4/sessions/{_SAMPLE_UUID}/cost-cap")

        with self.assertRaises(SystemExit):
            bu_session.main(["session-cost-cap", _SAMPLE_UUID, "--max-cost", "10"])

        with self.assertRaises(SystemExit):
            bu_session.main(["session-cost-cap", _SAMPLE_UUID, "--max-cost", "-1"])

    def test_v4_run_and_start_wire_new_v4_flags_and_network_policy(self):
        with tempfile.TemporaryDirectory() as tmp:
            schema_file = pathlib.Path(tmp) / "schema.json"
            schema_file.write_text('{"type":"object","properties":{"title":{"type":"string"}}}', encoding="utf-8")
            cache = pathlib.Path(tmp) / "np.json"
            cache.write_text(json.dumps({"id": _SAMPLE_UUID}), encoding="utf-8")

            resp = {"id": "r1", "sessionId": _SAMPLE_UUID_2, "status": "completed", "model": "bu-ultrafast"}
            buf = io.StringIO()
            with (
                mock.patch.dict(os.environ, {"BU_NETWORK_POLICY_CACHE": str(cache)}, clear=False),
                mock.patch.object(bu_session, "call", return_value=resp) as m_call,
                contextlib.redirect_stdout(buf),
            ):
                os.environ.pop("BU_NETWORK_POLICY_ID", None)
                bu_session.main(
                    [
                        "v4-run",
                        "--no-vault",
                        "--task",
                        "Extract title",
                        "--agentmail",
                        "--output-schema",
                        f"@{schema_file}",
                        "--max-cost",
                        "0.5",
                        "--keep-alive",
                        "300",
                        "--workspace-id",
                        _SAMPLE_UUID_3,
                        "--attach-file",
                        _SAMPLE_UUID_2,
                        "--judge",
                        "--record",
                    ]
                )
            payload = m_call.call_args[0][2]
            self.assertEqual(payload["model"], "gpt-6-luna")
            self.assertEqual(payload["agentmail"], True)
            self.assertEqual(payload["outputSchema"], {"type": "object", "properties": {"title": {"type": "string"}}})
            self.assertEqual(payload["maxCostUsd"], 0.5)
            self.assertEqual(payload["keepAlive"], 300)
            self.assertEqual(payload["workspaceId"], _SAMPLE_UUID_3)
            self.assertEqual(payload["attachedFileIds"], [_SAMPLE_UUID_2])
            self.assertEqual(payload["judge"], {})
            self.assertEqual(payload["browserSettings"]["record"], True)
            self.assertEqual(payload["browserSettings"]["networkPolicyId"], bu_session.DEFAULT_NETWORK_POLICY_ID)

            buf_explicit = io.StringIO()
            with (
                mock.patch.dict(os.environ, {"BU_NETWORK_POLICY_ID": "none"}, clear=False),
                mock.patch.object(bu_session, "call", return_value=resp) as m_explicit,
                contextlib.redirect_stdout(buf_explicit),
            ):
                bu_session.main(["v4-run", "--no-vault", "--task", "Fast", "--agentmail", "--model", "bu-ultrafast"])
            self.assertEqual(m_explicit.call_args[0][2]["model"], "bu-ultrafast")

            buf2 = io.StringIO()
            with (
                mock.patch.dict(os.environ, {"BU_NETWORK_POLICY_CACHE": str(cache)}, clear=False),
                mock.patch.object(
                    bu_session,
                    "call",
                    return_value={"id": "b1", "liveUrl": "https://live.example.test/#x", "timeoutAt": "2026-12-09T12:00:00Z"},
                ) as m_start,
                contextlib.redirect_stdout(buf2),
            ):
                os.environ.pop("BU_NETWORK_POLICY_ID", None)
                bu_session.main(["start", "--record"])
            start_body = m_start.call_args[0][2]
            self.assertEqual(start_body["networkPolicyId"], bu_session.DEFAULT_NETWORK_POLICY_ID)
            self.assertEqual(start_body["enableRecording"], True)


class V4EventsAndProxySetTests(unittest.TestCase):
    def test_v4_events_sanitizes_sensitive_fields_and_caps_limit_and_text(self):
        long_text = (
            "Navigated live_view_url=https://live.example.test/v?token=SECRET1 "
            "liveUrl=https://live.browser-use.com/abc "
            "cdpUrl=https://cdp.browser-use.com/s "
            "ws=wss://cdp.example.test/ws/99 "
            "key=bu_secretkey_12345678 "
            + ("X" * 250)
        )
        raw_events = {
            "events": [
                {
                    "id": "ev-1",
                    "ts": "2026-12-09T04:00:00Z",
                    "type": "tool_call",
                    "tool": "navigate",
                    "status": "ok",
                    "text": long_text,
                    "live_view_url": "https://live.example.test/secret-top",
                    "liveUrl": "https://live.example.test/secret-camel",
                    "cdpUrl": "https://cdp.example.test/secret-cdp",
                    "token": "top-secret-token",
                },
                {
                    "id": "ev-2",
                    "timestamp": "2026-12-09T04:00:05Z",
                    "eventType": "step",
                    "action": "click",
                    "status": "ok",
                    "message": "Clicked button via wss://socket.example.test/session",
                },
                {
                    "id": "ev-3",
                    "ts": "2026-12-09T04:00:10Z",
                    "type": "done",
                    "tool": "finish",
                    "status": "completed",
                    "text": "Should be excluded by limit=2",
                },
            ]
        }
        buf = io.StringIO()
        with (
            mock.patch.object(bu_session, "call", return_value=raw_events) as m_call,
            contextlib.redirect_stdout(buf),
        ):
            bu_session.main(["v4-events", _SAMPLE_UUID, "--limit", "2"])

        m_call.assert_called_once_with("GET", f"/api/v4/runs/{_SAMPLE_UUID}/events")
        raw_out = buf.getvalue()
        out = json.loads(raw_out)
        self.assertEqual(out["run_id"], _SAMPLE_UUID)
        self.assertEqual(out["count"], 2)
        self.assertEqual(len(out["events"]), 2)

        for forbidden in (
            "live_view_url",
            "liveUrl",
            "cdpUrl",
            "wss://",
            "SECRET1",
            "secret-top",
            "secret-camel",
            "secret-cdp",
            "top-secret-token",
            "bu_secretkey_12345678",
        ):
            self.assertNotIn(forbidden, raw_out)

        ev1 = out["events"][0]
        self.assertEqual(set(ev1.keys()), {"id", "ts", "type", "tool", "status", "text"})
        self.assertLessEqual(len(ev1["text"]), 200)
        self.assertEqual(out["events"][1]["ts"], "2026-12-09T04:00:05Z")
        self.assertEqual(out["events"][1]["tool"], "click")

        with mock.patch.object(bu_session, "call") as m_bad:
            with self.assertRaises(SystemExit):
                bu_session.main(["v4-events", "not-a-uuid"])
            with self.assertRaises(SystemExit):
                bu_session.main(["v4-events", _SAMPLE_UUID, "--limit", "0"])
            with self.assertRaises(SystemExit):
                bu_session.main(["v4-events", _SAMPLE_UUID, "--limit", "101"])
        m_bad.assert_not_called()

    def test_proxy_set_au_us_none_and_rejects_invalid_inputs(self):
        for mode, expected_code in (("au", "au"), ("us", "us"), ("none", None)):
            with self.subTest(mode=mode):
                buf = io.StringIO()
                api_resp = {
                    "id": _SAMPLE_UUID,
                    "proxyCountryCode": expected_code,
                    "liveUrl": "https://live.example.test/never-print",
                    "cdpUrl": "https://cdp.example.test/never-print",
                }
                with (
                    mock.patch.object(bu_session, "call", return_value=api_resp) as m_call,
                    contextlib.redirect_stdout(buf),
                ):
                    bu_session.main(["proxy-set", _SAMPLE_UUID, mode])

                m_call.assert_called_once_with(
                    "PATCH",
                    f"/api/v4/browsers/{_SAMPLE_UUID}/proxy",
                    {"proxyCountryCode": expected_code},
                )
                raw_out = buf.getvalue()
                out = json.loads(raw_out)
                self.assertEqual(out["id"], _SAMPLE_UUID)
                self.assertEqual(out["browser_id"], _SAMPLE_UUID)
                self.assertEqual(out["proxyCountryCode"], expected_code)
                self.assertNotIn("liveUrl", raw_out)
                self.assertNotIn("cdpUrl", raw_out)
                self.assertNotIn("never-print", raw_out)

        with mock.patch.object(bu_session, "call") as m_bad:
            with self.assertRaises(SystemExit):
                bu_session.main(["proxy-set", "bad-uuid", "au"])
            with contextlib.redirect_stderr(io.StringIO()):
                with self.assertRaises(SystemExit):
                    bu_session.main(["proxy-set", _SAMPLE_UUID, "uk"])
        m_bad.assert_not_called()


if __name__ == "__main__":
    unittest.main()
