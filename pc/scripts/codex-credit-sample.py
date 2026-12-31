"""Read the pinned Codex account's credit balance without a model or reset request."""
import argparse
import hashlib
import json
import math
import os
from pathlib import Path
import subprocess
import threading
import time


def sample(result, pin, started):
    account = result.get("accountId")
    if not account or hashlib.sha256(account.encode()).hexdigest() != pin:
        raise ValueError("account mismatch")
    bucket = result["rateLimitsByLimitId"]["codex"]
    credit = bucket["credits"]
    value = credit["balance"]
    if (bucket.get("limitId") != "codex" or credit.get("unlimited") is not False
            or type(value) not in (str, int, float)):
        raise ValueError("no finite balance")
    amount = float(value)
    if not math.isfinite(amount) or amount < 0 or credit.get("hasCredits") is not (amount > 0):
        raise ValueError("inconsistent balance")
    return {"credits": amount, "observed": started}


def read(exe, pin):
    with subprocess.Popen([exe, "app-server", "--listen", "stdio://"],
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL, text=True, encoding="utf-8",
                          creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0)) as proc:
        timer = threading.Timer(35, proc.kill)
        timer.start()
        try:
            def send(**msg):
                proc.stdin.write(json.dumps(msg) + "\n")
                proc.stdin.flush()

            def request(seq, method, params):
                send(id=seq, method=method, params=params)
                for line in proc.stdout:
                    reply = json.loads(line)
                    if reply.get("id") == seq:
                        return reply["result"]
                raise RuntimeError("no reply")

            request(1, "initialize", {"clientInfo": {"name": "credit_check", "title": "Credit check", "version": "1.0"}})
            send(method="initialized")
            started = int(time.time())
            return sample(request(2, "account/rateLimits/read", {}), pin, started)
        finally:
            try:
                proc.stdin.close()
                proc.wait(timeout=4)
            except (BrokenPipeError, subprocess.TimeoutExpired):
                proc.kill()
            finally:
                timer.cancel()


def main():
    args = argparse.ArgumentParser()
    args.add_argument("--exe", required=True)
    args.add_argument("--pin", required=True)
    args.add_argument("--publish", action="store_true")
    opts = args.parse_args()
    try:
        data = read(opts.exe, opts.pin)
        if opts.publish:
            ssh = Path(os.environ["SystemRoot"]) / "System32/OpenSSH/ssh.exe"
            result = subprocess.run([ssh, "-o", "BatchMode=yes", "-o", "ConnectTimeout=10",
                                     "paperclip-vm", "sudo -n -u paperclip-worker /usr/bin/python3 -I /usr/local/lib/paperclip-direct-credit.py receive"],
                                    input=json.dumps(data), text=True, capture_output=True, timeout=25)
            if result.returncode or result.stdout.strip() != "accepted":
                raise RuntimeError("not confirmed")
        print("published" if opts.publish else "verified")
    except Exception:
        print("credit reading unavailable or delivery unconfirmed")
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
