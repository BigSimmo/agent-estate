import builtins
import io
import json
import os
import tempfile
from contextlib import redirect_stdout
import threading
import unittest
from unittest.mock import patch
import bu_mcp_wrapper as mod

class StartOrder(unittest.TestCase):
    def test_explicit_first_start_keeps_policy_and_parameters(self):
        wrapper = object.__new__(mod.Wrapper)
        wrapper.state_lock = threading.Lock()
        wrapper.patched = wrapper.cloud_active = False
        wrapper.session_uncertain = wrapper.execution_uncertain = False
        wrapper.session_receipt = wrapper.late_receipt = None
        wrapper.wlock = threading.RLock()
        wrapper.receipt_wire_ids = set()
        calls = []
        # The started cell writes a ledger line under the home folder and spawns the timeout saver. Keep both synthetic.
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        home = os.path.realpath(temp.name)
        opened, real_open = [], builtins.open
        def recording_open(path, *args, **kwargs):
            opened.append(os.path.realpath(path))
            if not opened[-1].startswith(home + os.sep):
                raise OSError('outside the temporary home')
            return real_open(path, *args, **kwargs)
        def child(method, params, **kwargs):
            code = params['arguments']['code']
            if 'b = start_remote_daemon(' not in code:
                return {'error': {'message': 'No cloud session'}}
            def start(name, profile, **kw):
                calls.append((profile, kw))
                return {'id': 'synthetic-session'}

            ns = {'start_remote_daemon': start}
            with patch.dict(os.environ, {'HOME': home, 'USERPROFILE': home}), \
                    patch.object(mod.subprocess, 'Popen') as popen, patch.object(builtins, 'open', recording_open), \
                    redirect_stdout(io.StringIO()) as output:
                exec(code, ns)
            popen.assert_called_once()  # recorded only: no real process
            self.assertEqual(popen.call_args[0][0][1:], [mod.BU_SESSION, 'watch', 'synthetic-session'])
            ledger = os.path.join(home, '.config', 'browser-harness', 'bu-started.jsonl')
            self.assertEqual(opened, [ledger])  # nothing outside the temporary home
            with open(ledger, encoding='utf-8') as fh:
                self.assertEqual(json.loads(fh.read())['id'], 'synthetic-session')
            with self.assertRaisesRegex(RuntimeError, 'CLOUD_SESSION_REQUIRED'):
                ns['start_remote_daemon']()
            ns['_bu_wrap_allow_start'] = True
            with self.assertRaisesRegex(RuntimeError, 'policy'):
                ns['start_remote_daemon'](networkPolicyId='wrong')
            with self.assertRaises(RuntimeError):
                ns['use_my_chrome']()
            return {'result': {'content': [{'type': 'text', 'text': output.getvalue()}]}}
        wrapper.call_child = child
        with patch.object(mod, 'write_client'):
            wrapper.handle_call({'id': 1, 'params': {'name': 'browser_exec', 'arguments': {
                'code': "b = start_remote_daemon(profileName='ephemeral-clean', timeout=5)"}}})
        self.assertTrue(wrapper.cloud_active)
        self.assertEqual(wrapper.owned_session_id(), 'synthetic-session')
        self.assertEqual(len(calls), 1)
        profile, settings = calls[0]
        self.assertEqual(profile, 'ephemeral-clean')
        self.assertEqual(settings['networkPolicyId'], mod.DEFAULT_NETWORK_POLICY_ID)
        self.assertEqual(settings['timeout'], 5)
        self.assertFalse(settings['enableRecording'])
