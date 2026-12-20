"""b6-gate-stop.sh: undo only on real failures, always report, never print the board key."""

import http.server
import json
import os
from pathlib import Path
import subprocess
import tempfile
import sys
import threading
import unittest

SCRIPT = Path(__file__).resolve().parent / "b6-gate-stop.sh"
KEY = "fixture-board-key"


class Board(http.server.BaseHTTPRequestHandler):
    posts = []

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["content-length"])))
        Board.posts.append((self.path, self.headers.get("authorization"), body["body"]))
        self.send_response(201)
        self.end_headers()
        self.wfile.write(b"{}")

    def log_message(self, *args):
        pass


@unittest.skipUnless(sys.platform.startswith("linux"), "requires bash and Linux tools")
class GateStopTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = http.server.HTTPServer(("127.0.0.1", 0), Board)
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()

    def setUp(self):
        Board.posts.clear()
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.log = self.root / "undo.log"
        self.cutover = self.root / "cutover.sh"
        self.cutover.write_text('printf "%s\\n" "$*" >> "$UNDO_LOG"\nexit "${UNDO_EXIT:-0}"\n')
        self.report = self.root / "gate.json"
        self.report.write_text(json.dumps({"pass": False, "rounds": 2, "elapsedMin": 75, "abortReason": "stale poll"}))

    def run_stop(self, result, status, issue="iss-1", **extra):
        env = {"PATH": os.environ["PATH"], "UNDO_LOG": str(self.log), "SERVICE_RESULT": result, "EXIT_STATUS": status,
               "PAPERCLIP_API_URL": f"http://127.0.0.1:{self.server.server_port}", "PAPERCLIP_API_KEY": KEY,
               "B6_GATE_REPORT": str(self.report), **extra}
        args = ["bash", str(SCRIPT), str(self.cutover), "/etc/paperclip/paperclip.env"] + ([issue] if issue else [])
        r = subprocess.run(args, capture_output=True, text=True, env=env, timeout=30)
        self.assertNotIn(KEY, r.stdout + r.stderr)
        return r

    def test_pass_and_input_error_skip_undo_but_report(self):
        for result, status in (("success", "0"), ("exit-code", "2")):
            with self.subTest(result=result):
                Board.posts.clear()
                self.assertEqual(self.run_stop(result, status).returncode, 0)
                self.assertFalse(self.log.exists())
                self.assertIn("automatic undo: skipped", Board.posts[0][2])

    def test_failures_undo_and_report(self):
        for result, status in (("exit-code", "1"), ("signal", "TERM"), ("success", "TERM"), ("oom-kill", "KILL"), ("exit-code", "203")):
            with self.subTest(result=result, status=status):
                Board.posts.clear()
                self.log.unlink(missing_ok=True)
                self.assertEqual(self.run_stop(result, status).returncode, 0)
                self.assertEqual(self.log.read_text(), "--env-file /etc/paperclip/paperclip.env undo\n")
                path, auth, body = Board.posts[0]
                self.assertEqual(path, "/api/issues/iss-1/comments")
                self.assertEqual(auth, f"Bearer {KEY}")
                self.assertIn("automatic undo: ok", body)
                self.assertIn("abortReason=stale poll", body)

    def test_failed_undo_fails_the_step_and_is_reported(self):
        r = self.run_stop("exit-code", "1", UNDO_EXIT="4")
        self.assertEqual(r.returncode, 1)
        self.assertIn("FAILED (exit 4)", Board.posts[0][2])

    def test_no_issue_means_no_post(self):
        self.run_stop("exit-code", "1", issue=None)
        self.assertEqual(Board.posts, [])


if __name__ == "__main__":
    unittest.main()
