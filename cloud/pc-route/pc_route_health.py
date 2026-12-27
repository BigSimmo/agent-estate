#!/usr/bin/env python3
"""Every five minutes: check both routes to the PC (JOSA-1894). Silent unless a route goes down or comes back."""
import fcntl, glob, json, os, re, runpy, subprocess, sys, time, urllib.request

DIR = os.environ.get("PC_ROUTE_DIR", "/opt/data/cf-route")
WATCH_LOG_MAX_BYTES = 1_048_576


def rotate_log(path, max_bytes=WATCH_LOG_MAX_BYTES):
    try:
        if os.stat(path).st_size >= max_bytes:
            os.replace(path, path + ".1")
    except OSError:
        pass


def acquire_lock(lock_path):
    os.makedirs(os.path.dirname(lock_path), exist_ok=True)
    fd = os.open(lock_path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return fd
    except BlockingIOError:
        os.close(fd)
        return None
    except OSError:
        os.close(fd)
        raise


def ping_outside_alarm():
    try:
        r = subprocess.run(
            ["python3", "-B", os.path.join(DIR, "outside-alarm/ping.py"), "hermes-cloud"],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            timeout=20,
        )
        if r.returncode != 0:
            raw = ((r.stdout or "") + " " + (r.stderr or "")).strip()
            detail = re.sub(r"https?://\S+", "[url]", raw)[:200]
            print(
                f"outside-alarm ping exited {r.returncode}"
                + (f": {detail}" if detail else ""),
                file=sys.stderr,
            )
    except (OSError, subprocess.SubprocessError) as e:
        print(f"outside-alarm ping failed: {type(e).__name__}", file=sys.stderr)


def main():
    lock_fd = acquire_lock(os.path.join(DIR, "pc-route-health.lock"))
    if lock_fd is None:
        return
    try:
        # Tell the outside alarm this machine is alive. If these stop, Healthchecks.io messages Josh.
        ping_outside_alarm()
        # Tidy after killed calls: only folders over 15 minutes old with no open link in them.
        for d in glob.glob(os.path.join(DIR, "run/*/")):
            try:
                if time.time() - os.stat(d).st_mtime > 900 and not os.path.lexists(d + "s"):
                    if os.path.exists(d + "e"):
                        os.unlink(d + "e")
                    os.rmdir(d)
            except OSError:
                pass
        runpy.run_path(os.path.join(DIR, "health.py"), run_name="__main__")
        # If the job link to Hermes on the PC is not answering, rebuild it over whichever route works (JOSA-1894).
        try:
            try:
                urllib.request.urlopen("http://127.0.0.1:18642/health", timeout=10).close()
            except OSError:
                subprocess.run(
                    ["/opt/data/bin/pc-tunnel"],
                    stdin=subprocess.DEVNULL,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    timeout=50,
                    env={**os.environ, "PC_TUNNEL_SECONDS": "40"},
                )
        except (OSError, subprocess.SubprocessError):
            pass
        # Durable watch log: one line per check, survives restarts (JOSA-1894).
        try:
            with open(os.path.join(DIR, "health.json")) as f:
                d = json.load(f)
            watch_path = os.path.join(DIR, "watch.log")
            rotate_log(watch_path)
            with open(watch_path, "a") as f:
                f.write(json.dumps([int(time.time())] + [d[k]["misses"] for k in ("cloudflare", "tailscale")]) + "\n")
        except (OSError, ValueError, KeyError):
            pass
        # Cloudflare route to the Paperclip machine: reads the login greeting only (JOSA-1894).
        try:
            runpy.run_path(os.path.join(DIR, "vm_health.py"), run_name="__main__")
        except Exception as e:
            print("🟡 The Paperclip route check itself failed:", type(e).__name__)
    finally:
        os.close(lock_fd)


if __name__ == "__main__":
    main()
