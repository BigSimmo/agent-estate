import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

import bridge_state


class BridgeRetryTest(unittest.TestCase):
    def test_three_failures_quarantine_across_scheduler_ticks(self):
        now = datetime(2026, 12, 30, tzinfo=timezone.utc)
        with tempfile.TemporaryDirectory() as tmp:
            db_path = Path(tmp) / 'bridge.sqlite3'
            for attempt in range(1, 4):
                db = bridge_state.open_db(db_path)
                try:
                    self.assertTrue(bridge_state.claim_page(db, 'fixture', now)[0])
                    row = bridge_state.record_retry_or_quarantine(
                        db, 'fixture', fallback_stage='created', error='fixture failure', now_utc=now,
                    )
                    self.assertEqual(row['attempt_count'], attempt)
                    self.assertEqual(row['stage'], 'quarantined' if attempt == 3 else 'created')
                finally:
                    db.close()
                now += timedelta(hours=1)
            db = bridge_state.open_db(db_path)
            try:
                for tick in range(10):
                    claimed, row, reason = bridge_state.claim_page(db, 'fixture', now + timedelta(hours=tick))
                    self.assertFalse(claimed)
                    self.assertEqual(reason, 'quarantined')
                    assert row is not None
                    self.assertEqual(row['attempt_count'], 3)
            finally:
                db.close()
