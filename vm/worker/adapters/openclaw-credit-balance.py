#!/usr/bin/env python3
"""Write the ChatGPT account's credit balance, as OpenClaw Cloud sees it, to the file given: {"credits": 123.4, "at": "..."}.

Reads only; starts no model run. Runs as the worker's user, which holds OpenClaw's sign-in, so the job that can pause agents never sees it."""
import json
import math
import os
import pathlib
import sys
import time
from datetime import datetime, timezone

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))


def credits_from(payload):
    """The one credit balance in a usage.status reply. None or several means the reply changed, so it is refused rather than guessed."""
    found = [b.get("amount") for p in payload.get("providers") or [] for b in p.get("billing") or []
             if b.get("type") == "balance" and b.get("unit") == "credits"]
    if len(found) != 1 or isinstance(found[0], bool) or not isinstance(found[0], (int, float)) or not math.isfinite(found[0]):
        raise ValueError("no single credit balance")
    return found[0]


KNOWN = {"no single credit balance", "gateway refused the sign-in", "usage.status refused"}


def read():
    import watchdog_gw
    gw = None
    try:
        gw = watchdog_gw.GW()
        if not gw.connect(time.monotonic() + 25).get("ok"):
            raise ValueError("gateway refused the sign-in")
        reply = gw.call("usage.status", {}, time.monotonic() + 45)
        if not reply.get("ok"):
            raise ValueError("usage.status refused")
        return {"credits": credits_from(reply.get("payload") or {})}
    except watchdog_gw.UpstreamRefused as exc:
        # Keep the refusal actionable without exposing the route or response.
        code = getattr(exc, "status", None)
        if isinstance(code, str) and code in ("401", "403", "429", "503"):
            return {"error": "UpstreamRefused HTTP " + code}
        return {"error": "UpstreamRefused"}
    except Exception as exc:
        # Our own wording only: a library error could carry the address or the token.
        return {"error": str(exc) if str(exc) in KNOWN else type(exc).__name__}
    finally:
        if gw is not None:
            gw.close()


def main():
    if len(sys.argv) != 2 or not sys.argv[1].strip():
        sys.stderr.write("usage: openclaw-credit-balance.py <output-path>\n")
        return 2
    out = {**read(), "at": datetime.now(timezone.utc).isoformat(timespec="seconds")}
    target = pathlib.Path(sys.argv[1])
    tmp = target.with_name(f"{target.name}.{os.getpid()}.tmp")
    try:
        tmp.write_text(json.dumps(out), encoding="utf-8")
        os.replace(tmp, target)
    except BaseException:
        tmp.unlink(missing_ok=True)
        raise
    return 1 if "error" in out else 0


if __name__ == "__main__":
    sys.exit(main())
