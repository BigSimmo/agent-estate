#!/usr/bin/env python3
"""Dead-man ping. Usage: ping.py hermes-cloud|pc|paperclip-sweeper. Silent on success; never prints a URL."""
import json, sys, time, urllib.request

SECRETS = "/opt/data/secrets/outside-alarm.json"
HEALTH = "/opt/data/cf-route/health.json"
PREFIX = "https://hc-ping.com/"
MAX_AGE = 12 * 60
PAPERCLIP = "https://paperclip-mcp.joshsimpson.me/api/health"


def send(url):
    """Plain GET, no body, 10s timeout. Raises on failure."""
    with urllib.request.urlopen(urllib.request.Request(url, method="GET"), timeout=10) as r:
        if r.status != 200:
            raise OSError("status %s" % r.status)


def pc_ok(health_path, now):
    try:
        with open(health_path) as f:
            h = json.load(f)
        ts = [v["checked"] for v in h.values()]
        up = [v for v in h.values() if not v["down"]]
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        return "health file unreadable"
    if not ts or now - max(ts) > MAX_AGE:
        return "health file stale"
    return None if up else "all routes down"


def paperclip_ok(url=PAPERCLIP):
    """Paperclip itself must say ok. A sign-in page or an error page does not count."""
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "hermes-cloud-outside-alarm"})
        with urllib.request.urlopen(req, timeout=15) as r:
            body = json.loads(r.read(20000))
            return None if r.status == 200 and body.get("status") == "ok" else "Paperclip not ok"
    except (OSError, ValueError, AttributeError):
        return "Paperclip did not answer"


def main(argv, secrets=SECRETS, health=HEALTH, sender=send, now=None, paperclip=paperclip_ok):
    if len(argv) != 1 or argv[0] not in ("hermes-cloud", "pc", "paperclip-sweeper"):
        print("usage: ping.py hermes-cloud|pc|paperclip-sweeper")
        return 2
    name = argv[0]
    try:
        with open(secrets) as f:
            url = json.load(f).get(name)
    except FileNotFoundError:
        return 0
    except (OSError, ValueError, AttributeError):
        print("outside-alarm: secrets file unreadable")
        return 1
    if not isinstance(url, str) or not url.startswith(PREFIX) or len(url) == len(PREFIX):
        print("outside-alarm: bad or missing url for %s" % name)
        return 1
    if name == "pc":
        why = pc_ok(health, time.time() if now is None else now)
        if why:
            print("outside-alarm: pc ping withheld (%s)" % why)
            return 1
    if name == "paperclip-sweeper":
        why = paperclip()
        if why:
            print("outside-alarm: paperclip ping withheld (%s)" % why)
            return 1
    try:
        sender(url)
    except Exception:
        print("outside-alarm: ping for %s failed" % name)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
