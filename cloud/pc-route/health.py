#!/usr/bin/env python3
"""Opens a login on each route to the PC and closes it. Sends no command, uses no model.
Prints one line after two misses in a row and one on recovery. Silent otherwise (JOSA-1894)."""
import fcntl, json, os, signal, subprocess, tempfile, time

DIR = os.environ.get("PC_ROUTE_DIR", "/opt/data/cf-route")
ROUTES = {
    "cloudflare": (DIR + "/config", "pc-cf"),
    "tailscale": (os.environ.get("PC_SSH_CONFIG", "/opt/data/pc-ssh/config"), "pc"),
}
OTHER = {"cloudflare": "tailscale", "tailscale": "cloudflare"}
LABEL = {"cloudflare": "Cloudflare", "tailscale": "Tailscale"}


def _kill_group(proc):
    try:
        os.killpg(proc.pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError, OSError):
        pass
    try:
        proc.wait(timeout=5)
    except subprocess.TimeoutExpired:
        pass


def _write_atomic(target, text):
    tmp = f"{target}.{os.getpid()}.tmp"
    try:
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, "w") as f:
            f.write(text)
        os.replace(tmp, target)
    except OSError:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def probe(config, host, timeout=35):
    with tempfile.TemporaryDirectory(dir=DIR + "/run") as d:
        opts = ["ssh", "-F", config, "-o", f"ControlPath={d}/s"]
        proc = subprocess.Popen(
            opts + ["-o", "ControlMaster=yes", "-o", "ControlPersist=10", "-o", "ConnectTimeout=20", "-fN", host],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
        )
        try:
            return proc.wait(timeout=timeout) == 0 and os.path.exists(d + "/s")
        except subprocess.TimeoutExpired:
            _kill_group(proc)
            return False
        finally:
            if proc.poll() is None:
                _kill_group(proc)
            if os.path.exists(d + "/s"):
                exit_proc = None
                try:
                    exit_proc = subprocess.Popen(
                        opts + ["-O", "exit", host],
                        stdin=subprocess.DEVNULL,
                        stdout=subprocess.DEVNULL,
                        stderr=subprocess.DEVNULL,
                        start_new_session=True,
                    )
                    exit_proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    if exit_proc is not None:
                        _kill_group(exit_proc)
                except OSError:
                    pass


def allowed():
    """Same safety check as pc, including ESTOP. Anything but a clean pass means do not log in."""
    try:
        return subprocess.run(["python3", "-B", "/opt/data/scripts/preflight_safety.py", "check", "--route", "pc", "--command", "hostname"],
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=20).returncode == 0
    except (OSError, subprocess.TimeoutExpired):
        return False


def update(state, results, now):
    """Pure. Returns the new state and the lines to send."""
    new, changed = {}, []
    for name, ok in results.items():
        old = state.get(name, {})
        misses = 0 if ok else old.get("misses", 0) + 1
        down = old.get("down", False)
        if not down and misses >= 2:
            down = True; changed.append(name)
        elif down and ok:
            down = False; changed.append(name)
        new[name] = {"misses": misses, "down": down, "checked": now, "last_ok": now if ok else old.get("last_ok")}
    lines = []
    if changed and all(v["down"] for v in new.values()):
        lines.append("🔴 Neither route to your PC is answering. It may be off, asleep or overloaded.")
    else:
        for name in changed:
            if new[name]["down"]:
                lines.append(f"🟡 The {LABEL[name]} route to your PC is down. {LABEL[OTHER[name]]} is carrying the work.")
            else:
                lines.append(f"🟢 The {LABEL[name]} route to your PC is back.")
    return new, lines


def main():
    os.makedirs(DIR, exist_ok=True)
    lock_fd = os.open(DIR + "/health.lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    try:
        try:
            fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return
        if not allowed():
            return
        path = DIR + "/health.json"
        try:
            with open(path) as f:
                state = json.load(f)
        except (OSError, ValueError):
            state = {}
        results = {n: probe(*r) for n, r in ROUTES.items()}
        new, lines = update(state, results, int(time.time()))
        _write_atomic(path, json.dumps(new))
        _write_atomic(DIR + "/down", "".join(n + "\n" for n, v in new.items() if v["down"]))
        if lines:
            print("\n".join(lines))
    finally:
        os.close(lock_fd)


if __name__ == "__main__":
    main()
