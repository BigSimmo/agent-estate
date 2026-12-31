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


GUARDS = ("josh-estop-guard", "vital-path-guard", "shared-guard")


def guard_plugins(**states):
    """Plugin list with every guard active, except ids given as keywords (underscores for dashes; None = absent)."""
    rows = [{"id": "browser", "runtime": {"state": "active"}}]
    for guard in GUARDS:
        state = states.get(guard.replace("-", "_"), "active")
        if state is not None:
            rows.append({"id": guard, "runtime": {"state": state}})
    return rows


class FakeGW:
    history = []
    sent = []
    uptime_ms = None
    # The live gateway (2026.11.10) reports uptime only in the hello frame; flip this to cover
    # the older health/status fallback.
    uptime_in_health = False
    archived = set()
    sent_keys = []
    send_attempts = []
    admitted = set()
    fail_send_ack = False
    wait_response = None
    history_session = None
    history_active = False
    history_at = None
    server = None
    plugins = None  # None = all three guards active; "refused" / "dropped" = no usable reply
    plugin_calls = 0

    def __init__(self):
        self.red = lambda text: text

    def connect(self, _deadline):
        payload = {}
        if FakeGW.uptime_ms is not None and not FakeGW.uptime_in_health:
            payload["snapshot"] = {"uptimeMs": FakeGW.uptime_ms}
        if FakeGW.wait_response is not None:
            payload["features"] = {"methods": ["agent.wait"]}
        if FakeGW.server is not None:
            payload["server"] = FakeGW.server
        return {"ok": True, "type": "res", "payload": payload}

    def call(self, method, params, _deadline):
        if method == "plugins.list":
            FakeGW.plugin_calls += 1
            if FakeGW.plugins == "refused":
                return {"ok": False, "error": {"message": "missing scope"}}
            if FakeGW.plugins == "updating":
                FakeGW.plugins, FakeGW.server = None, {"version": "2026.12.20"}
                raise ConnectionError("synthetic restart")
            if FakeGW.plugins == "dropped":
                raise ConnectionError("synthetic drop")
            plugins = guard_plugins() if FakeGW.plugins is None else FakeGW.plugins
            return {"ok": True, "payload": {"plugins": plugins}}
        if method == "chat.history":
            history = FakeGW.history_at() if FakeGW.history_at else FakeGW.history
            payload = {"messages": list(history[-params.get("limit", 50):])}
            if FakeGW.history_session:
                payload["sessionKey"] = FakeGW.history_session
            if FakeGW.history_active:
                payload["sessionInfo"] = {"hasActiveRun": True}
            return {"ok": True, "payload": payload}
        if method == "agent.wait" and FakeGW.wait_response is not None:
            return {"ok": True, "payload": FakeGW.wait_response}
        if method in ("health", "status"):
            return {"ok": True, "payload": {"uptimeMs": FakeGW.uptime_ms}} if FakeGW.uptime_in_health and FakeGW.uptime_ms is not None else {"ok": True}
        if method == "chat.send":
            FakeGW.send_attempts.append(params.copy())
            if params["sessionKey"] in FakeGW.archived:
                return {"ok": False, "error": {"message": f"Session {params['sessionKey']} is archived. Restore it before starting new work."}}
            run_id = params["idempotencyKey"]
            if run_id not in FakeGW.admitted:
                FakeGW.admitted.add(run_id)
                FakeGW.sent.append(params["message"])
                FakeGW.sent_keys.append(params["sessionKey"])
                if FakeGW.fail_send_ack:
                    FakeGW.fail_send_ack = False
                    raise TimeoutError("synthetic lost send acknowledgement")
            return {"ok": True, "payload": {"runId": run_id}}
        return {"ok": False}

    def close(self):
        pass


def load_module():
    sys.modules["watchdog_gw"] = types.SimpleNamespace(GW=FakeGW)
    spec = importlib.util.spec_from_file_location("openclaw_dpapi_task", HERE / "openclaw-dpapi-task.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def run(mod, argv, clock=None):
    if clock is None:
        clock = [0.0]

    def sleep(seconds):
        clock[0] += seconds

    out = io.BytesIO()
    fake_stdout = types.SimpleNamespace(buffer=out)
    with mock.patch.object(sys, "argv", ["x", *argv]), mock.patch.object(sys, "stdout", fake_stdout), \
            mock.patch.object(mod.time, "sleep", sleep), mock.patch.object(mod.time, "monotonic", lambda: clock[0]):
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
        FakeGW.send_attempts = []
        FakeGW.admitted = set()
        FakeGW.fail_send_ack = False
        FakeGW.wait_response = None
        FakeGW.history_session = None
        FakeGW.history_active = False
        FakeGW.history_at = None

    def test_refused_connect_stops_without_disclosing_body_or_replaying(self):
        class Refusal(ValueError):
            pass

        for status in ("401", "403", "429", "503"):
            for mode in ("send", "wait"):
                exc = Refusal("private response")
                exc.status = status
                args = [mode] + (["synthetic"] if mode == "send" else [])
                with mock.patch.object(self.mod.watchdog_gw, "UpstreamRefused", Refusal, create=True), \
                        mock.patch.object(self.mod, "open_gw", side_effect=exc) as connect:
                    code, out = run(self.mod, args + ["--session", "josa-1", "--token", "abc123", "--fresh-dispatch", "--wait", "60"])
                self.assertEqual(code, 1)
                self.assertEqual(bool(out.get("notSent")), mode == "send")
                if status == "503":
                    self.assertGreater(connect.call_count, 1)
                    self.assertNotIn("upstreamStatus", out)
                else:
                    self.assertEqual(connect.call_count, 1)
                    self.assertEqual(out["upstreamStatus"], int(status))
                    self.assertNotIn("private response", str(out))
                self.assertFalse(FakeGW.sent)

    def test_reconnect_refused_before_and_after_admission(self):
        for admitted in (False, True):
            FakeGW.sent = []
            gw = FakeGW()
            original = gw.call

            def disconnect(method, *args):
                if method == "chat.history" and (not admitted or FakeGW.sent):
                    raise TimeoutError()
                return original(method, *args)

            gw.call = disconnect
            refusal = {"ok": False, "upstreamStatus": 403, "error": "upstream refused"}
            with mock.patch.object(self.mod, "connect_with_retry", side_effect=[
                    (gw, gw.connect(1), gw.red), (None, refusal, None)]) as connect:
                code, out = run(self.mod, ["send", "synthetic", "--session", "josa-1", "--token", "abc123", "--fresh-dispatch", "--wait", "60"])
            self.assertEqual(code, 1)
            self.assertEqual(connect.call_count, 2)
            self.assertEqual(out["upstreamStatus"], 403)
            self.assertEqual(bool(out.get("notSent")), not admitted)
            self.assertNotIn("pending", out)
            self.assertEqual(len(FakeGW.sent), int(admitted))

    def test_send_tags_message_with_run_token_and_reports_it_when_pending(self):
        code, out = run(self.mod, ["send", "do the thing", "--session", "josa-1", "--token", "abc123", "--fresh-dispatch", "--wait", "10"])
        self.assertEqual(code, 1)
        self.assertTrue(out["pending"])
        self.assertEqual(out["runToken"], "abc123")
        self.assertIn("[run:abc123]", FakeGW.sent[0])

    def test_same_token_retry_deduplicates_lost_ack_and_new_run_has_new_key(self):
        args = ["send", "synthetic work", "--session", "josa-1", "--token", "abc123", "--fresh-dispatch", "--wait", "10"]
        FakeGW.fail_send_ack = True
        code, out = run(self.mod, args)
        self.assertEqual(code, 1)
        self.assertIn("lost send acknowledgement", out["error"])
        code, out = run(self.mod, args)
        self.assertEqual(code, 1)
        self.assertNotIn("notSent", out)
        self.assertEqual(len(FakeGW.sent), 1)
        self.assertEqual(len(FakeGW.send_attempts), 1)
        # Once the lost send shows up in the chat, the retry picks up its reply.
        FakeGW.history = [user(FakeGW.sent[0], 1), assistant("Finished.", 1)]
        self.assertEqual(run(self.mod, [*args[:-1], "60"])[1]["reply"], "Finished.")
        FakeGW.history = []
        first = FakeGW.send_attempts[0]["idempotencyKey"]
        self.assertNotIn("abc123", first)

        args[5] = "abc124"
        run(self.mod, args)
        self.assertEqual(len(FakeGW.sent), 2)
        self.assertNotEqual(first, FakeGW.send_attempts[-1]["idempotencyKey"])

    def test_unbound_legacy_retry_cannot_send_after_archive_and_rollover(self):
        FakeGW.archived = {"agent:main:peer-josa-1"}
        FakeGW.history = [user("[run:abc123] review", 1)] + [
            {"role": "toolResult", "content": str(i)} for i in range(100)
        ] + [assistant("Finished.", 102)]
        code, out = run(self.mod, ["send", "review", "--session", "josa-1",
                                   "--token", "abc123", "--wait", "10"])
        self.assertEqual(code, 1)
        # An old wrapper with this helper gets a plain "not confirmed", never a silent wait or "not sent".
        self.assertEqual((out["status"], out["unconfirmed"]), ("blocked", True))
        self.assertNotIn("pending", out)
        self.assertNotIn("notSent", out)
        self.assertEqual(FakeGW.send_attempts, [])

    def test_returned_slug_cannot_open_a_third_chat_after_rollover(self):
        FakeGW.archived = {"agent:main:peer-josa-1"}
        args = ["send", "review", "--session", "josa-1", "--token", "abc123", "--fresh-dispatch", "--wait", "10"]
        _, first = run(self.mod, args)
        self.assertEqual(first["sessionKey"], "agent:main:peer-josa-1-r2")
        FakeGW.archived.add(first["sessionKey"])
        FakeGW.history = [user("[run:abc123] review", 1)] + [
            {"role": "toolResult", "content": str(i)} for i in range(100)
        ] + [assistant("Finished.", 102)]
        args[3] = "josa-1-r2"
        attempts = len(FakeGW.send_attempts)
        _, retry = run(load_module(), args)
        self.assertEqual(retry["sessionKey"], first["sessionKey"])
        self.assertTrue(retry["pending"])
        self.assertEqual(len(FakeGW.send_attempts), attempts)
        self.assertEqual(len(FakeGW.sent), 1)

    def test_generated_token_retry_waits_even_after_archive(self):
        args = ["send", "review", "--session", "josa-1", "--wait", "10"]
        _, result = run(self.mod, args)
        FakeGW.archived = {"agent:main:peer-josa-1"}
        _, retry = run(self.mod, args + ["--token", result["runToken"]])
        self.assertTrue(retry["pending"])
        self.assertEqual(len(FakeGW.send_attempts), 1)

    def test_archived_retry_after_102_messages_never_sends_to_follow_on(self):
        args = ["send", "review", "--session", "josa-1", "--token", "abc123", "--fresh-dispatch", "--wait", "10"]
        run(self.mod, args)
        FakeGW.archived = {"agent:main:peer-josa-1"}
        FakeGW.history = [user("[run:abc123] review", 1)] + [
            {"role": "toolResult", "content": str(i)} for i in range(100)
        ] + [assistant("Finished.", 102)]
        code, out = run(load_module(), args)
        self.assertEqual(code, 1)
        self.assertTrue(out["pending"])
        self.assertNotIn("reply", out)
        self.assertEqual(len(FakeGW.send_attempts), 1)

    def test_archived_fallback_stays_pinned_after_checkpoint_changes(self):
        args = ["send", "review", "--session", "josa-1", "--token", "abc123", "--fresh-dispatch", "--wait", "10"]
        FakeGW.archived = {"agent:main:peer-josa-1"}
        run(self.mod, args)
        FakeGW.archived.add("agent:main:peer-josa-1-r2")
        run(self.mod, [("abc124" if a == "abc123" else a) for a in args])
        attempts = len(FakeGW.send_attempts)
        code, out = run(self.mod, args)
        self.assertEqual(out["sessionKey"], "agent:main:peer-josa-1-r2")
        self.assertEqual(len(FakeGW.send_attempts), attempts)

    def test_unreadable_or_racing_admission_never_authorizes_send(self):
        args = ["send", "review", "--session", "josa-1", "--token", "abc123", "--fresh-dispatch", "--wait", "10"]
        path = self.mod.admission_path("abc123")
        path.parent.mkdir(parents=True)
        for record in ("", "josa-1", "another-task\n"):
            path.write_text(record)
            self.assertEqual(run(self.mod, args)[0], 1)
        with mock.patch.object(self.mod, "bound_chat", return_value=(None, None)):
            code, out = run(self.mod, args)
            self.assertEqual(code, 1)
            self.assertNotIn("notSent", out)  # the other process may be sending it
        self.assertEqual(FakeGW.send_attempts, [])

    def test_failed_reservation_is_reported_as_not_sent_and_leaves_nothing_behind(self):
        args = ["send", "review", "--session", "josa-1", "--token", "abc123", "--fresh-dispatch", "--wait", "10"]
        with mock.patch.object(self.mod.os, "fsync", side_effect=OSError("disk full")):
            code, out = run(self.mod, args)
        self.assertEqual((code, out["notSent"]), (1, True))
        self.assertNotIn("pending", out)
        self.assertEqual(FakeGW.send_attempts, [])
        self.assertFalse(self.mod.admission_path("abc123").exists())
        run(self.mod, args)
        self.assertEqual(len(FakeGW.sent), 1)

    def test_a_dispatch_that_never_left_is_not_waited_for(self):
        for status in ("reserved", "refused"):
            token = f"tok-{status}"
            self.mod.pin_chat(self.mod.admission_path(token), "josa-1", "josa-1", True, status)
            for args in (["send", "review", "--session", "josa-1", "--token", token, "--fresh-dispatch", "--wait", "10"],
                         ["wait", "--session", "josa-1", "--token", token, "--wait", "10"]):
                with self.subTest(status=status, mode=args[0]):
                    code, out = run(self.mod, args)
                    self.assertEqual((code, out["status"], out["unconfirmed"]), (1, "blocked", True))
                    self.assertNotIn("notSent", out)
                    with mock.patch.object(FakeGW, "history_active", True):
                        self.assertTrue(run(self.mod, args)[1]["pending"])
                    pending = {"runId": self.mod.chat_run_id("agent:main:peer-josa-1", token), "status": "pending"}
                    with mock.patch.object(FakeGW, "wait_response", pending):
                        self.assertTrue(run(self.mod, args)[1]["pending"])
        self.assertEqual(FakeGW.send_attempts, [])

    def test_the_record_says_sent_or_refused(self):
        args = ["send", "review", "--session", "josa-1", "--token", "abc123", "--fresh-dispatch", "--wait", "10"]
        run(self.mod, args)
        self.assertEqual(self.mod.bound_chat(self.mod.admission_path("abc123"), "josa-1"), ("josa-1", "sent"))
        real = FakeGW.call
        with mock.patch.object(FakeGW, "call", lambda gw, m, p, d: {"ok": False, "error": "no"} if m == "chat.send" else real(gw, m, p, d)):
            run(self.mod, [("abc124" if a == "abc123" else a) for a in args])
        self.assertEqual(self.mod.bound_chat(self.mod.admission_path("abc124"), "josa-1"), ("josa-1", "refused"))
        self.assertEqual(len(list((self.root / "admissions").iterdir())), 2)

    def test_wait_follows_the_chat_the_dispatch_was_sent_to(self):
        self.mod.pin_chat(self.mod.admission_path("abc123"), "josa-1", "josa-1-r2", True, "sent")
        _, out = run(self.mod, ["wait", "--session", "josa-1", "--token", "abc123", "--wait", "10"])
        self.assertEqual(out["sessionKey"], "agent:main:peer-josa-1-r2")
        self.assertTrue(out["pending"])

    def test_a_name_cut_on_a_hyphen_still_matches_its_own_record(self):
        name = "a" * 39 + "-bcd"
        path = self.mod.admission_path("abc123")
        slug = self.mod.safe_name(name)
        self.assertTrue(slug.endswith("-"))
        self.mod.pin_chat(path, slug, slug, True)
        self.assertEqual(self.mod.bound_chat(path, slug), (slug, "reserved"))

    def long_run(self, reply, text, **terminal):
        FakeGW.history = [user("[run:abc123] review", 1)] + [
            {"role": "toolResult", "content": str(i)} for i in range(100)] + [assistant(reply, 102)]
        FakeGW.wait_response = {"runId": self.mod.chat_run_id("agent:main:peer-josa-1", "abc123"), "status": "ok",
                                "terminalReply": {"disposition": "visible", "text": text}, **terminal}
        return run(self.mod, ["wait", "--session", "josa-1", "--token", "abc123", "--wait", "10"])

    def test_finished_reply_is_collected_after_the_opening_message_scrolls_out(self):
        code, out = self.long_run("Finished.", "Finished.")
        self.assertEqual((code, out["reply"], out["status"]), (0, "Finished.", "done"))
        # The gateway shortens a long reply: use the full one from the chat.
        full = "x" * 9000 + " end"
        code, out = self.long_run(full, "x" * 4095 + "…")
        self.assertEqual((code, out["reply"]), (0, full))
        self.assertNotIn("truncated", out)
        # Only the shortened one is left: it must not close the task.
        code, out = self.long_run("another run's reply", "x" * 4095 + "…")
        self.assertEqual((code, out["status"], out["stopReason"], out["truncated"]), (0, "incomplete", "length", True))

    def test_collected_reply_that_came_with_an_error_does_not_close_the_task(self):
        with mock.patch.object(sys.modules[__name__], "assistant", lambda text, i: {
                "role": "assistant", "content": text, "stopReason": "stop", "errorMessage": "refused by the provider"}):
            _, out = self.long_run("Applied the change.", "Applied the change.")
        self.assertEqual(out["stopReason"], "error")
        self.assertNotEqual(out["status"], "done")

    def test_long_run_that_failed_is_still_going_or_is_not_ours(self):
        code, out = self.long_run("Progress.", "Progress.", status="error")
        self.assertEqual((code, out["gatewayError"], out["status"]), (1, True, "blocked"))
        for terminal in ({"status": "pending"}, {"status": "timeout"}, {"yielded": True}, {"runId": "unrelated-run"},
                         {"terminalReply": {"disposition": "silent"}}):
            with self.subTest(terminal=terminal):
                out = self.long_run("Progress.", "Progress.", **terminal)[1]
                self.assertTrue(out["pending"])
                self.assertNotIn("reply", out)

    def test_long_run_the_gateway_says_is_going_is_never_called_lost(self):
        now = 1_800_000_000.0
        base = [{"role": "toolResult", "content": str(i)} for i in range(100)]
        run_id = self.mod.chat_run_id("agent:main:peer-josa-1", "abc123")

        def wait(age, **terminal):
            FakeGW.history = base + [dict(assistant("Progress.", 102), timestamp=now - 60)]
            FakeGW.wait_response = {"runId": run_id, "status": "ok", **terminal}
            with mock.patch.object(self.mod.time, "time", lambda: now):
                return run(self.mod, ["wait", "--session", "josa-1", "--token", "abc123", "--wait", "10",
                                      "--started-at", str(int(now - age))])[1]

        going = ({"status": "pending"}, {"yielded": True})
        for uptime in (None, 300_000):  # never restarted; restarted 5m ago
            FakeGW.uptime_ms = uptime
            for terminal in going:
                with self.subTest(uptime=uptime, terminal=terminal):
                    out = wait(10_000, **terminal)
                    self.assertTrue(out["pending"])
                    self.assertNotIn("lost", out)
                    self.assertNotIn("tokenMissing", out)
            # Without the gateway's word the old checks still apply.
            out = wait(10_000, status="timeout")
            self.assertEqual(out["reason"], "stale" if uptime is None else "gateway_restarted")

        # Restarted 5m ago, chat active and written to since: resumed, not lost. A failure waits for it too.
        FakeGW.history_active = True
        try:
            for terminal in ({"status": "timeout"}, {"status": "error"}):
                out = wait(600, **terminal)
                self.assertTrue(out.get("pending"), out)
                self.assertNotIn("lost", out)
        finally:
            FakeGW.history_active = False

    def test_retry_of_recorded_run_does_not_resend_after_chat_archives(self):
        FakeGW.archived = {"agent:main:peer-josa-1"}
        FakeGW.history = [user("[From x] [run:abc123] synthetic work", 1), assistant("Finished.", 1)]
        code, out = run(self.mod, ["send", "synthetic work", "--session", "josa-1", "--token", "abc123", "--wait", "60"])
        self.assertEqual(code, 0)
        self.assertEqual(out["reply"], "Finished.")
        self.assertEqual(FakeGW.send_attempts, [])

    def test_send_tracks_52_message_review_and_deduplicates_retry(self):
        args = ["send", "review", "--session", "josa-1", "--token", "abc123", "--fresh-dispatch", "--wait", "60"]
        history = [user("[From x] [run:abc123] review", 1)]
        history.extend({"role": "toolResult", "content": str(i)} for i in range(50))
        history.append(assistant("Finished.", 52))
        FakeGW.history_at = lambda: history if FakeGW.sent else []
        for _ in range(2):
            code, out = run(self.mod, args)
            self.assertEqual(code, 0)
            self.assertEqual(out["reply"], "Finished.")
            self.assertEqual(len(FakeGW.send_attempts), 1)
        history.extend([user("[run:another] different task", 53), assistant("Other reply", 54)])
        code, out = run(self.mod, args)
        self.assertEqual(code, 1)
        self.assertTrue(out["pending"])
        self.assertNotIn("reply", out)
        self.assertEqual(len(FakeGW.send_attempts), 1)

    def test_terminal_match_returns_in_one_poll_and_legacy_waits_for_stability(self):
        text = "Finished. STATUS: done"
        FakeGW.history = [user("[From x] [run:abc123] task", 1), assistant(text, 1)]
        args = ["wait", "--session", "josa-1", "--token", "abc123", "--wait", "60"]
        legacy_clock = [0.0]
        self.assertEqual(run(self.mod, args, legacy_clock)[1]["reply"], text)
        self.assertEqual(legacy_clock[0], 15)

        FakeGW.wait_response = {"runId": self.mod.chat_run_id("agent:main:peer-josa-1", "abc123"),
                                "status": "ok", "terminalReply": {"disposition": "visible", "text": text}}
        fast_clock = [0.0]
        self.assertEqual(run(self.mod, args, fast_clock)[1]["reply"], text)
        self.assertEqual(fast_clock[0], 3)

    def test_mismatched_terminal_reply_waits_for_late_history_commit(self):
        args = ["wait", "--session", "josa-1", "--token", "abc123", "--wait", "60"]
        FakeGW.wait_response = {"runId": self.mod.chat_run_id("agent:main:peer-josa-1", "abc123"),
                                "status": "ok", "terminalReply": {"disposition": "visible", "text": "Finished."}}
        clock = [0.0]

        def history():
            reply = assistant("Progress update.", 1) if clock[0] < 21 else assistant("Finished.", 2)
            return [user("[run:abc123] task", 1), reply]

        FakeGW.history_at = history
        self.assertEqual(run(self.mod, args, clock)[1]["reply"], "Finished.")
        self.assertEqual(clock[0], 21)

    def test_truncated_terminal_preview_uses_legacy_stability(self):
        text = "x" * 5000
        FakeGW.history = [user("[run:abc123] task", 1), assistant(text, 1)]
        FakeGW.wait_response = {"runId": self.mod.chat_run_id("agent:main:peer-josa-1", "abc123"), "status": "ok",
                                "terminalReply": {"disposition": "visible", "text": text[:4095] + "…"}}
        clock = [0.0]
        _, out = run(self.mod, ["wait", "--session", "josa-1", "--token", "abc123", "--wait", "60"], clock)
        self.assertEqual(out["reply"], text)
        self.assertEqual(clock[0], 15)

    def test_truncated_preview_never_accepts_stale_progress_or_the_preview_itself(self):
        text = "x" * 5000
        preview = text[:4095] + "…"
        FakeGW.wait_response = {"runId": self.mod.chat_run_id("agent:main:peer-josa-1", "abc123"), "status": "ok",
                                "terminalReply": {"disposition": "visible", "text": preview}}
        clock = [0.0]

        def history():
            reply = "Progress update." if clock[0] < 21 else preview if clock[0] < 42 else text
            return [user("[run:abc123] task", 1), assistant(reply, 1)]

        FakeGW.history_at = history
        code, out = run(self.mod, ["wait", "--session", "josa-1", "--token", "abc123", "--wait", "60"], clock)
        self.assertEqual(code, 0)
        self.assertEqual(out["reply"], text)
        self.assertEqual(clock[0], 54)

    def test_terminal_error_does_not_emit_old_progress_as_done(self):
        FakeGW.history = [user("[run:abc123] task", 1), assistant("Progress update.", 1)]
        FakeGW.wait_response = {"runId": self.mod.chat_run_id("agent:main:peer-josa-1", "abc123"),
                                "status": "error"}
        code, out = run(self.mod, ["wait", "--session", "josa-1", "--token", "abc123", "--wait", "60"])
        self.assertEqual(code, 1)
        self.assertTrue(out["gatewayError"])
        self.assertEqual(out["status"], "blocked")
        self.assertNotIn("reply", out)

    def test_a_reply_that_came_with_an_error_says_so(self):
        for extra, expected in (({}, "stop"), ({"errorMessage": "refused by the provider"}, "error")):
            FakeGW.history = [user("[run:abc123] task", 1), {**assistant("The build failed.", 1), **extra}]
            _, out = run(self.mod, ["wait", "--session", "josa-1", "--token", "abc123", "--wait", "60"])
            self.assertEqual(out["stopReason"], expected)

    def test_fast_path_checks_for_a_new_prompt_after_terminal_confirmation(self):
        FakeGW.wait_response = {"runId": self.mod.chat_run_id("agent:main:peer-josa-1", "abc123"),
                                "status": "ok", "terminalReply": {"disposition": "visible", "text": "Finished."}}
        first = [user("[run:abc123] task", 1), assistant("Finished.", 1)]
        FakeGW.history_at = mock.Mock(side_effect=[first] + [first + [user("[run:other] newer", 2)]] * 10)
        _, out = run(self.mod, ["wait", "--session", "josa-1", "--token", "abc123", "--wait", "21"])
        self.assertTrue(out["pending"])
        self.assertNotIn("lastSig", out)

    def test_active_yielded_wrong_session_and_unowned_replies_stay_pending(self):
        args = ["wait", "--session", "josa-1", "--token", "abc123", "--wait", "21"]
        FakeGW.history = [user("[run:abc123] task", 1), assistant("Finished.", 1)]
        FakeGW.wait_response = {"runId": self.mod.chat_run_id("agent:main:peer-josa-1", "abc123"),
                                "status": "ok", "terminalReply": {"disposition": "visible", "text": "Finished."}}
        for changed in ({"history_active": True}, {"history_session": "agent:main:peer-other"},
                        {"history": [user("[run:other] quoted [run:abc123]", 1), assistant("Finished.", 1)], "wait_response": None},
                        {"wait_response": {**FakeGW.wait_response, "yielded": True}},
                        {"wait_response": {**FakeGW.wait_response, "runId": "unrelated-run"}}):
            with self.subTest(changed=changed), mock.patch.multiple(FakeGW, **changed):
                self.assertTrue(run(self.mod, args)[1]["pending"])

    def test_reattach_says_whether_the_run_was_really_read(self):
        import time
        args = ["wait", "--session", "josa-1", "--token", "abc123", "--wait", "10", "--started-at", str(int(time.time()))]
        FakeGW.history = [user("[run:abc123] task", 1)]
        for session, seen in ((None, True), ("agent:main:peer-other", False)):
            with self.subTest(seen=seen), mock.patch.multiple(FakeGW, history_session=session, history_active=True):
                out = run(self.mod, args)[1]
                self.assertTrue(out["pending"])
                self.assertIs(out["historyRead"], seen)

    def test_send_moves_to_follow_on_chat_when_task_chat_is_archived(self):
        FakeGW.archived = {"agent:main:peer-josa-9"}
        code, out = run(self.mod, ["send", "do it", "--session", "josa-9", "--token", "t1", "--fresh-dispatch", "--wait", "10"])
        self.assertEqual(code, 1)
        self.assertTrue(out["pending"])
        self.assertEqual(out["sessionKey"], "agent:main:peer-josa-9-r2")
        self.assertEqual(FakeGW.sent_keys, ["agent:main:peer-josa-9-r2"])
        keys = [params["idempotencyKey"] for params in FakeGW.send_attempts]
        self.assertEqual(len(keys), 2)
        self.assertEqual(len(set(keys)), 2)

    def test_send_skips_several_archived_follow_on_chats(self):
        FakeGW.archived = {"agent:main:peer-josa-9", "agent:main:peer-josa-9-r2", "agent:main:peer-josa-9-r3"}
        code, out = run(self.mod, ["send", "do it", "--session", "josa-9-r2", "--token", "t1", "--fresh-dispatch", "--wait", "10"])
        self.assertEqual(out["sessionKey"], "agent:main:peer-josa-9-r4")
        self.assertEqual(len(FakeGW.sent), 1)

    def test_send_uses_a_chat_unique_to_the_run_when_the_chain_is_used_up(self):
        FakeGW.archived = {"agent:main:peer-josa-9"} | {f"agent:main:peer-josa-9-r{n}" for n in range(2, 7)}
        code, out = run(self.mod, ["send", "do it", "--session", "josa-9", "--token", "abcdef1234", "--fresh-dispatch", "--wait", "10"])
        self.assertTrue(out["pending"])
        self.assertEqual(out["sessionKey"], "agent:main:peer-josa-9-uabcdef12")

    def test_reuse_last_accepted_chat_and_carry_reference_across_rollover(self):
        FakeGW.archived = {"agent:main:peer-josa-9"} | {f"agent:main:peer-josa-9-r{n}" for n in range(2, 7)}
        def send(token):
            run(self.mod, ["send", "synthetic prompt", "--session", "josa-9", "--token", token, "--fresh-dispatch", "--wait", "10"])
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
            _, out = run(self.mod, ["send", "test", "--session", "josa-9", "--token", "a1", "--fresh-dispatch", "--wait", "10"])
        self.assertTrue(out["pending"])
        self.assertEqual(FakeGW.sent_keys, ["agent:main:peer-josa-9"])
        self.assertFalse(any(p.is_file() for p in (self.root / "chats").rglob("*")))
        self.assertTrue(self.mod.admission_path("a1").is_file())

    def test_untrusted_checkpoint_cannot_redirect_a_send(self):
        run(self.mod, ["send", "test", "--session", "josa-9", "--token", "a1", "--fresh-dispatch", "--wait", "10"])
        checkpoint = next((self.root / "chats").iterdir())
        checkpoint.write_text("josa-8-u11223344", encoding="utf-8")
        run(self.mod, ["send", "test", "--session", "josa-9", "--token", "a2", "--fresh-dispatch", "--wait", "10"])
        self.assertEqual(FakeGW.sent_keys[-1], "agent:main:peer-josa-9")
        self.assertNotIn("josa-8", FakeGW.sent[-1])

    def test_send_gives_up_clearly_when_every_chat_is_archived(self):
        FakeGW.archived = {"agent:main:peer-josa-9"} | {f"agent:main:peer-josa-9-r{n}" for n in range(2, 7)} | {"agent:main:peer-josa-9-uabcdef12"}
        code, out = run(self.mod, ["send", "do it", "--session", "josa-9", "--token", "abcdef1234", "--fresh-dispatch", "--wait", "10"])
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
        run(self.mod, ["send", "do it", "--session", "josa-9", "--token", "t1", "--fresh-dispatch", "--wait", "10", "--session-out", path])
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
        now = 1_800_000_000.0
        for history in ([], [user("[run:other] task", 1)], [assistant("step", i) for i in range(120)],
                        [user("[run:abc123] task", 1), user("[run:other] task", 2)]):
            FakeGW.history = history + [assistant("Unrelated. STATUS: done", 999)]
            with mock.patch.object(self.mod.time, "time", lambda: now):
                code, out = run(self.mod, ["wait", "--session", "josa-1", "--token", "abc123",
                                           "--wait", "60", "--started-at", str(int(now - 60))])
            self.assertEqual(code, 1)
            self.assertTrue(out["pending"])
            self.assertTrue(out["tokenMissing"])
            self.assertFalse(out["hasActiveRun"])
            self.assertNotIn("lost", out)
            self.assertNotIn("lastSig", out)
            self.assertNotIn("reply", out)
            self.assertEqual(FakeGW.sent, [])

    def test_unattributed_history_still_detects_gateway_restart_and_stale_run(self):
        now = 1_800_000_000.0
        FakeGW.history = [user("[run:other] task", 1), assistant("Unrelated.", 2)]
        FakeGW.uptime_ms = 60_000  # restarted 1m ago
        with mock.patch.object(self.mod.time, "time", lambda: now):
            code, out = run(self.mod, ["wait", "--session", "josa-1", "--token", "abc123",
                                       "--wait", "10", "--started-at", str(int(now - 600))])
        self.assertEqual(code, 1)
        self.assertTrue(out["lost"])
        self.assertEqual(out["reason"], "gateway_restarted")

        FakeGW.uptime_ms = None
        with mock.patch.object(self.mod.time, "time", lambda: now):
            code, out = run(self.mod, ["wait", "--session", "josa-1", "--token", "abc123",
                                       "--wait", "10", "--started-at", str(int(now - 10_000))])
        self.assertEqual(code, 1)
        self.assertTrue(out["lost"])
        self.assertEqual(out["reason"], "stale")

    def test_unattributed_history_preserves_active_run_past_stale_window(self):
        now = 1_800_000_000.0
        FakeGW.history = [user("[run:other] task", 1), assistant("Unrelated.", 2)]
        FakeGW.uptime_ms = None
        FakeGW.history_active = True
        try:
            with mock.patch.object(self.mod.time, "time", lambda: now):
                code, out = run(self.mod, ["wait", "--session", "josa-1", "--token", "abc123",
                                           "--wait", "10", "--started-at", str(int(now - 10_000))])
            self.assertEqual(code, 1)
            self.assertTrue(out["pending"])
            self.assertTrue(out["tokenMissing"])
            self.assertTrue(out["hasActiveRun"])
            self.assertNotIn("lost", out)

            # A confirmed gateway restart after started_at still reports lost even if sessionInfo reports active.
            FakeGW.uptime_ms = 60_000
            with mock.patch.object(self.mod.time, "time", lambda: now):
                code, out = run(self.mod, ["wait", "--session", "josa-1", "--token", "abc123",
                                           "--wait", "10", "--started-at", str(int(now - 600))])
            self.assertEqual(code, 1)
            self.assertTrue(out["lost"])
            self.assertEqual(out["reason"], "gateway_restarted")
        finally:
            FakeGW.history_active = False

    def test_long_reply_preserves_trailing_proof_and_caps_by_utf8_bytes(self):
        proof = "[PROOF] command=check exit_code=0"
        long_text = ("A" * 20_000) + "\n" + proof
        FakeGW.history = [user("[run:abc123] task", 1), assistant(long_text, 1)]
        code, out = run(self.mod, ["wait", "--session", "josa-1", "--token", "abc123", "--wait", "60"])
        self.assertEqual(code, 0)
        self.assertNotIn("truncated", out)
        self.assertEqual(out["reply"], long_text)
        self.assertTrue(out["reply"].endswith(proof))

        multibyte = "é" * 70_000  # 70k chars, 140k UTF-8 bytes (> 120k byte cap)
        FakeGW.history = [user("[run:abc123] task", 1), assistant(multibyte, 1)]
        code, out = run(self.mod, ["wait", "--session", "josa-1", "--token", "abc123", "--wait", "60"])
        self.assertEqual(code, 0)
        self.assertTrue(out["truncated"])
        self.assertLessEqual(len(out["reply"].encode("utf-8")), self.mod.MAX_REPLY_BYTES)
        self.assertEqual(out["reply"], "é" * 60_000)

    def test_presend_exits_emit_not_sent_while_chat_send_error_and_wait_stay_fenced(self):
        # 1. no task text
        code, out = run(self.mod, ["send", "--session", "josa-1"])
        self.assertEqual((code, out.get("notSent")), (1, True))

        # 2. gateway connect failed in send vs wait
        class DownGW(FakeGW):
            def connect(self, _deadline):
                return {"ok": False, "error": "down"}

        with mock.patch.object(self.mod.watchdog_gw, "GW", DownGW):
            code, send_out = run(self.mod, ["send", "synthetic", "--session", "josa-1", "--wait", "10"])
            self.assertEqual((code, send_out.get("notSent")), (1, True))
            code, wait_out = run(self.mod, ["wait", "--session", "josa-1", "--token", "abc123", "--wait", "10"])
            self.assertEqual(code, 1)
            self.assertNotIn("notSent", wait_out)

        # 3. baseline history failed
        class BadHistGW(FakeGW):
            def call(self, method, params, _deadline):
                if method == "chat.history":
                    return {"ok": False, "error": "hist boom"}
                return super().call(method, params, _deadline)

        with mock.patch.object(self.mod.watchdog_gw, "GW", BadHistGW):
            code, out = run(self.mod, ["send", "synthetic", "--session", "josa-1", "--wait", "10"])
            self.assertEqual((code, out.get("notSent")), (1, True))

        # 4. baseline history session mismatch
        FakeGW.history_session = "agent:main:peer-wrong"
        code, out = run(self.mod, ["send", "synthetic", "--session", "josa-1", "--wait", "10"])
        self.assertEqual((code, out.get("notSent")), (1, True))
        FakeGW.history_session = None

        # 5. all fallback chats archived
        FakeGW.archived = {"agent:main:peer-josa-9"} | {f"agent:main:peer-josa-9-r{n}" for n in range(2, 7)} | {"agent:main:peer-josa-9-uabcdef12"}
        code, out = run(self.mod, ["send", "synthetic", "--session", "josa-9", "--token", "abcdef1234", "--fresh-dispatch", "--wait", "10"])
        self.assertEqual((code, out.get("archived"), out.get("notSent")), (1, True, True))
        FakeGW.archived = set()

        # Non-archived chat.send failure MUST stay fenced (no notSent).
        class FailSendGW(FakeGW):
            def call(self, method, params, _deadline):
                if method == "chat.send":
                    return {"ok": False, "error": "internal gateway error"}
                return super().call(method, params, _deadline)

        with mock.patch.object(self.mod.watchdog_gw, "GW", FailSendGW):
            code, out = run(self.mod, ["send", "synthetic", "--session", "josa-1", "--wait", "10"])
            self.assertEqual(code, 1)
            self.assertNotIn("notSent", out)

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

    def test_question_inside_code_is_not_a_question_but_refusal_still_blocks(self):
        self.assertEqual(
            self.mod.classify_reply_status("Checked script:\n```sh\necho \"why?\"\n```\nAll done."),
            "done",
        )
        self.assertEqual(
            self.mod.classify_reply_status("I am unable to finish.\n[PROOF] command=x exit_code=1"),
            "blocked",
        )


class GuardCheckTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        env = mock.patch.dict(os.environ, {"PAPERCLIP_OPENCLAW_PENDING_DIR": folder.name})
        env.start()
        self.addCleanup(env.stop)
        self.addCleanup(setattr, FakeGW, "plugins", None)
        FakeGW.send_attempts = []
        FakeGW.admitted = set()
        FakeGW.archived = set()
        FakeGW.history = []
        FakeGW.plugin_calls = 0
        FakeGW.server = None
        self.mod = load_module()

    def guards(self, plugins):
        FakeGW.plugins = plugins
        return run(self.mod, ["guards"])

    def test_all_three_active_passes(self):
        code, out = self.guards(None)
        self.assertEqual((code, out["ok"], out["guardsOk"], out["guardsMissing"]), (0, True, True, []))

    def test_absent_unloaded_failed_disabled_or_duplicate_guard_is_missing(self):
        for state in (None, "unloaded", "service-failed", "disabled", "", 1):
            code, out = self.guards(guard_plugins(vital_path_guard=state))
            self.assertEqual((code, out["ok"], out["guardsOk"], out["guardsMissing"]), (1, False, False, ["vital-path-guard"]), state)
        doubled = guard_plugins() + [{"id": "shared-guard", "runtime": {"state": "unloaded"}}]
        self.assertEqual(self.guards(doubled)[1]["guardsMissing"], ["shared-guard"])
        no_runtime = [{"id": guard} for guard in GUARDS]
        self.assertEqual(self.guards(no_runtime)[1]["guardsMissing"], list(GUARDS))

    def test_openclaw_version_is_passed_on_only_when_usable(self):
        FakeGW.server = {"version": "2026.12.12", "connId": "private"}
        for plugins in (None, "refused"):
            out = self.guards(plugins)[1]
            self.assertEqual(out["serverVersion"], "2026.12.12")
            self.assertNotIn("private", json.dumps(out))
        for server in (None, "x", {}, {"version": 5}, {"version": "2026.12.12\n"}, {"version": "latest"}, {"version": "1" * 41}):
            FakeGW.server = server
            self.assertNotIn("serverVersion", self.guards(None)[1])

    def test_an_update_during_the_check_gives_the_new_version(self):
        FakeGW.server = {"version": "2026.12.12"}
        out = self.guards("updating")[1]
        self.assertEqual((out["ok"], out["serverVersion"]), (True, "2026.12.20"))

    def test_no_usable_list_is_unconfirmed_not_ok(self):
        for plugins in ("refused", "dropped", {"not": "a list"}):
            code, out = self.guards(plugins)
            self.assertEqual((code, out["ok"]), (1, False))
            self.assertIsNot(out.get("guardsOk"), True)

    def test_send_goes_out_whatever_the_guards_say(self):
        for plugins in (guard_plugins(josh_estop_guard=None), "refused", "dropped"):
            FakeGW.plugins = plugins
            FakeGW.send_attempts = []
            _, out = run(self.mod, ["send", "Synthetic job", "--session", "guarded", "--wait", "10"])
            self.assertEqual(len(FakeGW.send_attempts), 1, out)
            self.assertNotEqual(out.get("status"), "blocked")
        self.assertEqual(FakeGW.plugin_calls, 0)

    def test_waiting_on_work_already_sent_does_not_need_the_guards(self):
        FakeGW.plugins = guard_plugins(shared_guard=None)
        run(self.mod, ["wait", "--session", "guarded", "--token", "tok1", "--wait", "1"])
        self.assertEqual(FakeGW.plugin_calls, 0)

    def test_guards_mode_uses_single_bounded_connect_within_40s(self):
        calls = []

        class SlowFailGW(FakeGW):
            def __init__(self, deadline=None):
                super().__init__()
                calls.append(deadline)

            def connect(self, deadline):
                calls.append(("connect", deadline))
                return {"ok": False, "error": "timeout"}

        clock = [100.0]
        with mock.patch.object(self.mod.watchdog_gw, "GW", SlowFailGW):
            code, out = run(self.mod, ["guards"], clock=clock)
        self.assertEqual(code, 1)
        self.assertFalse(out["ok"])
        # Single initial connect attempt only (no 3x retry loop), bounded strictly below 40s.
        self.assertEqual(len(calls), 2)
        self.assertLessEqual(calls[0] - 100.0, 25.0)
        self.assertEqual(calls[1][0], "connect")
        self.assertLessEqual(calls[1][1] - 100.0, 34.0)


if __name__ == "__main__":
    unittest.main()
