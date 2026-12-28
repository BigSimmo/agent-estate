"""Offline tests for the cloud-only MCP lifecycle. No provider calls or child processes."""
import os
import itertools
import queue
import threading
import time
import unittest
from unittest import mock

os.environ.setdefault("BU_TEST_NO_SIDE_EFFECTS", "1")
import bu_mcp_wrapper as wrapper


def call(code="", name="browser_exec"):
    return {"id": 1, "params": {"name": name, "arguments": {"code": code}}}


def reply(text="", error=False):
    return {"result": {"content": [{"type": "text", "text": text}], "isError": error}}


class BrowserLifecycleTests(unittest.TestCase):
    def setUp(self):
        self.w = wrapper.Wrapper.__new__(wrapper.Wrapper)
        self.w.cloud_active = False
        self.w.session_uncertain = False
        self.w.execution_uncertain = False
        self.w.session_receipt = None
        self.w.late_receipt = None
        self.w.receipt_wire_ids = set()
        self.w.patched = False
        self.w.state_lock = threading.Lock()
        self.w.wlock = threading.RLock()
        self.w.client_requests = {}
        self.w.passthrough_ids = set()
        self.w.waiters = {}
        self.w.wire_prefix = 'test-internal-'
        self.w.seq = itertools.count(1)
        self.w.call_child = mock.Mock()
        self.log = mock.patch.object(wrapper, "write_client").start()
        self.addCleanup(mock.patch.stopall)

    def response(self):
        return self.log.call_args[0][0]["result"]

    def test_cloudonly_child_missing_fails_closed(self):
        with mock.patch.object(wrapper, 'CHILD_CMD', None), mock.patch.object(wrapper.subprocess, 'Popen') as launch:
            with self.assertRaisesRegex(RuntimeError, 'refusing stock MCP'):
                wrapper.Wrapper()
            launch.assert_not_called()

    def test_late_internal_response_is_consumed_not_forwarded(self):
        self.w.wire_prefix = 'test-internal-'
        self.w.seq = itertools.count(1)
        self.w.waiters = {}
        self.w.wlock = threading.RLock()
        self.w.send_child = mock.Mock()
        result = wrapper.Wrapper.call_child(self.w, 'tools/call', {}, rid=123, timeout=0)
        self.assertIsNone(result)
        wire_id = self.w.send_child.call_args[0][0]['id']
        self.assertNotEqual(wire_id, 123)
        self.assertTrue(self.w.route_child_response({'id':wire_id, 'result':{}}))
        self.assertFalse(self.w.route_child_response({'method':'notifications/progress','params':{}}))
        self.assertFalse(self.w.route_child_response({'id':123, 'result':{}}))

    def test_internal_response_is_remapped_to_client_id(self):
        self.w.wire_prefix = 'test-internal-'
        self.w.seq = itertools.count(1)
        self.w.waiters = {}
        self.w.wlock = threading.RLock()
        def fake_send(message):
            self.assertTrue(self.w.route_child_response({'id':message['id'],'result':{'ok':True}}))
        self.w.send_child = fake_send
        response = wrapper.Wrapper.call_child(self.w, 'tools/call', {}, rid=123, timeout=1)
        self.assertEqual(response['id'], 123)
        self.assertTrue(response['result']['ok'])

    def test_active_cancellation_is_remapped_and_quarantines(self):
        self.w.cloud_active = True
        self.w.session_receipt = {"id": "owned-synthetic"}
        self.w.call_child = wrapper.Wrapper.call_child.__get__(self.w)
        sent = []
        dispatch = threading.Event()
        def fake_send(message):
            sent.append(message)
            if message.get("method") == "tools/call":
                dispatch.set()
        self.w.send_child = fake_send
        msg = {"id": 37, "params": {"name": "browser_exec", "arguments": {"code": "new_tab('about:blank')"}}}
        req = self.w.reserve_client_request(37)
        worker = threading.Thread(target=self.w.run_registered_call, args=(msg, req))
        worker.start()
        try:
            self.assertTrue(dispatch.wait(1))
            wire = sent[0]["id"]
            self.assertNotEqual(wire, 37)
            cancel = {"method":"notifications/cancelled","params":{"requestId":37,"reason":"test"}}
            self.w.handle_cancel(cancel)
            worker.join(1)
            self.assertFalse(worker.is_alive())
            self.assertEqual(sent[1]["params"], {"requestId":wire,"reason":"test"})
            self.assertTrue(self.w.execution_uncertain)
            self.assertNotIn(req["key"],self.w.client_requests)
            self.assertTrue(self.w.route_child_response({"id":wire,"result":{"late":True}}))
            self.assertTrue(self.response()["isError"])
        finally:
            if worker.is_alive():
                self.w.handle_cancel({"method":"notifications/cancelled","params":{"requestId":37}})
                worker.join(1)

    def test_cancelled_queued_request_never_dispatches_or_touches_reused_id(self):
        self.w.send_child = mock.Mock()
        req = self.w.reserve_client_request(37)
        self.w.handle_cancel({"method":"notifications/cancelled","params":{"requestId":37}})
        self.assertTrue(req["cancelled"])
        self.w.run_registered_call({"id":37,"params":{"name":"browser_exec","arguments":{"code":"start_remote_daemon()"}}},req)
        self.w.call_child.assert_not_called()
        self.w.send_child.assert_not_called()
        next_req = self.w.reserve_client_request(37)
        self.assertIsNotNone(next_req)
        self.assertIsNot(req,next_req)
        self.assertFalse(next_req["cancelled"])
        # A delayed stale worker cannot respond to or remove the new request.
        self.log.reset_mock()
        self.w.run_registered_call({"id":37,"params":{"name":"browser_exec","arguments":{"code":"start_remote_daemon()"}}},req)
        self.assertIs(self.w.client_requests[next_req["key"]],next_req)
        self.w.call_child.assert_not_called()
        self.log.assert_not_called()

    def test_late_response_cannot_satisfy_new_request_with_reused_client_id(self):
        sent = []
        event = threading.Event()
        def fake_send(msg):
            sent.append(msg)
            event.set()
        self.w.send_child = fake_send
        self.w.call_child = wrapper.Wrapper.call_child.__get__(self.w)
        old = self.w.reserve_client_request(37)
        self.assertIsNone(self.w.call_child("tools/call", {}, rid=37, timeout=0, request=old))
        # Model old worker completion before client legitimately reuses its ID.
        self.w.client_requests.pop(old["key"])
        new = self.w.reserve_client_request(37)
        event.clear()
        received = []
        thread = threading.Thread(target=lambda:received.append(self.w.call_child("tools/call",{},rid=37,timeout=1,request=new)))
        thread.start()
        self.assertTrue(event.wait(1))
        self.assertNotEqual(sent[0]["id"],sent[1]["id"])
        self.assertTrue(self.w.route_child_response({"id":sent[0]["id"],"result":{"old":True}}))
        self.assertTrue(self.w.route_child_response({"id":sent[1]["id"],"result":{"new":True}}))
        thread.join(2)
        self.assertFalse(thread.is_alive())
        self.assertEqual(received,[{"id":37,"result":{"new":True}}])

    def test_cancellation_at_pre_dispatch_boundary_never_sends_child_call(self):
        self.w.send_child = mock.Mock()
        self.w.call_child = wrapper.Wrapper.call_child.__get__(self.w)
        req = self.w.reserve_client_request(37)
        self.w.handle_cancel({"method":"notifications/cancelled","params":{"requestId":37}})
        response = self.w.call_child("tools/call",{},rid=37,timeout=0,request=req)
        self.assertTrue(response["_cancelled_before_dispatch"])
        self.w.send_child.assert_not_called()

    def test_passthrough_and_unrelated_notifications_preserved(self):
        self.w.send_child = mock.Mock()
        for n, method in enumerate(("initialize","tools/list"), start=11):
            msg = {"id":n, "method":method,"params":{}}
            self.w.forward_passthrough(msg)
            self.w.send_child.assert_called_with(msg)
            cancel = {"method":"notifications/cancelled","params":{"requestId":n}}
            self.w.handle_cancel(cancel)
            self.w.send_child.assert_called_with(cancel)
            self.assertFalse(self.w.route_child_response({"id":n,"result":{}}))
        notification = {"method":"notifications/progress","params":{"progress":1}}
        self.w.forward_passthrough(notification)
        self.w.send_child.assert_called_with(notification)
        self.w.send_child.reset_mock()
        self.w.handle_cancel({"method":"notifications/cancelled","params":{"requestId":999}})
        self.w.send_child.assert_not_called()

    def test_cold_call_never_allocates(self):
        self.w.handle_call(call("new_tab('about:blank')"))
        self.w.call_child.assert_not_called()
        self.assertTrue(self.response()["isError"])
        self.assertIn("CLOUD_SESSION_REQUIRED", self.response()["content"][0]["text"])

    def test_comment_does_not_authorize_start(self):
        self.w.handle_call(call("# start_remote_daemon()\nnew_tab('about:blank')"))
        self.w.call_child.assert_not_called()

    def test_mixed_start_is_rejected(self):
        self.w.handle_call(call("start_remote_daemon()\nnew_tab('about:blank')"))
        self.w.call_child.assert_not_called()
        self.assertTrue(self.response()["isError"])

    def test_start_argument_cannot_run_unrelated_code(self):
        self.w.handle_call(call("start_remote_daemon(name=unrelated_call())"))
        self.w.call_child.assert_not_called()
        self.assertTrue(self.response()["isError"])

    def test_explicit_start_records_exact_receipt(self):
        self.w.call_child.return_value = reply('BU-START-RECEIPT {"id":"synthetic","timeoutAt":"2030-01-01"}')
        self.w.handle_call(call("start_remote_daemon()"))
        self.w.call_child.assert_called_once()
        sent = self.w.call_child.call_args[0][1]["arguments"]["code"]
        self.assertIn("_bu_wrap_allow_start = True", sent)
        self.assertIn("networkPolicyId", sent)
        self.assertTrue(self.w.cloud_active)
        self.assertFalse(self.w.session_uncertain)
        self.assertEqual(self.w.owned_session_id(), "synthetic")

    def test_explicit_start_does_not_duplicate_an_active_session(self):
        self.w.cloud_active = True
        self.w.session_receipt = {"id":"owned-synthetic"}
        self.w.handle_call(call("start_remote_daemon()"))
        self.w.call_child.assert_not_called()

    def test_start_timeout_quarantines_and_does_not_replay(self):
        self.w.call_child.return_value = None
        self.w.handle_call(call("start_remote_daemon()"))
        self.assertTrue(self.w.session_uncertain)
        self.w.handle_call(call("start_remote_daemon()"))
        self.w.call_child.assert_called_once()

    def test_start_success_without_receipt_is_uncertain(self):
        self.w.call_child.return_value = reply("accepted")
        self.w.handle_call(call("start_remote_daemon()"))
        self.assertTrue(self.w.session_uncertain)
        self.assertFalse(self.w.cloud_active)

    def test_wrong_policy_start_is_refused_before_dispatch_without_quarantine(self):
        self.w.handle_call(call("start_remote_daemon(networkPolicyId='synthetic-other-policy')"))
        self.w.call_child.assert_not_called()
        self.assertTrue(self.response()["isError"])
        self.assertIn("No allocation was sent", self.response()["content"][0]["text"])
        self.assertFalse(self.w.session_uncertain)
        self.w.call_child.return_value = reply('BU-START-RECEIPT {"id":"synthetic"}')
        self.w.handle_call(call("start_remote_daemon()"))
        self.w.call_child.assert_called_once()
        self.assertEqual(self.w.owned_session_id(), "synthetic")

    def test_agent_foreign_profile_start_is_refused_before_dispatch(self):
        with mock.patch.object(wrapper, "AGENT_ID", "synthetic-agent"), mock.patch.object(wrapper, "PROFILE", "synthetic-own"):
            for code in ("start_remote_daemon(profileName='synthetic-other')",
                         "b = start_remote_daemon('x', 'synthetic-other')",
                         "start_remote_daemon(profileId='synthetic-id')"):
                self.w.handle_call(call(code))
                self.assertIn("own profile synthetic-own", self.response()["content"][0]["text"])
            self.w.call_child.assert_not_called()
            self.assertFalse(self.w.session_uncertain)
            self.w.call_child.return_value = reply('BU-START-RECEIPT {"id":"synthetic"}')
            self.w.handle_call(call("start_remote_daemon(profileName='synthetic-own')"))
            self.w.call_child.assert_called_once()

    def test_shared_profile_start_may_name_a_profile(self):
        with mock.patch.object(wrapper, "AGENT_ID", None):
            self.w.call_child.return_value = reply('BU-START-RECEIPT {"id":"synthetic"}')
            self.w.handle_call(call("start_remote_daemon(profileName='synthetic-clean')"))
            self.w.call_child.assert_called_once()

    def test_stale_session_never_recreates_or_replays(self):
        self.w.cloud_active = True
        self.w.session_receipt = {"id":"owned-synthetic"}
        self.w.call_child.return_value = reply("Cloud-only: no Browser Use Cloud browser", True)
        self.w.handle_call(call("new_tab('about:blank')"))
        self.w.call_child.assert_called_once()
        self.assertTrue(self.w.cloud_active)
        self.assertTrue(self.w.execution_uncertain)
        self.assertIn("no automatic allocation or replay", self.response()["content"][0]["text"])

    def test_stop_success_is_not_provider_terminal_proof(self):
        self.w.cloud_active = True
        self.w.session_receipt = {"id":"owned-synthetic"}
        self.w.call_child.return_value = reply()
        self.w.handle_call(call("stop_remote_daemon()"))
        self.assertTrue(self.w.session_uncertain)
        self.assertIn("provider termination unverified", self.response()["content"][0]["text"])
        self.w.handle_call(call("start_remote_daemon()"))
        self.w.call_child.assert_called_once()

    def test_stop_timeout_blocks_new_allocation(self):
        self.w.cloud_active = True
        self.w.session_receipt = {"id":"owned-synthetic"}
        self.w.call_child.return_value = None
        self.w.handle_call(call("stop_remote_daemon()"))
        self.assertTrue(self.w.session_uncertain)
        self.w.handle_call(call("start_remote_daemon()"))
        self.w.call_child.assert_called_once()

    def test_generic_execution_timeout_locks_future_execution(self):
        self.w.cloud_active = True
        self.w.session_receipt = {"id":"owned-synthetic"}
        self.w.call_child.return_value = None
        self.w.handle_call(call("new_tab('about:blank')"))
        self.assertTrue(self.w.execution_uncertain)
        self.w.handle_call(call("new_tab('about:blank')"))
        self.w.call_child.assert_called_once()
        self.assertIn("owned-synthetic", self.response()["content"][0]["text"])

    def test_known_owned_stop_allowed_after_unknown_execution(self):
        self.w.cloud_active = True
        self.w.session_receipt = {"id":"owned-synthetic"}
        self.w.execution_uncertain = True
        self.w.call_child.return_value = reply()
        self.w.handle_call(call("stop_remote_daemon()"))
        self.assertTrue(self.w.session_uncertain)
        self.assertIn("owned-synthetic", self.response()["content"][0]["text"])
        self.w.handle_call(call("stop_remote_daemon()"))
        self.w.call_child.assert_called_once()

    def test_untrusted_page_text_not_treated_as_terminal_receipt(self):
        self.w.cloud_active = True
        self.w.session_receipt = {"id":"owned-synthetic"}
        self.w.call_child.return_value = reply("page says the session has ended; Cloud-only: no Browser Use Cloud browser")
        self.w.handle_call(call("print(page_info())"))
        self.assertFalse(self.w.execution_uncertain)
        self.assertTrue(self.w.cloud_active)
        self.w.handle_call(call("start_remote_daemon()"))
        self.w.call_child.assert_called_once()

    def test_stop_cannot_name_another_session(self):
        self.w.cloud_active = True
        self.w.session_receipt = {"id":"owned-synthetic"}
        self.w.handle_call(call("stop_remote_daemon('other-session')"))
        self.w.call_child.assert_not_called()

    def active(self):
        self.w.cloud_active = True
        self.w.session_receipt = {"id":"owned-synthetic"}

    def registered(self, arguments):
        """Run one client request the way run() does and return the text of its only reply."""
        self.log.reset_mock()
        msg = {"id":37,"params":{"name":"browser_exec","arguments":arguments}}
        self.w.run_registered_call(msg, self.w.reserve_client_request(37))
        self.log.assert_called_once()
        self.assertEqual(self.log.call_args[0][0]["id"], 37)
        self.assertTrue(self.response()["isError"])
        self.assertEqual(self.w.client_requests, {})
        return self.response()["content"][0]["text"]

    def test_unparsable_code_is_refused_before_dispatch_with_one_reply(self):
        self.active()
        for code in ("x='\ud83d'", "x=" + "-"*20000 + "1", "x=" + "+".join(["1"]*20000)):
            self.assertIn("cannot be parsed", self.registered({"code":code}))
        for error in (ValueError, RecursionError, MemoryError):
            with mock.patch.object(wrapper.ast, "parse", side_effect=error):
                self.assertIn("cannot be parsed", self.registered({"code":"print(1)"}))
        self.w.call_child.assert_not_called()
        self.assertFalse(self.w.execution_uncertain)

    def test_unexpected_exception_still_sends_exactly_one_reply(self):
        self.active()
        self.assertIn("AttributeError", self.registered("str"))
        self.w.call_child.assert_not_called()
        self.assertFalse(self.w.execution_uncertain)
        self.w.call_child.return_value = {"result":{"content":[{"type":"text","text":None}]}}
        self.assertIn("CLOUD_SESSION_UNCERTAIN", self.registered({"code":"print(1)"}))
        self.assertTrue(self.w.execution_uncertain)

    def test_exception_after_start_dispatch_stays_uncertain(self):
        self.w.call_child.side_effect = KeyError
        self.assertIn("CLOUD_SESSION_UNCERTAIN", self.registered({"code":"start_remote_daemon()"}))
        self.assertTrue(self.w.session_uncertain)
        self.registered({"code":"start_remote_daemon()"})
        self.w.call_child.assert_called_once()

    def test_not_signed_in_start_can_be_retried_after_login(self):
        self.w.call_child.return_value = reply(wrapper.LOGIN_HINT + "\n", True)
        self.w.handle_call(call("start_remote_daemon()"))
        self.assertEqual(self.response()["content"][0]["text"], wrapper.LOGIN_HINT)
        self.assertFalse(self.w.session_uncertain)
        self.w.call_child.return_value = reply('BU-START-RECEIPT {"id":"synthetic"}')
        self.w.handle_call(call("start_remote_daemon()"))
        self.assertEqual(self.w.owned_session_id(), "synthetic")

    def test_other_start_failures_show_their_text_and_stay_uncertain(self):
        for resp, shown in ((reply("Error: refused to start a browser: 402", True), "402"),
                            (reply("Traceback (most recent call last):\n" + wrapper.LOGIN_HINT, True), "Traceback"),
                            (reply(wrapper.LOGIN_HINT), "Not signed in"),
                            ({"error":{"code":-32603,"message":wrapper.LOGIN_HINT}}, "Not signed in")):
            self.w.session_uncertain = False
            self.w.call_child.return_value = resp
            self.w.handle_call(call("start_remote_daemon()"))
            self.assertIn(shown, self.response()["content"][0]["text"])
            self.assertTrue(self.w.session_uncertain)

    def test_cell_traceback_is_a_definite_answer(self):
        self.active()
        for text in ('Traceback (most recent call last):\n  File "<string>", line 1, in <module>\nNameError: name \'x\' is not defined\n',
                     '  File "<string>", line 1\n    x=(\n      ^\nSyntaxError: \'(\' was never closed\n'):
            self.w.call_child.return_value = reply(text, True)
            self.w.handle_call(call("x"))
            self.assertTrue(self.response()["isError"])
            self.assertEqual(self.response()["content"][0]["text"], text.strip("\n"))
            self.assertFalse(self.w.execution_uncertain)

    def test_unknown_execution_failures_still_quarantine_with_their_text(self):
        trace = "Traceback (most recent call last):\n"
        for resp, shown in (({"error":{"code":-32603,"message":trace + "synthetic"}}, "synthetic"),
                            (reply("Error: Cloud browser 'mcp-1' has ended (cloud timeout, stopped)", True), "has ended"),
                            (reply(trace + "Error: Cloud browser 'mcp-1' has ended (cloud timeout, stopped)", True), "has ended")):
            self.active()
            self.w.execution_uncertain = False
            self.w.call_child.return_value = resp
            self.w.handle_call(call("print(1)"))
            self.assertIn(shown, self.response()["content"][0]["text"])
            self.assertTrue(self.w.execution_uncertain)

    def test_child_error_text_never_shows_live_or_cdp_urls(self):
        self.active()
        self.w.call_child.return_value = reply("Traceback (most recent call last):\nOSError: wss://x.example.test/s "
            "https://live.browser-use.com?wss=abc https://synthetic.cdp2.browser-use.com/s https://example.test/page", True)
        self.w.handle_call(call("print(1)"))
        text = self.response()["content"][0]["text"]
        self.assertIn("https://example.test/page", text)
        for hidden in ("wss://", "live.browser-use.com", "cdp2"):
            self.assertNotIn(hidden, text)

    def test_slow_start_receipt_from_empty_cell_unlocks_only_the_owned_stop(self):
        self.w.call_child.return_value = reply('(no output)Still running after 50 s; call browser_exec with code ""')
        self.w.handle_call(call("start_remote_daemon()"))
        self.assertIn("Still running after 50 s", self.response()["content"][0]["text"])
        for code in ("print(1)", "# wait", "start_remote_daemon()", "stop_remote_daemon()"):
            self.w.handle_call(call(code))
        self.w.handle_call(call(name="browser_screenshot"))
        self.w.call_child.assert_called_once()
        self.w.call_child.return_value = reply("[earlier browser_exec still running (60 s)]")
        self.w.handle_call(call(""))
        self.assertEqual(self.w.call_child.call_args[0][1]["arguments"], {"code":""})
        self.assertTrue(self.w.session_uncertain)
        self.w.call_child.return_value = reply('[earlier browser_exec ended after 63 s]\nBU-START-RECEIPT {"id":"synthetic"}\n')
        self.w.handle_call(call(""))
        self.assertIn("Owned session ID: synthetic", self.response()["content"][0]["text"])
        self.assertEqual(self.w.call_child.call_count, 3)
        for code in ("", "print(1)", "start_remote_daemon()"):
            self.w.handle_call(call(code))
        self.assertEqual(self.w.call_child.call_count, 3)
        self.w.call_child.return_value = reply()
        self.w.handle_call(call("stop_remote_daemon()"))
        self.assertIn("Stop acknowledged", self.response()["content"][0]["text"])
        for code in ("", "stop_remote_daemon()", "start_remote_daemon()"):
            self.w.handle_call(call(code))
        self.assertEqual(self.w.call_child.call_count, 4)

    def test_late_receipt_of_timed_out_or_cancelled_start_is_recorded_silently(self):
        real = wrapper.Wrapper.call_child
        for cancelled in (False, True):
            self.w.session_uncertain = self.w.cloud_active = self.w.execution_uncertain = False
            self.w.session_receipt = self.w.late_receipt = None
            sent = []
            def fake_send(message):
                sent.append(message)
                if cancelled and message.get("method") == "tools/call":
                    self.w.handle_cancel({"method":"notifications/cancelled","params":{"requestId":37}})
            self.w.send_child = fake_send
            self.w.call_child = lambda *a, **k: real(self.w, *a, **{**k, "timeout":1 if cancelled else 0})
            self.assertIn("Allocation ID unknown", self.registered({"code":"start_remote_daemon()"}))
            self.assertTrue(self.w.route_child_response({"id":sent[0]["id"],"result":{"content":None}}))
            self.assertTrue(self.w.route_child_response({"id":sent[0]["id"],**reply('BU-START-RECEIPT {"id":"late-synthetic"}')}))
            self.log.assert_called_once()
            self.w.call_child = mock.Mock(return_value=reply())
            self.assertIn("late-synthetic", self.registered({"code":"start_remote_daemon()"}))
            self.w.call_child.assert_not_called()
            self.registered({"code":"stop_remote_daemon()"})
            self.w.call_child.assert_called_once()

    def test_stale_unrelated_receipt_is_ignored_and_real_receipt_still_succeeds(self):
        real = wrapper.Wrapper.call_child
        sent = []
        self.w.send_child = sent.append
        self.w.call_child = lambda *a, **k: real(self.w, *a, **{**k, "timeout": 0})
        # (a) Unrelated non-start call times out first.
        self.w.handle_call({"id": 10, "params": {"name": "browser_login", "arguments": {}}})
        login_wire = sent[0]["id"]
        # (b) Valid standalone start times out on a distinct wire ID.
        self.w.handle_call({"id": 11, "params": {"name": "browser_exec", "arguments": {"code": "start_remote_daemon()"}}})
        start_wire = sent[1]["id"]
        self.assertNotEqual(login_wire, start_wire)
        self.assertTrue(self.w.start_unresolved())
        # (c) Late receipts on the unrelated wire ID and an orphan ID are consumed and ignored.
        self.assertTrue(self.w.route_child_response({"id": login_wire, **reply('BU-START-RECEIPT {"id":"stale-login"}')}))
        self.assertTrue(self.w.route_child_response({"id": self.w.wire_prefix + "orphan", **reply('BU-START-RECEIPT {"id":"orphan"}')}))
        self.assertIsNone(self.w.late_receipt)
        self.assertTrue(self.w.start_unresolved())
        self.w.handle_call({"id": 12, "params": {"name": "browser_exec", "arguments": {"code": "start_remote_daemon()"}}})
        self.assertEqual(len(sent), 2)
        self.assertIn("Allocation ID unknown", self.response()["content"][0]["text"])
        self.assertIsNone(self.w.session_receipt)
        # (d) Late receipt on the real start wire ID still succeeds and clears retained IDs.
        self.assertTrue(self.w.route_child_response({"id": start_wire, **reply('BU-START-RECEIPT {"id":"real-start"}')}))
        self.w.handle_call({"id": 13, "params": {"name": "browser_exec", "arguments": {"code": "start_remote_daemon()"}}})
        self.assertEqual(len(sent), 2)
        self.assertEqual(self.w.owned_session_id(), "real-start")
        self.assertTrue(self.w.cloud_active)
        self.assertTrue(self.w.execution_uncertain)
        self.assertFalse(self.w.session_uncertain)
        self.assertIsNone(self.w.late_receipt)
        self.assertEqual(self.w.receipt_wire_ids, set())

    def test_late_receipt_on_empty_collect_wire_id_succeeds_while_unrelated_stays_ignored(self):
        real = wrapper.Wrapper.call_child
        sent = []
        self.w.send_child = sent.append
        self.w.call_child = lambda *a, **k: real(self.w, *a, **{**k, "timeout": 0})
        self.w.handle_call({"id": 20, "params": {"name": "browser_login", "arguments": {}}})
        self.w.handle_call({"id": 21, "params": {"name": "browser_exec", "arguments": {"code": "start_remote_daemon()"}}})
        self.w.handle_call({"id": 22, "params": {"name": "browser_exec", "arguments": {"code": ""}}})
        login_wire, start_wire, empty_wire = (m["id"] for m in sent)
        self.assertEqual(len({login_wire, start_wire, empty_wire}), 3)
        self.assertEqual(self.w.receipt_wire_ids, {start_wire, empty_wire})
        self.assertTrue(self.w.route_child_response({"id": login_wire, **reply('BU-START-RECEIPT {"id":"stale-login"}')}))
        self.assertIsNone(self.w.late_receipt)
        self.assertTrue(self.w.route_child_response({"id": empty_wire, **reply('BU-START-RECEIPT {"id":"real-empty"}')}))
        self.w.handle_call({"id": 23, "params": {"name": "browser_exec", "arguments": {"code": "start_remote_daemon()"}}})
        self.assertEqual(self.w.owned_session_id(), "real-empty")
        self.assertEqual(self.w.receipt_wire_ids, set())
        self.assertIsNone(self.w.late_receipt)
        self.assertEqual(len(sent), 3)

    def test_login_hint_clears_prior_start_wire_id(self):
        real = wrapper.Wrapper.call_child
        sent = []
        def fake_send(msg):
            sent.append(msg)
            if len(sent) == 1:
                self.w.route_child_response({"id": msg["id"], **reply(wrapper.LOGIN_HINT, True)})
        self.w.send_child = fake_send
        self.w.call_child = lambda *a, **k: real(self.w, *a, **{**k, "timeout": 1 if len(sent) == 0 else 0})
        self.w.handle_call({"id": 30, "params": {"name": "browser_exec", "arguments": {"code": "start_remote_daemon()"}}})
        self.assertFalse(self.w.session_uncertain)
        self.assertEqual(self.w.receipt_wire_ids, set())
        self.w.handle_call({"id": 31, "params": {"name": "browser_exec", "arguments": {"code": "start_remote_daemon()"}}})
        first_wire, second_wire = sent[0]["id"], sent[1]["id"]
        self.assertTrue(self.w.route_child_response({"id": first_wire, **reply('BU-START-RECEIPT {"id":"stale-first"}')}))
        self.assertIsNone(self.w.late_receipt)
        self.assertTrue(self.w.route_child_response({"id": second_wire, **reply('BU-START-RECEIPT {"id":"real-second"}')}))
        self.w.handle_call({"id": 32, "params": {"name": "browser_exec", "arguments": {"code": "start_remote_daemon()"}}})
        self.assertEqual(self.w.owned_session_id(), "real-second")

    def test_long_unresolved_empty_collects_keep_receipt_wire_ids_bounded(self):
        real = wrapper.Wrapper.call_child
        sent = []
        complete_empty = False
        reply_text = ""

        def fake_send(msg):
            sent.append(msg)
            if complete_empty:
                self.w.route_child_response({"id": msg["id"], **reply(reply_text)})

        self.w.send_child = fake_send
        self.w.call_child = lambda *a, **k: real(self.w, *a, **{**k, "timeout": 1 if complete_empty else 0})

        # Start call times out and stays tracked.
        self.w.handle_call({"id": 40, "params": {"name": "browser_exec", "arguments": {"code": "start_remote_daemon()"}}})
        start_wire = sent[0]["id"]
        self.assertEqual(self.w.receipt_wire_ids, {start_wire})
        self.assertTrue(self.w.start_unresolved())

        # Many completed empty checks with no receipt must not grow retained wire-ID state.
        complete_empty = True
        empty_wires = []
        for i in range(250):
            self.w.handle_call({"id": 100 + i, "params": {"name": "browser_exec", "arguments": {"code": ""}}})
            empty_wires.append(sent[-1]["id"])
            self.assertEqual(self.w.receipt_wire_ids, {start_wire})
        self.assertTrue(self.w.start_unresolved())

        # Replaying a receipt on completed empty wire IDs is ignored.
        for stale_wire in (empty_wires[0], empty_wires[-1]):
            self.assertTrue(self.w.route_child_response({"id": stale_wire, **reply('BU-START-RECEIPT {"id":"stale-empty"}')}))
        self.assertIsNone(self.w.late_receipt)

        # A timed-out empty collect stays tracked until its late reply arrives, then retires.
        complete_empty = False
        self.w.handle_call({"id": 400, "params": {"name": "browser_exec", "arguments": {"code": ""}}})
        timed_out_empty_wire = sent[-1]["id"]
        self.assertEqual(self.w.receipt_wire_ids, {start_wire, timed_out_empty_wire})
        self.assertTrue(self.w.route_child_response({"id": timed_out_empty_wire, **reply("")}))
        self.assertEqual(self.w.receipt_wire_ids, {start_wire})
        self.assertTrue(self.w.route_child_response({"id": timed_out_empty_wire, **reply('BU-START-RECEIPT {"id":"dup-empty"}')}))
        self.assertIsNone(self.w.late_receipt)

        # Legitimate late receipt on the timed-out start call still succeeds and clears state.
        self.assertTrue(self.w.route_child_response({"id": start_wire, **reply('BU-START-RECEIPT {"id":"real-after-250"}')}))
        self.w.handle_call({"id": 401, "params": {"name": "browser_exec", "arguments": {"code": "start_remote_daemon()"}}})
        self.assertEqual(self.w.owned_session_id(), "real-after-250")
        self.assertTrue(self.w.cloud_active)
        self.assertTrue(self.w.execution_uncertain)
        self.assertFalse(self.w.session_uncertain)
        self.assertIsNone(self.w.late_receipt)
        self.assertEqual(self.w.receipt_wire_ids, set())

    def test_cancelled_empty_collect_retains_wire_id_for_late_receipt_and_in_time_receipt_adopts(self):
        real = wrapper.Wrapper.call_child
        sent = []
        mode = "timeout"

        def fake_send(msg):
            sent.append(msg)
            if mode == "empty":
                self.w.route_child_response({"id": msg["id"], **reply("")})
            elif mode == "receipt":
                self.w.route_child_response({"id": msg["id"], **reply('BU-START-RECEIPT {"id":"in-time-empty"}')})

        self.w.send_child = fake_send
        self.w.call_child = lambda *a, **k: real(self.w, *a, **{**k, "timeout": 1 if mode in ("empty", "receipt", "cancel") else 0})

        self.w.handle_call({"id": 50, "params": {"name": "browser_exec", "arguments": {"code": "start_remote_daemon()"}}})
        start_wire = sent[0]["id"]

        # Cancel an in-flight empty collect on another thread; its wire ID must remain tracked.
        mode = "cancel"
        req = self.w.reserve_client_request(51)
        t = threading.Thread(target=self.w.handle_call, args=({"id": 51, "params": {"name": "browser_exec", "arguments": {"code": ""}}}, req))
        t.start()
        deadline = time.monotonic() + 2
        while len(sent) < 2 and time.monotonic() < deadline:
            time.sleep(0.005)
        self.assertEqual(len(sent), 2)
        cancelled_empty_wire = sent[1]["id"]
        self.w.handle_cancel({"method": "notifications/cancelled", "params": {"requestId": 51}})
        t.join(timeout=2)
        self.assertFalse(t.is_alive())
        self.assertEqual(self.w.receipt_wire_ids, {start_wire, cancelled_empty_wire})

        # A subsequent completed empty collect retires only its own wire ID.
        mode = "empty"
        self.w.handle_call({"id": 52, "params": {"name": "browser_exec", "arguments": {"code": ""}}})
        self.assertEqual(self.w.receipt_wire_ids, {start_wire, cancelled_empty_wire})

        # Late receipt on the cancelled empty collect still succeeds.
        self.assertTrue(self.w.route_child_response({"id": cancelled_empty_wire, **reply('BU-START-RECEIPT {"id":"real-cancelled-empty"}')}))
        self.w.handle_call({"id": 53, "params": {"name": "browser_exec", "arguments": {"code": "start_remote_daemon()"}}})
        self.assertEqual(self.w.owned_session_id(), "real-cancelled-empty")
        self.assertTrue(self.w.cloud_active)
        self.assertTrue(self.w.execution_uncertain)
        self.assertFalse(self.w.session_uncertain)
        self.assertEqual(self.w.receipt_wire_ids, set())
        self.assertIsNone(self.w.late_receipt)

        # Also verify an in-time receipt returned directly on an empty collect still adopts and clears state.
        self.w.session_receipt = None
        self.w.cloud_active = False
        self.w.execution_uncertain = False
        self.w.session_uncertain = False
        mode = "timeout"
        self.w.handle_call({"id": 54, "params": {"name": "browser_exec", "arguments": {"code": "start_remote_daemon()"}}})
        self.assertEqual(len(self.w.receipt_wire_ids), 1)
        mode = "receipt"
        self.w.handle_call({"id": 55, "params": {"name": "browser_exec", "arguments": {"code": ""}}})
        self.assertEqual(self.w.owned_session_id(), "in-time-empty")
        self.assertTrue(self.w.cloud_active)
        self.assertTrue(self.w.execution_uncertain)
        self.assertFalse(self.w.session_uncertain)
        self.assertEqual(self.w.receipt_wire_ids, set())
        self.assertIsNone(self.w.late_receipt)

    def test_malformed_error_and_incomplete_receipt_replies_retain_wire_id_until_valid_late_receipt(self):
        real = wrapper.Wrapper.call_child
        cases = (
            ("content_none", {"result": {"content": None}}),
            ("content_missing", {"result": {}}),
            ("content_str", {"result": {"content": "oops"}}),
            ("content_dict", {"result": {"content": {"type": "text", "text": ""}}}),
            ("content_int_item", {"result": {"content": [123]}}),
            ("result_none", {"result": None}),
            ("result_str", {"result": "oops"}),
            ("text_none", {"result": {"content": [{"type": "text", "text": None}]}}),
            ("text_missing", {"result": {"content": [{"type": "text"}]}}),
            ("text_int", {"result": {"content": [{"type": "text", "text": 42}]}}),
            ("block_missing_type", {"result": {"content": [{"text": ""}]}}),
            ("block_unknown_type", {"result": {"content": [{"type": "unknown", "text": ""}]}}),
            ("block_incomplete_image", {"result": {"content": [{"type": "image"}]}}),
            ("block_incomplete_resource_link", {"result": {"content": [{"type": "resource_link", "uri": "https://example.test/item"}]}}),
            ("block_incomplete_resource", {"result": {"content": [{"type": "resource", "resource": {"uri": "https://example.test/res"}}]}}),
            ("block_missing_resource_uri", {"result": {"content": [{"type": "resource", "resource": {"text": "data"}}]}}),
            ("error_with_receipt", reply('BU-START-RECEIPT {"id":"failed"}', error=True)),
            ("jsonrpc_error_with_receipt", {"error": {"code": -32603, "message": "boom"}, **reply('BU-START-RECEIPT {"id":"failed"}')}),
            ("jsonrpc_error", {"error": {"code": -32603, "message": "boom"}}),
            ("jsonrpc_error_none", {"error": None, "result": {"content": [{"type": "text", "text": ""}]}}),
            ("is_error_true", {"result": {"content": [{"type": "text", "text": "err"}], "isError": True}}),
            ("is_error_non_bool", {"result": {"content": [{"type": "text", "text": ""}], "isError": "false"}}),
            ("malformed_receipt_json", reply("BU-START-RECEIPT {truncated")),
            ("empty_receipt_id", reply('BU-START-RECEIPT {"id":""}')),
            ("bare_receipt_marker", reply("BU-START-RECEIPT")),
            ("split_receipt_marker", {"result": {"content": [{"type": "text", "text": "BU-START-"}, {"type": "text", "text": 'RECEIPT {"id":""}'}]}}),
            ("image_block_with_receipt_marker", {"result": {"content": [{"type": "image", "data": "AA==", "mimeType": "image/png", "text": "BU-START-RECEIPT {truncated"}]}}),
        )
        for target in ("start", "empty"):
            for phase in ("pending", "late"):
                for label, body in cases:
                    with self.subTest(target=target, phase=phase, case=label):
                        self.w.cloud_active = False
                        self.w.session_uncertain = False
                        self.w.execution_uncertain = False
                        self.w.session_receipt = None
                        self.w.late_receipt = None
                        self.w.receipt_wire_ids = set()
                        self.w.waiters = {}
                        self.w.client_requests = {}
                        self.w.seq = itertools.count(1)
                        sent = []
                        respond_inline = False

                        def fake_send(msg):
                            sent.append(msg)
                            if respond_inline:
                                self.w.route_child_response({"id": msg["id"], **body})

                        self.w.send_child = fake_send
                        self.w.call_child = lambda *a, **k: real(self.w, *a, **{**k, "timeout": 1 if respond_inline else 0})

                        if target == "start":
                            respond_inline = phase == "pending"
                            self.assertIn("CLOUD_SESSION_UNCERTAIN", self.registered({"code": "start_remote_daemon()"}))
                            bad_wire = sent[0]["id"]
                            expected_wires = {bad_wire}
                        else:
                            respond_inline = False
                            self.assertIn("CLOUD_SESSION_UNCERTAIN", self.registered({"code": "start_remote_daemon()"}))
                            start_wire = sent[0]["id"]
                            respond_inline = phase == "pending"
                            self.assertIn("CLOUD_SESSION_UNCERTAIN", self.registered({"code": ""}))
                            bad_wire = sent[1]["id"]
                            expected_wires = {start_wire, bad_wire}

                        if phase == "late":
                            self.assertEqual(self.w.receipt_wire_ids, expected_wires)
                            self.assertTrue(self.w.route_child_response({"id": bad_wire, **body}))
                            self.assertIsNone(self.w.late_receipt)

                        self.assertTrue(self.w.start_unresolved())
                        self.assertEqual(self.w.receipt_wire_ids, expected_wires)

                        recovered_id = f"recovered-{target}-{phase}-{label}"
                        self.assertTrue(self.w.route_child_response({"id": bad_wire, **reply(f'BU-START-RECEIPT {{"id":"{recovered_id}"}}')}))
                        self.log.reset_mock()
                        self.w.call_child = mock.Mock(return_value=reply())
                        self.assertIn(recovered_id, self.registered({"code": "start_remote_daemon()"}))
                        self.w.call_child.assert_not_called()
                        self.assertEqual(self.w.owned_session_id(), recovered_id)
                        self.assertTrue(self.w.cloud_active)
                        self.assertTrue(self.w.execution_uncertain)
                        self.assertFalse(self.w.session_uncertain)
                        self.assertIsNone(self.w.late_receipt)
                        self.assertEqual(self.w.receipt_wire_ids, set())

    def test_clean_empty_and_non_text_mcp_replies_retire_wire_ids(self):
        real = wrapper.Wrapper.call_child
        clean_bodies = (
            {"result": {"content": []}},
            {"result": {"content": [{"type": "text", "text": ""}], "isError": False}},
            {"result": {"content": [{"type": "text", "text": "[earlier browser_exec still running (60 s)]"}]}},
            {"result": {"content": [{"type": "image", "data": "AA==", "mimeType": "image/png"}]}},
            {"result": {"content": [{"type": "audio", "data": "AA==", "mimeType": "audio/wav"}]}},
            {"result": {"content": [{"type": "resource_link", "uri": "https://example.test/item", "name": "item"}]}},
            {"result": {"content": [{"type": "resource", "resource": {"uri": "https://example.test/res", "text": "data"}}]}},
        )
        sent = []
        inline_body = None

        def fake_send(msg):
            sent.append(msg)
            if inline_body is not None:
                self.w.route_child_response({"id": msg["id"], **inline_body})

        self.w.send_child = fake_send
        self.w.call_child = lambda *a, **k: real(self.w, *a, **{**k, "timeout": 1 if inline_body is not None else 0})

        self.w.handle_call({"id": 60, "params": {"name": "browser_exec", "arguments": {"code": "start_remote_daemon()"}}})
        start_wire = sent[0]["id"]
        self.assertEqual(self.w.receipt_wire_ids, {start_wire})

        for idx, body in enumerate(clean_bodies):
            with self.subTest(phase="pending", idx=idx):
                inline_body = body
                self.w.handle_call({"id": 70 + idx, "params": {"name": "browser_exec", "arguments": {"code": ""}}})
                self.assertEqual(self.w.receipt_wire_ids, {start_wire})
            with self.subTest(phase="late", idx=idx):
                inline_body = None
                self.w.handle_call({"id": 90 + idx, "params": {"name": "browser_exec", "arguments": {"code": ""}}})
                empty_wire = sent[-1]["id"]
                self.assertEqual(self.w.receipt_wire_ids, {start_wire, empty_wire})
                self.assertTrue(self.w.route_child_response({"id": empty_wire, **body}))
                self.assertEqual(self.w.receipt_wire_ids, {start_wire})

    def test_stop_with_a_name_says_no_arguments(self):
        self.active()
        self.w.handle_call(call("stop_remote_daemon('owned')"))
        self.assertIn("with no arguments", self.response()["content"][0]["text"])

    def test_cold_screenshot_never_allocates(self):
        self.w.handle_call(call(name="browser_screenshot"))
        self.w.call_child.assert_not_called()

    def test_catalog_describes_cloud_not_local(self):
        msg = {"result":{"tools":[{"name":"browser_exec","description":"Use local Chrome."},{"name":"unrelated","description":"unchanged"}]}}
        wrapper.describe_cloud_route(msg)
        self.assertIn("Cloud Browser Use (metered, never local)", msg["result"]["tools"][0]["description"])
        self.assertIn('code ""', msg["result"]["tools"][0]["description"])
        self.assertEqual(msg["result"]["tools"][1]["description"], "unchanged")


if __name__ == "__main__":
    unittest.main()
