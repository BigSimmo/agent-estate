import json
import os
import shutil
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from unittest import mock

import sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import bu_session


class TestStopIdle(unittest.TestCase):
    def setUp(self):
        self.tmp_dir = tempfile.mkdtemp(prefix="bu-idle-test-")
        self.ledger = os.path.join(self.tmp_dir, "bu-started.jsonl")
        self.orig_ledger = os.environ.get("BU_LEDGER_PATH")
        self.orig_nse = os.environ.get("BU_TEST_NO_SIDE_EFFECTS")
        os.environ["BU_LEDGER_PATH"] = self.ledger
        os.environ["BU_TEST_NO_SIDE_EFFECTS"] = "1"

    def tearDown(self):
        if self.orig_ledger is None:
            os.environ.pop("BU_LEDGER_PATH", None)
        else:
            os.environ["BU_LEDGER_PATH"] = self.orig_ledger
        if self.orig_nse is None:
            os.environ.pop("BU_TEST_NO_SIDE_EFFECTS", None)
        else:
            os.environ["BU_TEST_NO_SIDE_EFFECTS"] = self.orig_nse
        shutil.rmtree(self.tmp_dir, ignore_errors=True)

    def _write_ledger(self, rows):
        with open(self.ledger, "w", encoding="utf-8") as fh:
            for r in rows:
                fh.write(json.dumps(r) + "\n")

    def test_negative_and_positive_controls(self):
        now = datetime(2026, 12, 9, 8, 0, 0, tzinfo=timezone.utc)
        browsers = [
            {
                "id": "b-handover",
                "status": "active",
                "startedAt": (now - timedelta(minutes=90)).isoformat(),
                "timeoutAt": (now + timedelta(minutes=30)).isoformat(),
            },
            {
                "id": "b-live-pid",
                "status": "active",
                "startedAt": (now - timedelta(minutes=20)).isoformat(),
                "timeoutAt": (now + timedelta(minutes=40)).isoformat(),
            },
            {
                "id": "b-recent-hb",
                "status": "active",
                "startedAt": (now - timedelta(minutes=70)).isoformat(),
                "timeoutAt": (now + timedelta(minutes=40)).isoformat(),
            },
            {
                "id": "b-orphan-idle",
                "status": "active",
                "startedAt": (now - timedelta(minutes=65)).isoformat(),
                "timeoutAt": (now + timedelta(minutes=40)).isoformat(),
            },
        ]
        self._write_ledger([
            {"id": "b-handover", "owner": "pc", "via": "handover", "handover": True},
            {"id": "b-live-pid", "owner": "mcp-4242", "via": "mcp-wrapper"},
            {"id": "b-recent-hb", "owner": "mcp-4242", "via": "mcp-wrapper", "heartbeat_at": (now - timedelta(minutes=10)).isoformat()},
            {"id": "b-orphan-idle", "owner": "mcp-99999", "via": "mcp-wrapper"},
        ])

        def fake_pid_alive(pid):
            return pid == 4242

        with mock.patch.object(bu_session, "_browsers", return_value=browsers), \
             mock.patch.object(bu_session, "call") as m_call:
            dry_out = bu_session.stop_idle(
                idle_minutes=45,
                dry_run=True,
                now=now,
                pid_alive_fn=fake_pid_alive,
            )
            m_call.assert_not_called()

        self.assertEqual(dry_out["count"], 1)
        self.assertEqual(dry_out["stopped"][0]["id"], "b-orphan-idle")
        self.assertEqual(dry_out["stopped"][0]["status"], "would_stop_idle")
        skipped_reasons = {s["id"]: s["reason"] for s in dry_out["skipped"]}
        self.assertEqual(skipped_reasons["b-handover"], "handover_protected")
        self.assertEqual(skipped_reasons["b-live-pid"], "live_pid_protected")
        self.assertEqual(skipped_reasons["b-recent-hb"], "recent_heartbeat_protected")
        for forbidden in ("browserCost", "proxyCost", "cost", "usd", "cu"):
            self.assertNotIn(forbidden, json.dumps(dry_out).lower())

        # Live stop mode calls PATCH only for orphaned idle session
        with mock.patch.object(bu_session, "_browsers", return_value=browsers), \
             mock.patch.object(bu_session, "call", return_value={"id": "b-orphan-idle", "status": "stopped"}) as m_call:
            live_out = bu_session.stop_idle(
                idle_minutes=45,
                dry_run=False,
                now=now,
                pid_alive_fn=fake_pid_alive,
            )
            m_call.assert_called_once_with("PATCH", "/api/v4/browsers/b-orphan-idle", {"action": "stop"})
        self.assertEqual(live_out["count"], 1)
        self.assertEqual(live_out["stopped"][0]["id"], "b-orphan-idle")
        self.assertEqual(live_out["stopped"][0]["status"], "stopped")


if __name__ == "__main__":
    unittest.main()
