#!/usr/bin/env python3
"""OpenClaw task/history helper using the paired DPAPI operator identity (watchdog_gw)."""

import hashlib
import inspect
import json
import os
import pathlib
import re
import sys
import time
import uuid

for _stream in (sys.stdout, sys.stderr):
    if hasattr(_stream, "reconfigure"):
        try:
            _stream.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass

# JOSA-560: on the Linux cloud VM the gateway client (watchdog_gw.py) is deployed beside this file.
CLOUD_CONNECTION_DIR = (pathlib.Path(r"C:\Users\joshs\Tools\OpenClaw\CloudConnection") if sys.platform == "win32"
                        else pathlib.Path(__file__).resolve().parent)
if str(CLOUD_CONNECTION_DIR) not in sys.path:
    sys.path.insert(0, str(CLOUD_CONNECTION_DIR))

import watchdog_gw  # noqa: E402


def emit(payload, exit_code=0, redact_fn=None):
    text = json.dumps(payload, ensure_ascii=False)
    if redact_fn is not None:
        text = redact_fn(text)
    # The adapter reads UTF-8. Redact the original Unicode text first.
    sys.stdout.buffer.write((text + "\n").encode("utf-8", errors="backslashreplace"))
    sys.stdout.buffer.flush()
    raise SystemExit(exit_code)


def safe_name(value):
    cleaned = re.sub(r"[^a-z0-9-]+", "-", str(value or "").lower())
    cleaned = re.sub(r"^-+|-+$", "", cleaned)
    return cleaned[:40]


def get_opt(args, name, default=None):
    for i, item in enumerate(args):
        if item == name and i + 1 < len(args):
            return args[i + 1]
    return default


def parse_int(value, default):
    try:
        return int(value)
    except (TypeError, ValueError):
        return default


def extract_text(msg):
    if not isinstance(msg, dict):
        return ""
    content = msg.get("content")
    if isinstance(content, list):
        parts = [str(p.get("text", "")) for p in content if isinstance(p, dict) and p.get("type") == "text"]
        return "\n".join(parts)
    if content is not None:
        return str(content)
    text = msg.get("text")
    return "" if text is None else str(text)


def unwrap_messages(resp):
    if not isinstance(resp, dict):
        return []
    payload = resp.get("payload")
    if isinstance(payload, dict) and isinstance(payload.get("messages"), list):
        return payload["messages"]
    return []


def message_signature(msg):
    if not isinstance(msg, dict):
        return None
    msg_id = msg.get("id") or msg.get("messageId")
    ts = msg.get("timestamp") or msg.get("createdAt")
    role = msg.get("role")
    text = extract_text(msg)
    return (msg_id, ts, role, text)


def find_new_messages(msgs, before_sigs):
    """Return messages appended after the baseline snapshot, handling window rotation."""
    dict_msgs = [m for m in msgs if isinstance(m, dict)]
    if not before_sigs:
        return dict_msgs
    current_sigs = [message_signature(m) for m in dict_msgs]
    max_overlap = min(len(before_sigs), len(current_sigs))
    for overlap in range(max_overlap, 0, -1):
        if current_sigs[:overlap] == before_sigs[-overlap:]:
            return dict_msgs[overlap:]
    return dict_msgs


def _strip_benign_negations(text):
    cleaned = re.sub(
        r"\b(?:0|zero|no|none|without)\s+(?:errors?|failures?|failed(?:\s+tests?)?|blockers?|missing)\b",
        " ",
        text,
        flags=re.IGNORECASE,
    )
    cleaned = re.sub(
        r"\b(?:not\s+blocked|unblocked|error[- ]free|no\s+longer\s+(?:blocked|failing))\b",
        " ",
        cleaned,
        flags=re.IGNORECASE,
    )
    cleaned = re.sub(
        r"\b(?:fixed|resolved)\s+(?:the\s+)?(?:error|failure|failed\s+test|blocker)\b",
        " ",
        cleaned,
        flags=re.IGNORECASE,
    )
    return cleaned


_BLOCKED_STATUSES = {"blocked", "error", "failed", "refused", "denied"}
_NON_CLOSING_STATUSES = {
    "pending",
    "queued",
    "working",
    "in_progress",
    "started",
    "incomplete",
    "partial",
    "needs_input",
    "needs_clarification",
    "clarification",
    "question",
    "uncertain",
    "waiting",
    "comment_only",
    "timed_out",
    "timeout",
}
_DONE_STATUSES = {"done", "completed", "complete", "succeeded", "success"}

_EXPLICIT_BLOCKED_RE = re.compile(
    r"(?:^|\n)\s*(?:\*\*|[-*]\s*)?(?:status|state)\s*[:=]\s*(?:blocked|error|failed|refused|denied)\b"
    r"|\b(?:is\s+blocked|currently\s+blocked|blocked\s+(?:by|on|due\s+to|waiting\s+for))\b",
    re.IGNORECASE,
)
_REFUSAL_OR_INABILITY_RE = re.compile(
    r"\b(?:i\s+(?:cannot|can't|couldn't|am\s+unable\s+to|will\s+not|won't|must\s+decline|have\s+to\s+decline|refuse\s+to)"
    r"|i(?:'m|\s+am)\s+sorry,?\s+(?:but\s+)?i\s+(?:cannot|can't|couldn't|won't|am\s+unable)"
    r"|sorry,?\s+i\s+(?:cannot|can't|couldn't|am\s+unable)"
    r"|i\s+(?:cannot|can't)\s+help"
    r"|(?:unable|cannot|can't)\s+(?:to\s+)?(?:complete|finish|proceed|verify|access|connect|run|execute|read|write|find|locate|resolve|open|send|save|deploy|check|help)"
    r"|not\s+possible\s+(?:to|without)"
    r"|permission\s+denied|access\s+denied|unauthorized)\b",
    re.IGNORECASE,
)
_ERROR_OR_MISSING_RE = re.compile(
    r"(?:^|\n)\s*(?:error|fatal|exception|traceback|failed|blocked|refusal)\s*:"
    r"|\b(?:failed\s+to|task\s+failed|build\s+failed|tests?\s+failed|command\s+failed|run\s+failed|check\s+failed|request\s+failed|connection\s+failed"
    r"|missing\s+(?:required|file|path|key|token|credentials?|config|env(?:ironment)?(?:\s+var(?:iable)?)?|permission|access|dependency|dependencies|parameter|argument|tool)"
    r"|timed?\s*out|timeout\s+(?:reached|exceeded|waiting)|enoent|econnrefused|etimedout)\b",
    re.IGNORECASE,
)
_CLARIFICATION_RE = re.compile(
    r"\b(?:please\s+(?:clarify|confirm|specify|provide|advise|tell\s+me|let\s+me\s+know)"
    r"|need(?:s)?\s+(?:clarification|confirmation|more\s+(?:info|information|details|context)|your\s+(?:input|reply|answer|confirmation|approval))"
    r"|before\s+i\s+(?:proceed|continue|make\s+changes|edit|run|apply)"
    r"|waiting\s+(?:for|on)\s+(?:your|user|input|confirmation|approval|clarification|reply|response)"
    r"|(?:could|can|would)\s+you\s+(?:please\s+)?(?:clarify|confirm|specify|provide|share|tell)"
    r"|which\s+(?:one|option|file|branch|env|environment|target|repo)\s+(?:should|would|do))\b",
    re.IGNORECASE,
)
_UNCERTAIN_OR_INCOMPLETE_RE = re.compile(
    r"^(?:queued|pending|working|in[_ ]progress|timed[_ ]?out|started)\b"
    r"|\b(?:i(?:'m|\s+am)\s+not\s+sure|not\s+(?:certain|sure)|uncertain|unclear|i\s+don't\s+know|hard\s+to\s+say"
    r"|cannot\s+confirm|can't\s+confirm|unverified|not\s+yet\s+(?:verified|done|complete|completed|finished|implemented|tested)"
    r"|still\s+(?:running|working|in\s+progress|pending|checking|waiting|looking|investigating)|looking\s+into|working\s+on\s+(?:it|this)"
    r"|stand\s+by|one\s+moment|work\s+in\s+progress|\bwip\b"
    r"|haven't\s+finished|have\s+not\s+finished|partially\s+(?:done|complete|completed|finished)"
    r"|partial\s+(?:result|report|status|progress|output)|remaining\s+(?:steps?|tasks?|work|items?)"
    r"|to\s+be\s+(?:completed|continued|finished|verified|determined)|\btbd\b"
    r"|not\s+(?:done|completed?|finished|verified)\s+yet|incomplete|truncated)\b",
    re.IGNORECASE,
)


def _has_question_line(text):
    without_code = re.sub(r"```[\s\S]*?```", "", str(text or ""))
    without_code = re.sub(r"`[^`\n]+`", "", without_code)
    for raw_line in without_code.splitlines():
        line = raw_line.strip()
        if not line or line.startswith(">"):
            continue
        # Ignore URLs with query strings when checking for trailing question marks.
        stripped = re.sub(r"https?://\S+", "", line).strip().rstrip("'\")]*_`~")
        if stripped.endswith("?"):
            return True
    return False


def classify_reply_status(reply_text, stop_reason="", msg=None):
    """Classify an assistant reply so refusals, questions, uncertainty, and errors never auto-close as done."""
    stop = str(stop_reason or "").strip().lower()
    if stop in {"error", "aborted", "refusal", "content_filter"}:
        return "blocked"
    if isinstance(msg, dict) and (msg.get("error") or msg.get("errorMessage")):
        return "blocked"
    if stop in {"length", "max_tokens"}:
        return "incomplete"

    text = str(reply_text or "").strip()
    if not text:
        return "incomplete"

    if text.startswith("{"):
        try:
            inner = json.loads(text)
            if isinstance(inner, dict):
                if inner.get("ok") is False:
                    return "blocked"
                inner_status = str(inner.get("status") or "").strip().lower()
                if inner_status in _BLOCKED_STATUSES:
                    return "blocked"
                if inner_status in _NON_CLOSING_STATUSES:
                    return inner_status
        except Exception:
            pass

    if _EXPLICIT_BLOCKED_RE.search(text) or _REFUSAL_OR_INABILITY_RE.search(text):
        return "blocked"
    cleaned = _strip_benign_negations(text)
    if _ERROR_OR_MISSING_RE.search(cleaned):
        return "blocked"
    if _CLARIFICATION_RE.search(text) or _has_question_line(text):
        return "needs_input"
    if _UNCERTAIN_OR_INCOMPLETE_RE.search(text):
        return "incomplete"
    return "done"


def safe_close(gw):
    if gw is not None:
        try:
            gw.close()
        except Exception:
            pass


def open_gw(deadline=None):
    if deadline is not None:
        try:
            sig = inspect.signature(watchdog_gw.GW)
        except (TypeError, ValueError):
            sig = None
        if sig is not None and ("deadline" in sig.parameters or any(
            p.kind == inspect.Parameter.VAR_KEYWORD for p in sig.parameters.values()
        )):
            return watchdog_gw.GW(deadline=deadline)
    return watchdog_gw.GW()


def connect_with_retry(attempts=3, connect_timeout_s=25.0, backoff_s=1.5, deadline=None):
    """Connect to the OpenClaw gateway via DPAPI identity with bounded retry and clean socket close."""
    last_err = "unknown connect error"
    last_redact = None
    for attempt in range(1, max(1, attempts) + 1):
        if deadline is not None and deadline - time.monotonic() <= 0:
            last_err = "TimeoutError: connect deadline expired"
            break
        g = None
        try:
            step_deadline = time.monotonic() + connect_timeout_s
            if deadline is not None:
                step_deadline = min(deadline, step_deadline)
            g = open_gw(deadline=step_deadline)
            last_redact = g.red
            conn = g.connect(step_deadline)
            if isinstance(conn, dict) and conn.get("ok"):
                return g, conn, last_redact
            last_err = f"connect failed: {conn}"
        except Exception as exc:
            refusal = getattr(watchdog_gw, "UpstreamRefused", None)
            if isinstance(refusal, type) and isinstance(exc, refusal) and str(exc.status) in ("401", "403", "429"):
                safe_close(g)
                return None, {"ok": False, "error": f"upstream refused (HTTP {exc.status})",
                              "upstreamStatus": int(exc.status)}, last_redact
            last_err = f"{type(exc).__name__}: {exc}"
        safe_close(g)
        if attempt < attempts:
            wait = backoff_s * attempt
            if deadline is not None:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    break
                wait = min(wait, remaining)
            if wait > 0:
                time.sleep(wait)
    return None, {"ok": False, "error": last_err}, last_redact


class ReconnectRefused(Exception):
    """Keep a rejected reconnect out of the normal pending/poll path."""


def call_read_with_retry(state, method, params, timeout_s=25.0, attempts=2, deadline=None, reconnect_attempts=2):
    """Run an idempotent read RPC, reconnecting cleanly on transient socket/timeout failure."""
    last_err = None
    for attempt in range(1, max(1, attempts) + 1):
        if deadline is not None and deadline - time.monotonic() <= 0:
            last_err = last_err or "TimeoutError: read deadline expired"
            break
        try:
            call_deadline = time.monotonic() + timeout_s
            if deadline is not None:
                call_deadline = min(deadline, call_deadline)
            resp = state["g"].call(method, params, call_deadline)
            if isinstance(resp, dict) and resp.get("ok"):
                return resp
            last_err = resp
        except Exception as exc:
            last_err = f"{type(exc).__name__}: {exc}"
        if attempt < attempts:
            safe_close(state["g"])
            state["g"] = None
            state["version"] = {}  # it may have dropped because it is being updated
            if deadline is not None:
                remaining = deadline - time.monotonic()
                if remaining <= 2.0:
                    break
                sleep_s = min(1.5, max(0.0, remaining - 2.0))
                if sleep_s > 0:
                    time.sleep(sleep_s)
                g, conn, redact = connect_with_retry(
                    attempts=reconnect_attempts,
                    connect_timeout_s=min(25.0, max(0.5, deadline - time.monotonic())),
                    backoff_s=1.0,
                    deadline=deadline,
                )
            else:
                time.sleep(1.5)
                g, conn, redact = connect_with_retry(attempts=reconnect_attempts, connect_timeout_s=25.0, backoff_s=1.5)
            if redact is not None:
                state["redact"] = redact
            if g is None:
                if "upstreamStatus" in conn:
                    raise ReconnectRefused(conn)
                return conn
            state["g"] = g
            state["boot_at"] = hello_boot_at(conn)
            state["version"] = hello_version(conn)
    return {"ok": False, "error": last_err}


# OpenClaw only logs a plugin that fails to load and then carries on without it, so a missing guard is
# otherwise silent. The gateway's own plugin list is the evidence: "active" means loaded in this process.
REQUIRED_GUARDS = ("josh-estop-guard", "vital-path-guard", "shared-guard")


def guard_check(state, deadline=None):
    """Return {"guardsOk", "guardsMissing"}; guardsOk is None when the gateway gave no usable plugin list."""
    resp = call_read_with_retry(
        state, "plugins.list", {},
        timeout_s=5.0, attempts=2, deadline=deadline, reconnect_attempts=1,
    )
    payload = resp.get("payload") if isinstance(resp, dict) and resp.get("ok") else None
    plugins = payload.get("plugins") if isinstance(payload, dict) else None
    if not isinstance(plugins, list):
        return {"guardsOk": None, "guardsMissing": []}
    states = {}
    for plugin in plugins:
        if isinstance(plugin, dict) and plugin.get("id") in REQUIRED_GUARDS:
            runtime = plugin.get("runtime")
            states.setdefault(plugin["id"], []).append(runtime.get("state") if isinstance(runtime, dict) else None)
    missing = [guard for guard in REQUIRED_GUARDS if states.get(guard) != ["active"]]
    return {"guardsOk": not missing, "guardsMissing": missing}


def hello_version(conn):
    """OpenClaw's own version from the connect reply, as {"serverVersion": ...}, or {} when it gives no usable one."""
    payload = conn.get("payload") if isinstance(conn, dict) else None
    server = payload.get("server") if isinstance(payload, dict) else None
    version = server.get("version") if isinstance(server, dict) else None
    if isinstance(version, str) and re.fullmatch(r"[0-9][0-9A-Za-z.+-]{0,39}", version):
        return {"serverVersion": version}
    return {}


def guard_error(check):
    if check["guardsOk"] is None:
        return "could not confirm that OpenClaw's safety guards are loaded"
    return f"OpenClaw safety guards not loaded: {', '.join(check['guardsMissing'])}"


WAIT_HISTORY_LIMIT = 100
# A run that has produced nothing new for longer than the longest single tool call (2 h exec
# limit) plus margin is treated as gone, even when the gateway cannot report a restart.
STALE_RUN_SECONDS = 9000


def find_number(obj, key, depth=0):
    """Return the first numeric value stored under `key` anywhere in a nested response."""
    if depth > 6:
        return None
    if isinstance(obj, dict):
        val = obj.get(key)
        if isinstance(val, (int, float)) and not isinstance(val, bool):
            return float(val)
        for v in obj.values():
            found = find_number(v, key, depth + 1)
            if found is not None:
                return found
    elif isinstance(obj, list):
        for v in obj:
            found = find_number(v, key, depth + 1)
            if found is not None:
                return found
    return None


def hello_boot_at(conn):
    """Gateway start time (epoch seconds) from the connect reply's snapshot.uptimeMs, or None.

    The live gateway (2026.11.10) reports uptime only in the hello frame; health/status carry none.
    """
    payload = conn.get("payload") if isinstance(conn, dict) else None
    snapshot = payload.get("snapshot") if isinstance(payload, dict) else None
    uptime_ms = find_number(snapshot, "uptimeMs") if isinstance(snapshot, dict) else None
    if uptime_ms is not None and uptime_ms >= 0:
        return time.time() - uptime_ms / 1000.0
    return None


def gateway_started_at(state):
    """Wall-clock epoch seconds when the gateway process started, or None if it can't tell."""
    if state.get("boot_at") is not None:
        return state["boot_at"]
    for method in ("health", "status"):
        try:
            resp = state["g"].call(method, {}, time.monotonic() + 15)
        except Exception:
            continue
        uptime_ms = find_number(resp, "uptimeMs")
        if uptime_ms is not None and uptime_ms >= 0:
            return time.time() - uptime_ms / 1000.0
    return None


def message_epoch(msg):
    """Best-effort epoch seconds for a history message (ms or s numbers, or ISO text)."""
    for key in ("timestamp", "createdAt", "ts"):
        val = msg.get(key) if isinstance(msg, dict) else None
        if isinstance(val, (int, float)) and not isinstance(val, bool):
            return val / 1000.0 if val > 1e11 else float(val)
        if isinstance(val, str) and val:
            try:
                from datetime import datetime
                return datetime.fromisoformat(val.replace("Z", "+00:00")).timestamp()
            except ValueError:
                continue
    return None


def run_looks_dead(state, new_msgs, started_at):
    """True when the run can no longer finish: the gateway restarted after it began, or it is stale."""
    if not started_at:
        return None
    times = [t for t in (message_epoch(m) for m in (new_msgs or [])) if t]
    last_activity = max(times) if times else started_at
    boot = gateway_started_at(state)
    # A restart kills the run unless something (e.g. task auto-resume) carried it on afterwards.
    if boot is not None and boot > started_at + 5 and last_activity < boot:
        return "gateway_restarted"
    if time.time() - last_activity > STALE_RUN_SECONDS:
        return "stale"
    return None


RUN_MARKER_RE = re.compile(r"^(?:\[From [^\]\r\n]*\] )?\[run:([a-z0-9-]+)\](?:\s|$)")


def owns_run_message(msg, token):
    marker = RUN_MARKER_RE.match(extract_text(msg)) if msg.get("role") == "user" else None
    return marker is not None and marker[1] == token


def select_run_messages(msgs, token):
    dict_msgs = [m for m in msgs if isinstance(m, dict)]
    for idx in range(len(dict_msgs) - 1, -1, -1):
        if dict_msgs[idx].get("role") == "user":
            # Only the latest user turn can own the tail.
            return dict_msgs[idx + 1:] if owns_run_message(dict_msgs[idx], token) else None
    return None


def chat_run_id(session_key, token):
    # The gateway also uses chat.send's key as its run ID, including in its global dedupe cache.
    return hashlib.sha256(f"paperclip-openclaw:{session_key}:{token}".encode()).hexdigest()


def scoped_history(resp, session_key):
    payload = resp.get("payload") if isinstance(resp, dict) and resp.get("ok") else None
    if isinstance(payload, dict) and payload.get("sessionKey", session_key) == session_key:
        return payload
    return None


MAX_REPLY_BYTES = 120_000


def cap_reply_utf8(text, max_bytes=MAX_REPLY_BYTES):
    """Cap reply text by UTF-8 byte length on a character boundary without splitting code points."""
    raw = str(text or "")
    encoded = raw.encode("utf-8")
    if len(encoded) <= max_bytes:
        return raw, False
    return encoded[:max_bytes].decode("utf-8", errors="ignore"), True


def emit_scrolled_out_reply(state, session_key, run_id, token, history, msgs):
    """The run's opening message is no longer in the history window: ask the gateway about the run by its ID.

    Emits the finished reply or the run's failure. Otherwise returns "live" when the gateway says the run is
    still going, "known" when it finished without a usable reply, and "" when it can't say.
    """
    if not state.get("agent_wait"):
        return ""
    result = call_read_with_retry(state, "agent.wait", {"runId": run_id, "timeoutMs": 0}, timeout_s=2.0, attempts=1)
    terminal = result.get("payload") if isinstance(result, dict) and result.get("ok") else None
    if not isinstance(terminal, dict) or terminal.get("runId") != run_id:
        return ""
    status = terminal.get("status")
    info = history.get("sessionInfo")
    active = isinstance(info, dict) and info.get("hasActiveRun") is True
    if status == "error" or (status == "timeout" and terminal.get("endedAt") is not None):
        if active:
            return "live"  # as in poll_for_final, don't report a failure while the chat is still working
        emit({"ok": False, "sessionKey": session_key, "runToken": token,
              "gatewayError": True, "status": "blocked", "error": f"gateway run ended with status {status}"},
             1, state["redact"])
    if status != "ok":
        # A timeout with no end time can also mean the gateway has never heard of the run.
        return "live" if status == "pending" else ""
    if terminal.get("yielded") is True or active:
        return "live"
    snapshot = terminal.get("terminalReply")
    text = snapshot.get("text") if isinstance(snapshot, dict) and snapshot.get("disposition") == "visible" else None
    if not isinstance(text, str) or not text.strip():
        return "known"
    # The gateway caps this reply at 4,096 UTF-16 units; a shorter one ending in "…" is the agent's own text.
    cut = text.endswith("…") and len(text.encode("utf-16-le", "surrogatepass")) // 2 >= 4095
    reply, stop, row = text, "stop", None
    for msg in reversed([m for m in msgs if isinstance(m, dict) and m.get("role") == "assistant"]):
        full = extract_text(msg).strip()
        longer = (cut and full.startswith(text[:-1].lstrip())
                  and len(full.encode("utf-16-le", "surrogatepass")) > 8192)
        if longer or (not cut and full == text.strip()):
            msg_stop = str(msg.get("stopReason") or msg.get("stop_reason") or "").strip().lower()
            if "tool" in msg_stop:
                continue
            reply, stop, row, cut = full, msg_stop or "stop", msg, False
            break
    # The gateway shortens long replies. Without the full text, never let the shortened one close a task.
    reply_capped, reply_truncated = cap_reply_utf8(reply)
    failed = bool(row and (row.get("error") or row.get("errorMessage")))
    payload = {"ok": True, "sessionKey": session_key, "runToken": token, "model": row.get("model") if row else None,
               "status": "incomplete" if cut else classify_reply_status(reply, stop_reason=stop, msg=row),
               "stopReason": "length" if cut else "error" if failed else stop, "reply": reply_capped}
    if cut or reply_truncated:
        payload["truncated"] = True
    emit(payload, 0, state["redact"])


def poll_for_final(state, session_key, select_new, wait_s, token, history_limit=WAIT_HISTORY_LIMIT, started_at=None,
                   unconfirmed=False):
    """Poll the run's chat history for a confirmed reply or a stable reply on older gateways.

    Emits {pending: true, runToken} when the wait budget ends first; the run keeps going on
    the gateway and a later `wait --token` call can pick it up without resending the task.
    """
    state["token"] = token
    deadline = time.monotonic() + wait_s
    candidate = None
    stable_since = 0.0
    last_window = []
    run_id = chat_run_id(session_key, token)
    seen = False
    live = False  # the gateway's latest word, by exact run ID, that a run missing from the chat is going

    params = {"sessionKey": session_key, "limit": history_limit}
    while time.monotonic() < deadline:
        time.sleep(3)
        poll = call_read_with_retry(state, "chat.history", params, timeout_s=25.0, attempts=2)
        history = scoped_history(poll, session_key)
        if history is None:
            last_window = []
            candidate = None
            continue
        msgs = unwrap_messages(poll)
        new_msgs = select_new(msgs)
        live = False
        if new_msgs is not None or any(owns_run_message(m, token) for m in msgs if isinstance(m, dict)):
            seen = True
        else:
            answer = emit_scrolled_out_reply(state, session_key, run_id, token, history, msgs)
            seen, live = seen or bool(answer), answer == "live"
        if new_msgs is None:
            # Compaction may hide a live run. Keep polling without a stall
            # signature or a stale candidate that could trigger a resend.
            last_window = []
            candidate = None
            continue
        if not new_msgs:
            candidate = None
            continue
        last_window = new_msgs
        last_msg = new_msgs[-1]
        if last_msg.get("role") == "custom":
            err_text = extract_text(last_msg).strip()
            if err_text:
                emit({"ok": False, "sessionKey": session_key, "runToken": token, "gatewayError": True, "error": err_text[:2000]}, 1, state["redact"])
        if last_msg.get("role") != "assistant":
            candidate = None
            continue
        stop = str(last_msg.get("stopReason") or last_msg.get("stop_reason") or "").strip().lower()
        if "tool" in stop:
            candidate = None
            continue
        reply_text = extract_text(last_msg)
        if not reply_text.strip():
            candidate = None
            if stop in {"error", "aborted", "refusal", "content_filter"} or last_msg.get("error") or last_msg.get("errorMessage"):
                err_detail = str(last_msg.get("errorMessage") or last_msg.get("error") or stop or "assistant error").strip()
                emit(
                    {
                        "ok": False,
                        "sessionKey": session_key,
                        "runToken": token,
                        "gatewayError": True,
                        "status": "blocked",
                        "model": last_msg.get("model"),
                        "error": err_detail[:2000],
                    },
                    1,
                    state["redact"],
                )
            continue
        session_info = history.get("sessionInfo")
        if isinstance(session_info, dict) and session_info.get("hasActiveRun") is True:
            candidate = None
            continue
        marker = message_signature(last_msg)
        confirmed = False
        if state.get("agent_wait") and stop in {"stop", "end_turn"}:
            # A turn may settle before its final row reaches history. Use the exact
            # run's full short reply as confirmation and recheck current ownership.
            result = call_read_with_retry(state, "agent.wait", {"runId": run_id, "timeoutMs": 0},
                                          timeout_s=2.0, attempts=1)
            terminal = result.get("payload") if result.get("ok") else None
            if isinstance(terminal, dict):
                status = terminal.get("status")
                if terminal.get("runId") != run_id or status == "pending" or terminal.get("yielded") is True:
                    candidate = None
                    continue
                if status == "error" or (status == "timeout" and terminal.get("endedAt") is not None):
                    emit({"ok": False, "sessionKey": session_key, "runToken": token,
                          "gatewayError": True, "status": "blocked", "error": f"gateway run ended with status {status}"},
                         1, state["redact"])
                snapshot = terminal.get("terminalReply")
                if status == "ok" and isinstance(snapshot, dict):
                    if snapshot.get("disposition") != "visible":
                        candidate = None
                        continue
                    text = snapshot.get("text")
                    if not isinstance(text, str) or not text:
                        candidate = None
                        continue
                    reply = reply_text.strip()
                    preview = text.endswith("…")
                    text_units = len(text.encode("utf-16-le", "surrogatepass")) // 2
                    # A capped snapshot cannot prove a long reply is complete, but it can
                    # rule out stale history or a history row that is itself just the preview.
                    exact = reply == text and (not preview or text_units < 4095)
                    matching_long_reply = (preview and reply.startswith(text[:-1])
                                           and len(reply.encode("utf-16-le", "surrogatepass")) > 8192)
                    if not exact and not matching_long_reply:
                        candidate = None
                        continue
                    if exact and not preview and text_units < 4096:
                        fresh = call_read_with_retry(state, "chat.history", params, timeout_s=2.0, attempts=1)
                        fresh_history = scoped_history(fresh, session_key)
                        latest = select_new(unwrap_messages(fresh)) if fresh_history is not None else None
                        fresh_info = fresh_history.get("sessionInfo") if fresh_history else None
                        if (not latest or latest[-1] != last_msg
                                or (isinstance(fresh_info, dict) and fresh_info.get("hasActiveRun") is True)):
                            last_window = latest or []
                            candidate = None
                            continue
                        confirmed = True
        now = time.monotonic()
        if marker != candidate:
            candidate = marker
            stable_since = now
        if confirmed or now - stable_since >= 12.0:
            reply_status = classify_reply_status(reply_text, stop_reason=stop, msg=last_msg)
            reply_capped, reply_truncated = cap_reply_utf8(reply_text)
            payload = {
                "ok": True,
                "sessionKey": session_key,
                "runToken": token,
                "model": last_msg.get("model"),
                "status": reply_status,
                "stopReason": "error" if last_msg.get("error") or last_msg.get("errorMessage") else stop,
                "reply": reply_capped,
            }
            if reply_truncated:
                payload["truncated"] = True
            emit(payload, 0, state["redact"])

    if unconfirmed and not seen:
        # Nothing shows this dispatch was ever accepted. Say so, instead of waiting for a run that may not
        # exist. It isn't proof that nothing was sent, so this never carries notSent.
        poll = call_read_with_retry(state, "chat.history", params, timeout_s=25.0, attempts=2)
        history = scoped_history(poll, session_key)
        if history is not None:
            info = history.get("sessionInfo")
            active = isinstance(info, dict) and info.get("hasActiveRun") is True
            owned = any(owns_run_message(m, token) for m in unwrap_messages(poll) if isinstance(m, dict))
            if not active and not owned:
                emit({"ok": False, "unconfirmed": True, "status": "blocked", "sessionKey": session_key, "runToken": token,
                      "error": "no sign that OpenClaw accepted this dispatch; nothing was resent"}, 1, state["redact"])

    extra = {}
    if started_at:
        # Re-attach only: before reporting "still running", make sure the run can still finish.
        last = None
        poll = call_read_with_retry(state, "chat.history", params, timeout_s=25.0, attempts=2)
        history = scoped_history(poll, session_key)
        history_ok = history is not None
        if history_ok:
            session_info = history.get("sessionInfo")
            session_active = isinstance(session_info, dict) and session_info.get("hasActiveRun") is True
            fresh = unwrap_messages(poll)
            last = select_new(fresh)
            live = live and last is None
            if last is None and not live:
                extra = {"tokenMissing": True, "hasActiveRun": session_active}
            # Never reuse a stale progress signature after losing the token.
            last_window = last or []
        # Tells the wrapper whether this wait really saw the run, or only failed to read it.
        extra["historyRead"] = history_ok or bool(last_window)
        # Only judge the run from a successful, fresh read; on a failed read stay pending.
        # Run run_looks_dead() even when select_new() returns None so a restart or inactive stale run is detected,
        # but preserve pending when fresh hasActiveRun=true contradicts the missing-history stale heuristic.
        reason = run_looks_dead(state, last, started_at) if history_ok else None
        if reason and last is None:
            if live or (reason == "stale" and session_active):
                reason = None
            elif session_active:
                # After a restart, an active chat counts only if something was written in it since.
                boot = gateway_started_at(state)
                if boot is not None and any((message_epoch(m) or 0) > boot for m in fresh if isinstance(m, dict)):
                    reason = None
        if reason:
            emit({"ok": False, "lost": True, "reason": reason, "sessionKey": session_key, "runToken": token,
                  "error": f"run can no longer finish ({reason})"}, 1, state["redact"])
    emit({"ok": False, "pending": True, "sessionKey": session_key, "runToken": token,
          "error": f"no final reply within {wait_s}s", **progress_marker(last_window), **extra}, 1, state["redact"])


YIELDED_RE = re.compile(r'"status"\s*:\s*"yielded"', re.IGNORECASE)


def progress_marker(window):
    """What the run's chat ended on, so the wrapper can spot a run that stopped moving.

    lastSig changes whenever anything new lands in the chat; yielded means the agent handed
    the turn to a background command and is waiting for an exit wake (which OpenClaw does not
    always deliver, e.g. for `nohup ... &`).
    """
    if not window:
        return {}
    last = window[-1]
    sig = json.dumps(message_signature(last), ensure_ascii=False, default=str)
    text = extract_text(last) or ""
    out = {
        "lastSig": hashlib.sha256(sig.encode("utf-8")).hexdigest()[:16],
        "lastYielded": bool(YIELDED_RE.search(text)),
        "windowSize": len(window),
    }
    # The yielded tool result says how long the command may still run ("times out in 27m29s");
    # past that point its exit wake can no longer come, so the wrapper may safely recover.
    if out["lastYielded"]:
        m = TIMES_OUT_RE.search(text)
        at = message_epoch(last)
        if m and at is not None:
            secs = int(m.group(1) or 0) * 3600 + int(m.group(2) or 0) * 60 + int(m.group(3) or 0)
            out["yieldDeadline"] = int(at + secs)
    return out


TIMES_OUT_RE = re.compile(r"times out in\s+(?:(\d+)h\s*)?(?:(\d+)m\s*)?(?:(\d+)s)?", re.IGNORECASE)


ARCHIVED_RE = re.compile(r"\bis archived\b|\bsession[^\n]{0,80}\barchived\b", re.IGNORECASE)
ARCHIVED_FALLBACKS = 5


def is_archived_error(res):
    """True when the gateway refused because the chat session is archived."""
    try:
        text = res if isinstance(res, str) else json.dumps(res, default=str)
    except Exception:
        text = str(res)
    return bool(ARCHIVED_RE.search(text or ""))


def archived_fallback_slugs(session_slug, token=None):
    """The task's own chat first, then deterministic follow-on chats, then one chat unique to this run.

    OpenClaw archives a task chat about a second after each turn ends, so every later run of the
    same task finds its chat archived; the unique last chat means the chain can never run out.
    """
    base = re.sub(r"-(?:r\d+|u[0-9a-f]+)$", "", session_slug)
    slugs = [session_slug]
    for n in range(2, 2 + ARCHIVED_FALLBACKS):
        suffix = f"-r{n}"
        # Keep room for the whole suffix within safe_name's 40 chars, and no hyphen before it.
        head = base[: 40 - len(suffix)].rstrip("-") or "pc"
        cand = safe_name(f"{head}{suffix}")
        if cand and cand not in slugs:
            slugs.append(cand)
    unique = re.sub(r"[^0-9a-f]", "", str(token or "").lower())[:8]
    if unique:
        suffix = f"-u{unique}"
        head = base[: 40 - len(suffix)].rstrip("-") or "pc"
        cand = safe_name(f"{head}{suffix}")
        if cand and cand not in slugs:
            slugs.append(cand)
    return slugs


def pending_root():
    root = os.getenv("PAPERCLIP_OPENCLAW_PENDING_DIR")
    if root:
        return pathlib.Path(root)
    return pathlib.Path(os.getenv("LOCALAPPDATA") or pathlib.Path.home()) / "paperclip/openclaw-pending"


def admission_path(token):
    # Original and returned slugs must resolve to the same reservation.
    return pending_root() / "admissions" / hashlib.sha256(token.encode()).hexdigest()


PIN_STATES = ("reserved", "sent", "refused")


def pin_chat(path, session, slug, first, status="reserved"):
    """Record what is known about a dispatch: reserved (about to send), sent (accepted) or refused.

    Only the process that won O_EXCL may advance the record; later writes replace it in one step.
    """
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    target = path if first else path.with_name(f"{path.name}.{uuid.uuid4().hex}")
    try:
        with os.fdopen(os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w", encoding="ascii") as stream:
            stream.write(f"{session}\n{slug}\n{status}\n")
            stream.flush()
            os.fsync(stream.fileno())
        if not first:
            os.replace(target, path)
    except FileExistsError:
        raise
    except OSError:
        try:
            target.unlink(missing_ok=True)
        except OSError:
            pass
        raise


def note_pin(path, session, slug, status):
    """Best effort after the send: a record left at "reserved" only means "not confirmed"."""
    try:
        pin_chat(path, session, slug, False, status)
    except OSError:
        pass


def bound_chat(path, session):
    """Return (slug, status) for a recorded dispatch, or (None, None) when there is no record."""
    try:
        with path.open(encoding="ascii") as stream:
            record = stream.read(100)
    except FileNotFoundError:
        return None, None
    original, slug, status, end = (record.split("\n") + [""] * 4)[:4]
    suffix = re.search(r"-u([0-9a-f]{1,8})$", slug)
    # A name cut at 40 characters can end in a hyphen, so check its shape rather than cleaning it again.
    if (not re.fullmatch(r"[a-z0-9-]{1,40}", original) or session not in (original, slug)
            or status not in PIN_STATES or end or record.count("\n") != 3
            or slug not in archived_fallback_slugs(original, suffix[1] if suffix else None)):
        raise ValueError("incomplete OpenClaw admission, reconcile before retrying")
    return slug, status


def task_checkpoint(source, session):
    """Persist only the last admitted chat slug, never task content or replies."""
    issue = os.getenv("PAPERCLIP_TASK_ID") or os.getenv("PAPERCLIP_ISSUE_ID")
    agent = os.getenv("PAPERCLIP_AGENT_ID")
    if not issue or not agent:
        return None, None
    key = hashlib.sha256(json.dumps([source, agent, issue, session]).encode()).hexdigest()
    path = pending_root() / "chats" / key
    try:
        with path.open(encoding="ascii") as stream:
            slug = stream.read(41)
        # Accept only slugs the fallback chain could have created for this task.
        suffix = re.search(r"-u([0-9a-f]{1,8})$", slug)
        if slug in archived_fallback_slugs(session, suffix[1] if suffix else None):
            return path, slug
    except (OSError, UnicodeError):
        pass
    return path, None


def save_checkpoint(path, slug):
    if not path:
        return
    tmp = path.with_name(uuid.uuid4().hex)
    try:
        path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        with os.fdopen(os.open(tmp, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), "w", encoding="ascii") as stream:
            stream.write(slug)
        tmp.replace(path)
    except OSError:
        # A cache failure after admission must never fail the send.
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass


def record_session_choice(path, slug):
    """Best effort: tell the wrapper which chat took the run, even if it later kills us."""
    if not path:
        return
    try:
        pathlib.Path(path).write_text(slug, encoding="utf-8")
    except OSError:
        pass


def main():
    args = sys.argv[1:]
    if not args or args[0] not in ("send", "history", "wait", "guards"):
        emit({"ok": False, "error": 'usage: send "<text>" [--from name] [--session name] [--wait s] [--token t] | history --session name | wait --session name --token t [--wait s] | guards'}, 1)

    mode = args[0]
    from_slug = safe_name(get_opt(args, "--from", "pc")) or "pc"
    session_slug = safe_name(get_opt(args, "--session", from_slug)) or "pc"
    session_key = f"agent:main:peer-{session_slug}"

    state = {"g": None, "redact": None, "token": None, "version": {}}
    send_succeeded = False
    unconfirmed = False
    try:
        options = args[2:] if mode == "send" else args[1:]
        token = safe_name(get_opt(options, "--token", ""))
        if mode == "send":
            # Only a new wrapper dispatch supplies --fresh-dispatch. Old callers
            # presenting --token might be retrying a pre-upgrade admission.
            legacy = "--token" in options and "--fresh-dispatch" not in options
            if "--token" in options and (not token or options.count("--token") != 1):
                raise ValueError("ambiguous dispatch identity")
            token = token or uuid.uuid4().hex[:16]
            admission = admission_path(token)
            pinned, pin_status = bound_chat(admission, session_slug)
            if legacy or pinned:
                # Never send a retry, even if the gateway forgot the acknowledgement.
                mode = "wait"
                unconfirmed = pin_status != "sent"
                session_key = f"agent:main:peer-{pinned or session_slug}"
                if pinned:
                    record_session_choice(get_opt(args, "--session-out", ""), pinned)
        elif mode == "wait" and token:
            try:
                pinned, pin_status = bound_chat(admission_path(token), session_slug)
            except (OSError, ValueError):
                pinned, pin_status = None, None  # an unreadable record proves nothing: wait as asked
            if pinned:
                session_key = f"agent:main:peer-{pinned}"
                unconfirmed = pin_status != "sent"
        guard_deadline = time.monotonic() + 34.0 if mode == "guards" else None
        if mode == "guards":
            g, conn, redact = connect_with_retry(attempts=1, connect_timeout_s=25.0, backoff_s=0.0, deadline=guard_deadline)
        else:
            g, conn, redact = connect_with_retry(attempts=3, connect_timeout_s=25.0, backoff_s=1.5)
        state["g"] = g
        state["redact"] = redact
        state["boot_at"] = hello_boot_at(conn)
        state["version"] = hello_version(conn)
        if g is None:
            emit(
                {
                    "ok": False,
                    "sessionKey": session_key,
                    **({"notSent": True} if mode == "send" else {}),
                    **({"upstreamStatus": conn["upstreamStatus"]} if "upstreamStatus" in conn else {}),
                    "error": f"gateway connect failed: {conn.get('error')}",
                },
                1,
                state["redact"],
            )
        hello = conn.get("payload")
        features = hello.get("features") if isinstance(hello, dict) else None
        methods = features.get("methods") if isinstance(features, dict) else None
        state["agent_wait"] = isinstance(methods, list) and "agent.wait" in methods

        if mode == "guards":
            check = guard_check(state, deadline=guard_deadline)
            ok = check["guardsOk"] is True
            emit({"ok": ok, **check, **state["version"], **({} if ok else {"error": guard_error(check)})}, 0 if ok else 1, state["redact"])

        if mode == "history":
            limit = max(1, min(parse_int(get_opt(args, "--limit", "6"), 6), 100))
            hist = call_read_with_retry(state, "chat.history", {"sessionKey": session_key, "limit": limit}, timeout_s=25.0, attempts=2)
            if not isinstance(hist, dict) or not hist.get("ok"):
                emit({"ok": False, "sessionKey": session_key, "error": f"history failed: {hist}"}, 1, state["redact"])
            msgs = unwrap_messages(hist)
            emit({
                "ok": True,
                "sessionKey": session_key,
                "messages": [
                    {
                        "role": m.get("role"),
                        "model": m.get("model"),
                        "text": extract_text(m)[:2000],
                    }
                    for m in msgs
                    if isinstance(m, dict)
                ],
            }, 0, state["redact"])

        if mode == "wait":
            # Re-attach to a run started earlier (same session, same run token) without resending.
            if not token:
                emit({"ok": False, "sessionKey": session_key, "error": "wait needs --token"}, 1, state["redact"])
            wait_s = max(10, min(parse_int(get_opt(args, "--wait", "180"), 180), 780))
            started_raw = get_opt(args, "--started-at", "")
            try:
                started_at = float(started_raw) if started_raw else None
            except ValueError:
                started_at = None
            poll_for_final(state, session_key, lambda msgs: select_run_messages(msgs, token), wait_s, token,
                           history_limit=WAIT_HISTORY_LIMIT, started_at=started_at, unconfirmed=unconfirmed)

        task_text = args[1] if len(args) > 1 else ""
        if not task_text or task_text.startswith("--"):
            emit({"ok": False, "sessionKey": session_key, "notSent": True, "error": "no task text"}, 1, state["redact"])

        wait_s = max(10, min(parse_int(get_opt(args, "--wait", "180"), 180), 780))
        body = f"[From {from_slug} via Paperclip DPAPI route] [run:{token}] {task_text}"
        checkpoint, previous = task_checkpoint(from_slug, session_slug)
        candidates = archived_fallback_slugs(session_slug, token)
        if previous:
            candidates = [previous] + [slug for slug in candidates if slug != previous]
        first_pin = True
        for candidate in candidates:
            session_key = f"agent:main:peer-{candidate}"
            hist_before = call_read_with_retry(state, "chat.history", {"sessionKey": session_key, "limit": WAIT_HISTORY_LIMIT}, timeout_s=25.0, attempts=2)
            if not isinstance(hist_before, dict) or not hist_before.get("ok"):
                if is_archived_error(hist_before):
                    continue
                emit({"ok": False, "sessionKey": session_key, "notSent": True, "error": f"baseline history failed: {hist_before}"}, 1, state["redact"])
            if scoped_history(hist_before, session_key) is None:
                emit({"ok": False, "sessionKey": session_key, "notSent": True, "error": "baseline history did not match the requested session"}, 1, state["redact"])
            before_msgs = [m for m in unwrap_messages(hist_before) if isinstance(m, dict)]
            try:
                pin_chat(admission, session_slug, candidate, first_pin)
            except FileExistsError:
                raise  # another process holds this dispatch and may be sending it
            except OSError as exc:
                # Every earlier chat refused as archived, so nothing has gone out.
                emit({"ok": False, "sessionKey": session_key, "notSent": True, "status": "blocked",
                      "error": f"could not record the dispatch before sending: {type(exc).__name__}"}, 1, state["redact"])
            first_pin = False
            if any(owns_run_message(msg, token) for msg in before_msgs):
                # A caller retry may arrive after the original turn was admitted or archived.
                # Reattach to that turn without sending the task into a follow-on session.
                before_sigs = []
                send_succeeded = True
                note_pin(admission, session_slug, candidate, "sent")
                record_session_choice(get_opt(args, "--session-out", ""), candidate)
                break
            before_sigs = [message_signature(m) for m in before_msgs]
            message = body
            if previous and candidate != previous:
                message += (f"\nPrevious task chat: peer-{previous}. Check the task's recorded progress "
                            "before repeating work.")
            send_res = state["g"].call(
                "chat.send",
                {
                    "sessionKey": session_key,
                    "message": message,
                    "deliver": False,
                    "idempotencyKey": chat_run_id(session_key, token),
                },
                time.monotonic() + 30,
            )
            if isinstance(send_res, dict) and send_res.get("ok"):
                send_succeeded = True
                note_pin(admission, session_slug, candidate, "sent")
                record_session_choice(get_opt(args, "--session-out", ""), candidate)
                if previous != candidate:
                    save_checkpoint(checkpoint, candidate)
                break
            if is_archived_error(send_res):
                continue
            note_pin(admission, session_slug, candidate, "refused")
            emit({"ok": False, "sessionKey": session_key, "error": f"send failed: {send_res}"}, 1, state["redact"])
        else:
            emit({"ok": False, "sessionKey": session_key, "archived": True, "notSent": True,
                  "error": f"every follow-on chat for {session_slug} is archived"}, 1, state["redact"])
        state["token"] = token

        poll_for_final(state, session_key,
                       lambda msgs: select_run_messages(find_new_messages(msgs, before_sigs), token),
                       wait_s, token)
    except SystemExit:
        raise
    except ReconnectRefused as exc:
        payload = {**exc.args[0], "sessionKey": session_key}
        if mode == "send" and not send_succeeded:
            payload["notSent"] = True
        emit(payload, 1, state["redact"])
    except Exception as exc:
        payload = {"ok": False, "sessionKey": session_key, "error": str(exc)[:300]}
        if send_succeeded or mode == "wait":
            payload["pending"] = True
            if state.get("token"):
                payload["runToken"] = state["token"]
        emit(payload, 1, state["redact"])
    finally:
        safe_close(state["g"])


if __name__ == "__main__":
    main()
