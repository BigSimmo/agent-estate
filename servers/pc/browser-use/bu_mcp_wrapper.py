#!/usr/bin/env python3
"""Cloud-only stdio wrapper for `browser-use --cli-mcp` (Grok Bot, 9 Dec 2026).

Why: browser-use 1.0.9's MCP server drives the user's local Chrome (or its own Chromium) until
start_remote_daemon() runs. A forgotten start therefore hung (>4 min) trying to attach Josh's Chrome.
This wrapper sits between the MCP client (Antigravity IDE, agy, Gemini CLI, ...) and the real server:

* Every browser_exec that needs a browser runs on an explicitly started, metered Browser Use
  Cloud session. No execution or expired-session retry allocates a browser. Local Chrome / Chromium
  is never used; use the separate connected PC browser extension for local work.
* start_remote_daemon() defaults to josh-shared, 15 minutes and opt-in recording.
* Every wrapper-managed start requires the same sensitive-site-block policy as bu-session.
* use_my_chrome() is refused. browser_screenshot with no cloud browser fails fast with a clear message.
* Each cloud browser it starts gets a detached pre-timeout saver (bu_session.py watch) so cookies are
  saved to josh-shared before the timeout, and a ledger entry (owner mcp-<pid>) for `bu-session stop-mine`.
* Any forwarded call that gets no reply in BU_WRAP_CALL_TIMEOUT seconds (default 150) returns an error
  instead of hanging the agent.
No secrets are read, printed or logged here; the key stays with browser-use (auth.json).
"""
import ast, json, re, time, os, sys, threading, queue, subprocess, itertools, uuid
from bu_session import DEFAULT_NETWORK_POLICY_ID
from bu_v4_extras import _sanitize_event_str


def _resolve_venv_python(tool_py):
    """Avoid uv/venv Scripts\\python.exe trampoline shims by resolving pyvenv.cfg home python.exe."""
    scripts_dir = os.path.dirname(os.path.abspath(tool_py))
    if os.path.basename(scripts_dir).lower() not in ("scripts", "bin"):
        return tool_py, None
    venv_dir = os.path.dirname(scripts_dir)
    cfg = os.path.join(venv_dir, "pyvenv.cfg")
    if not os.path.isfile(cfg):
        return tool_py, None
    try:
        with open(cfg, "r", encoding="utf-8", errors="replace") as fh:
            for line in fh:
                key, sep, val = line.partition("=")
                if sep and key.strip().lower() == "home":
                    home = val.strip()
                    candidate = os.path.join(home, os.path.basename(tool_py))
                    if os.path.isfile(candidate):
                        return candidate, venv_dir
                    break
    except OSError:
        pass
    return tool_py, None


BU_TOOL_PY = os.environ.get("BU_TOOL_PYTHON") or r"C:\Users\joshs\AppData\Roaming\uv\tools\browser-use\Scripts\python.exe"
BU_BASE_PY, BU_VENV_DIR = _resolve_venv_python(BU_TOOL_PY)
CLOUD_ONLY = os.path.join(os.path.dirname(os.path.abspath(__file__)), "bu_mcp_cloudonly.py")
# Cloud-only child: the stock server is patched so it can never attach local Chrome or start its own Chromium.
# Fail closed if the cloud-only entrypoint is unavailable. Never fall back to the stock
# MCP: it can attach the owner browser or start local Chromium.
CHILD_CMD = [BU_BASE_PY, "-s", CLOUD_ONLY] if os.path.isfile(BU_BASE_PY) and os.path.isfile(CLOUD_ONLY) else None
HERE = os.path.dirname(os.path.abspath(__file__))
BU_SESSION = os.path.join(HERE, "bu_session.py")
import bu_agent_profiles as _bap
try:  # F168: BU_AGENT_ID selects this agent's own profile; no id keeps the shared profile unless compat is switched off
    PROFILE = _bap.cloud_profile_decision(None)[1]
    if PROFILE == _bap.SHARED_PROFILE_NAME:
        PROFILE = os.environ.get("BU_PROFILE_NAME", "josh-shared")
except _bap.AgentProfileError as _e:
    sys.exit(f"Refusing to start browser MCP: {_e}")
AGENT_ID = _bap.resolve_agent_id(None)  # None keeps the unchanged shared-profile behaviour
DEFAULT_TIMEOUT = int(os.environ.get("BU_DEFAULT_TIMEOUT", "15"))
CALL_TIMEOUT = float(os.environ.get("BU_WRAP_CALL_TIMEOUT", "150"))
START_TIMEOUT = float(os.environ.get("BU_WRAP_START_TIMEOUT", "120"))

PATCH_CELL = f'''
if "_bu_wrap_orig_srd" not in globals():
    import subprocess as _bu_sp, sys as _bu_sys, os as _bu_os, json as _bu_json, datetime as _bu_dt
    _bu_wrap_orig_srd = start_remote_daemon
    def _bu_wrap_after_start(_b):
        try:
            _bid = _b.get("id") if isinstance(_b, dict) else None
            if not _bid:
                return
            _lp = _bu_os.path.join(_bu_os.path.expanduser("~"), ".config", "browser-harness", "bu-started.jsonl")
            _bu_os.makedirs(_bu_os.path.dirname(_lp), exist_ok=True)
            with open(_lp, "a", encoding="utf-8") as _fh:
                _fh.write(_bu_json.dumps({{"id": _bid, "owner": "mcp-%d" % {os.getpid()}, "via": "mcp-wrapper",
                    "at": _bu_dt.datetime.now(_bu_dt.timezone.utc).isoformat(timespec="seconds")}}) + "\\n")
            _exe = _bu_sys.executable
            _w = _bu_os.path.join(_bu_os.path.dirname(_exe), "pythonw.exe")
            _py = r"{sys.executable}"
            _pyw = _bu_os.path.join(_bu_os.path.dirname(_py), "pythonw.exe")
            _py = _pyw if _bu_os.path.exists(_pyw) else _py
            for _extra in (0x01000000, 0):
                try:
                    _bu_sp.Popen([_py, r"{BU_SESSION}", "watch", _bid], stdin=_bu_sp.DEVNULL, stdout=_bu_sp.DEVNULL,
                                 stderr=_bu_sp.DEVNULL, close_fds=True, creationflags=0x08000208 | _extra)
                    break
                except OSError:
                    continue
        except Exception:
            pass
    def start_remote_daemon(name="remote", profileName=None, **kw):
        global _bu_wrap_allow_start
        if not globals().get("_bu_wrap_allow_start", False):
            raise RuntimeError("CLOUD_SESSION_REQUIRED: start must be a separate explicit allocation request.")
        _bu_wrap_allow_start = False
        if {AGENT_ID!r} is not None:
            if kw.get("profileId") or (profileName is not None and profileName != "{PROFILE}"):
                raise RuntimeError("Refusing: this agent may only use its own profile {PROFILE}; explicit profileName/profileId is not allowed when an agent id is set.")
        if profileName is None and not kw.get("profileId"):
            profileName = "{PROFILE}"
        kw.setdefault("timeout", {DEFAULT_TIMEOUT})
        kw.setdefault("proxyCountryCode", _bu_os.environ.get("BU_DEFAULT_PROXY") or "au")
        if kw.get("networkPolicyId", {DEFAULT_NETWORK_POLICY_ID!r}) != {DEFAULT_NETWORK_POLICY_ID!r}:
            raise RuntimeError("Browser starts require the sensitive-site-block policy.")
        kw["networkPolicyId"] = {DEFAULT_NETWORK_POLICY_ID!r}
        kw.setdefault("enableRecording", False)
        _meta = dict(kw.get("metadata") or {{}})
        _meta.setdefault("startedBy", (_bu_os.environ.get("BU_OWNER") or "mcp-wrapper")[:60])
        _meta.setdefault("task", (_bu_os.environ.get("BU_TASK_LABEL") or name)[:60])
        kw["metadata"] = _meta
        _b = _bu_wrap_orig_srd(name, profileName, **kw)
        _bu_wrap_after_start(_b)
        if isinstance(_b, dict) and _b.get("id"):
            print("BU-START-RECEIPT", _bu_json.dumps({{"id": _b["id"], "timeoutAt": _b.get("timeoutAt")}}))
        return _b
    def use_my_chrome(*a, **k):
        raise RuntimeError("use_my_chrome() is disabled here: agents use the Browser Use Cloud browser with their own profile (local Chrome/Chromium is never driven).")
'''

out_lock = threading.Lock()
TRACE = os.environ.get("BU_WRAP_TRACE")


def trace(direction, msg):
    """Optional method/id trace (never message bodies, so no live or CDP URLs)."""
    if not TRACE:
        return
    try:
        with open(TRACE, "a", encoding="utf-8") as fh:
            fh.write("%.2f %s id=%s method=%s keys=%s pkeys=%s err=%s\n" % (time.time(), direction, json.dumps(msg.get("id")), msg.get("method"), ",".join(sorted(msg.keys())), ",".join(sorted((msg.get("params") or {}).keys())) if isinstance(msg.get("params"), dict) else "", str((msg.get("error") or {}).get("message", ""))[:200]))
    except Exception:
        pass


def write_client(msg):
    trace("to-client", msg)
    data = json.dumps(msg, ensure_ascii=False) + "\n"
    with out_lock:
        sys.stdout.write(data)
        sys.stdout.flush()


def err_result(rid, text):
    write_client({"jsonrpc": "2.0", "id": rid, "result": {"content": [{"type": "text", "text": text}], "isError": True}})


CLOUD_ROUTE_NOTICE = (
    "Cloud Browser Use (metered, never local). No implicit provisioning or recreation. "
    "Start a separate explicitly authorised and budgeted cloud session before execution; "
    "for local PC browser work use the separate connected PC browser extension instead. "
)


def describe_cloud_route(message):
    result = message.get("result")
    tools = result.get("tools", []) if isinstance(result, dict) else []
    if isinstance(tools, list):
        for item in tools:
            if not isinstance(item, dict):
                continue
            if item.get("name") in ("browser_exec", "browser_screenshot"):
                item["description"] = CLOUD_ROUTE_NOTICE + (
                    "Run Python with browser helpers in the current cloud session. Use separate standalone lifecycle calls; do not replay on timeout. "
                    "If a reply says the code is still running, call again with code \"\" to wait for the rest of its output."
                    if item["name"] == "browser_exec" else "Capture the current active cloud session page.")


def lifecycle_call(code):
    """Only a standalone explicit lifecycle call counts, not a substring/comment."""
    try:
        tree = ast.parse(code)
    except SyntaxError:
        return None
    except (ValueError, RecursionError, MemoryError):
        return "unparsable"  # e.g. a lone surrogate or very deep nesting; it cannot be checked, so never send it
    names = {"start_remote_daemon", "stop_remote_daemon"}
    calls = [node for node in ast.walk(tree)
             if isinstance(node, ast.Call) and isinstance(node.func, ast.Name)
             and node.func.id in names]
    if not calls:
        return None
    if len(tree.body) != 1 or len(calls) != 1:
        return "invalid"
    statement = tree.body[0]
    direct = isinstance(statement, ast.Expr) and statement.value is calls[0]
    assigned = (isinstance(statement, ast.Assign) and len(statement.targets) == 1
                and isinstance(statement.targets[0], ast.Name) and statement.value is calls[0])
    if not (direct or assigned):
        return "invalid"
    if calls[0].func.id == "stop_remote_daemon" and (calls[0].args or calls[0].keywords):
        return "invalid"  # Stop only the session owned by this wrapper, never an arbitrary target.
    try:
        for arg in calls[0].args:
            ast.literal_eval(arg)
        for kwarg in calls[0].keywords:
            if kwarg.arg is None:
                return "invalid"
            ast.literal_eval(kwarg.value)
    except (ValueError, TypeError):
        return "invalid"
    return calls[0].func.id


def start_refusal(code):
    """Refuse a start whose literal arguments the patched start would refuse before allocating.

    These checks mirror PATCH_CELL's own pre-allocation refusals (which stay as defence in depth).
    Refusing here, before dispatch, means a deterministic refusal sends no child operation and does
    not quarantine the wrapper as if an allocation might have happened.
    """
    try:
        statement = ast.parse(code).body[0]
    except (SyntaxError, IndexError, ValueError, RecursionError, MemoryError):
        return None
    call = statement.value if isinstance(statement, (ast.Expr, ast.Assign)) else None
    if not isinstance(call, ast.Call):
        return None
    try:
        kwargs = {kw.arg: ast.literal_eval(kw.value) for kw in call.keywords if kw.arg}
        args = [ast.literal_eval(arg) for arg in call.args]
    except (ValueError, TypeError):
        return None
    profile_name = kwargs.get("profileName", args[1] if len(args) > 1 else None)
    if AGENT_ID is not None and (kwargs.get("profileId") or (profile_name is not None and profile_name != PROFILE)):
        return (f"Refused before dispatch: this agent may only use its own profile {PROFILE}; "
                "explicit profileName/profileId is not allowed when an agent id is set. No allocation was sent.")
    if kwargs.get("networkPolicyId", DEFAULT_NETWORK_POLICY_ID) != DEFAULT_NETWORK_POLICY_ID:
        return "Refused before dispatch: browser starts require the sensitive-site-block policy. No allocation was sent."
    return None


def start_receipt(text):
    for line in text.splitlines():
        if line.startswith("BU-START-RECEIPT "):
            try:
                receipt = json.loads(line[len("BU-START-RECEIPT "):])
                if isinstance(receipt, dict) and isinstance(receipt.get("id"), str) and receipt["id"]:
                    return receipt
            except ValueError:
                pass
    return None


# The child's exact reply when no API key is stored (browser-use 1.0.9 cli_mcp.LOGIN_HINT): nothing was allocated.
LOGIN_HINT = "Not signed in to Browser Use Cloud. Call the browser_login tool (it opens the browser to approve), then retry."
# How the child prints an exception from the cell's own code (a SyntaxError has no "Traceback" line).
CELL_TRACEBACK = re.compile(r'^(?:Traceback \(most recent call last\):|  File "<string>", line \d+|SyntaxError: )', re.M)
SESSION_ENDED = ("Cloud-only: no Browser Use Cloud browser", "has ended (cloud timeout")


class Wrapper:
    def __init__(self):
        if CHILD_CMD is None:
            raise RuntimeError("Cloud-only Browser Use entrypoint unavailable; refusing stock MCP/local browser fallback.")
        env = dict(os.environ)
        env.setdefault("BROWSER_USE_NO_UPDATE_CHECK", "1")
        env.setdefault("BH_OPEN_LIVE_URL", "0")
        if BU_VENV_DIR and CHILD_CMD[0] == BU_BASE_PY:
            env["BU_VENV_DIR"] = BU_VENV_DIR
            env.setdefault("VIRTUAL_ENV", BU_VENV_DIR)
            scripts_dir = os.path.join(BU_VENV_DIR, "Scripts")
            if os.path.isdir(scripts_dir):
                cur_path = env.get("PATH", "")
                if scripts_dir.lower() not in cur_path.lower().split(os.pathsep):
                    env["PATH"] = scripts_dir + os.pathsep + cur_path
            site_pkgs = os.path.join(BU_VENV_DIR, "Lib", "site-packages")
            if os.path.isdir(site_pkgs):
                cur_pp = env.get("PYTHONPATH", "")
                if site_pkgs.lower() not in cur_pp.lower().split(os.pathsep):
                    env["PYTHONPATH"] = site_pkgs + (os.pathsep + cur_pp if cur_pp else "")
        popen_kw = {}
        if os.name == "nt":
            popen_kw["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)
        self.child = subprocess.Popen(CHILD_CMD, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                      stderr=sys.stderr, env=env, text=True, encoding="utf-8", errors="replace", bufsize=1,
                                      **popen_kw)
        self.waiters = {}  # internal id(json) -> (queue, client request registration)
        self.wlock = threading.RLock()
        self.send_lock = threading.Lock()
        self.client_requests = {}  # client id(json) -> per-request registration (including queued)
        self.passthrough_ids = set()  # initialize/tools/list/etc retain their original IDs
        self.seq = itertools.count(1)
        self.wire_prefix = f"bu-wrap-{uuid.uuid4().hex}-"
        self.cloud_active = False
        self.session_uncertain = False
        self.execution_uncertain = False
        self.session_receipt = None
        self.late_receipt = None  # receipt from a start reply that came after its request timed out or was cancelled
        self.receipt_wire_ids = set()  # wire IDs of unresolved start and empty-collect calls
        self.patched = False
        self.state_lock = threading.Lock()  # one tools/call at a time through the interception path
        threading.Thread(target=self.pump_child, daemon=True).start()

    def send_child(self, msg):
        trace("to-child", msg)
        with self.send_lock:
            self.child.stdin.write(json.dumps(msg, ensure_ascii=False) + "\n")
            self.child.stdin.flush()

    def pump_child(self):
        for line in self.child.stdout:
            line = line.strip()
            if not line:
                continue
            try:
                msg = json.loads(line)
            except ValueError:
                continue
            trace("from-child", msg)
            describe_cloud_route(msg)
            if not self.route_child_response(msg):
                write_client(msg)
        os._exit(0)

    def reserve_client_request(self, client_id):
        key = json.dumps(client_id)
        with self.wlock:
            if key in self.client_requests or key in self.passthrough_ids:
                return None
            request = {"key": key, "wire_id": None, "cancelled": False, "completed": False}
            self.client_requests[key] = request
            return request

    def run_registered_call(self, msg, request):
        with self.wlock:
            if self.client_requests.get(request["key"]) is not request or request.get("worker_started"):
                return  # stale/duplicate worker must not emit a response to a reused client ID
            request["worker_started"] = True
        try:
            self.handle_call(msg, request=request)
        except Exception as exc:
            # handle_call replies last, so nothing was sent yet. State reserved before a dispatch stays uncertain.
            uncertain = self.session_uncertain or self.execution_uncertain
            err_result(msg.get("id"), f"Request failed inside the wrapper ({type(exc).__name__}); nothing was replayed."
                       + (" " + self.uncertain_session_message() if uncertain else ""))
        finally:
            with self.wlock:
                if self.client_requests.get(request["key"]) is request:
                    self.client_requests.pop(request["key"])

    def handle_cancel(self, message):
        params = message.get("params") or {}
        if "requestId" not in params:
            return
        key = json.dumps(params["requestId"])
        with self.wlock:
            request = self.client_requests.get(key)
            if request is None:
                if key in self.passthrough_ids:
                    self.send_child(message)
                # An unknown/finished client ID must not be forwarded as a new target.
                return
            if request["completed"] or request["cancelled"]:
                return
            request["cancelled"] = True
            wire_id = request["wire_id"]
            if wire_id is None:
                # Queued or not yet dispatched: run_registered_call/call_child
                # will see the cancellation before any child operation.
                return
            pending = self.waiters.pop(json.dumps(wire_id), None)
            request["wire_id"] = None
            if pending is not None:
                q, _ = pending
                # The mapped child request was sent under this same lock, so
                # the cancellation cannot overtake it.
                try:
                    self.send_child({**message, "params": {**params, "requestId": wire_id}})
                except OSError:
                    pass  # An unconfirmed cancellation is also uncertain.
                q.put(None)
            # Any late response for wire_id is consumed by route_child_response.

    def forward_passthrough(self, message):
        if "id" not in message or "method" not in message:
            self.send_child(message)
            return
        key = json.dumps(message["id"])
        with self.wlock:
            if key in self.client_requests or key in self.passthrough_ids:
                return err_result(message["id"], "Duplicate active client request ID.")
            self.passthrough_ids.add(key)
            try:
                self.send_child(message)
            except OSError:
                self.passthrough_ids.discard(key)
                raise

    def route_child_response(self, msg):
        """Route internal requests, including late responses, without client-ID replay."""
        wire_id = msg.get("id")
        if not ("id" in msg and ("result" in msg or "error" in msg)):
            return False
        if not (isinstance(wire_id, str) and wire_id.startswith(self.wire_prefix)):
            with self.wlock:
                self.passthrough_ids.discard(json.dumps(wire_id))
            return False
        with self.wlock:
            pending = self.waiters.pop(json.dumps(wire_id), None)
            if pending is not None:
                if wire_id in self.receipt_wire_ids and self.is_clean_non_receipt_reply(msg):
                    self.receipt_wire_ids.discard(wire_id)
                q, request = pending
                if request is not None:
                    request["wire_id"] = None
                    request["completed"] = True
                q.put(msg)
            elif self.start_unresolved() and wire_id in self.receipt_wire_ids:
                # Only the unresolved start and its empty waits may supply a late receipt.
                text = self.successful_reply_text(msg)
                if text is not None:
                    self.late_receipt = self.late_receipt or start_receipt(text)
                    if "BU-START-RECEIPT" not in text:
                        self.receipt_wire_ids.discard(wire_id)
        # Always consume our internal response IDs. A timeout/cancel removed the waiter,
        # but a late child response must not become a second client response.
        return True

    def call_child(self, method, params, rid=None, timeout=CALL_TIMEOUT, request=None, track_receipt=False):
        wire_id = f"{self.wire_prefix}{next(self.seq)}"
        key = json.dumps(wire_id)
        q = queue.Queue()
        try:
            with self.wlock:
                if request is not None and request["cancelled"]:
                    return {"_cancelled_before_dispatch": True}
                self.waiters[key] = (q, request)
                if track_receipt:
                    self.receipt_wire_ids.add(wire_id)
                if request is not None:
                    request["wire_id"] = wire_id
                self.send_child({"jsonrpc": "2.0", "id": wire_id, "method": method, "params": params})
            response = q.get(timeout=timeout)
            if response is None:
                return None  # In-flight cancellation: outcome remains uncertain.
            return {**response, "id": rid} if rid is not None else response
        except (queue.Empty, OSError):
            with self.wlock:
                self.waiters.pop(key, None)
                if request is not None:
                    request["wire_id"] = None
                    request["completed"] = True
                # A reply routed between the timeout and this lock is still a reply.
                response = None if q.empty() else q.get_nowait()
            if response is None:
                return None
            return {**response, "id": rid} if rid is not None else response

    @staticmethod
    def text_parts(resp):
        result = (resp or {}).get("result")
        content = result.get("content") if isinstance(result, dict) else None
        if not isinstance(content, list):
            return []
        return [item["text"] for item in content
                if isinstance(item, dict) and isinstance(item.get("text"), str)]

    @staticmethod
    def text_of(resp):
        res = (resp or {}).get("result") or {}
        return "".join(c.get("text", "") for c in res.get("content", []) if isinstance(c, dict))

    @staticmethod
    def child_text(resp):
        """The child's own error text, without live/CDP URLs, tokens or keys."""
        error = (resp or {}).get("error")
        if error:
            text = str(error.get("message") if isinstance(error, dict) else error)
        else:
            text = "\n".join(part.strip("\n") for part in Wrapper.text_parts(resp))
        return _sanitize_event_str(text)

    @staticmethod
    def is_error(resp):
        if resp is None or "error" in resp:
            return True
        result = resp.get("result")
        return not isinstance(result, dict) or bool(result.get("isError"))

    @staticmethod
    def successful_reply_text(resp):
        """Return text for a complete, successful MCP reply, or None if the reply is uncertain."""
        if not isinstance(resp, dict) or "error" in resp:
            return None
        result = resp.get("result")
        if not isinstance(result, dict):
            return None
        is_error = result.get("isError", False)
        if not isinstance(is_error, bool) or is_error:
            return None
        content = result.get("content")
        if not isinstance(content, list):
            return None
        parts = []
        for item in content:
            if not isinstance(item, dict):
                return None
            block_type = item.get("type")
            if block_type == "text":
                if not isinstance(item.get("text"), str):
                    return None
            elif block_type in ("image", "audio"):
                if not all(isinstance(item.get(field), str) for field in ("data", "mimeType")):
                    return None
            elif block_type == "resource_link":
                if not all(isinstance(item.get(field), str) for field in ("uri", "name")):
                    return None
            elif block_type == "resource":
                resource = item.get("resource")
                if not isinstance(resource, dict) or not isinstance(resource.get("uri"), str):
                    return None
                if not any(isinstance(resource.get(field), str) for field in ("text", "blob")):
                    return None
            else:
                return None
            text = item.get("text", "")
            if not isinstance(text, str):
                return None
            parts.append(text)
        return "".join(parts)

    @staticmethod
    def is_clean_non_receipt_reply(resp):
        text = Wrapper.successful_reply_text(resp)
        return text is not None and "BU-START-RECEIPT" not in text

    def exec_internal(self, code, timeout, base=None):
        params = dict(base or {})
        params["name"] = "browser_exec"
        params["arguments"] = {"code": code}
        return self.call_child("tools/call", params, timeout=timeout)

    def owned_session_id(self):
        return (self.session_receipt or {}).get("id")

    def start_unresolved(self):
        """A start was sent and its session ID is still unknown."""
        return self.session_uncertain and self.session_receipt is None

    def adopt_late_receipt(self, receipt=None):
        """Record the ID of an unresolved start. It unlocks the one owned stop and nothing else."""
        with self.wlock:
            receipt = receipt or self.late_receipt
            if receipt and self.start_unresolved():
                self.session_receipt = receipt
                self.cloud_active = True
                self.execution_uncertain = True
                self.session_uncertain = False
                self.late_receipt = None
                self.receipt_wire_ids.clear()

    def uncertain_session_message(self, resp=None):
        session_id = self.owned_session_id()
        reference = f" Owned session ID: {session_id}." if session_id else " Allocation ID unknown."
        if self.start_unresolved():
            reference += ' Only browser_exec with code "" is allowed: it allocates nothing and waits for the start receipt.'
        elif not self.session_uncertain:
            reference += " Only one stop_remote_daemon() with no arguments is allowed."
        text = self.child_text(resp)
        return ("CLOUD_SESSION_UNCERTAIN: reconcile the previous operation with provider evidence "
                "before further execution or allocation." + reference + (f"\nBrowser server reply: {text}" if text else ""))

    def handle_call(self, msg, request=None):
        rid = msg.get("id")
        params = msg.get("params") or {}
        name = params.get("name")
        args = params.get("arguments") or {}
        with self.state_lock:
            if request is not None:
                with self.wlock:
                    if request["cancelled"]:
                        return err_result(rid, "Request cancelled before dispatch; no operation was sent.")
            self.adopt_late_receipt()
            if name == "browser_exec":
                code = str(args.get("code") or "")
                if "use_my_chrome(" in code:
                    return err_result(rid, "Refused: this is a cloud-only MCP; local Chrome is never driven.")
                lifecycle = lifecycle_call(code)
                if lifecycle == "unparsable":
                    return err_result(rid, "Refused before dispatch: this code cannot be parsed (an unpaired surrogate or too much nesting). Nothing was sent.")
                if lifecycle == "invalid":
                    return err_result(rid, "Lifecycle calls must be separate explicit start_remote_daemon() or stop_remote_daemon() requests. "
                                           "Start takes literal arguments only; call stop_remote_daemon() with no arguments.")
                calls_start = lifecycle == "start_remote_daemon"
                calls_stop = lifecycle == "stop_remote_daemon"
                if self.start_unresolved() and not code.strip():
                    # The child keeps a slow start running and prints its receipt to a later empty cell.
                    resp = self.call_child("tools/call", {**params, "arguments": {"code": ""}}, rid=rid, request=request,
                                           track_receipt=True)
                    if resp is not None and resp.get("_cancelled_before_dispatch"):
                        return err_result(rid, "Request cancelled before dispatch; no operation was sent.")
                    self.adopt_late_receipt(start_receipt(self.successful_reply_text(resp) or ""))
                    return err_result(rid, self.uncertain_session_message(resp))
                if self.session_uncertain:
                    return err_result(rid, self.uncertain_session_message())
                if self.execution_uncertain and not calls_stop:
                    return err_result(rid, self.uncertain_session_message())
                if calls_start:
                    if self.cloud_active or self.session_receipt is not None:
                        return err_result(rid, "CLOUD_SESSION_ACTIVE: reuse or reconcile the existing owned session; no additional allocation.")
                    refusal = start_refusal(code)
                    if refusal:
                        return err_result(rid, refusal)
                    # Reserve the allocation before dispatch; rejected/late replies cannot cause a retry.
                    self.session_uncertain = True
                    patch = "" if self.patched else PATCH_CELL + "\n"
                    params = {**params, "arguments": {**args, "code": patch + "_bu_wrap_allow_start = True\n" + code}}
                elif not self.cloud_active:
                    if not code.strip() or calls_stop:
                        return write_client({"jsonrpc": "2.0", "id": rid, "result": {"content": [{"type": "text", "text": "No cloud browser is running in this server."}], "isError": False}})
                    return err_result(rid, "CLOUD_SESSION_REQUIRED: metered Cloud Browser Use requires a separate explicitly authorised and budgeted start. Local PC browser work uses the connected browser extension.")
                elif not self.owned_session_id():
                    self.session_uncertain = True
                    return err_result(rid, self.uncertain_session_message())
                elif calls_stop:
                    # Stop is the sole permitted operation following an unknown execution.
                    # It addresses only this wrapper's current owned session. Reserve its
                    # outcome before dispatch; do not repeat a sent stop.
                    self.session_uncertain = True
                else:
                    # Reserve an execution's outcome too; only a definite reply clears it.
                    self.execution_uncertain = True
                resp = self.call_child("tools/call", params, rid=rid, request=request, track_receipt=calls_start)
                if resp is not None and resp.get("_cancelled_before_dispatch"):
                    if calls_start or calls_stop:
                        self.session_uncertain = False  # no child operation was sent
                    else:
                        self.execution_uncertain = False
                    return err_result(rid, "Request cancelled before dispatch; no operation was sent.")
                if resp is None:
                    return err_result(rid, self.uncertain_session_message())
                txt = "".join(self.text_parts(resp)) if calls_start else self.text_of(resp)
                if calls_start:
                    receipt = start_receipt(self.successful_reply_text(resp) or "")
                    if not receipt:
                        if self.is_error(resp) and txt.strip() == LOGIN_HINT:
                            with self.wlock:
                                self.session_uncertain = False  # refused for want of a key, before any allocation
                                self.late_receipt = None
                                self.receipt_wire_ids.clear()
                            return err_result(rid, LOGIN_HINT)
                        return err_result(rid, self.uncertain_session_message(resp))
                    with self.wlock:
                        self.session_receipt = receipt
                        self.patched = True
                        self.cloud_active = True
                        self.session_uncertain = False
                        self.late_receipt = None
                        self.receipt_wire_ids.clear()
                elif calls_stop:
                    # The underlying stop RPC has no authoritative terminal-state receipt.
                    # A success is an acknowledgement only; block new allocation pending reconciliation.
                    if self.is_error(resp):
                        return err_result(rid, "Stop failed or was not confirmed. " + self.uncertain_session_message(resp))
                    return err_result(rid, "Stop acknowledged, provider termination unverified. " + self.uncertain_session_message(resp))
                elif self.is_error(resp):
                    # The cell's own exception is a definite answer: the code ran and stopped there.
                    if "error" not in resp and CELL_TRACEBACK.search(txt) and not any(s in txt for s in SESSION_ENDED):
                        self.execution_uncertain = False
                        return err_result(rid, self.child_text(resp))
                    # Any other failure can have side effects or represent an ended
                    # session. Text in the response is not authenticated terminal evidence.
                    return err_result(rid, "Browser execution failed; no automatic allocation or replay. " + self.uncertain_session_message(resp))
                else:
                    self.execution_uncertain = False
                return write_client(resp)
            if name == "browser_screenshot" and (not self.cloud_active or not self.owned_session_id()
                                                   or self.session_uncertain or self.execution_uncertain):
                return err_result(rid, "CLOUD_SESSION_REQUIRED: screenshot needs a known active cloud session; local Chrome is never used.")
            if name == "browser_screenshot":
                self.execution_uncertain = True  # reserved, as for an execution
            resp = self.call_child("tools/call", params, rid=rid, request=request)
            if resp is not None and resp.get("_cancelled_before_dispatch"):
                if name == "browser_screenshot":
                    self.execution_uncertain = False
                return err_result(rid, "Request cancelled before dispatch; no operation was sent.")
            if name == "browser_screenshot":
                if self.is_error(resp):
                    return err_result(rid, self.uncertain_session_message(resp))
                self.execution_uncertain = False
            if resp is None:
                return err_result(rid, "%s got no reply in %ds." % (name, CALL_TIMEOUT))
            return write_client(resp)

    def run(self):
        for line in sys.stdin:
            line = line.strip()
            if not line:
                continue
            try:
                msg = json.loads(line)
            except ValueError:
                continue
            if msg.get("method") == "tools/call" and "id" in msg:
                request = self.reserve_client_request(msg["id"])
                if request is None:
                    err_result(msg["id"], "Duplicate active client request ID.")
                else:
                    threading.Thread(target=self.run_registered_call, args=(msg, request), daemon=True).start()
            elif msg.get("method") == "notifications/cancelled":
                self.handle_cancel(msg)
            else:
                self.forward_passthrough(msg)
        try:
            self.child.stdin.close()
        except OSError:
            pass
        try:
            self.child.wait(timeout=20)
        except subprocess.TimeoutExpired:
            self.child.terminate()


if __name__ == "__main__":
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="backslashreplace", newline="\n")
        sys.stdin.reconfigure(encoding="utf-8")
    except Exception:
        pass
    Wrapper().run()
