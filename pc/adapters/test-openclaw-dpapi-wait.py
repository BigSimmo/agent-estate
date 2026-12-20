"""Offline tests for openclaw-dpapi-task.py send/wait run tokens (fake gateway, no network)."""
import importlib.util
import io
import json
import os
import pathlib
import tempfile
import sys
import types
import unittest
from unittest import mock

HERE = pathlib.Path(__file__).resolve().parent


class FakeGW:
    history = []
    sent = []
    uptime_ms = None
    # The live gateway (2026.11.10) reports uptime only in the hello frame; flip this to cover
    # the older health/status fallback.
    uptime_in_health = False
    archived = set()
    sent_keys = []

    def __init__(self):
        self.red = lambda text: text

    def connect(self, _deadline):
        if FakeGW.uptime_ms is not None and not FakeGW.uptime_in_health:
            return {"ok": True, "type": "res", "payload": {"type": "hello-ok", "snapshot": {"uptimeMs": FakeGW.uptime_ms}}}
        return {"ok": True}

    def call(self, method, params, _deadline):
        if method == "chat.history":
            return {"ok": True, "payload": {"messages": list(FakeGW.history[-params.get("limit", 50):])}}
        if method in ("health", "status"):
            return {"ok": True, "payload": {"uptimeMs": FakeGW.uptime_ms}} if FakeGW.uptime_in_health and FakeGW.uptime_ms is not None else {"ok": True}
        if method == "chat.send":
            if params["sessionKey"] in FakeGW.archived:
                return {"ok": False, "error": {"message": f"Session {params['sessionKey']} is archived. Restore it before starting new work."}}
            FakeGW.sent.append(params["message"])
            FakeGW.sent_keys.append(params["sessionKey"])
            return {"ok": True}
        return {"ok": False}

    def close(self):
        pass


def load_module():
    sys.modules["watchdog_gw"] = types.SimpleNamespace(GW=FakeGW)
    spec = importlib.util.spec_from_file_location("openclaw_dpapi_task", HERE / "openclaw-dpapi-task.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def run(mod, argv):
    out = io.BytesIO()
    fake_stdout = types.SimpleNamespace(buffer=out)
    with mock.patch.object(sys, "argv", ["x", *argv]), mock.patch.object(sys, "stdout", fake_stdout), \
            mock.patch.object(mod.time, "sleep", lambda _s: None):
        clock = iter(range(0, 10_000, 5))
        with mock.patch.object(mod.time, "monotonic", lambda: next(clock)):
            with self_raises() as ctx:
                mod.main()
    return ctx.code, json.loads(out.getvalue().decode().strip().splitlines()[-1])


class self_raises:
    code = None

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, _tb):
        if exc_type is SystemExit:
            self.code = exc.code
            return True
        return False


def user(text, i):
    return {"id": f"u{i}", "role": "user", "content": text}


def assistant(text, i, stop="stop"):
    return {"id": f"a{i}", "role": "assistant", "content": text, "stopReason": stop}


class WaitModeTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = pathlib.Path(folder.name)
        env = mock.patch.dict(os.environ, {
            "PAPERCLIP_OPENCLAW_PENDING_DIR": folder.name,
            "PAPERCLIP_TASK_ID": "task-a", "PAPERCLIP_AGENT_ID": "agent-a",
        })
        env.start()
        self.addCleanup(env.stop)
        self.mod = load_module()
        FakeGW.history = []
        FakeGW.sent = []
        FakeGW.uptime_ms = None
        FakeGW.uptime_in_health = False
        FakeGW.archived = set()
        FakeGW.sent_keys = []

    def test_send_tags_message_with_run_token_and_reports_it_when_pending(self):
        code, out = run(self.mod, ["send", "do the thing", "--session", "josa-1", "--token", "abc123", "--wait", "10"])
        self.assertEqual(code, 1)
        self.assertTrue(out["pending"])
        self.assertEqual(out["runToken"], "abc123")
        self.assertIn("[run:abc123]", FakeGW.sent[0])

    def test_send_moves_to_follow_on_chat_when_task_chat_is_archived(self):
        FakeGW.archived = {"agent:main:peer-josa-9"}
        code, out = run(self.mod, ["send", "do it", "--session", "josa-9", "--token", "t1", "--wait", "10"])
        self.assertEqual(code, 1)
        self.assertTrue(out["pending"])
        self.assertEqual(out["sessionKey"], "agent:main:peer-josa-9-r2")
        self.assertEqual(FakeGW.sent_keys, ["agent:main:peer-josa-9-r2"])

    def test_send_skips_several_archived_follow_on_chats(self):
        FakeGW.archived = {"agent:main:peer-josa-9", "agent:main:peer-josa-9-r2", "agent:main:peer-josa-9-r3"}
        code, out = run(self.mod, ["send", "do it", "--session", "josa-9-r2", "--token", "t1", "--wait", "10"])
        self.assertEqual(out["sessionKey"], "agent:main:peer-josa-9-r4")
        self.assertEqual(len(FakeGW.sent), 1)

    def test_send_uses_a_chat_unique_to_the_run_when_the_chain_is_used_up(self):
        FakeGW.archived = {"agent:main:peer-josa-9"} | {f"agent:main:peer-josa-9-r{n}" for n in range(2, 7)}
        code, out = run(self.mod, ["send", "do it", "--session", "josa-9", "--token", "abcdef1234", "--wait", "10"])
        self.assertTrue(out["pending"])
        self.assertEqual(out["sessionKey"], "agent:main:peer-josa-9-uabcdef12")

    def test_reuse_last_accepted_chat_and_carry_reference_across_rollover(self):
        FakeGW.archived = {"agent:main:peer-josa-9"} | {f"agent:main:peer-josa-9-r{n}" for n in range(2, 7)}
        def send(token):
            run(self.mod, ["send", "synthetic prompt", "--session", "josa-9", "--token", token, "--wait", "10"])
            return FakeGW.sent_keys[-1]

        first = send("abcdef1234")
        self.assertEqual(first, "agent:main:peer-josa-9-uabcdef12")
        self.assertEqual(send("fedcba9876"), first)
        FakeGW.archived.add(first)
        self.assertEqual(send("1234567890"), "agent:main:peer-josa-9-u12345678")
        self.assertIn("josa-9-uabcdef12", FakeGW.sent[-1])
        self.assertNotIn("synthetic prompt", "".join(f.read_text() for f in self.root.rglob("*") if f.is_file()))
        os.environ["PAPERCLIP_TASK_ID"] = "task-b"
        self.assertEqual(send("1122334455"), "agent:main:peer-josa-9-u11223344")
        self.assertNotIn("josa-9-u12345678", FakeGW.sent[-1])

    def test_checkpoint_write_failure_does_not_retry_an_accepted_send(self):
        with mock.patch.object(pathlib.Path, "replace", side_effect=PermissionError):
            _, out = run(self.mod, ["send", "test", "--session", "josa-9", "--token", "a1", "--wait", "10"])
        self.assertTrue(out["pending"])
        self.assertEqual(FakeGW.sent_keys, ["agent:main:peer-josa-9"])
        self.assertFalse(any(p.is_file() for p in self.root.rglob("*")))

    def test_untrusted_checkpoint_cannot_redirect_a_send(self):
        run(self.mod, ["send", "test", "--session", "josa-9", "--token", "a1", "--wait", "10"])
        checkpoint = next(p for p in self.root.rglob("*") if p.is_file())
        checkpoint.write_text("josa-8-u11223344", encoding="utf-8")
        run(self.mod, ["send", "test", "--session", "josa-9", "--token", "a2", "--wait", "10"])
        self.assertEqual(FakeGW.sent_keys[-1], "agent:main:peer-josa-9")
        self.assertNotIn("josa-8", FakeGW.sent[-1])

    def test_send_gives_up_clearly_when_every_chat_is_archived(self):
        FakeGW.archived = {"agent:main:peer-josa-9"} | {f"agent:main:peer-josa-9-r{n}" for n in range(2, 7)} | {"agent:main:peer-josa-9-uabcdef12"}
        code, out = run(self.mod, ["send", "do it", "--session", "josa-9", "--token", "abcdef1234", "--wait", "10"])
        self.assertEqual(code, 1)
        self.assertTrue(out.get("archived"))
        self.assertNotIn("pending", out)
        self.assertEqual(FakeGW.sent, [])

    def test_follow_on_slugs_stay_distinct_for_long_slugs(self):
        for n in (38, 39, 40):
            slug = ("a" * (n - 1)) + "b"
            slugs = self.mod.archived_fallback_slugs(slug)
            self.assertEqual(len(slugs), len(set(slugs)))
            self.assertEqual(len(slugs), 6)
            for cand in slugs[1:]:
                self.assertLessEqual(len(cand), 40)
                self.assertEqual(self.mod.safe_name(cand), cand)
                self.assertRegex(cand, r"[a-z0-9]-r\d$")
        dashy = ("a" * 36) + "-xyz"
        for cand in self.mod.archived_fallback_slugs(dashy)[1:]:
            self.assertNotIn("--", cand)

    def test_send_records_the_chosen_chat_on_admission(self):
        FakeGW.archived = {"agent:main:peer-josa-9"}
        fd, path = tempfile.mkstemp()
        os.close(fd)
        os.remove(path)
        run(self.mod, ["send", "do it", "--session", "josa-9", "--token", "t1", "--wait", "10", "--session-out", path])
        with open(path, encoding="utf-8") as fh:
            self.assertEqual(fh.read(), "josa-9-r2")
        os.remove(path)

    def test_other_send_errors_are_not_treated_as_archived(self):
        self.assertFalse(self.mod.is_archived_error({"ok": False, "error": "rate limited"}))
        self.assertTrue(self.mod.is_archived_error({"error": {"message": "Session agent:main:peer-josa-1 is archived."}}))

    def test_pending_reports_what_the_chat_ended_on(self):
        FakeGW.history = [user("[run:abc123] task", 1), assistant("started", 1, stop="toolUse"),
                          {"id": "t9", "role": "toolResult", "timestamp": 1000,
                           "content": '{"status": "yielded", "message": "Command still running; times out in 27m29s."}'}]
        code, out = run(self.mod, ["wait", "--session", "josa-1", "--token", "abc123", "--wait", "20"])
        self.assertTrue(out["pending"])
        self.assertTrue(out["lastYielded"])
        self.assertEqual(len(out["lastSig"]), 16)
        self.assertEqual(out["yieldDeadline"], 1000 + 27 * 60 + 29)
        FakeGW.history.append(assistant("still going", 2, stop="toolUse"))
        code, out2 = run(self.mod, ["wait", "--session", "josa-1", "--token", "abc123", "--wait", "20"])
        self.assertFalse(out2["lastYielded"])
        self.assertNotEqual(out["lastSig"], out2["lastSig"])

    def test_pending_marker_comes_from_the_final_history_read(self):
        now = self.mod.time.time()
        FakeGW.history = [user("[run:abc123] task", 1), assistant("started", 1, stop="toolUse"),
                          {"id": "t9", "role": "toolResult", "timestamp": int(now - 60),
                           "content": '{"status": "yielded", "message": "Command still running; times out in 1m0s."}'}]
        FakeGW.uptime_ms = 86_400_000
        real_read = self.mod.call_read_with_retry

        def read(state, method, params, **kw):
            # The chat moves on just before the re-attach's final read (only that frame has `last`).
            if "last" in sys._getframe(1).f_locals and method == "chat.history":
                FakeGW.history.append(assistant("back at it", 2, stop="toolUse"))
            return real_read(state, method, params, **kw)

        with mock.patch.object(self.mod, "call_read_with_retry", read), \
                mock.patch.object(self.mod.time, "time", lambda: now):
            code, out = run(self.mod, ["wait", "--session", "josa-1", "--token", "abc123", "--wait", "20",
                                       "--started-at", str(now - 300)])
        self.assertTrue(out["pending"])
        self.assertFalse(out["lastYielded"])
        self.assertNotIn("yieldDeadline", out)

    def test_wait_returns_final_reply_after_the_token(self):
        FakeGW.history = [
            user("[From x] [run:old111] earlier task", 1),
            assistant("old answer", 1),
            user("[From x] [run:abc123] new task", 2),
            assistant("working", 2, stop="toolUse"),
            assistant("All done. STATUS: done", 3),
        ]
        code, out = run(self.mod, ["wait", "--session", "josa-1", "--token", "abc123", "--wait", "60"])
        self.assertEqual(code, 0)
        self.assertTrue(out["ok"])
        self.assertEqual(out["reply"], "All done. STATUS: done")
        self.assertEqual(out["runToken"], "abc123")

    def test_wait_stays_pending_while_the_run_is_still_using_tools(self):
        FakeGW.history = [user("[run:abc123] task", 1), assistant("", 1, stop="toolUse")]
        code, out = run(self.mod, ["wait", "--session", "josa-1", "--token", "abc123", "--wait", "10"])
        self.assertEqual(code, 1)
        self.assertTrue(out["pending"])

    def test_unattributed_history_neither_resends_nor_claims_another_runs_reply(self):
        for history in ([], [user("[run:other] task", 1)], [assistant("step", i) for i in range(120)],
                        [user("[run:abc123] task", 1), user("[run:other] task", 2)]):
            FakeGW.history = history + [assistant("Unrelated. STATUS: done", 999)]
            code, out = run(self.mod, ["wait", "--session", "josa-1", "--token", "abc123",
                                       "--wait", "60", "--started-at", "1"])
            self.assertEqual(code, 1)
            self.assertTrue(out["pending"])
            self.assertNotIn("lost", out)
            self.assertNotIn("lastSig", out)
            self.assertNotIn("reply", out)
            self.assertEqual(FakeGW.sent, [])

    def test_token_can_reappear_after_a_compacted_read(self):
        real_read = self.mod.call_read_with_retry

        def read(*args, **kwargs):
            result = real_read(*args, **kwargs)
            FakeGW.history = [user("[run:abc123] task", 1), assistant("Done. STATUS: done", 2)]
            return result

        with mock.patch.object(self.mod, "call_read_with_retry", read):
            code, out = run(self.mod, ["wait", "--session", "josa-1", "--token", "abc123", "--wait", "60"])
        self.assertEqual(code, 0)
        self.assertEqual(out["reply"], "Done. STATUS: done")

    def test_wait_needs_a_token_and_never_sends(self):
        code, out = run(self.mod, ["wait", "--session", "josa-1"])
        self.assertEqual(code, 1)
        self.assertIn("--token", out["error"])
        self.assertEqual(FakeGW.sent, [])

    def test_wait_reports_lost_when_gateway_restarted_after_the_run_began(self):
        now = self.mod.time.time()
        FakeGW.history = [user("[run:abc123] task", 1), assistant("", 1, stop="toolUse")]
        FakeGW.history[-1]["timestamp"] = int((now - 600) * 1000)
        FakeGW.uptime_ms = 120_000  # restarted 2 minutes ago; run began 15 minutes ago
        with mock.patch.object(self.mod.time, "time", lambda: now):
            code, out = run(self.mod, ["wait", "--session", "josa-1", "--token", "abc123", "--wait", "10",
                                       "--started-at", str(now - 900)])
        self.assertEqual(code, 1)
        self.assertTrue(out["lost"])
        self.assertEqual(out["reason"], "gateway_restarted")

    def test_wait_falls_back_to_health_uptime_when_hello_has_none(self):
        now = self.mod.time.time()
        FakeGW.history = [user("[run:abc123] task", 1), assistant("", 1, stop="toolUse")]
        FakeGW.history[-1]["timestamp"] = int((now - 600) * 1000)
        FakeGW.uptime_ms = 120_000
        FakeGW.uptime_in_health = True
        with mock.patch.object(self.mod.time, "time", lambda: now):
            code, out = run(self.mod, ["wait", "--session", "josa-1", "--token", "abc123", "--wait", "10",
                                       "--started-at", str(now - 900)])
        self.assertTrue(out["lost"])
        self.assertEqual(out["reason"], "gateway_restarted")

    def test_hello_boot_at_reads_the_live_hello_shape(self):
        conn = {"ok": True, "type": "res", "payload": {"type": "hello-ok", "server": {"bootId": "x"},
                                                       "snapshot": {"uptimeMs": 5_000, "stateVersion": 3}}}
        with mock.patch.object(self.mod.time, "time", lambda: 1_000.0):
            self.assertAlmostEqual(self.mod.hello_boot_at(conn), 995.0)
        self.assertIsNone(self.mod.hello_boot_at({"ok": True}))
        self.assertIsNone(self.mod.hello_boot_at(None))

    def test_wait_stays_pending_when_the_run_carried_on_after_a_restart(self):
        now = self.mod.time.time()
        FakeGW.history = [user("[run:abc123] task", 1), assistant("", 1, stop="toolUse")]
        FakeGW.history[-1]["timestamp"] = int((now - 30) * 1000)  # activity after the restart
        FakeGW.uptime_ms = 120_000
        with mock.patch.object(self.mod.time, "time", lambda: now):
            code, out = run(self.mod, ["wait", "--session", "josa-1", "--token", "abc123", "--wait", "10",
                                       "--started-at", str(now - 900)])
        self.assertTrue(out["pending"])

    def test_wait_stays_pending_for_a_live_run_when_gateway_did_not_restart(self):
        now = self.mod.time.time()
        FakeGW.history = [user("[run:abc123] task", 1), assistant("", 1, stop="toolUse")]
        FakeGW.uptime_ms = 86_400_000
        with mock.patch.object(self.mod.time, "time", lambda: now):
            code, out = run(self.mod, ["wait", "--session", "josa-1", "--token", "abc123", "--wait", "10",
                                       "--started-at", str(now - 900)])
        self.assertTrue(out["pending"])

    def test_wait_stays_pending_when_the_final_history_read_fails(self):
        now = self.mod.time.time()
        FakeGW.history = [user("[run:abc123] task", 1), assistant("", 1, stop="toolUse")]
        FakeGW.uptime_ms = 120_000
        real_read = self.mod.call_read_with_retry
        calls = {"n": 0}

        def flaky(state, method, params, **kw):
            calls["n"] += 1
            if calls["n"] > 1:
                return {"ok": False, "error": "socket closed"}
            return real_read(state, method, params, **kw)

        with mock.patch.object(self.mod.time, "time", lambda: now), \
                mock.patch.object(self.mod, "call_read_with_retry", flaky):
            code, out = run(self.mod, ["wait", "--session", "josa-1", "--token", "abc123", "--wait", "10",
                                       "--started-at", str(now - 900)])
        self.assertTrue(out["pending"])

    def test_wait_reports_stale_run_with_no_activity_for_hours(self):
        now = self.mod.time.time()
        FakeGW.history = [user("[run:abc123] task", 1), assistant("", 1, stop="toolUse")]
        FakeGW.history[-1]["timestamp"] = int((now - 10_000) * 1000)
        with mock.patch.object(self.mod.time, "time", lambda: now):
            code, out = run(self.mod, ["wait", "--session", "josa-1", "--token", "abc123", "--wait", "10",
                                       "--started-at", str(now - 11_000)])
        self.assertTrue(out["lost"])
        self.assertEqual(out["reason"], "stale")

    def test_classify_reply_status_honors_explicit_done_and_proof_with_diagnostics(self):
        diag_done = (
            "Checked PC pressure via node_exec (nodes status was unable to run: permission denied; "
            "why? DPAPI lacks operator.admin).\n"
            "STATUS: done\n"
            "[PROOF] command=node_exec exit_code=0"
        )
        self.assertEqual(self.mod.classify_reply_status(diag_done), "done")
        self.assertEqual(
            self.mod.classify_reply_status("Nodes failed to authorize; used node_exec.\n[PROOF] command=node_exec exit_code=0"),
            "done",
        )
        self.assertEqual(
            self.mod.classify_reply_status("Checked script:\n```sh\necho \"why?\"\n```\nAll done."),
            "done",
        )
        self.assertEqual(
            self.mod.classify_reply_status("Status: blocked\n[PROOF] command=node_exec exit_code=1"),
            "blocked",
        )


if __name__ == "__main__":
    unittest.main()


if __name__ == "__main__":
    unittest.main()
