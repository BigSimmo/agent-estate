"""Tests for the Linux OpenClaw gateway client (vm/worker/adapters/watchdog_gw.py). No network, no real secrets."""
import base64
import json
import os
import re
import pathlib
import socket
import struct
import sys
import tempfile
import time
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent.parent / 'adapters'))
import watchdog_gw as gw  # noqa: E402

try:
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
    HAVE_CRYPTO = True
except Exception:  # pragma: no cover
    HAVE_CRYPTO = False

POSIX = os.name == 'posix'
SEED = bytes(range(32))


def frame(payload, op=1):
    data = json.dumps(payload).encode() if isinstance(payload, dict) else payload
    n = len(data)
    head = bytes([128 | op]) + (bytes([n]) if n < 126 else bytes([126]) + struct.pack('>H', n))
    return head + data  # server frames are unmasked


def read_client_frame(sock):
    _, b2 = sock.recv(2)
    n = b2 & 127
    if n == 126:
        n = struct.unpack('>H', sock.recv(2))[0]
    mask = sock.recv(4)
    data = b''
    while len(data) < n:
        data += sock.recv(n - len(data))
    return json.loads(bytes(b ^ mask[i % 4] for i, b in enumerate(data)))


class SecretFiles(unittest.TestCase):
    def tmp(self, content, mode=0o600):
        d = tempfile.mkdtemp()
        p = os.path.join(d, 'secret')
        with open(p, 'wb') as f:
            f.write(content)
        if POSIX:
            os.chmod(p, mode)
        self.addCleanup(lambda: (os.path.exists(p) and os.remove(p), os.rmdir(d)))
        return p

    @unittest.skipUnless(POSIX, 'file modes are POSIX')
    def test_refuses_group_or_world_readable_secret(self):
        p = self.tmp(b'tok-123', 0o640)
        with self.assertRaises(PermissionError):
            gw.read_token(p)
        os.chmod(p, 0o600)
        self.assertEqual(gw.read_token(p), 'tok-123')

    def test_refuses_empty_or_oversized(self):
        with self.assertRaises(ValueError):
            gw.read_secret_file(self.tmp(b''))
        with self.assertRaises(ValueError):
            gw.read_secret_file(self.tmp(b'x' * 70000))

    def test_missing_file_raises(self):
        with self.assertRaises(OSError):
            gw.read_token('/nonexistent/openclaw.token')

    def test_seed_formats(self):
        for text in (base64.b64encode(SEED), base64.urlsafe_b64encode(SEED).rstrip(b'='), SEED.hex().encode(), b'  ' + SEED.hex().encode() + b'\n'):
            self.assertEqual(gw.decode_seed(text), SEED)
        for bad in (b'', b'short', base64.b64encode(b'x' * 31)):
            with self.assertRaises(ValueError):
                gw.decode_seed(bad)

    def test_host_validation(self):
        self.assertEqual(gw.read_host({'OPENCLAW_UPSTREAM_HOST': 'Gateway.Example.COM'}), 'gateway.example.com')
        for bad in ('nodots', 'a..b.com', 'bad host.com', 'x/y.com', '-a.com'):
            with self.assertRaises(ValueError):
                gw.read_host({'OPENCLAW_UPSTREAM_HOST': bad})

    @unittest.skipUnless(HAVE_CRYPTO, 'cryptography not installed')
    def test_key_creation_needs_an_explicit_human_switch(self):
        d = tempfile.mkdtemp()
        p = os.path.join(d, 'device.key')
        old = os.environ.pop('OPENCLAW_ALLOW_KEY_CREATE', None)
        try:
            with self.assertRaises(FileNotFoundError):
                gw.load_key(False, p)
            with self.assertRaises(PermissionError):
                gw.load_key(True, p)
            self.assertFalse(os.path.exists(p))
        finally:
            if old is not None:
                os.environ['OPENCLAW_ALLOW_KEY_CREATE'] = old
            os.rmdir(d)


class InstalledCredentialHandoff(unittest.TestCase):
    """fetch-cloud-secrets.sh writes the files the service reads: its owner and mode must pass read_secret_file."""

    @staticmethod
    def fetch_script():
        with open(os.path.join(os.path.dirname(__file__), '..', 'fetch-cloud-secrets.sh'), encoding='utf-8') as f:
            return f.read()

    def test_installed_mode_is_accepted_by_the_reader(self):
        m = re.search(r'chmod (0[0-7]{3}) "\$tmp"', self.fetch_script())
        self.assertIsNotNone(m)
        mode = int(m.group(1), 8)
        self.assertEqual(mode & 0o077, 0, 'installed mode must carry no group/other bits')
        d = tempfile.mkdtemp()
        p = os.path.join(d, 'openclaw-cloud.token')
        with open(p, 'wb') as f:
            f.write(b'tok-123')
        if POSIX:
            os.chmod(p, mode)  # same owner as the reader here, as the service user owns its files in production
        self.addCleanup(lambda: (os.remove(p), os.rmdir(d)))
        self.assertEqual(gw.read_token(p), 'tok-123')

    def test_files_are_owned_by_the_service_user_not_root_group_readable(self):
        s = self.fetch_script()
        self.assertIn('chown "$OWNER:$GROUP"', s)
        self.assertNotIn('chmod 0440', s)

    @unittest.skipUnless(POSIX, 'file modes are POSIX')
    def test_old_root_group_0440_layout_is_refused(self):
        d = tempfile.mkdtemp()
        p = os.path.join(d, 'k')
        with open(p, 'wb') as f:
            f.write(b'tok')
        os.chmod(p, 0o440)
        self.addCleanup(lambda: (os.chmod(p, 0o600), os.remove(p), os.rmdir(d)))
        with self.assertRaises(PermissionError):
            gw.read_token(p)


@unittest.skipUnless(HAVE_CRYPTO, 'cryptography not installed')
class ConnectHandshake(unittest.TestCase):
    def make(self):
        a, b = socket.socketpair()
        g = gw.GW.__new__(gw.GW)
        g.token = 'the-token'
        g.key = Ed25519PrivateKey.from_private_bytes(SEED)
        g.sock = a
        g.buf = bytearray()
        g.n = 0
        self.addCleanup(a.close)
        self.addCleanup(b.close)
        return g, b

    def test_signing_payload_layout_matches_the_pc_client(self):
        self.assertEqual(gw.signing_payload('dev', 123, 'tok', 'nn'), 'v2|dev|cli|cli|operator|operator.write|123|tok|nn')

    def test_connect_signs_the_challenge_with_the_device_key(self):
        g, server = self.make()
        server.sendall(frame({'type': 'event', 'event': 'connect.challenge', 'payload': {'nonce': 'abc123', 'ts': 1797200000000}}))

        import threading
        seen = {}

        def serve():
            req = read_client_frame(server)
            seen['req'] = req
            server.sendall(frame({'type': 'res', 'id': req['id'], 'ok': True, 'payload': {'hello': 1}}))

        t = threading.Thread(target=serve)
        t.start()
        res = g.connect(time.monotonic() + 5)
        t.join(5)
        self.assertTrue(res['ok'])
        p = seen['req']['params']
        self.assertEqual(seen['req']['method'], 'connect')
        self.assertEqual(p['role'], 'operator')
        self.assertEqual(p['scopes'], ['operator.write'])
        self.assertEqual(p['client']['platform'], 'linux')
        self.assertEqual(p['device']['id'], gw.device_id(g.key))
        pub = g.key.public_key()
        sig = base64.urlsafe_b64decode(p['device']['signature'] + '==')
        pub.verify(sig, gw.signing_payload(p['device']['id'], 1797200000000, 'the-token', 'abc123').encode())  # raises if wrong

    def test_call_skips_pings_and_other_replies(self):
        g, server = self.make()
        server.sendall(frame(b'', op=9) + frame({'type': 'event', 'event': 'tick'}) + frame({'type': 'res', 'id': '1', 'ok': True, 'payload': {'x': 2}}))
        res = g.call('chat.history', {}, time.monotonic() + 5)
        self.assertEqual(res['payload'], {'x': 2})

    def test_red_never_leaks_the_token(self):
        g, _ = self.make()
        self.assertEqual(g.red('error with the-token inside'), 'error with <tok> inside')
        g.token = 'a+b/c=d'
        self.assertEqual(g.red('url ?token=a%2Bb%2Fc%3Dd and a%2bb%2fc%3dd and a+b/c=d'), 'url ?token=<tok> and <tok> and <tok>')

    def test_recv_rejects_oversized_frame_and_fragmented_message(self):
        g, server = self.make()
        # Single frame header claiming > 16 MiB without sending payload bytes.
        huge_header = bytes([0x81, 127]) + struct.pack('>Q', gw.MAX_WS_MESSAGE_BYTES + 1)
        server.sendall(huge_header)
        with self.assertRaisesRegex(ValueError, 'frame too large'):
            g.recv(time.monotonic() + 2)

        g2, server2 = self.make()
        half = gw.MAX_WS_MESSAGE_BYTES // 2 + 1
        frag_head = bytes([0x01, 127]) + struct.pack('>Q', half)
        cont_head = bytes([0x80, 127]) + struct.pack('>Q', half)
        # Send fragments in a thread so socketpair buffer never blocks.
        import threading
        def blast():
            try:
                server2.sendall(frag_head + (b'a' * half))
                server2.sendall(cont_head + (b'b' * half))
            except OSError:
                pass
        t = threading.Thread(target=blast, daemon=True)
        t.start()
        with self.assertRaisesRegex(ValueError, 'message too large'):
            g2.recv(time.monotonic() + 10)
        t.join(2)

    def test_ws_connect_respects_shared_deadline(self):
        from unittest import mock
        with mock.patch.object(gw, 'upstream_cookie') as mock_cookie:
            with self.assertRaises(TimeoutError):
                gw.ws_connect('example.com', 'tok', 'a2V5', deadline=time.monotonic() - 1)
            mock_cookie.assert_not_called()

    def test_confirm_no_model_keys_logs_error_and_respects_expired_deadline(self):
        import http.cookies
        import io
        from unittest import mock
        parsed = http.cookies.SimpleCookie('s=1')
        err = io.StringIO()
        with mock.patch.object(gw, 'tls_connect', side_effect=OSError('host-secret')), mock.patch.object(sys, 'stderr', err):
            res = gw._confirm_no_model_keys('example.com', 's=1', parsed, deadline=time.monotonic() + 5)
        self.assertEqual(res, 's=1')
        self.assertIn('OSError', err.getvalue())
        self.assertNotIn('host-secret', err.getvalue())
        self.assertNotIn('example.com', err.getvalue())
        with mock.patch.object(gw, 'tls_connect', side_effect=TimeoutError('slow')):
            with self.assertRaises(TimeoutError):
                gw._confirm_no_model_keys('example.com', 's=1', parsed, deadline=time.monotonic() - 1)

    def test_deadline_expiry_raises(self):
        g, _ = self.make()
        with self.assertRaises(TimeoutError):
            g.call('x', {}, time.monotonic() - 1)

    def test_seeded_key_has_a_stable_device_id(self):
        k = Ed25519PrivateKey.from_private_bytes(SEED)
        self.assertEqual(len(gw.device_id(k)), 64)
        self.assertEqual(gw.device_id(k), gw.device_id(Ed25519PrivateKey.from_private_bytes(SEED)))


if __name__ == '__main__':
    unittest.main()
