"""Exercise generated inbox logic against synthetic transport and delivery state."""

from pathlib import Path
import json
import os
import re
import subprocess
import sys
import tempfile
from types import ModuleType, SimpleNamespace
import unittest
from unittest.mock import Mock, patch

import generate


class UnwedgeTests(unittest.TestCase):
    def setUp(self):
        self.fixture = tempfile.TemporaryDirectory()
        self.addCleanup(self.fixture.cleanup)
        root = Path(self.fixture.name) / "inbox"
        self.results = root / "results"
        self.results.mkdir(parents=True)
        self.journal = root.parent / "state/preflight-safety/inbox-claim.json"
        self.journal.parent.mkdir(parents=True)
        self.functions = dict(ROOT=root, NAME=re.compile(r"[\w-]+\.md"), json=json,
                              os=os, subprocess=subprocess)
        exec(generate.PC_HELPERS, self.functions)

    def test_framed_list_validates_empty_single_and_multiple_items(self):
        for count in (0, 1, 2):
            rows = [{"name": f"demo-{index}.md", "age": 1000} for index in range(count)]
            self.assertEqual(self.functions["listing"](json.dumps({"inbox_taken_v1": rows})), rows)

    def test_noise_and_invalid_shapes_do_not_become_work(self):
        for output in ("", "[]", "prefix\n" + '{"inbox_taken_v1":[]}',
                       '{"inbox_taken_v1":null}', '{"inbox_taken_v1":[{"age":900,"name":false}]}',
                       '{"inbox_taken_v1":[{"age":true,"name":"demo.md"}]}'):
            with self.subTest(output=output), self.assertRaises(ValueError):
                self.functions["listing"](output)

    def test_v3_claim_and_failed_delivery_stay_out_of_legacy_recovery(self):
        for phase in ("intent", "claimed", "launched", "capacity", "delivery", "delivery-failed"):
            self.journal.write_text(json.dumps({"phase": phase, "name": "Case-Task.md"}))
            (self.results / ".claim-1.json").write_text(
                '{"phase":"delivery-failed","name":"Old-Task.md"}'
            )
            (self.results / ".claim-2.json").write_text('{"phase":"delivery","name":"Finished.md"}')
            self.assertEqual(self.functions["v3_claims"](), {"case-task.md", "old-task.md"})
        self.journal.write_text("{")
        with self.assertRaises(ValueError):
            self.functions["v3_claims"]()

    def test_transport_has_bounded_group_timeout_and_disables_retry(self):
        with patch.object(subprocess, "run", return_value=Mock(stdout="demo")) as run:
            self.assertEqual(self.functions["pc"]("read-only"), "demo")
        args, options = run.call_args
        self.assertEqual(args[0], ["timeout", "-k", "1", "75", "/opt/data/bin/pc", "read-only"])
        self.assertEqual(options["env"]["PC_IDEMPOTENT"], "0")


class ClaimRecoveryTests(unittest.TestCase):
    def test_only_preexecution_claims_return_after_timeout(self):
        events = []
        journal = SimpleNamespace(stat=lambda: SimpleNamespace(st_mtime=1000))
        clock = SimpleNamespace(time=lambda: 1599)
        scope = dict(safety=SimpleNamespace(JOURNAL=journal), time=clock,
                     PC_COMMAND_TIMEOUT=75, op=lambda *args: events.append(args),
                     finish=lambda j: events.append(("finish", j)),
                     detached=lambda arg: events.append(("detach", arg)),
                     print=lambda text, **_kwargs: events.append(("reason", text)))
        exec(generate.V3_RECOVERY, scope)
        resume = scope["resume_existing_claim"]
        for phase in ("intent", "claimed"):
            job = {"name": "PLAN-synthetic.md", "phase": phase}
            events.clear()
            clock.time = lambda: 1599
            resume(job, int)
            self.assertEqual(events, [])
            clock.time = lambda: 1600
            resume(job, int)
            self.assertEqual(events[:2], [(job, "return", 75), ("finish", job)])
            self.assertIn("10-minute pre-execution claim timeout", events[2][1])
        events.clear()
        with self.assertRaisesRegex(ValueError, "prior launch outcome unknown"):
            resume({"phase": "launched"}, int)
        self.assertEqual(events, [])
        for phase in ("delivery", "delivery-failed"):
            events.clear()
            resume({"phase": phase}, int)
            self.assertEqual(events, [("detach", "--v3-resume-delivery")])


class ArchiveRecoveryTests(unittest.TestCase):
    def test_only_exact_idle_archive_can_enter_retirement_only(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            (root / "results").mkdir()
            op_id = "1" * 32
            record = dict(name="synthetic.md", phase="delivery-failed", op=op_id, sha="2" * 64)
            archive = root / "results" / f".claim-{op_id}.json"
            archive.write_text(json.dumps(record))
            safety = SimpleNamespace(
                STATE_ROOT=root, OP=re.compile(r"[0-9a-f]{32}"), HEX=re.compile(r"[0-9a-f]{64}"),
                valid_filename=lambda name: name.endswith(".md"), read_intent=lambda _root: None,
            )
            delivery = Mock()
            scope = dict(D=root, json=json, safety=safety, delivery=delivery)
            exec(generate.ARCHIVE_RECONCILE, scope)
            reconcile = scope["reconcile_archived_delivery"]
            reconcile("synthetic.md")
            delivery.assert_called_once_with(record, retire_only=True)
            self.assertEqual(json.loads(archive.read_text()), record)
            delivery.reset_mock()
            with self.assertRaisesRegex(ValueError, "unique failed delivery"):
                reconcile("other.md")
            safety.read_intent = lambda _root: {"phase": "claimed"}
            with self.assertRaisesRegex(ValueError, "idle journal"):
                reconcile("synthetic.md")
            delivery.assert_not_called()


class AlertTests(unittest.TestCase):
    def test_unconfirmed_alert_is_reported_without_replaying(self):
        original = """def delivery_failed(j):
    finish(j)
    try:
        from queue_watchdog import ALERTS_DEST, send_alert
        send_alert('AMBER: Inbox report delivery failed after five attempts: ' + j['name'][:-3], ALERTS_DEST, None)
    except (OSError, ValueError, RuntimeError, ImportError, subprocess.TimeoutExpired):
        print('PC inbox AMBER send not verified; not retried.', file=sys.stderr)
"""
        events = []
        for result in (True, False, subprocess.TimeoutExpired("mock", 1)):
            events.clear()
            queue = ModuleType("queue_watchdog")
            queue.ALERTS_DEST = "synthetic"
            def send(_body, _destination, _sender):
                events.append("send")
                if isinstance(result, Exception):
                    raise result
                return result
            queue.send_alert = send
            scope = dict(sys=sys, subprocess=subprocess, finish=lambda _j: events.append("finish"),
                         print=lambda *_args, **_kwargs: events.append("unverified"))
            with patch.dict(sys.modules, queue_watchdog=queue):
                exec(generate.alert(original), scope)
                scope["delivery_failed"]({"name": "demo.md"})
            expected = ["finish", "send"]
            if result is not True:
                expected.append("unverified")
            self.assertEqual(events, expected)

    def test_mismatched_input_is_refused(self):
        with tempfile.TemporaryDirectory() as folder:
            source = Path(folder)
            (source / "inbox_unwedge.py").write_text("unreviewed source")
            with self.assertRaisesRegex(ValueError, "reviewed source hash"):
                generate.candidates(source)


if __name__ == "__main__":
    unittest.main()
