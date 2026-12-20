#!/usr/bin/env python3
"""Cloud-only stdio wrapper for `browser-use --cli-mcp` (Grok Bot, 9 Dec 2026).

Why: browser-use 1.0.9's MCP server drives the user's local Chrome (or its own Chromium) until
start_remote_daemon() runs. A forgotten start therefore hung (>4 min) trying to attach Josh's Chrome.
This wrapper sits between the MCP client (Antigravity IDE, agy, Gemini CLI, ...) and the real server:

* Every browser_exec that needs a browser runs on the Browser Use Cloud browser on `josh-shared`.
  If none is running yet in this server, the wrapper starts one first (auto-start, 15 min default,
  BU_DEFAULT_TIMEOUT overrides) and then runs the call. Local Chrome / Chromium is never used.
* start_remote_daemon() defaults to josh-shared, 15 minutes and opt-in recording.
* Every wrapper-managed start requires the same sensitive-site-block policy as bu-session.
* use_my_chrome() is refused. browser_screenshot with no cloud browser fails fast with a clear message.
* Each cloud browser it starts gets a detached pre-timeout saver (bu_session.py watch) so cookies are
  saved to josh-shared before the timeout, and a ledger entry (owner mcp-<pid>) for `bu-session stop-mine`.
* Any forwarded call that gets no reply in BU_WRAP_CALL_TIMEOUT seconds (default 150) returns an error
  instead of hanging the agent.
No secrets are read, printed or logged here; the key stays with browser-use (auth.json).
"""
import json, time, os, sys, threading, queue, subprocess, itertools
from bu_session import DEFAULT_NETWORK_POLICY_ID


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


REAL = os.environ.get("BU_REAL_MCP") or r"C:\Users\joshs\.local\bin\browser-use.exe"
BU_TOOL_PY = os.environ.get("BU_TOOL_PYTHON") or r"C:\Users\joshs\AppData\Roaming\uv\tools\browser-use\Scripts\python.exe"
BU_BASE_PY, BU_VENV_DIR = _resolve_venv_python(BU_TOOL_PY)
CLOUD_ONLY = os.path.join(os.path.dirname(os.path.abspath(__file__)), "bu_mcp_cloudonly.py")
# Cloud-only child: the stock server is patched so it can never attach local Chrome or start its own Chromium.
# BU_ALLOW_STOCK_MCP=1 falls back to the plain browser-use.exe (wrapper checks still apply).
if os.environ.get("BU_ALLOW_STOCK_MCP") != "1" and os.path.exists(BU_BASE_PY) and os.path.exists(CLOUD_ONLY):
    CHILD_CMD = [BU_BASE_PY, "-s", CLOUD_ONLY]
else:
    CHILD_CMD = [REAL, "--cli-mcp"]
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
        return _b
    def use_my_chrome(*a, **k):
        raise RuntimeError("use_my_chrome() is disabled here: agents use the Browser Use Cloud browser with their own profile (local Chrome/Chromium is never driven).")
'''
AUTO_START_CELL = PATCH_CELL + f'''
_bu_auto = start_remote_daemon()
print("[bu-wrapper] started cloud browser on {PROFILE}:", (_bu_auto or {{}}).get("id"), "timeoutAt", (_bu_auto or {{}}).get("timeoutAt"))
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


class Wrapper:
    def __init__(self):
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
        self.waiters = {}  # id(json) -> queue for responses the wrapper wants to see
        self.wlock = threading.Lock()
        self.seq = itertools.count(1)
        self.cloud_active = False
        self.patched = False
        self.state_lock = threading.Lock()  # one tools/call at a time through the interception path
        threading.Thread(target=self.pump_child, daemon=True).start()

    def send_child(self, msg):
        trace("to-child", msg)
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
            key = json.dumps(msg.get("id")) if "id" in msg and ("result" in msg or "error" in msg) else None
            q = None
            if key is not None:
                with self.wlock:
                    q = self.waiters.pop(key, None)
            if q is not None:
                q.put(msg)
                continue
            write_client(msg)
        os._exit(0)

    def call_child(self, method, params, rid=None, timeout=CALL_TIMEOUT):
        rid = rid if rid is not None else f"bu-wrap-{next(self.seq)}"
        q = queue.Queue()
        with self.wlock:
            self.waiters[json.dumps(rid)] = q
        self.send_child({"jsonrpc": "2.0", "id": rid, "method": method, "params": params})
        try:
            return q.get(timeout=timeout)
        except queue.Empty:
            with self.wlock:
                self.waiters.pop(json.dumps(rid), None)
            return None

    @staticmethod
    def text_of(resp):
        res = (resp or {}).get("result") or {}
        return "".join(c.get("text", "") for c in res.get("content", []) if isinstance(c, dict))

    @staticmethod
    def is_error(resp):
        return resp is None or "error" in resp or bool(((resp or {}).get("result") or {}).get("isError"))

    def exec_internal(self, code, timeout, base=None):
        params = dict(base or {})
        params["name"] = "browser_exec"
        params["arguments"] = {"code": code}
        return self.call_child("tools/call", params, timeout=timeout)

    def auto_start(self, base=None):
        r = self.exec_internal(AUTO_START_CELL, START_TIMEOUT, base)
        if self.is_error(r):
            if r is None:
                return False, "no reply from browser-use within %ds" % START_TIMEOUT
            return False, self.text_of(r) or str((r.get("error") or {}).get("message") or r.get("error"))
        self.patched = True
        self.cloud_active = True
        return True, self.text_of(r)

    def handle_call(self, msg):
        rid = msg.get("id")
        params = msg.get("params") or {}
        name = params.get("name")
        args = params.get("arguments") or {}
        with self.state_lock:
            if name == "browser_exec":
                code = str(args.get("code") or "")
                if "use_my_chrome(" in code:
                    return err_result(rid, "Refused: use_my_chrome() is disabled. Agents use the Browser Use Cloud browser with their own profile (local Chrome/Chromium is never driven).")
                calls_start = "start_remote_daemon(" in code
                calls_stop = "stop_remote_daemon(" in code
                note = None
                if not code.strip() and not self.cloud_active:
                    return write_client({"jsonrpc": "2.0", "id": rid, "result": {"content": [{"type": "text", "text": "No cloud browser is running in this server, so there is no output to collect."}], "isError": False}})
                if calls_stop and not calls_start and not self.cloud_active:
                    return write_client({"jsonrpc": "2.0", "id": rid, "result": {"content": [{"type": "text", "text": "No cloud browser is running in this server, so there was nothing to stop."}], "isError": False}})
                if code.strip() and not self.cloud_active and not calls_start:
                    ok, info = self.auto_start(params)
                    if not ok:
                        return err_result(rid, "Cloud browser auto-start failed, so nothing ran (local Chrome is disabled here). "
                                               "Call browser_login if not signed in, then retry. Detail: " + info[:600])
                    note = info.strip()
                elif calls_start and not self.patched:
                    # A cold cloud-only server needs the policy and first start in one cell.
                    params = {**params, "arguments": {**args, "code": PATCH_CELL + "\n" + code}}
                resp = self.call_child("tools/call", params, rid=rid)
                if resp is None:
                    return err_result(rid, "browser_exec got no reply in %ds. The cloud browser keeps running; call browser_exec again to collect output, or stop_remote_daemon()." % CALL_TIMEOUT)
                txt = self.text_of(resp)
                if "Cloud-only: no Browser Use Cloud browser" in txt and not calls_start and code.strip():
                    # our cloud_active flag was stale (browser ended, or a parallel call raced): start one and retry once
                    self.cloud_active = False
                    ok, info = self.auto_start(params)
                    if not ok:
                        return err_result(rid, "Cloud browser auto-start failed, so nothing ran (local Chrome is disabled here). Detail: " + info[:600])
                    note = info.strip()
                    resp = self.call_child("tools/call", params, rid=rid)
                    if resp is None:
                        return err_result(rid, "browser_exec got no reply in %ds. The cloud browser keeps running; call browser_exec again to collect output, or stop_remote_daemon()." % CALL_TIMEOUT)
                    txt = self.text_of(resp)
                if calls_start and not self.is_error(resp):
                    self.patched = True
                    self.cloud_active = True
                if calls_stop or "has ended" in txt:
                    self.cloud_active = False
                if note and isinstance(resp.get("result"), dict):
                    resp["result"].setdefault("content", []).insert(0, {"type": "text", "text": note + "\n"})
                return write_client(resp)
            if name == "browser_screenshot" and not self.cloud_active:
                return err_result(rid, "No cloud browser is running in this server yet. Run browser_exec first (it auto-starts your cloud browser); local Chrome is never used.")
            resp = self.call_child("tools/call", params, rid=rid)
            if resp is None:
                return err_result(rid, "%s got no reply in %ds." % (name, CALL_TIMEOUT))
            if "has ended" in self.text_of(resp):
                self.cloud_active = False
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
                threading.Thread(target=self.handle_call, args=(msg,), daemon=True).start()
            else:
                self.send_child(msg)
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
        sys.stdout.reconfigure(encoding="utf-8", newline="\n")
        sys.stdin.reconfigure(encoding="utf-8")
    except Exception:
        pass
    Wrapper().run()
