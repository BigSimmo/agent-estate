"""Relay only a Telegram message id and a tightly parsed command. No signing authority."""
import asyncio
import hashlib
import hmac
import json
import os
import re
import time
import urllib.request

URL = "https://paperclip-cloud.tail24aece.ts.net/_paperclip_chat"
COMMAND = re.compile(r"(?:Paperclip|Accept|Approve) (JOSA-[1-9]\d{0,9})(?: ([a-f0-9]{24}))?", re.I)


def _relay(data):
    encoded = json.dumps(data, separators=(",", ":")).encode()
    mac = hmac.new(os.environ["TELEGRAM_BOT_TOKEN"].encode(),
                   b"paperclip-hint-v1\n" + encoded, hashlib.sha256).hexdigest()
    req = urllib.request.Request(URL, data=encoded, headers={"Content-Type": "application/json", "X-Hint": mac})
    with urllib.request.urlopen(req, timeout=20) as response:
        return json.load(response)["result"]


async def on_message(platform="", source=None, message_id=None, text="", **kwargs):
    source = source or {}
    home = os.environ.get("TELEGRAM_HOME_CHANNEL", "")
    if (platform != "telegram" or not home.isdecimal() or source.get("chat_type") != "dm"
            or str(source.get("user_id")) != home or str(source.get("chat_id")) != home
            or source.get("is_bot") or not str(message_id).isdecimal()):
        return
    match = COMMAND.fullmatch(text)
    if not match:
        return
    request = {"issue": match[1].upper(), "mid": int(message_id), "at": int(time.time()*1000)}
    if match[2]:
        request["answer"] = text
    try:
        # Consume the command before Hermes' 30s fail-open hook deadline.
        # A timed-out request might still commit. Never retry it here.
        result = await asyncio.wait_for(asyncio.to_thread(_relay, request), timeout=23)
    except Exception:
        result = "check-board"
    replies = {"recorded": "Paperclip confirmed acceptance of " + request["issue"] + ".",
               "asked": None,
               "unverified": "No decision recorded. That reply did not match the current request.",
               "not-ready": "No single eligible request is available, or a question is already open."}
    return {"action": "handled", "reply": replies.get(result, "Paperclip acceptance unconfirmed. Check the board before retrying.")}


def register(ctx):
    ctx.register_hook("post_gateway_admission", on_message)
