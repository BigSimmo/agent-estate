"""Synthetic tests for the cleanup's turn at the shared inbox lock.

Set HERMES_INBOX_CLEANUP to a copy of the installed inbox_unwedge.py to also test the whole patched script. The copy
stays outside this repository, so those tests are skipped without it.
"""

import fcntl
import hashlib
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from types import ModuleType
from unittest.mock import patch

import cleanup_turn

SOURCE = os.environ.get("HERMES_INBOX_CLEANUP")


class Clock:
    """Moves only when the code sleeps."""

    def __init__(self, at=0):
        self.at = at

    def monotonic(self):
        return self.at

    def sleep(self, seconds):
        self.at += seconds


class TurnTests(unittest.TestCase):
    def take(self, clock, held, wait):
        def flock(_lock, _flags):
            if held(clock.at):
                raise BlockingIOError
        scope = {"time": clock}
        exec(cleanup_turn.TAKE_TURN, scope)
        with patch.object(fcntl, "flock", flock):
            return scope["take_turn"](object(), scope["LOCK_WAIT_SEC"] if wait else 0)

    def test_every_alignment_with_the_poll_gets_a_turn(self):
        def held(at):
            return at % 300 < 270
        one_try = [self.take(Clock(phase), held, False) for phase in range(300)]
        waiting = [self.take(Clock(phase), held, True) for phase in range(300)]
        self.assertEqual(one_try.count(True), 30)
        self.assertTrue(all(waiting))

    def test_a_long_task_keeps_the_lock_and_the_wait_ends_before_the_next_turn(self):
        clock = Clock()
        self.assertFalse(self.take(clock, lambda _at: True, True))
        self.assertLess(clock.at, 600 - 75)

    def test_real_lock_is_taken_only_after_the_holder_lets_go(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "worker.lock"
            scope = {"time": time}
            exec(cleanup_turn.TAKE_TURN, scope)
            scope["LOCK_RETRY_SEC"] = 0.02
            with path.open("w") as holder, path.open("r") as cleanup, path.open("r") as poll:
                fcntl.flock(holder, fcntl.LOCK_EX)
                self.assertFalse(scope["take_turn"](cleanup, 0.05))
                threading.Timer(0.2, fcntl.flock, (holder, fcntl.LOCK_UN)).start()
                self.assertTrue(scope["take_turn"](cleanup, 5))
                with self.assertRaises(BlockingIOError):
                    fcntl.flock(poll, fcntl.LOCK_EX | fcntl.LOCK_NB)


@unittest.skipUnless(SOURCE, "set HERMES_INBOX_CLEANUP to test the whole script")
class WholeScriptTests(unittest.TestCase):
    def setUp(self):
        blob = Path(SOURCE).read_bytes()
        self.assertEqual(hashlib.sha256(blob).hexdigest(), cleanup_turn.SOURCE_SHA256)
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        base = Path(folder.name)
        self.job = ModuleType("cleanup")
        exec(compile(cleanup_turn.patch(blob.decode()), "cleanup", "exec"), self.job.__dict__)
        self.job.ROOT = base / "inbox"
        self.job.LOG = base / "state/unwedge.log"
        self.job.LAST_OK = base / "state/unwedge-last-ok"
        self.job.LOCK_WAIT_SEC, self.job.LOCK_RETRY_SEC = 0.1, 0.02
        self.job.live_pid = lambda name: name == "running.md"
        (self.job.ROOT / "results").mkdir(parents=True)
        self.claim = base / "state/preflight-safety/inbox-claim.json"
        self.claim.parent.mkdir(parents=True)
        self.taken = {}
        self.moves = []
        self.move_error = None
        self.job.pc = self.pc

    def pc(self, script, timeout=75):
        if "Move-Item" not in script:
            return json.dumps({"inbox_taken_v1": [{"name": n, "age": a} for n, a in self.taken.items()]})
        self.moves.append(script)
        if self.move_error:
            raise self.move_error
        return ""

    def run_job(self):
        with patch.object(sys, "argv", ["inbox_unwedge.py"]), patch.object(sys, "stderr"), patch.object(sys, "stdout"):
            return self.job.main()

    def result(self, name, text="", age=0):
        path = self.job.ROOT / "results" / name
        path.write_text(text)
        os.utime(path, (time.time() - age,) * 2)

    def test_a_stale_unlaunched_file_moves_once_the_poll_lets_go(self):
        self.taken = {"stale.md": 1000}
        with (self.job.ROOT / "worker.lock").open("w") as poll:
            fcntl.flock(poll, fcntl.LOCK_EX)
            self.job.LOCK_WAIT_SEC = 5
            threading.Timer(0.2, fcntl.flock, (poll, fcntl.LOCK_UN)).start()
            self.assertEqual(self.run_job(), 0)
        self.assertEqual(len(self.moves), 1)
        self.assertIn("/failed/stale.md", self.moves[0])
        self.assertIn("Not replayed", self.moves[0])
        self.assertTrue(self.job.LAST_OK.exists())

    def test_a_lock_held_by_a_long_task_is_respected_and_reported_once_it_is_too_long(self):
        self.taken = {"stale.md": 1000}
        with (self.job.ROOT / "worker.lock").open("w") as poll:
            fcntl.flock(poll, fcntl.LOCK_EX)
            self.assertEqual(self.run_job(), 75)
            self.job.LAST_OK.parent.mkdir(parents=True, exist_ok=True)
            self.job.LAST_OK.write_text("")
            self.assertEqual(self.run_job(), 0)
            os.utime(self.job.LAST_OK, (time.time() - 121 * 60,) * 2)
            self.assertEqual(self.run_job(), 75)
        self.assertEqual(self.moves, [])

    def test_active_or_young_work_is_never_moved(self):
        self.taken = {"young.md": 899, "running.md": 9000, "writing.md": 9000}
        self.result("writing.md.log", age=60)
        self.assertEqual(self.run_job(), 0)
        self.assertEqual(self.moves, [])

    def test_work_owned_by_the_new_worker_is_left_to_it_in_every_phase(self):
        self.taken = {"owned.md": 9000}
        for phase in ("intent", "claimed", "capacity", "launched", "delivery", "delivery-failed"):
            self.claim.write_text(json.dumps({"phase": phase, "name": "owned.md"}))
            self.assertEqual(self.run_job(), 0)
        self.claim.write_text("{")
        self.assertEqual(self.run_job(), 1)
        self.assertEqual(self.moves, [])

    def test_a_finished_receipt_goes_to_done(self):
        self.taken = {"finished.md": 1000}
        self.result("finished.md.receipt.md", "status: done\n")
        self.assertEqual(self.run_job(), 0)
        self.assertIn("/done/finished.md", self.moves[0])

    def test_an_uncertain_move_stops_without_a_retry_and_is_not_counted_as_a_good_run(self):
        self.taken = {"first.md": 1000, "second.md": 1000}
        self.move_error = subprocess.CalledProcessError(124, "pc")
        self.assertEqual(self.run_job(), 1)
        self.assertEqual(len(self.moves), 1)
        self.assertFalse(self.job.LAST_OK.exists())


if __name__ == "__main__":
    unittest.main()
