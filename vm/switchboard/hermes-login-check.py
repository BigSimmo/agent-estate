"""Practice run of the installed Hermes copy: its real code, made-up logins that are about to run out, and a local
stand-in for OpenAI and xAI. Run by test-switchboard-service.ps1 as the answering account, with the copied Python.

usage: python hermes-login-check.py <hermes-answer.py>. Prints one line of JSON.
"""

import base64
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import importlib.util
import json
import os
from pathlib import Path
import sys
import tempfile
import threading
import time


def token(seconds, tag):
    claims = {"exp": int(time.time() + seconds), "tag": tag, "https://api.openai.com/auth": {"chatgpt_account_id": "synthetic"}}
    part = lambda value: base64.urlsafe_b64encode(json.dumps(value).encode()).rstrip(b"=").decode()
    return f"{part({'alg': 'none'})}.{part(claims)}.synthetic"


FRESH = token(864_000, "new")
seen = []
grok_sent = []


class StandIn(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        sent = self.rfile.read(int(self.headers.get("content-length", 0)))
        if self.path == "/grok/responses":
            grok_sent.append(json.loads(sent))
        seen.append((self.path, self.headers.get("authorization") == f"Bearer {FRESH}"))
        if self.path == "/moved/responses":
            self.send_response(307)
            self.send_header("location", f"{url}/elsewhere")
            self.send_header("content-length", "0")
            self.end_headers()
            return
        if self.path == "/token":
            kind, body = "application/json", json.dumps({"access_token": FRESH, "refresh_token": "second"})
        else:
            message = {"id": "m", "type": "message", "role": "assistant", "status": "completed",
                       "content": [{"type": "output_text", "text": "Synthetic answer.", "annotations": []}]}
            response = {"id": "r", "object": "response", "created_at": 1, "model": "m", "status": "completed", "tools": [],
                        "output": [message], "parallel_tool_calls": False, "tool_choice": "auto"}
            event = {"type": "response.completed", "sequence_number": 1, "response": response}
            kind, body = "text/event-stream", f"event: response.completed\ndata: {json.dumps(event)}\n\n"
        self.send_response(200)
        self.send_header("content-type", kind)
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body.encode())


server = ThreadingHTTPServer(("127.0.0.1", 0), StandIn)
threading.Thread(target=server.serve_forever, daemon=True).start()
url = f"http://127.0.0.1:{server.server_port}"
local = Path(tempfile.mkdtemp())
login = local / "hermes" / "auth.json"
login.parent.mkdir()
login.write_text(json.dumps({"version": 1, "active_provider": "openai-codex", "providers": {"openai-codex": {
    "tokens": {"access_token": token(30, "old"), "refresh_token": "first"}, "auth_mode": "chatgpt"}}}))
# Both are written first, because answering turns file changes off for good.
grok_login = local / "hermes-grok" / "auth.json"
grok_login.parent.mkdir()
grok_login.write_text(json.dumps({"version": 1, "active_provider": "xai-oauth", "providers": {"xai-oauth": {
    "tokens": {"access_token": token(30, "old"), "refresh_token": "first", "token_type": "Bearer"},
    "auth_mode": "oauth_device_code", "discovery": {"token_endpoint": f"{url}/token"}}}}))
os.environ["LOCALAPPDATA"] = str(local)
spec = importlib.util.spec_from_file_location("hermes_answer", sys.argv[1])
recipe = importlib.util.module_from_spec(spec)
spec.loader.exec_module(recipe)
root = Path(sys.executable).resolve().parent.parent
sys.path[:0] = [str(root / "app"), str(root / "packages")]
sys.dont_write_bytecode = True
from hermes_cli import auth_codex  # noqa: E402

auth_codex.CODEX_OAUTH_TOKEN_URL = f"{url}/token"
auth_codex.DEFAULT_CODEX_BASE_URL = f"{url}/codex"
auth_codex._codex_base_url = lambda: f"{url}/codex"
answer = recipe.installed_answer("Synthetic question?")
kept = json.loads(login.read_text())["providers"]["openai-codex"]["tokens"]
chatgpt_asked = seen.copy()
seen.clear()

from hermes_cli import auth_xai  # noqa: E402

# Only the addresses change. xAI's own address check would refuse this stand-in.
auth_xai._xai_validate_oauth_endpoint = lambda address, **kwargs: address
auth_xai.DEFAULT_XAI_OAUTH_BASE_URL = recipe.GROK_ENDPOINT = f"{url}/grok"
recipe.GROK_LOGIN_ADDRESSES = {recipe.GROK_ENDPOINT}
auth_xai._xai_oauth_inference_base_url = lambda: f"{url}/grok"
chatgpt_before = login.read_bytes()
grok_answer = recipe.installed_answer("Synthetic question?", grok=True)
grok_kept = json.loads(grok_login.read_text())["providers"]["xai-oauth"]["tokens"]
grok_asked = seen.copy()
seen.clear()
auth_xai.DEFAULT_XAI_OAUTH_BASE_URL = recipe.GROK_ENDPOINT = f"{url}/moved"
recipe.GROK_LOGIN_ADDRESSES = {recipe.GROK_ENDPOINT}
auth_xai._xai_oauth_inference_base_url = lambda: f"{url}/moved"
try:
    recipe.installed_answer("Synthetic question?", grok=True)
    moved = "answered"
except Exception as error:
    moved = getattr(error, "status_code", None)
print(json.dumps({
    "answer": answer, "asked": chatgpt_asked, "renewed": kept == {"access_token": FRESH, "refresh_token": "second"},
    "grok": {"answer": grok_answer, "asked": grok_asked, "moved": moved, "afterMoved": [path for path, _ in seen], "sent": [sorted(body) for body in grok_sent],
             "model": [body.get("model") for body in grok_sent], "stored": [body.get("store") for body in grok_sent],
             "renewed": (grok_kept["access_token"], grok_kept["refresh_token"]) == (FRESH, "second"),
             "apart": login.read_bytes() == chatgpt_before},
}))
