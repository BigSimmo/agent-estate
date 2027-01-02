"""Offline tests: a hung check is not a recovery, and held alerts are delivered once. Made-up data only."""
import contextlib
import importlib.util
import io
import json
import pathlib
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from unittest import mock

HERE = pathlib.Path(__file__).resolve().parent


def load(name):
    spec = importlib.util.spec_from_file_location(name.replace("-", "_"), HERE / f"{name}.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


probe, held = load("openclaw-health-probe"), load("held-alerts-digest")
READ, EMPTY = {"ok": True, "messages": [{"role": "assistant", "text": "OK"}]}, {"ok": True, "messages": []}
ANSWER, HUNG, DOWN = {"ok": True, "reply": "OK"}, {"ok": False, "pending": True}, {"ok": False, "error": "refused"}


class ProbeTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = pathlib.Path(tmp.name)

    def check(self, *replies):
        """Run one hourly check per reply; return (ok, alert severities raised) for each."""
        seen = []
        for reply in replies:
            alerts, board, out = [], [], io.StringIO()
            with mock.patch.object(probe, "STATE", self.root / "state.json"), mock.patch.object(probe, "ALERTS_NEW", self.root / "alerts" / "new"), \
                    mock.patch.object(probe, "write_alert", lambda sev, body, dry: alerts.append(sev)), \
                    mock.patch.object(probe, "board_status", lambda failing, detail, dry: board.append(failing) or "x"), \
                    mock.patch.object(probe.subprocess, "run", return_value=mock.Mock(stdout=json.dumps(reply))), \
                    mock.patch.object(probe.sys, "argv", ["probe"]), contextlib.redirect_stdout(out):
                self.assertEqual(probe.main(), 0)
            ok = json.loads(out.getvalue())["ok"]
            self.assertEqual(board, [not ok])
            seen.append((ok, alerts))
        return seen

    def test_a_hang_after_a_failure_is_not_a_recovery(self):
        self.assertEqual(self.check(DOWN, HUNG, ANSWER), [(False, ["RED"]), (False, []), (True, ["INFO"])])

    def test_an_outage_with_hangs_in_it_alerts_once(self):
        self.assertEqual([alerts for _, alerts in self.check(DOWN, HUNG, DOWN, HUNG, HUNG, DOWN)], [["RED"], [], [], [], [], []])

    def test_one_slow_check_is_quiet_and_two_in_a_row_fail(self):
        self.assertEqual(self.check(ANSWER, HUNG, HUNG, HUNG), [(True, []), (True, []), (False, ["RED"]), (False, [])])

    def test_an_answer_resets_the_slow_count(self):
        self.assertEqual(self.check(HUNG, ANSWER, HUNG), [(True, [])] * 3)


    def used(self, *pairs):
        """One check per (what the read gives, what the question gives): the helper commands each check ran, and its alerts."""
        seen = []
        for read, answer in pairs:
            ran, alerts = [], []

            def run(args, **_):
                ran.append(args[2])
                if (reply := {"history": read, "send": answer}[args[2]]) is None:
                    raise TimeoutError("made up")
                return mock.Mock(stdout=json.dumps(reply))
            with mock.patch.object(probe.subprocess, "run", run), mock.patch.object(probe, "STATE", self.root / "state.json"), \
                    mock.patch.object(probe, "write_alert", lambda sev, body, dry: alerts.append(sev)), \
                    mock.patch.object(probe, "ALERTS_NEW", self.root / "alerts" / "new"), mock.patch.object(probe, "board_status", lambda *_: "x"), \
                    mock.patch.object(probe.sys, "argv", ["probe"]), contextlib.redirect_stdout(io.StringIO()):
                probe.main()
            seen.append((" ".join(ran), alerts))
        return seen

    def test_asks_once_then_only_reads(self):
        self.assertEqual(self.used((None, ANSWER), (READ, None), (READ, None)), [("send", []), ("history", []), ("history", [])])

    def test_asks_again_after_a_day(self):
        self.used((None, ANSWER))
        state = self.root / "state.json"
        for age, ran in ((22, "history"), (24, "send"), (-5, "send")):
            saved = {**json.loads(state.read_text()), "answeredAt": (datetime.now(timezone.utc) - timedelta(hours=age)).isoformat()}
            state.write_text(json.dumps(saved))
            self.assertEqual(self.used((READ, ANSWER)), [(ran, [])], age)

    def test_reading_never_counts_as_the_daily_answer(self):
        self.used((None, ANSWER))
        before = json.loads((self.root / "state.json").read_text())
        self.used((READ, None))
        after = json.loads((self.root / "state.json").read_text())
        self.assertEqual([after[k] for k in ("answeredAt", "session")], [before[k] for k in ("answeredAt", "session")])

    def test_a_read_that_fails_in_any_way_is_settled_by_a_question(self):
        for read in (EMPTY, DOWN, None):
            self.assertEqual(self.used((None, ANSWER), (read, ANSWER), (read, DOWN), (READ, HUNG), (READ, ANSWER)),
                             [("send", mock.ANY), ("history send", []), ("history send", ["RED"]), ("send", []), ("send", ["INFO"])], read)
            (self.root / "state.json").unlink()

    def test_a_slow_answer_is_asked_again_next_time(self):
        self.assertEqual([ran for ran, _ in self.used((None, HUNG), (READ, ANSWER), (READ, None))], ["send", "send", "history"])

    def test_old_or_damaged_state_asks(self):
        now = datetime.now(timezone.utc)
        for prev in ({}, {"ok": True}, {"ok": True, "answeredAt": "junk"}, {"ok": True, "answeredAt": 5}, {"ok": True, "answeredAt": "2026-12-24T00:00:00"}):
            self.assertTrue(probe.question_due(prev, now), prev)


class HeldAlertTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.alerts = pathlib.Path(tmp.name)
        self.queue = self.alerts / "morning-queue.jsonl"

    def hold(self, *entries):
        self.queue.write_text("\n".join(e if isinstance(e, str) else json.dumps(e) for e in entries) + "\n", encoding="utf-8-sig")

    def at(self, hour):
        return held.deliver(self.alerts, now=datetime(2026, 12, 23, hour, 5, tzinfo=held.PERTH),
                            mode_file=self.alerts / "context-mode.json", calm_file=self.alerts / "calm-mute.json")

    def sent(self):
        return [p.read_text(encoding="utf-8") for p in sorted((self.alerts / "new").glob("*.txt"))]

    def test_delivers_one_summary_once_and_keeps_the_original(self):
        entry = {"severity": "AMBER", "until": "2026-12-23T07:00:00.0000000+08:00", "text": "Backup late\nmore"}
        self.hold(entry, entry, {"severity": "INFO", "until": None, "text": "Disk ok"}, "{broken")
        self.assertEqual(self.at(6), "no held alerts due")
        self.assertEqual(self.at(7), "delivered 3 held alert(s)")
        self.assertEqual(self.at(8), "no held alerts due")
        self.assertEqual(len(self.sent()), 1)
        for text in ("3 alert(s)", "AMBER: Backup late (x2)", "INFO: Disk ok", "1 held alert(s) could not be read"):
            self.assertIn(text, self.sent()[0])
        self.assertEqual(len(list(self.alerts.glob("morning-queue-*.jsonl"))), 1)

    def test_waits_while_a_hold_is_still_running(self):
        self.hold({"until": "2026-12-23T12:00:00+08:00", "text": "a"})
        self.assertEqual(self.at(9), "held alerts still on hold")
        self.assertTrue(self.queue.exists())
        self.assertIn("delivered", self.at(13))

    def test_waits_for_ward_and_clinic_time_to_end(self):
        mode = self.alerts / "context-mode.json"
        self.hold({"reason": "mode-clinic", "until": None, "text": "a"})
        for name in ("ward", "off", "Clinic"):
            mode.write_text(json.dumps({"mode": name}), encoding="utf-8-sig")
            self.assertEqual(self.at(9), "held alerts still on hold", name)
        mode.write_text(json.dumps({"mode": "build"}))
        self.assertIn("delivered", self.at(10))

    def test_an_alert_written_during_delivery_is_not_lost(self):
        self.hold({"text": "first"})
        rename = held.os.rename

        def late(src, dst):
            with self.queue.open("a", encoding="utf-8") as fh:
                fh.write(json.dumps({"text": "late one"}) + "\n")
            rename(src, dst)
        with mock.patch.object(held.os, "rename", late):
            self.assertEqual(self.at(9), "delivered 2 held alert(s)")
        self.assertIn("late one", self.sent()[0])

    def test_a_held_alert_written_during_delivery_keeps_everything_waiting(self):
        self.hold({"text": "first"})
        rename = held.os.rename

        def late(src, dst):
            if src == self.queue:
                with self.queue.open("a", encoding="utf-8") as fh:
                    fh.write(json.dumps({"until": "2026-12-23T12:00:00+08:00", "text": "late one"}) + "\n")
            rename(src, dst)
        with mock.patch.object(held.os, "rename", late):
            self.assertEqual(self.at(9), "held alerts still on hold")
        self.assertEqual(self.sent(), [])
        self.assertEqual(self.at(13), "delivered 2 held alert(s)")

    def test_minor_alerts_stay_for_the_seven_am_summary(self):
        minor = {"severity": "AMBER", "reason": "list", "until": None, "label": "Disk is low", "text": "Disk é low"}
        self.hold(minor)
        before = self.queue.read_bytes()
        self.assertEqual(self.at(9), "no held alerts due")
        self.assertEqual(self.queue.read_bytes(), before)
        self.hold(minor, {"severity": "RED", "reason": "mode-ward", "until": None, "text": "Held one"})
        self.assertEqual(self.at(10), "delivered 1 held alert(s)")
        self.assertIn("Held one", self.sent()[0])
        self.assertNotIn("Disk", self.sent()[0])
        self.assertEqual(held._read(self.queue), ([minor], 0))
        self.assertEqual(self.at(11), "no held alerts due")
        self.assertEqual(len(self.sent()), 1)

    def test_waits_for_calm_time_started_after_the_alert_was_held(self):
        calm = self.alerts / "calm-mute.json"
        self.hold({"until": "2026-12-23T07:00:00+08:00", "text": "a"})
        calm.write_text(json.dumps({"until": "2026-12-23T12:00:00.0000000+08:00"}), encoding="utf-8-sig")
        self.assertEqual(self.at(9), "held alerts still on hold")
        self.assertEqual(self.sent(), [])
        for odd in ("[]", "{broken", "{}"):
            calm.write_text(odd)
            self.assertIsNone(held._calm_until(calm))
        calm.write_text(json.dumps({"until": "2026-12-23T12:00:00+08:00"}))
        self.assertIn("delivered", self.at(13))

    def test_any_failure_keeps_old_and_new_alerts(self):
        self.hold({"text": "first"})

        def fail(*_):
            self.queue.write_text(json.dumps({"text": "newer"}) + "\n")
            raise ValueError("made up")
        with mock.patch.object(held, "_summary", fail), self.assertRaises(ValueError):
            self.at(9)
        self.assertEqual(self.at(10), "delivered 2 held alert(s)")

    def test_a_failed_delivery_puts_the_queue_back(self):
        self.hold({"text": "a"})
        (self.alerts / "new").write_text("in the way")
        with self.assertRaises(OSError):
            self.at(9)
        self.assertTrue(self.queue.exists())


class BoardStatusTests(unittest.TestCase):
    def test_new_alert_assigns_ops_agent_not_josh_user(self):
        posted = []
        fake_sync = mock.Mock()
        fake_sync.resolve_paperclip_config.return_value = ("https://example.invalid", "tok", "co")
        fake_sync.resolve_company_id.return_value = "co"
        fake_sync.fetch_paperclip_issues.return_value = []

        def capture(u, k, method, path, body):
            posted.append((method, path, body))
            return {"identifier": "JOSA-TEST"}

        fake_sync.paperclip_request.side_effect = capture
        fake_spec = mock.Mock(loader=mock.Mock(exec_module=lambda m: m.__dict__.update(
            resolve_paperclip_config=fake_sync.resolve_paperclip_config,
            resolve_company_id=fake_sync.resolve_company_id,
            fetch_paperclip_issues=fake_sync.fetch_paperclip_issues,
            paperclip_request=fake_sync.paperclip_request,
        )))
        with mock.patch.object(probe.importlib.util, "spec_from_file_location", return_value=fake_spec):
            out = probe.board_status(True, "gateway down", False)
        self.assertEqual(out, "opened JOSA-TEST")
        self.assertEqual(len(posted), 1)
        method, path, body = posted[0]
        self.assertEqual((method, path), ("POST", "/companies/co/issues"))
        self.assertEqual(body.get("assigneeAgentId"), probe.OPS_AGENT_ID)
        self.assertNotIn("assigneeUserId", body)


if __name__ == "__main__":
    unittest.main()
