# Linux gateway client for the cloud worker's OpenClaw seat (JOSA-560).
#
# Drop-in for the PC's watchdog_gw.py as far as openclaw-dpapi-task.py is concerned (GW(), .red, .connect(deadline),
# .call(method, params, deadline), .close()), with two differences:
#   * the paired Ed25519 device key and the upstream token are root-only FILES, filled at boot from the 1Password
#     agent vault (fetch-cloud-secrets.sh), not DPAPI blobs;
#   * the upstream is reached directly over TLS (the PC goes through its local relay).
# The device pairing for this VM is a separate identity from the PC's. Creating it is a plan hard-line step: `pair`
# below refuses to generate a key unless OPENCLAW_ALLOW_KEY_CREATE=1 is set by a person at the console.
#
# Config (environment, set in /etc/paperclip/cloud-worker.env):
#   OPENCLAW_UPSTREAM_HOST       gateway host name (or "upstream_host" in OPENCLAW_CLOUD_CONFIG, default /etc/paperclip/openclaw-cloud.json)
#   OPENCLAW_CLOUD_TOKEN_FILE    upstream token, default /run/paperclip-secrets/openclaw-cloud.token
#   OPENCLAW_DEVICE_KEY_FILE     32-byte Ed25519 seed (base64, base64url or hex), default /run/paperclip-secrets/openclaw-device.key
# Neither file may be readable by group or others; a looser mode is refused.
import base64
import hashlib
import http.cookies
import json
import os
import re
import secrets
import socket
import ssl
import stat
import struct
import sys
import time
from urllib.parse import quote

GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
SCOPES = ['operator.write']
RPC_TIMEOUT = 20
HANDSHAKE_TIMEOUT = 25
CONNECT_TIMEOUT = 10
LIMIT = 16384
MAX_WS_MESSAGE_BYTES = 16 * 1024 * 1024
CLIENT = {'id': 'cli', 'version': '1.0.0', 'platform': 'linux', 'mode': 'cli', 'displayName': 'Paperclip Cloud Worker'}

DEFAULT_TOKEN_FILE = '/run/paperclip-secrets/openclaw-cloud.token'
DEFAULT_KEY_FILE = '/run/paperclip-secrets/openclaw-device.key'
DEFAULT_CONFIG_FILE = '/etc/paperclip/openclaw-cloud.json'
_HOST_RE = re.compile(r'[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?')


def _remaining_timeout(deadline, cap):
    if deadline is None:
        return cap
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise TimeoutError('gateway connect deadline expired')
    return min(cap, remaining)


class UpstreamRefused(ValueError):
    def __init__(self, status):
        self.status = status if re.fullmatch(r'[0-9]{3}', str(status)) else 'invalid'
        super().__init__('upstream refused')


def b64u(b):
    return base64.urlsafe_b64encode(b).rstrip(b'=').decode()


def read_secret_file(path, max_bytes=65536):
    """Read a root-only secret file. Refuses a missing file, one readable by group/others, or one that is too large."""
    st = os.stat(path)
    if not stat.S_ISREG(st.st_mode):
        raise ValueError('secret path is not a regular file')
    if os.name == 'posix':  # the VM is Linux; Windows reports meaningless modes, so the checks are POSIX-only
        if st.st_uid not in (0, os.getuid()):
            raise PermissionError('secret file is owned by another user')
        if st.st_mode & 0o077:
            raise PermissionError('secret file is readable by group or others')
    with open(path, 'rb') as f:
        raw = f.read(max_bytes + 1)
    if not raw or len(raw) > max_bytes:
        raise ValueError('invalid secret file')
    return raw


def read_token(path=None):
    token = read_secret_file(path or os.environ.get('OPENCLAW_CLOUD_TOKEN_FILE') or DEFAULT_TOKEN_FILE).decode('utf-8').strip()
    if not token or len(token) > 8192:
        raise ValueError('invalid token')
    return token


def read_host(env=None):
    env = os.environ if env is None else env
    host = (env.get('OPENCLAW_UPSTREAM_HOST') or '').strip()
    if not host:
        cfg = env.get('OPENCLAW_CLOUD_CONFIG') or DEFAULT_CONFIG_FILE
        with open(cfg, encoding='utf-8') as f:
            host = str(json.load(f).get('upstream_host', '')).strip()
    host = host.lower()
    if len(host) > 253 or not _HOST_RE.fullmatch(host) or '.' not in host or '..' in host:
        raise ValueError('invalid hostname')
    return host


def decode_seed(raw):
    """A 32-byte Ed25519 seed from base64, base64url or hex text (surrounding whitespace ignored)."""
    text = raw.decode('ascii').strip() if isinstance(raw, bytes) else str(raw).strip()
    if re.fullmatch(r'[0-9a-fA-F]{64}', text):
        return bytes.fromhex(text)
    pad = '=' * (-len(text) % 4)
    for decoder in (base64.b64decode, base64.urlsafe_b64decode):
        try:
            seed = decoder(text + pad)
        except Exception:
            continue
        if len(seed) == 32:
            return seed
    raise ValueError('device key must be a 32-byte seed in base64 or hex')


def load_key(create=False, path=None):
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
    from cryptography.hazmat.primitives import serialization
    path = path or os.environ.get('OPENCLAW_DEVICE_KEY_FILE') or DEFAULT_KEY_FILE
    if os.path.exists(path):
        return Ed25519PrivateKey.from_private_bytes(decode_seed(read_secret_file(path)))
    if not create:
        raise FileNotFoundError('no device key')
    if os.environ.get('OPENCLAW_ALLOW_KEY_CREATE') != '1':
        raise PermissionError('creating a device key needs OPENCLAW_ALLOW_KEY_CREATE=1 (a person at the console)')
    k = Ed25519PrivateKey.generate()
    seed = k.private_bytes(serialization.Encoding.Raw, serialization.PrivateFormat.Raw, serialization.NoEncryption())
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, 'wb') as f:
        f.write(base64.b64encode(seed))
    return k


def pub_raw(k):
    from cryptography.hazmat.primitives import serialization
    return k.public_key().public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw)


def device_id(k):
    return hashlib.sha256(pub_raw(k)).hexdigest()


def accept_for(key):
    return base64.b64encode(hashlib.sha1((key + GUID).encode('ascii')).digest()).decode('ascii')


def tls_connect(host, timeout=CONNECT_TIMEOUT, deadline=None):
    t = _remaining_timeout(deadline, timeout)
    raw = socket.create_connection((host, 443), timeout=t)
    try:
        raw.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        raw.setsockopt(socket.SOL_SOCKET, socket.SO_KEEPALIVE, 1)
        raw.settimeout(_remaining_timeout(deadline, timeout))
        return ssl.create_default_context().wrap_socket(raw, server_hostname=host)
    except BaseException:
        raw.close()
        raise


def raw_head(sock, timeout=CONNECT_TIMEOUT, deadline=None):
    data = b''
    end = time.monotonic() + timeout
    if deadline is not None:
        end = min(end, deadline)
    while b'\r\n\r\n' not in data:
        remaining = end - time.monotonic()
        if remaining <= 0:
            raise TimeoutError('header timeout')
        sock.settimeout(remaining)
        part = sock.recv(4096)
        if not part:
            raise ValueError('incomplete headers')
        data += part
        if len(data.split(b'\r\n\r\n', 1)[0]) > LIMIT * 2:
            raise ValueError('large headers')
    head, tail = data.split(b'\r\n\r\n', 1)
    lines = head.decode('latin-1').split('\r\n')
    return lines[0], [tuple(x.strip() for x in line.split(':', 1)) for line in lines[1:] if ':' in line], tail


def headers_read(sock, timeout=CONNECT_TIMEOUT, deadline=None):
    first, pairs, tail = raw_head(sock, timeout, deadline=deadline)
    fields = {}
    for name, value in pairs:
        name = name.lower()
        if not re.fullmatch(r'[a-z0-9-]+', name) or name in fields or any(ord(x) < 32 for x in value):
            raise ValueError('invalid headers')
        fields[name] = value
    return first, fields, tail


def _cookie_from(first, fields):
    words = first.split(' ', 2)
    status = words[1] if len(words) > 1 else 'invalid'
    parsed = http.cookies.SimpleCookie()
    for name, value in fields:
        if name.lower() == 'set-cookie':
            parsed.load(value)
    return status, parsed


def upstream_cookie(host, token, deadline=None):
    """Exchange the token for the gateway's session cookie (same exchange the PC relay performs)."""
    sock = tls_connect(host, deadline=deadline)
    try:
        sock.settimeout(_remaining_timeout(deadline, HANDSHAKE_TIMEOUT))
        sock.sendall(('GET /?token=' + quote(token, safe='') + ' HTTP/1.1\r\nHost: ' + host + '\r\nConnection: close\r\n\r\n').encode('ascii'))
        first, fields, _ = raw_head(sock, timeout=HANDSHAKE_TIMEOUT, deadline=deadline)
    finally:
        sock.close()
    status, parsed = _cookie_from(first, fields)
    if status not in ('302', '303', '200') or len(parsed) < 1:
        raise UpstreamRefused(status)
    cookie = '; '.join(m.OutputString(attrs=[]) for m in parsed.values())
    if any(ord(ch) < 32 or ord(ch) >= 127 for ch in cookie):
        raise UpstreamRefused(status)
    return _confirm_no_model_keys(host, cookie, parsed, deadline=deadline)


def _confirm_no_model_keys(host, cookie, parsed, deadline=None):
    """Submit the host's "Continue Without AI" form, as the PC relay does, so WebSocket upgrades succeed."""
    body = b'next=%2F'
    req = ('POST /confirm-no-model-keys HTTP/1.1\r\nHost: ' + host + '\r\nOrigin: https://' + host + '\r\nCookie: ' + cookie +
           '\r\nContent-Type: application/x-www-form-urlencoded\r\nContent-Length: ' + str(len(body)) +
           '\r\nConnection: close\r\n\r\n').encode('ascii') + body
    try:
        sock = tls_connect(host, deadline=deadline)
        try:
            sock.settimeout(_remaining_timeout(deadline, HANDSHAKE_TIMEOUT))
            sock.sendall(req)
            _, fields, _ = raw_head(sock, timeout=HANDSHAKE_TIMEOUT, deadline=deadline)
        finally:
            sock.close()
        updated = False
        for name, value in fields:
            if name.lower() == 'set-cookie':
                parsed.load(value)
                updated = True
        if updated:
            confirmed = '; '.join(m.OutputString(attrs=[]) for m in parsed.values())
            if confirmed and not any(ord(ch) < 32 or ord(ch) >= 127 for ch in confirmed):
                return confirmed
    except TimeoutError:
        if deadline is not None and time.monotonic() >= deadline:
            raise
        sys.stderr.write('[watchdog_gw] confirm-no-model-keys timed out\n')
    except Exception as exc:
        # Exception class only: never log host, cookie, or response text.
        sys.stderr.write(f'[watchdog_gw] confirm-no-model-keys skipped ({type(exc).__name__})\n')
    return cookie


def ws_connect(host, token, key_b64, deadline=None):
    """Open the gateway WebSocket; returns (socket, bytes already read after the 101 response)."""
    for attempt in range(2):
        _remaining_timeout(deadline, HANDSHAKE_TIMEOUT)
        cookie = upstream_cookie(host, token, deadline=deadline)
        sock = tls_connect(host, deadline=deadline)
        try:
            sock.settimeout(_remaining_timeout(deadline, HANDSHAKE_TIMEOUT))
            sock.sendall(('GET / HTTP/1.1\r\nHost: ' + host + '\r\nOrigin: https://' + host + '\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
                          'Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ' + key_b64 + '\r\nCookie: ' + cookie + '\r\n\r\n').encode('latin-1'))
            first, h, tail = headers_read(sock, timeout=HANDSHAKE_TIMEOUT, deadline=deadline)
            words = first.split(' ', 2)
            status = words[1] if len(words) > 1 else 'invalid'
            if status != '101':
                if attempt == 0 and status in ('200', '301', '302', '303', '307', '308', '401', '403'):
                    sock.close()
                    continue
                raise UpstreamRefused(status)
            is_upgrade = h.get('upgrade', '').lower() == 'websocket' and 'upgrade' in [x.strip().lower() for x in h.get('connection', '').split(',')]
            if not is_upgrade or h.get('sec-websocket-accept') != accept_for(key_b64) or 'sec-websocket-extensions' in h:
                raise ValueError('invalid upstream handshake')
            return sock, tail
        except BaseException:
            sock.close()
            raise
    raise UpstreamRefused('401')


def signing_payload(did, ts, token, nonce, scopes=None):
    return '|'.join(['v2', did, CLIENT['id'], CLIENT['mode'], 'operator', ','.join(scopes or SCOPES), str(ts), token, nonce])


class GW:
    def __init__(self, create=False, deadline=None):
        self.token = read_token()
        host = read_host()
        self.key = load_key(create)
        self.sock, tail = ws_connect(host, self.token, base64.b64encode(secrets.token_bytes(16)).decode(), deadline=deadline)
        self.buf = bytearray(tail)
        self.n = 0

    def red(self, s):
        if not self.token:
            return s
        out = s.replace(self.token, '<tok>')
        encoded = quote(self.token, safe='')
        if encoded and encoded != self.token:
            out = re.sub(re.escape(encoded), '<tok>', out, flags=re.IGNORECASE)
        return out

    def _set_timeout(self, deadline):
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError('gateway RPC deadline expired')
        self.sock.settimeout(remaining)

    def _recvn(self, n, deadline):
        while len(self.buf) < n:
            self._set_timeout(deadline)
            d = self.sock.recv(65536)
            if not d:
                raise EOFError('closed')
            self.buf += d
        out = bytes(self.buf[:n])
        del self.buf[:n]
        return out

    def recv(self, deadline):
        msg = b''
        while True:
            self._set_timeout(deadline)
            b1, b2 = self._recvn(2, deadline)
            ln = b2 & 127
            if ln == 126:
                ln = struct.unpack('>H', self._recvn(2, deadline))[0]
            elif ln == 127:
                ln = struct.unpack('>Q', self._recvn(8, deadline))[0]
            if ln > MAX_WS_MESSAGE_BYTES:
                raise ValueError('websocket frame too large')
            data = self._recvn(ln, deadline)
            op = b1 & 15
            if op == 9:
                self._send(data, deadline, 10)
                continue
            if op == 10:
                continue  # a Pong is a control frame, not part of the JSON reply
            if op == 8:
                raise EOFError('closed ' + data[2:].decode('utf-8', 'replace'))
            if len(msg) + len(data) > MAX_WS_MESSAGE_BYTES:
                raise ValueError('websocket message too large')
            msg += data
            if b1 & 128:
                return json.loads(msg)

    def _send(self, data, deadline, op=1):
        if isinstance(data, dict):
            data = json.dumps(data).encode()
        m = secrets.token_bytes(4)
        n = len(data)
        h = bytes([128 | op]) + (bytes([128 | n]) if n < 126 else bytes([254]) + struct.pack('>H', n) if n < 65536 else bytes([255]) + struct.pack('>Q', n))
        frame = h + m + bytes(b ^ m[i % 4] for i, b in enumerate(data))
        self._set_timeout(deadline)
        self.sock.sendall(frame)

    def call(self, method, params, deadline=None):
        if deadline is None:
            deadline = time.monotonic() + RPC_TIMEOUT
        self.n += 1
        rid = str(self.n)
        self._send({'type': 'req', 'id': rid, 'method': method, 'params': params}, deadline)
        while True:
            r = self.recv(deadline)
            if r.get('type') == 'res' and r.get('id') == rid:
                return r

    def connect(self, deadline=None):
        if deadline is None:
            deadline = time.monotonic() + RPC_TIMEOUT
        ch = self.recv(deadline)
        if ch.get('event') != 'connect.challenge':
            raise ValueError('no challenge')
        nonce = ch['payload']['nonce']
        ts = ch['payload'].get('ts') or int(time.time() * 1000)
        did = device_id(self.key)
        sig = self.key.sign(signing_payload(did, ts, self.token, nonce).encode())
        return self.call('connect', {'minProtocol': 4, 'maxProtocol': 4, 'client': CLIENT, 'role': 'operator', 'scopes': SCOPES,
                                     'auth': {'token': self.token},
                                     'device': {'id': did, 'publicKey': b64u(pub_raw(self.key)), 'signature': b64u(sig), 'signedAt': ts, 'nonce': nonce}}, deadline)

    def close(self):
        try:
            self.sock.close()
        except Exception:
            pass


if __name__ == '__main__' and sys.argv[1:2] == ['pair']:
    # Pairing a NEW device identity is a hard-line step (Josh approves it first). Never part of install or tests.
    g = GW(create=True)
    try:
        r = g.connect()
        print('device id prefix', device_id(g.key)[:12], 'scopes', SCOPES)
        print('ok', r.get('ok'))
        if not r.get('ok'):
            e = r.get('error') or {}
            print('error', e.get('code'), e.get('message'))
    finally:
        g.close()
