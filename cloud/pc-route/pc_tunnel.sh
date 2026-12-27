#!/usr/bin/env bash
# One-file entry point. The guardian owns the lock and only its own children.
exec /usr/bin/python3 -I - "$@" <<'PY'
import ctypes
import fcntl
import json
import os
from pathlib import Path
import re
import signal
import socket
import stat
import struct
import subprocess as sp
import sys
import tempfile
import time

D = Path('/opt/data/pc-ssh')
TS = '/opt/data/hermes-cloud-network/bin/tailscale'
SOCK = '/opt/data/pc-ssh-20261021/tailscale.sock'
PREFLIGHT = '/opt/data/scripts/preflight_safety.py'
CM = D / 'tunnel-cm'
PORT = 18642
# Second route (JOSA-1894). Used only when Tailscale is not ready or is marked down.
CF = Path('/opt/data/cf-route')
SSH = '/usr/bin/ssh'
START = ('-o', 'ControlMaster=yes', '-o', 'ControlPersist=no',
         '-o', 'ForkAfterAuthentication=no', '-o', 'BatchMode=yes',
         '-N', '-o', 'ExitOnForwardFailure=yes', '-o', 'ForwardAgent=no',
         '-o', 'ForwardX11=no', '-o', 'Tunnel=no',
         '-L', f'127.0.0.1:{PORT}:127.0.0.1:8642')
# -F skips system configuration. Only these connection settings may come from
# the operator's file; reject additive forwards, Include and Match (incl. exec).
CONFIG_KEYS = frozenset(b'''host hostname user port userknownhostsfile
    stricthostkeychecking batchmode passwordauthentication kbdinteractiveauthentication
    hostkeyalias connecttimeout proxycommand identityfile identitiesonly serveraliveinterval
    serveralivecountmax controlmaster controlpath controlpersist'''.split())
# Authenticate the native SSH mux with Unix peer credentials. Connect over TCP
# without credentials, prove the accepted socket belongs to that same process,
# then use the verified TCP connection with reconnection disabled.
HTTP = ('/opt/hermes/.venv/bin/python', '-I', '-B', '-c', '''
from contextlib import ExitStack, closing
import http.client
import os
from pathlib import Path
import runpy
import select
import socket
import struct
import sys
import time


def proc_address(endpoint):
    host, port = endpoint
    ip = int.from_bytes(socket.inet_aton(host), sys.byteorder)
    return f'{ip:08X}:{port:04X}'


def owns_peer(sock, pid):
    reverse = [proc_address(sock.getpeername()), proc_address(sock.getsockname()), '01']
    stop = time.monotonic() + .5
    while time.monotonic() < stop:
        with Path('/proc/net/tcp').open(encoding='ascii') as table:
            header = table.readline().split()
            if header[:2] != ['sl', 'local_address'] or header[3:4] != ['st']:
                return False
            for row in table:
                fields = row.split()
                if len(fields) < 10:
                    return False
                if fields[1:4] != reverse or fields[9] == '0':
                    continue
                target = f'socket:[{fields[9]}]'
                for fd in Path(f'/proc/{pid}/fd').iterdir():
                    try:
                        if fd.readlink().as_posix() == target:
                            return True
                    except FileNotFoundError:
                        continue
                return False
        # The peer inode can be zero until the SSH process calls accept().
        time.sleep(.02)
    return False


def trusted_mux(path, pid, executable):
    creds = struct.Struct('=iII')  # Linux ucred: pid_t, uid_t, gid_t
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as control:
        control.settimeout(.25)
        control.connect(path)
        peer_pid, peer_uid, _ = creds.unpack(
            control.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, creds.size))
    return ((peer_pid, peer_uid) == (pid, os.getuid()) and
            os.readlink(f'/proc/{pid}/exe') == executable)


port, path, executable, pid = sys.argv[1:]
port, pid = int(port), int(pid)
with ExitStack() as resources:
    try:
        pidfd = os.pidfd_open(pid)
        resources.callback(os.close, pidfd)
        departed = select.poll()
        departed.register(pidfd, select.POLLIN)
        if not trusted_mux(path, pid, executable) or departed.poll(0):
            raise SystemExit(3)
    except (OSError, AttributeError):
        raise SystemExit(3) from None
    with closing(http.client.HTTPConnection('127.0.0.1', port, timeout=1.75)) as conn:
        conn.auto_open = False
        try:
            conn.connect()
        except TimeoutError:
            raise SystemExit(4) from None
        try:
            if not owns_peer(conn.sock, pid) or departed.poll(0):
                raise SystemExit(3)
        except OSError:
            raise SystemExit(3) from None
        helper = runpy.run_path('/opt/data/bin/dispatch-local')
        with Path(helper['KEY_FILE']).open(encoding='utf-8') as file:
            key = helper['safe_header'](file.read(514).strip())
        if departed.poll(0):
            raise SystemExit(3)
        try:
            conn.request('GET', '/v1/models', headers={
                'Accept': 'application/json', 'Authorization': 'Bearer ' + key,
            })
            with conn.getresponse() as response:
                raise SystemExit(0 if response.status == 200 and not departed.poll(0) else 1)
        except TimeoutError:
            raise SystemExit(4) from None
''', str(PORT), str(CM), SSH)
# Allow cleanup before the caller's 8s limit. Includes startup, all checks and repair.
# The five-minute route check may allow longer, because a login can be slow.
try:
    LIMIT = min(45.0, max(7.35, float(os.environ.get('PC_TUNNEL_SECONDS', '7.35'))))
except ValueError:
    LIMIT = 7.35
DEADLINE = time.monotonic() + LIMIT
cancelled = False
os.environ['LC_ALL'] = 'C'


class Uncertain(Exception):
    pass


class Cancelled(Exception):
    pass

def read_config(path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as file:
        if not stat.S_ISREG(os.fstat(file.fileno()).st_mode):
            return None
        raw = file.read(65537)
    if len(raw) > 65536 or any(byte < 32 and byte not in (9, 10) for byte in raw):
        return None
    for line in raw.split(b'\n'):
        line = line.lstrip(b' \t')
        if line and not line.startswith(b'#'):
            key = re.split(rb'[ \t=]', line, maxsplit=1)[0].lower()
            if key not in CONFIG_KEYS:
                return None
    return raw


def tailscale_marked_down():
    try:
        mark = CF / 'down'
        words = mark.read_text().split() if time.time() - mark.stat().st_mtime < 900 else []
        return 'tailscale' in words and 'cloudflare' not in words
    except (OSError, ValueError):
        return False


def cancel(*_):
    global cancelled
    cancelled = True


def checkpoint():
    if cancelled or time.monotonic() >= DEADLINE:
        raise Cancelled


def run(argv, cap, *, output=False, merge=False, master=None):
    checkpoint()
    with sp.Popen(argv, stdin=sp.DEVNULL, close_fds=True,
                  stdout=sp.PIPE if output else sp.DEVNULL,
                  stderr=sp.STDOUT if merge else sp.DEVNULL) as proc:
        stop = min(DEADLINE, time.monotonic() + cap)
        while True:
            try:
                checkpoint()
                remaining = stop - time.monotonic()
                if remaining <= 0:
                    proc.kill()
                    return 124, b''
                data, _ = proc.communicate(timeout=min(.025, remaining))
                checkpoint()
                if children() != ([master.pid] if master is not None else []):
                    raise Uncertain
                return proc.returncode, data or b''
            except sp.TimeoutExpired:
                continue
            except Cancelled:
                proc.kill()
                raise


def state(value, rc):
    checkpoint()
    target = D / 'tunnel.state'
    try:
        old = target.read_text().strip()
    except FileNotFoundError:
        old = ''
    if old != value:
        temp = D / f'.tunnel.state.{os.getpid()}'
        with temp.open('x') as file:
            file.write(value + '\n')
        try:
            checkpoint()
            os.replace(temp, target)
        finally:
            temp.unlink(missing_ok=True)
        msg = f'{time.strftime("%Y-%m-%dT%H:%M:%S%z")} PC tunnel: {value}'
        log_path = D / 'tunnel.log'
        try:
            if log_path.stat().st_size >= 1_048_576:
                os.replace(log_path, D / 'tunnel.log.1')
        except OSError:
            pass
        with log_path.open('a') as log:
            print(msg, file=log)
        print(msg, flush=True)
    return rc


def health(pid, master=None):
    if pid is None:
        return 'connection-unconfirmed', 75
    # Retry only a timed-out read-only request, and prove the peer again on the
    # new connection. Preserve time to record failure before the caller stops.
    for _ in range(2):
        cap = min(2.5, DEADLINE - time.monotonic() - .25)
        if cap <= .25:
            break
        rc, _ = run((*HTTP, str(pid)), cap, master=master)
        if rc in (4, 124):  # socket timeout or child deadline
            continue
        if rc == 3:
            return 'connection-unconfirmed', 75
        if rc:
            return 'connected-api-unavailable', 75
        return 'connected', 0
    return 'connected-api-timeout', 75


def children():
    pid = os.getpid()
    return [int(item) for item in Path(f'/proc/{pid}/task/{pid}/children').read_text().split()]


def node_identity(path):
    try:
        node = path.lstat()
    except FileNotFoundError:
        return None
    return (node.st_dev, node.st_ino, node.st_ctime_ns, node.st_mode, node.st_nlink)


def tcp_listeners(name):
    with (Path('/proc/net') / name).open('rb') as table:
        header = table.readline().split()
        if header[:2] != [b'sl', b'local_address'] or header[3:4] != [b'st']:
            raise Uncertain
        for line in table:
            checkpoint()
            fields = line.split()
            if len(fields) < 10:
                raise Uncertain
            if fields[3] == b'0A':
                yield fields[1], fields[9]


def mux_pid(data):
    owner = re.fullmatch(rb'Master running \(pid=([1-9]\d*)\)', data.strip())
    return int(owner[1]) if owner else None


def vfs_key(node):
    device, inode = node[:2]
    return inode & 0xffffffff, (os.major(device) << 20) | os.minor(device)


def check_unix_vfs(node, sentinel):
    # Linux UAPI netlink.h, sock_diag.h and unix_diag.h. AF_UNIX diagnostic
    # records carry a 32-bit VFS inode and the kernel device (major<<20|minor).
    netlink_sock_diag, sock_diag_by_family = 4, 20
    nlmsg_done, request_dump, dump_interrupted = 3, 0x301, 0x10
    show_vfs, unix_diag_vfs = 2, 1
    message = struct.Struct('=IHHII')
    request = struct.pack('=BBHIIIII', socket.AF_UNIX, 0, 0, 0xffffffff, 0,
                          show_vfs, 0xffffffff, 0xffffffff)
    if sentinel is None or sentinel[0] != node[0] or not stat.S_ISSOCK(sentinel[3]):
        raise Uncertain
    target = vfs_key(node)
    expected_sentinel = vfs_key(sentinel)
    saw_sentinel = False
    with socket.socket(socket.AF_NETLINK, socket.SOCK_RAW, netlink_sock_diag) as diag:
        diag.bind((0, 0))
        stop = min(DEADLINE, time.monotonic() + .5)
        diag.settimeout(.5)
        diag.sendto(message.pack(message.size + len(request), sock_diag_by_family,
                                 request_dump, 1, 0) + request, (0, 0))
        while True:
            checkpoint()
            remaining = stop - time.monotonic()
            if remaining <= 0:
                raise Uncertain
            diag.settimeout(remaining)
            data, _, flags, source = diag.recvmsg(65536)
            if not data or source != (0, 0) or flags & socket.MSG_TRUNC:
                raise Uncertain
            offset = 0
            while offset < len(data):
                checkpoint()
                length, operation, flags, seq, _ = message.unpack_from(data, offset)
                next_offset = offset + ((length + 3) & ~3)
                if (length < message.size or next_offset > len(data) or seq != 1 or
                        flags & dump_interrupted):
                    raise Uncertain
                payload = data[offset + message.size:offset + length]
                if operation == nlmsg_done:
                    if (next_offset != len(data) or not saw_sentinel or
                            struct.unpack_from('=i', payload)[0] != 0):
                        raise Uncertain
                    return
                if operation != sock_diag_by_family or len(payload) < 16 or payload[0] != socket.AF_UNIX:
                    raise Uncertain
                attr = 16  # sizeof(unix_diag_msg)
                while attr < len(payload):
                    size, kind = struct.unpack_from('=HH', payload, attr)
                    if not 4 <= size <= len(payload) - attr:
                        raise Uncertain
                    if kind == unix_diag_vfs:
                        if size != 12:
                            raise Uncertain
                        entry = struct.unpack_from('=II', payload, attr + 4)
                        if entry == target:
                            raise Uncertain
                        if entry == expected_sentinel:
                            saw_sentinel = True
                    attr += (size + 3) & ~3
                if attr != len(payload):
                    raise Uncertain
                offset = next_offset


def quarantine_orphan(node):
    # The caller holds tunnel.lock and OpenSSH got ECONNREFUSED on this node.
    # A bound Unix socket can refuse connections before listen(). Match its VFS
    # identity rather than its bind-time name, which can differ after a rename.
    # The private (0700) directory has one installed writer, serialized by
    # tunnel.lock. Keep the final identity check and rename under that lock.
    try:
        archive = Path(tempfile.mkdtemp(prefix='tunnel-cm.stale-', dir=D))
        moved = False
        try:
            # Overlay filesystems can expose a different VFS identity. A live
            # sentinel on the same mount must match in this very dump.
            sentinel = archive / 'p'
            try:
                with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as probe:
                    probe.bind(str(sentinel))
                    check_unix_vfs(node, node_identity(sentinel))
            finally:
                sentinel.unlink(missing_ok=True)
            port = f':{PORT:04X}'.encode()
            for name in ('tcp', 'tcp6'):
                for address, _ in tcp_listeners(name):
                    if address.endswith(port):
                        raise Uncertain
            checkpoint()
            if node_identity(CM) != node:
                raise Uncertain
            os.replace(CM, archive / CM.name)
            moved = True
        finally:
            if not moved:
                archive.rmdir()
    except (OSError, struct.error) as error:
        raise Uncertain from error


def cleanup(master):
    # The newly launched foreground SSH alone gets a brief graceful stop to
    # clean up its own socket. Never signal an incumbent or unlink its socket.
    if master is not None and master.poll() is None:
        master.terminate()
        try:
            master.wait(timeout=.12)
        except sp.TimeoutExpired:
            pass
    # Linux subreaper: after killing a parent, escaped/double-forked children
    # are reparented here too. PID ownership holds until we reap the child.
    while True:
        for pid in children():
            try:
                os.kill(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        try:
            pid, _ = os.waitpid(-1, os.WNOHANG)
        except ChildProcessError:
            return
        if not pid:
            time.sleep(.005)


def guard(parent):
    # Set before any helper starts. PDEATHSIG also handles direct SIGKILL of
    # the CLI pid (e.g., Python subprocess timeout), not just group SIGTERM.
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.prctl(36, 1, 0, 0, 0) or libc.prctl(1, signal.SIGTERM, 0, 0, 0):
        return 75
    if os.getppid() != parent:
        return 124
    children()  # fail closed if Linux process ownership cannot be observed
    lock, master, committed, config = None, None, False, None
    try:
        checkpoint()
        D.mkdir(parents=True, exist_ok=True)
        lock = os.open(D/'tunnel.lock', os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            print('repair_in_progress', file=sys.stderr, flush=True)
            return 75
        def read_config_safe(path):
            try:
                return read_config(path)
            except OSError:
                return None

        def check_preflight():
            rc, _ = run(('python3', '-B', PREFLIGHT, 'check', '--route', 'pc',
                         '--command', 'Write-Output PC_READY'), 4)
            if rc == 75:
                return state('maintenance-deferred', 0)
            if rc == 3:
                return state('safety-refused', 3)
            if rc == 124:
                return state('preflight-timeout', 124)
            if rc:
                return state('pc-unreachable', rc)
            return None

        ts_raw = read_config_safe(D/'config')
        cf_raw = read_config_safe(CF/'config')
        if ts_raw is None and cf_raw is None:
            return state('ssh-config-review-required', 75)
        # Validate once, then hand these exact bytes to OpenSSH invocations.
        fd, config = tempfile.mkstemp(prefix='.tunnel-config-', dir=D)
        with os.fdopen(fd, 'wb') as file:
            file.write(ts_raw if ts_raw is not None else cf_raw)
        ssh = (SSH, '-F', config, '-S', str(CM))
        check = (*ssh, '-O', 'check', 'pc')
        node = node_identity(CM)
        rc, data = run(check, 5, output=True, merge=True)
        if rc == 0:
            return state(*health(mux_pid(data)))
        if rc != 255:
            return state('transport-uncertain', 75)
        absent = f'Control socket connect({CM}): No such file or directory'.encode()
        if node is None:
            if os.path.lexists(CM):
                return state('socket-review-required', 75)
            if data.rstrip() != absent:
                return state('transport-uncertain', 75)
        else:
            if not stat.S_ISSOCK(node[3]) or node[4] != 1:
                return state('socket-review-required', 75)
            refused = f'Control socket connect({CM}): Connection refused'.encode()
            if data.rstrip() != refused:
                return state('transport-uncertain', 75)
        rc, data = run((TS, '--socket=' + SOCK, 'status', '--json'), 5, output=True)
        try:
            status = json.loads(data) if rc == 0 else {}
            ready = status['BackendState'] == 'Running' and status['Self']['Online'] is True
        except (ValueError, KeyError, TypeError):
            ready = False
        candidates = []
        ts_down = tailscale_marked_down()
        if ready and not ts_down:
            if ts_raw is not None:
                candidates.append(('tailscale', 'pc', ts_raw))
            if cf_raw is not None:
                candidates.append(('cloudflare', 'pc-cf', cf_raw))
        elif ready and ts_down:
            if cf_raw is not None:
                candidates.append(('cloudflare', 'pc-cf', cf_raw))
            if ts_raw is not None:
                candidates.append(('tailscale', 'pc', ts_raw))
        elif cf_raw is not None:
            # Same checks, login key, pinned PC identity and socket. Only the path differs.
            candidates.append(('cloudflare', 'pc-cf', cf_raw))
        if not candidates:
            # reconnect.py can start a service via an existing supervisor;
            # that work is not a child and cannot be rolled back by this CLI.
            return state('network-down' if not ready else 'ssh-config-review-required', 75)
        if node is None and os.path.lexists(CM):
            return state('socket-review-required', 75)
        # Keep the PC safety gate, but do not call the wrapper: it can recycle
        # a different live mux and start a detached helper before returning.
        blocked = check_preflight()
        if blocked is not None:
            return blocked
        if node is not None:
            quarantine_orphan(node)
        if os.path.lexists(CM):
            return state('socket-review-required', 75)
        checkpoint()
        if children():
            return state('transport-uncertain', 75)
        last_result = ('connection-unconfirmed', 75)
        for idx, (route, host, candidate_raw) in enumerate(candidates):
            if idx > 0:
                blocked = check_preflight()
                if blocked is not None:
                    return blocked
                if os.path.lexists(CM):
                    return state('socket-review-required', 75)
                if children():
                    return state('transport-uncertain', 75)
            Path(config).write_bytes(candidate_raw)
            has_fallback = idx + 1 < len(candidates)
            attempt_stop = min(DEADLINE, time.monotonic() + 4.0) if has_fallback else None
            master = sp.Popen((*ssh, *START, host), stdin=sp.DEVNULL, stdout=sp.DEVNULL,
                              stderr=sp.DEVNULL, close_fds=True, start_new_session=True)
            attempt_result = ('connection-unconfirmed', 75)
            while master.poll() is None:
                checkpoint()
                if attempt_stop is not None and time.monotonic() >= attempt_stop:
                    attempt_result = ('connection-unconfirmed', 75)
                    break
                if os.path.lexists(CM):
                    sock = CM.lstat()
                    if not stat.S_ISSOCK(sock.st_mode):
                        return state('socket-review-required', 75)
                    rc, data = run(check, 1, output=True, merge=True, master=master)
                    if rc != 0 or mux_pid(data) != master.pid:
                        attempt_result = ('connection-unconfirmed', 75)
                        break
                    value, rc = health(master.pid, master)
                    if rc:
                        attempt_result = (value, rc)
                        break
                    after = CM.lstat()
                    if (master.poll() is not None or children() != [master.pid] or
                            (sock.st_dev, sock.st_ino) != (after.st_dev, after.st_ino)):
                        attempt_result = ('connection-unconfirmed', 75)
                        break
                    rc = state(value, 0)
                    try:
                        (D/'tunnel.route').write_text(route + '\n')  # a label only
                    except OSError:
                        pass
                    checkpoint()
                    committed = True
                    return rc
                time.sleep(.025)
            last_result = attempt_result
            cleanup(master)
            master = None
            if has_fallback:
                if os.path.lexists(CM):
                    return state('socket-review-required', 75)
                continue
        return state(*last_result)
    except Cancelled:
        return 124
    except Uncertain:
        if cancelled or time.monotonic() >= DEADLINE:
            return 124
        return state('transport-uncertain', 75)
    except OSError:
        return 75
    finally:
        if not committed:
            cleanup(master)
        if config is not None:
            Path(config).unlink(missing_ok=True)
        if lock is not None:
            os.close(lock)


for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
    signal.signal(sig, cancel)
parent = os.getpid()
child = os.fork()
if not child:
    os._exit(guard(parent))
while True:
    if cancelled:
        try:
            os.kill(child, signal.SIGTERM)
        except ProcessLookupError:
            pass
    pid, status = os.waitpid(child, os.WNOHANG)
    if pid:
        # The guard decides whether cancellation preceded or followed commit.
        sys.exit(os.WEXITSTATUS(status) if os.WIFEXITED(status) else 75)
    time.sleep(.01)
PY
