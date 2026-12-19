import threading
import unittest
from unittest.mock import patch
import bu_mcp_wrapper as mod

class StartOrder(unittest.TestCase):
    def test_explicit_first_start_keeps_policy_and_parameters(self):
        wrapper = object.__new__(mod.Wrapper)
        wrapper.state_lock = threading.Lock()
        wrapper.patched = wrapper.cloud_active = False
        calls = []
        def child(method, params, **kwargs):
            code = params['arguments']['code']
            if 'b = start_remote_daemon(' not in code:
                return {'error': {'message': 'No cloud session'}}
            ns = {'start_remote_daemon': lambda name, profile, **kw: calls.append((profile, kw))}
            exec(code, ns)
            with self.assertRaises(RuntimeError):
                ns['start_remote_daemon'](networkPolicyId='wrong')
            with self.assertRaises(RuntimeError):
                ns['use_my_chrome']()
            return {'result': {'content': []}}
        wrapper.call_child = child
        with patch.object(mod, 'write_client'):
            wrapper.handle_call({'id': 1, 'params': {'name': 'browser_exec', 'arguments': {
                'code': "b = start_remote_daemon(profileName='ephemeral-clean', timeout=5)"}}})
        self.assertTrue(wrapper.cloud_active)
        self.assertEqual(len(calls), 1)
        profile, settings = calls[0]
        self.assertEqual(profile, 'ephemeral-clean')
        self.assertEqual(settings['networkPolicyId'], mod.DEFAULT_NETWORK_POLICY_ID)
        self.assertEqual(settings['timeout'], 5)
        self.assertFalse(settings['enableRecording'])
