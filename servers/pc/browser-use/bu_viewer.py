"""One private viewer per Browser Use handover. Never persist a control URL."""
import asyncio
import importlib.util
import json
import math
import os
from pathlib import Path
import secrets
import subprocess
import sys
import time
import urllib.parse
import urllib.request

import bu_session as bu

VIEWER = Path(os.environ.get("LOCALAPPDATA", "")) / "hermes/pc-control/agent-browser-live.py"


def load_viewer():
    spec = importlib.util.spec_from_file_location("agent_browser_live", VIEWER)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def launch(browser, layout):
    base = browser.get("cdpUrl") or ""
    expiry = bu._parse_iso(browser.get("timeoutAt"))
    if not base.startswith("https://") or not browser.get("id") or not expiry or not VIEWER.is_file():
        return None
    # No bearer material on the process command line, disk or phone-link service.
    request = {"id": browser["id"], "base": base.rstrip("/"), "layout": layout,
               "deadline": min(time.time() + 3600, expiry.timestamp())}
    try:
        proc = subprocess.Popen([sys.executable, str(Path(__file__).resolve())],
                                stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                stderr=subprocess.DEVNULL, creationflags=0x08000200)
        proc.stdin.write(json.dumps(request).encode() + b"\n")
        proc.stdin.close()
        with proc.stdout:
            response = proc.stdout.readline(2048).decode().strip()
        if response.startswith("https://browser.joshsimpson.me/p/"):
            return response
    except (OSError, ValueError):
        pass
    return None


def register(port, seconds):
    query = urllib.parse.urlencode({"u": f"http://127.0.0.1:{port}/", "minutes": math.ceil(seconds / 60)})
    with urllib.request.urlopen("http://127.0.0.1:17891/link?" + query, timeout=3) as response:
        url = json.load(response)["phone_url"]
    if url != f"https://browser.joshsimpson.me/p/{port}/":
        raise ValueError("Unexpected phone link")
    return url


def record(bid, turn, state):
    bu._ledger_add(bid, via="bu-viewer", viewer=turn, control=state, handover=state != "returned")
    latest = bu._ledger_read().get(bid, {})
    if latest.get("viewer") != turn or latest.get("control") != state:
        raise OSError("Could not confirm control state")


async def serve(req):
    from aiohttp import web
    mod = load_viewer()
    bid, deadline = req["id"], req["deadline"]
    if deadline <= time.time() or not mod.hop_secret():
        return
    cdp = mod.Cdp(None)
    cdp.remote_base = req["base"]
    stop = asyncio.Event()
    turn = secrets.token_hex(12)
    token = secrets.token_urlsafe(32)
    st = {"mode": "browser-use", "layout": req["layout"], "serve_mode": True,
          "exchange_token_hash": mod.hash_token(token), "human_has_control": True}

    def current():
        entry = bu._ledger_read().get(bid, {})
        return entry.get("viewer") == turn and not entry.get("stopped")

    def handback():
        if not current() or time.time() >= deadline:
            raise web.HTTPGone()
        record(bid, turn, "returned")

    app = mod.build_app(st, cdp, stop, on_return=handback)
    runner = web.AppRunner(app, access_log=None, shutdown_timeout=2)
    try:
        await asyncio.wait_for(cdp.refresh_targets(), 9)
        if not cdp.active_target_id:
            return
        await runner.setup()
        await web.TCPSite(runner, "127.0.0.1", 0).start()
        port = runner.addresses[0][1]
        url = register(port, deadline - time.time())
        record(bid, turn, "human")
        print(url + "#t=" + token, flush=True)
        sys.stdout.close()
        while not stop.is_set() and current() and time.time() < deadline:
            try:
                await asyncio.wait_for(stop.wait(), 1)
            except TimeoutError:
                pass
        if not stop.is_set() and current():
            record(bid, turn, "expired")
        stop.set()
        await asyncio.sleep(.4)
    finally:
        await runner.cleanup()
        if cdp.sess:
            await cdp.sess.close()


if __name__ == "__main__":
    asyncio.run(serve(json.loads(sys.stdin.readline())))

