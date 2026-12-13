#!/usr/bin/env python3
"""Relay a Paperclip run over an existing authenticated cloud-to-cloud SSH route.

Client: paperclip-hermes-bridge.py --ssh TARGET REQUEST_FILE
Server: paperclip-hermes-bridge.py (fixed SSH command, accepts JSON on stdin)
"""
import json
import re
import runpy
import subprocess
import sys
from pathlib import Path

API_RUN = "/opt/data/bin/api-run"
REMOTE_BRIDGE = "/opt/data/bin/paperclip-hermes-bridge.py"
PLAN = re.compile(r"[A-Za-z0-9-]{1,160}")
RUN = re.compile(r"run_[a-f0-9]{32}")
SSH_TARGET = re.compile(r"(?:[a-zA-Z0-9_.-]+@)?[a-zA-Z0-9][a-zA-Z0-9_.-]*")


def status(run_id):
    # Reuse api-run authentication and parsing, but read only this run's output.
    # api-run's CLI status can fall back to the latest reply in a shared session.
    api = runpy.run_path(API_RUN)
    token = api["read_key"]()
    if not token:
        return 1
    code, body = api["http_json"](
        "GET", f"/v1/runs/{run_id}", headers={"Authorization": f"Bearer {token}"}, timeout=10,
    )
    if code != 200 or not isinstance(body, dict):
        return 1
    print(json.dumps({
        "ok": True,
        "run_id": run_id,
        "status": body.get("status"),
        "reply": api["extract_reply"](body),
    }), flush=True)
    return 0


def run(payload):
    if payload.get("mode") == "status" and RUN.fullmatch(payload.get("run_id", "")):
        return status(payload["run_id"])
    if payload.get("mode") == "run" and PLAN.fullmatch(payload.get("plan_id", "")):
        sys.path.insert(0, str(Path(API_RUN).parent))
        from caller_identity import sign_dispatch_payload

        sender = "Paperclip (CEO dispatch)"
        key = f"plan-{payload['plan_id']}"
        route = payload["route_meta"]
        identity = sign_dispatch_payload(
            sender=sender,
            prompt_text=payload["message"],
            correlation_id=route["correlation_id"],
            idempotency_key=key,
            target="hermes-cloud",
            transport="ssh-api-8642",
        )
        request = {
            "mode": "run",
            "sender": identity["sender"],
            "message": payload["message"],
            "caller_identity": identity,
            "session": payload["session"],
            "idempotency_key": key,
            "wait": False,
            "route_meta": route,
        }
    else:
        return 2

    result = subprocess.run(
        [API_RUN], input=json.dumps(request), capture_output=True, text=True, timeout=27,
    )
    # api-run can emit an admission marker followed by the JSON response.
    response = next(
        (line for line in reversed(result.stdout.splitlines()) if line.startswith("{")), None
    )
    if response is None:
        return 1
    print(response, flush=True)
    return result.returncode


def main(args):
    if len(args) == 3 and args[0] == "--ssh" and SSH_TARGET.fullmatch(args[1]):
        return subprocess.run(
            ["ssh", "-T", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes",
             "-o", "ConnectTimeout=8", args[1], REMOTE_BRIDGE],
            input=Path(args[2]).read_bytes(), stderr=subprocess.DEVNULL, timeout=32,
        ).returncode
    if not args:
        return run(json.load(sys.stdin))
    return 2


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except Exception:
        # Receipt bodies and local errors can contain task data or configuration.
        print('{"ok":false,"error":"guarded_cloud_bridge_failed"}', flush=True)
        sys.exit(1)
