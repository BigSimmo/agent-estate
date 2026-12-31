"""Publish only fresh Codex samples for the existing credit limiter."""
import json
import math
import os
from datetime import datetime, timezone
from pathlib import Path
import sys
import tempfile
import time

ROOT = Path("/var/lib/paperclip-credit")
STOP = Path("/var/lib/paperclip-control/ESTOP")


def validate(data, now):
    if not isinstance(data, dict) or set(data) != {"credits", "observed"}:
        raise ValueError("unexpected fields")
    value, observed = data["credits"], data["observed"]
    if type(value) not in (int, float) or not math.isfinite(value) or value < 0:
        raise ValueError("bad balance")
    if type(observed) is not int or not 0 <= now - observed <= 270:
        raise ValueError("bad time")
    return {"credits": value, "at": datetime.fromtimestamp(observed, timezone.utc).isoformat()}


def save(path, data, mode):
    out = tempfile.NamedTemporaryFile(dir=path.parent, delete=False)
    tmp = Path(out.name)
    try:
        with out:
            out.write(json.dumps(data).encode())
        os.chmod(tmp, mode)
        os.replace(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)


def run(mode, root, now, stream):
    incoming = root / "codex-input.json"
    if mode == "receive":
        raw = stream.read(513)
        if len(raw) > 512:
            raise ValueError("oversize")
        data = json.loads(raw)
        validate(data, now)
        if incoming.exists() and data["observed"] <= json.loads(incoming.read_text())["observed"]:
            raise ValueError("old reading")
        save(incoming, data, 0o600)
        print("accepted")
        return 0
    if mode != "publish":
        raise ValueError("unknown mode")
    try:
        output = validate(json.loads(incoming.read_text()), now)
    except (OSError, ValueError, TypeError, OverflowError):
        output = {"error": "Fresh Codex balance unavailable"}
    save(root / "balance.json", output, 0o644)
    return 3 if "error" in output else 0


if __name__ == "__main__":
    import fcntl
    with (ROOT / "direct.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        try:
            STOP.lstat()
        except FileNotFoundError:
            raise SystemExit(run(sys.argv[1], ROOT, time.time(), sys.stdin))
        raise SystemExit("emergency stop")
