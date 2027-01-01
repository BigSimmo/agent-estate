import datetime as dt
import json
import re
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import minor_alerts_checkin as m

HUB = re.compile(r"No minor alerts|[1-9]\d* minor alerts?: [A-Za-z][A-Za-z ,'-]{2,70} \(\d+\)(?:; [A-Za-z][A-Za-z ,'-]{2,70} \(\d+\))*")


def rows(*pairs, reason="list"):
    return [json.dumps({"reason": reason, "label": label, "text": "made-up private text"}) for label, n in pairs for _ in range(n)]


class Note(unittest.TestCase):
    def check(self, lines):
        note = m.build_note(lines)
        self.assertRegex(note, re.compile(rf"^(?:{HUB.pattern})$"))
        self.assertLessEqual(len(note), 200)
        self.assertNotIn("private", note)
        return note

    def test_formats(self):
        self.assertEqual(self.check([]), "No minor alerts")
        self.assertEqual(self.check(rows(("PC disk space is getting low", 1))), "1 minor alert: PC disk space is getting low (1)")
        self.assertEqual(self.check(rows(("Low disk", 3), ("Cloud job", 11))), "14 minor alerts: Cloud job (11); Low disk (3)")

    def test_odd_labels_are_counted_not_shown(self):
        self.assertEqual(self.check(rows(("A connector needs signing in again: gmail", 2), ("Port 8080 / x", 1), (None, 1)) + ["not json"]),
                         "4 minor alerts: A connector needs signing in again (2); Other minor alerts (2)")
        self.assertEqual(self.check(rows(("Hub was down (brief, fixed itself)", 1))), "1 minor alert: Hub was down, fixed itself (1)")
        self.assertEqual(self.check(rows(("Held one", 2), reason="quiet")), "No minor alerts")

    def test_long_lists_keep_whole_items_and_the_total(self):
        note = self.check(rows(*[("A fairly long made-up label " + "abcdefghij"[i] * 12, 2) for i in range(10)]))
        self.assertTrue(note.startswith("20 minor alerts: "))
        self.assertEqual(sum(map(int, re.findall(r"\((\d+)\)", note))), 20)
        self.assertIn("Other minor alerts (", note)

    def test_waits_for_the_summary(self):
        with tempfile.TemporaryDirectory() as tmp:
            root, day = Path(tmp), dt.date(2027, 1, 2)
            self.assertEqual(m.todays_note(root, day), "No minor alerts")
            (root / "morning-queue.jsonl").write_text("x")
            self.assertIsNone(m.todays_note(root, day))
            (root / "morning-sent").mkdir()
            (root / "morning-sent/20270102-070012.jsonl").write_text("\n".join(rows(("Low disk", 2))))
            self.assertEqual(m.todays_note(root, day), "2 minor alerts: Low disk (2)")


if __name__ == "__main__":
    unittest.main()
