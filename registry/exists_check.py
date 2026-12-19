"""Weekly "does this still exist" check for registry sources (read-only).

Usage: python3 exists_check.py   (prints JSON; uses GITHUB_TOKEN if set)
"""
from datetime import datetime, timezone
import json
import os
import time
import urllib.error
import urllib.request
from urllib.parse import urlparse

import build

TIMEOUT = 10
MIN_INTERVAL = 1.0
API_HOST = "api.github.com"


def default_fetch(method, url, headers, timeout):
    """Return the HTTP status code; raise on network errors."""
    request = urllib.request.Request(url, method=method, headers=headers)
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            return response.status
    except urllib.error.HTTPError as error:
        return error.code


def github_target(source):
    parsed = urlparse(source) if isinstance(source, str) else None
    if not parsed or parsed.scheme != "https" or parsed.hostname != "github.com":
        return None
    parts = [p for p in parsed.path.split("/") if p]
    if len(parts) < 2 or parts[0] != "BigSimmo":
        return None
    repo = parts[1][:-4] if parts[1].endswith(".git") else parts[1]
    return f"https://{API_HOST}/repos/{parts[0]}/{repo}", "GET"


def targets_for(record):
    found = []
    target = github_target(record.get("source"))
    if target:
        found.append(target)
    url = record.get("url")
    if isinstance(url, str) and url.startswith("https://"):
        found.append((url, "HEAD"))
    return found


def run(registry=None, fetch=default_fetch, sleep=time.sleep, clock=time.monotonic, env=None):
    registry = build.load_registry() if registry is None else registry
    env = os.environ if env is None else env
    token = env.get("GITHUB_TOKEN")
    state = {"last": None}
    results = {}  # (method, url) -> ("ok"|"gone"|"unknown", status_or_reason)

    def check(method, url):
        key = (method, url)
        if key in results:
            return results[key]
        if state["last"] is not None:
            wait = MIN_INTERVAL - (clock() - state["last"])
            if wait > 0:
                sleep(wait)
        state["last"] = clock()
        headers = {"User-Agent": "agent-estate-exists-check"}
        if token and urlparse(url).hostname == API_HOST:
            headers["Authorization"] = f"Bearer {token}"
        try:
            status = fetch(method, url, headers, TIMEOUT)
        except Exception as error:  # network failure is never "gone"
            results[key] = ("unknown", f"{type(error).__name__}: {error}")
            return results[key]
        if method == "GET" and status == 200 or method == "HEAD" and 200 <= status < 300:
            results[key] = ("ok", status)
        elif status == 404 and method == "GET" and not token:
            # GitHub answers 404 for private repos without a token: not proof it is gone
            results[key] = ("unknown", "HTTP 404 without token (private repo?)")
        elif status in (404, 410) and (method == "HEAD" or status == 404):
            results[key] = ("gone", status)
        else:
            results[key] = ("unknown", f"HTTP {status}")
        return results[key]

    out = {"checkedAt": datetime.now(timezone.utc).isoformat(timespec="seconds"), "ok": [], "gone": [], "unknown": []}
    for category, records in registry.items():
        for record in records:
            rid = f"{category}:{record.get('id')}"
            outcomes = [(url, check(method, url)) for url, method in targets_for(record)]
            if not outcomes:
                continue
            gone = [(u, r) for u, r in outcomes if r[0] == "gone"]
            unknown = [r for _, r in outcomes if r[0] == "unknown"]
            if gone:
                out["gone"].append({"id": rid, "target": gone[0][0], "status": gone[0][1][1]})
            elif unknown:
                out["unknown"].append({"id": rid, "reason": "; ".join(str(r[1]) for r in unknown)})
            else:
                out["ok"].append(rid)
    return out


def main():
    print(json.dumps(run(), indent=2))


if __name__ == "__main__":
    main()
