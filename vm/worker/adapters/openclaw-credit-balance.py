#!/usr/bin/env python3
"""Print the ChatGPT account's credit balance, as OpenClaw Cloud sees it: {"credits": 123.4}. Reads only; starts no model run."""
import json
import math
import pathlib
import sys
import time

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))


def credits_from(payload):
    """The one credit balance in a usage.status reply. None or several means the reply changed, so it is refused rather than guessed."""
    found = [b.get("amount") for p in payload.get("providers") or [] for b in p.get("billing") or []
             if b.get("type") == "balance" and b.get("unit") == "credits"]
    if len(found) != 1 or isinstance(found[0], bool) or not isinstance(found[0], (int, float)) or not math.isfinite(found[0]):
        raise ValueError("no single credit balance")
    return found[0]


def main():
    import watchdog_gw
    gw = None
    try:
        gw = watchdog_gw.GW()
        if not gw.connect(time.monotonic() + 25).get("ok"):
            raise ValueError("gateway refused the sign-in")
        reply = gw.call("usage.status", {}, time.monotonic() + 45)
        if not reply.get("ok"):
            raise ValueError("usage.status refused")
        print(json.dumps({"credits": credits_from(reply.get("payload") or {})}))
        return 0
    except Exception as exc:
        # Our own wording only: a library error could carry the address or the token.
        print(json.dumps({"error": str(exc) if type(exc) is ValueError and str(exc) in KNOWN else type(exc).__name__}))
        return 1
    finally:
        if gw is not None:
            gw.close()


KNOWN = {"no single credit balance", "gateway refused the sign-in", "usage.status refused"}

if __name__ == "__main__":
    sys.exit(main())
