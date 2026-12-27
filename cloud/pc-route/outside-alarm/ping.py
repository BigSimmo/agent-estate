#!/usr/bin/env python3
"""Dead-man ping. Usage: ping.py hermes-cloud|pc. Silent on success; never prints a URL."""
import json, os, re, stat, sys, time, urllib.request

SECRETS = "/opt/data/secrets/outside-alarm.json"
HEALTH = "/opt/data/cf-route/health.json"
URL_RE = re.compile(r"^https://hc-ping\.com/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")
MAX_AGE = 12 * 60


def send(url):
    """Plain GET, no body, 10s timeout. Raises on failure."""
    with urllib.request.urlopen(urllib.request.Request(url, method="GET"), timeout=10) as r:
        if r.status != 200:
            raise OSError("status %s" % r.status)


def pc_ok(health_path, now):
    try:
        with open(health_path) as f:
            h = json.load(f)
        if not isinstance(h, dict):
            return "health file unreadable"
        ts = [v["checked"] for v in h.values()]
        if not all(isinstance(t, (int, float)) and not isinstance(t, bool) for t in ts):
            return "health file unreadable"
        up = [v for v in h.values() if not v["down"]]
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        return "health file unreadable"
    if not ts or now - min(ts) > MAX_AGE:
        return "health file stale"
    return None if up else "all routes down"


def main(argv, secrets=SECRETS, health=HEALTH, sender=send, now=None):
    if len(argv) != 1 or argv[0] not in ("hermes-cloud", "pc"):
        print("usage: ping.py hermes-cloud|pc")
        return 2
    name = argv[0]
    try:
        fd = os.open(secrets, os.O_RDONLY | os.O_NOFOLLOW)
    except FileNotFoundError:
        return 0
    except OSError:
        print("outside-alarm: secrets file unreadable")
        return 1
    try:
        with os.fdopen(fd, "r") as f:
            st = os.fstat(f.fileno())
            if not stat.S_ISREG(st.st_mode) or stat.S_IMODE(st.st_mode) != 0o600 or st.st_uid != os.getuid():
                print("outside-alarm: secrets file permissions unsafe")
                return 1
            data = json.load(f)
        url = data.get(name) if isinstance(data, dict) else None
    except (OSError, ValueError, AttributeError):
        print("outside-alarm: secrets file unreadable")
        return 1
    if not isinstance(url, str) or not URL_RE.fullmatch(url):
        print("outside-alarm: bad or missing url for %s" % name)
        return 1
    if name == "pc":
        why = pc_ok(health, time.time() if now is None else now)
        if why:
            print("outside-alarm: pc ping withheld (%s)" % why)
            return 1
    try:
        sender(url)
    except Exception:
        print("outside-alarm: ping for %s failed" % name)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
