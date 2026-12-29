"""Exercise start-gate.sh with a temporary state file and a stand-in Telegram server. No network."""

from http.server import BaseHTTPRequestHandler, HTTPServer
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from urllib.parse import parse_qs

WORKER = Path(__file__).resolve().parents[1]
SCRIPT = WORKER / "start-gate.sh"


@unittest.skipUnless(sys.platform.startswith("linux"), "requires Linux command-line tools")
class StartGateTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.state = self.root / "starts"
        self.waits = self.root / "waits"
        fake = self.root / "bin"
        fake.mkdir()
        (fake / "sleep").write_text(f'#!/bin/sh\necho "$1" >> "{self.waits}"\n')
        (fake / "sleep").chmod(0o755)
        self.sent = []
        self.codes = []
        test = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                body = self.rfile.read(int(self.headers["content-length"])).decode()
                test.sent.append((self.path, parse_qs(body)))
                self.send_response(test.codes.pop(0) if test.codes else 200)
                self.end_headers()

            def log_message(self, *_):
                pass

        server = HTTPServer(("127.0.0.1", 0), Handler)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        notify = self.root / "notify.env"
        notify.write_text("PAPERCLIP_NOTIFY_TELEGRAM_TOKEN=made-up-token\nPAPERCLIP_NOTIFY_TELEGRAM_CHAT='42'\n")
        self.env = {
            "PATH": f"{fake}:{os.environ['PATH']}",
            "CLOUD_START_STATE": str(self.state),
            "CLOUD_START_NOTIFY_ENV": str(notify),
            "CLOUD_START_NOTIFY_API": f"http://127.0.0.1:{server.server_port}",
        }

    def gate(self, **env):
        return subprocess.run(["bash", str(SCRIPT)], env={**self.env, **env}, capture_output=True, text=True, timeout=30)

    def waited(self):
        return [int(x) for x in self.waits.read_text().split()] if self.waits.exists() else []

    def test_first_start_does_not_wait(self):
        self.assertEqual(self.gate().returncode, 0)
        self.assertEqual(self.waited(), [])
        self.assertEqual(self.state.stat().st_mode & 0o777, 0o600)

    def test_waits_grow_then_it_stops_with_one_alert(self):
        codes = [self.gate().returncode for _ in range(9)]
        self.assertEqual(codes, [0] * 8 + [1])
        self.assertEqual(self.waited(), [15, 30, 60, 120, 240, 480, 900])
        self.assertEqual(len(self.sent), 1)
        path, body = self.sent[0]
        self.assertEqual(path, "/botmade-up-token/sendMessage")
        self.assertEqual(body["chat_id"], ["42"])
        self.assertIn("has stopped", body["text"][0])

    def test_start_by_hand_after_stopping_has_a_clean_count(self):
        for _ in range(9):
            self.gate()
        self.waits.unlink()
        self.assertEqual(self.gate().returncode, 0)
        self.assertEqual(self.waited(), [])

    def test_a_long_enough_run_clears_the_count(self):
        self.state.write_text(f"7 {int(time.time()) - 601}\n")
        self.assertEqual(self.gate().returncode, 0)
        self.assertEqual(self.waited(), [])
        self.assertTrue(self.state.read_text().startswith("0 "))

    def test_a_run_just_short_of_healthy_still_counts(self):
        self.state.write_text(f"3 {int(time.time()) - 500}\n")
        self.assertEqual(self.gate().returncode, 0)
        self.assertEqual(self.waited(), [120])

    def test_damaged_or_future_state_starts_clean(self):
        for text in ("", "junk\n", "3\n", f"5 {int(time.time()) + 9999}\n", "08 $(id)\n"):
            with self.subTest(text=text):
                self.state.write_text(text)
                self.assertEqual(self.gate().returncode, 0)
                self.assertEqual(self.waited(), [])

    def test_alert_is_retried_and_never_prints_the_token(self):
        self.codes = [500, 500]
        self.state.write_text(f"7 {int(time.time())}\n")
        result = self.gate()
        self.assertEqual(result.returncode, 1)
        self.assertEqual(len(self.sent), 3)
        self.assertNotIn("made-up-token", result.stdout + result.stderr)

    def test_still_stops_when_the_alert_cannot_be_sent(self):
        self.state.write_text(f"7 {int(time.time())}\n")
        result = self.gate(CLOUD_START_NOTIFY_ENV="/nonexistent")
        self.assertEqual(result.returncode, 1)
        self.assertIn("no alert sent", result.stderr)

    def test_does_not_start_when_the_count_cannot_be_kept(self):
        self.assertEqual(self.gate(CLOUD_START_STATE=str(self.root / "missing" / "starts")).returncode, 1)
        self.assertEqual(len(self.sent), 1)

    def test_unit_runs_the_gate_before_reading_keys(self):
        unit = (WORKER / "systemd" / "paperclip-cloud-worker.service").read_text()
        self.assertIn("ExecCondition=+/opt/paperclip/worker/start-gate.sh", unit)
        self.assertIn("TimeoutStartSec=20min", unit)
        self.assertLess(unit.index("ExecCondition="), unit.index("ExecStartPre="))

    def test_alert_default_text_preserved_and_custom_overrides_apply(self):
        self.state.write_text(f"7 {int(time.time())}\n")
        self.assertEqual(self.gate().returncode, 1)
        expected_default = (
            "🔴 The cloud job runner has stopped. It failed to start 8 times in a row, "
            "so it won't try again by itself. Hermes Cloud and OpenClaw Cloud can't take "
            "new Paperclip jobs until it is started. An agent should read its log first: "
            "a likely cause is the daily 1Password limit."
        )
        self.assertEqual(self.sent[-1][1]["text"], [expected_default])

        self.state.write_text(f"4 {int(time.time())}\n")
        res = self.gate(
            CLOUD_START_MAX_FAILURES="5",
            CLOUD_START_LABEL="The Switchboard cloud line",
            CLOUD_START_IMPACT="The Switchboard cloud line will not reconnect until you restart it.",
        )
        self.assertEqual(res.returncode, 1)
        expected_custom = (
            "🔴 The Switchboard cloud line has stopped. It failed to start 5 times in a row, "
            "so it won't try again by itself. The Switchboard cloud line will not reconnect "
            "until you restart it. An agent should read its log first: "
            "a likely cause is the daily 1Password limit."
        )
        self.assertEqual(self.sent[-1][1]["text"], [expected_custom])


if __name__ == "__main__":
    unittest.main()
