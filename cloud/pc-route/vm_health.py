"""Checks the Cloudflare route to the Paperclip machine by reading the login greeting only. No login, no command, no PC load.
Speaks after two misses in a row and once on recovery (JOSA-1894)."""
import fcntl, json, os, select, signal, stat, subprocess, time
D = "/opt/data/cf-route/"; PASS = "/opt/data/secrets/cf-vm-ssh.env"


def _write_atomic(target, text):
    tmp = f"{target}.{os.getpid()}.tmp"
    try:
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, "w") as h:
            h.write(text)
        os.replace(tmp, target)
    except OSError:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def greeting(limit=35):
    s = os.lstat(PASS)
    if not stat.S_ISREG(s.st_mode) or stat.S_IMODE(s.st_mode) != 0o600 or s.st_uid != os.getuid():
        return False
    env = {k: os.environ[k] for k in ("PATH", "HOME") if k in os.environ}
    with open(PASS) as f:
        for line in f:
            k, _, v = line.strip().removeprefix("export ").partition("=")
            if k.startswith("TUNNEL_SERVICE_TOKEN_"):
                env[k] = v.strip("'\"")
    p = subprocess.Popen(
        [D + "bin/cloudflared", "access", "ssh", "--hostname", "vm-ssh.joshsimpson.me"],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        env=env,
        start_new_session=True,
    )
    try:
        return bool(select.select([p.stdout], [], [], limit)[0]) and os.read(p.stdout.fileno(), 64).startswith(b"SSH-2.0")
    finally:
        try:
            os.killpg(p.pid, signal.SIGKILL)
        except (ProcessLookupError, PermissionError, OSError):
            pass
        for stream in (p.stdin, p.stdout):
            if stream is not None:
                try:
                    stream.close()
                except OSError:
                    pass
        try:
            p.wait(timeout=5)
        except subprocess.TimeoutExpired:
            pass


def update(old, ok, now):
    """Pure. Returns new state and the line to send, if any."""
    misses = 0 if ok else old.get("misses", 0) + 1
    down = misses >= 2 or (old.get("down", False) and not ok)
    line = ""
    if down != old.get("down", False):
        line = ("🟡 The Cloudflare route to the Paperclip machine is down. Tailscale is separate and this check does not cover it."
                if down else "🟢 The Cloudflare route to the Paperclip machine is back.")
    return {"misses": misses, "down": down, "checked": now, "last_ok": now if ok else old.get("last_ok")}, line


def main():
    os.makedirs(D, exist_ok=True)
    lock_fd = os.open(D + "vm-health.lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    try:
        try:
            fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return
        f = D + "vm-health.json"
        try:
            with open(f) as h:
                old = json.load(h)
        except (OSError, ValueError):
            old = {}
        try:
            ok = greeting()
        except OSError:
            ok = False
        new, line = update(old, ok, int(time.time()))
        _write_atomic(f, json.dumps(new))
        if line:
            print(line)
    finally:
        os.close(lock_fd)


if __name__ == "__main__":
    main()
