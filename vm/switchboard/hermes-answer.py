"""One stateless request through the installed Hermes transport, without AIAgent.

No argument: OpenAI, with this account's ChatGPT login. "grok": xAI, with this account's own Grok login, which xAI
allows inside Hermes (x.ai/news/grok-hermes). It uses the Grok plan and never an API key.
"""

from contextlib import redirect_stderr, redirect_stdout
import json
import logging
import os
from pathlib import Path
import sys


MODEL = "gpt-6.2-sol"
PROVIDER = "openai-codex"
MAX_PROMPT = 16_384
MAX_ANSWER = 16_384
SUBSCRIPTION_LIMIT_EXIT = 75
SIGNED_OUT_EXIT = 77
GROK_MODEL = "grok-4.6"
# xAI answers a plan's login here. At api.x.ai the same login gets only the pay-as-you-go limits, which can be none.
# Address and headers are those of Hermes itself since 9 Dec 2026 (NousResearch/hermes-agent PR 166610).
GROK_ENDPOINT = "https://cli-chat-proxy.grok.com/v1"
GROK_HEADERS = {
    "X-XAI-Token-Auth": "xai-grok-cli",
    "x-authenticateresponse": "authenticate-response",
    "x-grok-client-mode": "headless",
    "x-grok-client-version": "1.0.67",
    "x-grok-client-identifier": "grok-shell",
}
# An older Hermes still names this address for the same login.
GROK_LOGIN_ADDRESSES = {GROK_ENDPOINT, "https://api.x.ai/v1"}


def grok_login_address(value):
    """Compare login addresses without a trailing slash. Hermes has named both forms."""
    return value.rstrip("/") if isinstance(value, str) else value


GROK_PAYLOAD_FIELDS = {"model", "store", "instructions", "input", "reasoning", "include"}
PAYLOAD_FIELDS = {
    "model", "store", "instructions", "input", "reasoning", "text", "stream",
    "include", "prompt_cache_key", "extra_headers", "parallel_tool_calls", "service_tier",
    "metadata", "max_output_tokens", "context_management", "tools", "tool_choice", "timeout",
}


def require(condition):
    if not condition:
        raise RuntimeError("Hermes answer refused")


class SubscriptionLimit(Exception):
    pass


class SignedOut(Exception):
    pass


class StreamError(Exception):
    """The answer broke off with an error from the model's side. Its text may name the reason."""


def failure_code(error):
    """Why it failed, as a number only: 3 refused, 4 their fault, 5 broke off, 6 no connection or too slow, 1 anything else."""
    status = getattr(error, "status_code", None)
    if isinstance(status, int):
        return 4 if status >= 500 else 3
    if isinstance(error, StreamError) or type(error).__name__ == "APIError":
        return 5
    return 6 if type(error).__name__ in {"APITimeoutError", "APIConnectionError", "ReadTimeout", "ConnectTimeout", "ConnectError"} else 1


def is_subscription_limit(error):
    if getattr(error, "status_code", None) != 429:
        return False
    body = getattr(error, "body", None)
    detail = body.get("error", body) if isinstance(body, dict) else None
    return getattr(error, "code", None) == "usage_limit_reached" or (
        isinstance(detail, dict)
        and (detail.get("code") == "usage_limit_reached" or detail.get("type") == "usage_limit_reached")
    )


def answer_once(prompt, transport, create_client, runtime, endpoint):
    require(runtime.get("auth_mode") == "chatgpt" and runtime.get("base_url") == endpoint)
    credential = runtime.get("api_key")
    require(isinstance(credential, str) and credential.strip())
    payload = transport.build_kwargs(
        model=MODEL, provider=PROVIDER, base_url=endpoint, is_codex_backend=True,
        replay_encrypted_reasoning=False, tools=[], messages=[
            {"role": "system", "content": "Answer only. No tools or actions."},
            {"role": "user", "content": prompt},
        ],
    )
    require(set(payload) <= PAYLOAD_FIELDS and payload.get("model") == MODEL)
    require(payload.get("store") is False and payload.get("tools") in (None, []))
    require(payload.get("tool_choice") is None and not payload.get("parallel_tool_calls"))
    require(set(payload.get("extra_headers") or {}) <= {"x-client-request-id"})
    payload.pop("tools", None)
    payload.pop("tool_choice", None)
    payload.pop("timeout", None)
    payload["stream"] = True
    return ask(create_client, credential, endpoint, payload, is_subscription_limit, lambda error: False)


def is_grok_limit(error):
    status, detail = getattr(error, "status_code", None), f"{error} {getattr(error, 'body', None)}".lower()
    used_up = any(words in detail for words in ("spending-limit", "run out of", "usage-exhausted", "resource-exhausted", "balance exhausted"))
    # 402 means payment required. On 1 Jan 2027 it came with "Grok Build usage balance exhausted".
    return status in (402, 429) or (status in (None, 403) and used_up)


def is_grok_signed_out(error):
    """No usable login, or a plan that xAI doesn't open to Hermes. A new sign-in or another plan is needed."""
    return getattr(error, "status_code", None) in (401, 403)


def answer_grok(prompt, transport, create_client, runtime):
    require(runtime.get("provider") == "xai-oauth" and grok_login_address(runtime.get("base_url")) in {
        grok_login_address(address) for address in GROK_LOGIN_ADDRESSES
    })
    credential = runtime.get("api_key")
    require(isinstance(credential, str) and credential.strip())
    payload = transport.build_kwargs(
        model=GROK_MODEL, provider="xai-oauth", base_url=GROK_ENDPOINT, is_xai_responses=True,
        replay_encrypted_reasoning=False, tools=[], messages=[
            {"role": "system", "content": "Answer only. No tools or actions."},
            {"role": "user", "content": prompt},
        ],
    )
    # No tools, search, saved conversation or cache name may be sent.
    require(set(payload) <= GROK_PAYLOAD_FIELDS and payload.get("model") == GROK_MODEL)
    require(payload.get("store") is False)
    payload["stream"] = True
    return ask(create_client, credential, GROK_ENDPOINT, payload, is_grok_limit, is_grok_signed_out)


def ask(create_client, credential, endpoint, payload, limited, signed_out):
    client = create_client(api_key=credential, base_url=endpoint, max_retries=0, timeout=40)
    require(str(client.base_url).rstrip("/") == endpoint.rstrip("/"))
    response = None
    try:
        with client.responses.create(**payload) as events:
            for event in events:
                if event.type in {"response.failed", "response.incomplete", "error"}:
                    broken = StreamError()
                    broken.body = f"{getattr(event, 'code', '')} {getattr(event, 'message', '')} {getattr(getattr(event, 'response', None), 'error', '')}"
                    raise broken
                item = getattr(event, "item", None)
                if item is not None:
                    require(item.type in {"message", "reasoning"})
                if event.type == "response.completed":
                    require(response is None)
                    response = event.response
    except Exception as error:
        if limited(error):
            raise SubscriptionLimit from None
        if signed_out(error):
            raise SignedOut from None
        raise
    require(response is not None and response.status == "completed" and not response.tools)
    require(all(item.type in {"message", "reasoning"} for item in response.output))
    text = response.output_text
    require(isinstance(text, str) and 0 < len(text.strip()) <= MAX_ANSWER)
    return text.strip()


# True only while the login is renewed. A renewal spends the old login, so its replacement must always be saved. Windows
# itself keeps this account's writes inside its own profile. Starting programs stays blocked.
renewing = False
FILE_EVENTS = {
    "open", "os.mkdir", "os.remove", "os.rmdir", "os.rename", "os.chmod", "os.chown", "os.utime",
    "os.link", "os.symlink", "os.truncate",
}


def prevent_mutations(event, args):
    # A fresh child needs no profile writes, plugin subprocesses, or Python bytecode cache.
    if renewing and event in FILE_EVENTS:
        return
    if event == "open":
        flags = args[2]
        if flags & (os.O_WRONLY | os.O_RDWR | os.O_CREAT | os.O_TRUNC | os.O_APPEND):
            raise PermissionError("Hermes answer is read-only")
    if event == "os.mkdir" and not Path(args[0]).is_dir():
        raise PermissionError("Hermes answer is read-only")
    if event in {
        "os.remove", "os.rmdir", "os.rename", "os.chmod", "os.chown", "os.utime",
        "os.link", "os.symlink", "os.truncate", "os.exec", "os.system", "os.spawn",
        "os.startfile", "subprocess.Popen", "sqlite3.connect",
    }:
        raise PermissionError("Hermes answer is read-only")


def installed_answer(prompt, root=None, grok=False):
    """Runs the locked copy that the service installed, with this account's own login and nobody else's."""
    global renewing
    # Each login has its own folder, so renewing one can't touch the other.
    home = (Path(os.environ["LOCALAPPDATA"]) / ("hermes-grok" if grok else "hermes")).resolve()
    root = root or Path(sys.executable).resolve().parent.parent
    install = root / "app"
    require((install / "run_agent.py").is_file())
    if grok:
        if not (home / "auth.json").is_file():
            raise SignedOut
        os.environ["HERMES_HOME"] = str(home)
        for name in ("HERMES_XAI_BASE_URL", "XAI_BASE_URL", "XAI_API_KEY"):
            os.environ.pop(name, None)
    require((home / "auth.json").is_file())
    # Plain paths: a package folder's own start-up files could lead back to the folder it was copied from.
    sys.path[:0] = [str(install), str(root / "packages")]
    sys.dont_write_bytecode = True
    logging.disable(logging.CRITICAL)
    os.environ["HERMES_SAFE_MODE"] = "1"
    os.environ["HERMES_ENABLE_PROJECT_PLUGINS"] = "0"
    os.environ["HERMES_DISABLE_LAZY_INSTALLS"] = "1"
    sys.addaudithook(prevent_mutations)
    from hermes_constants import get_hermes_home
    from hermes_cli.left_core_migration import installs_held
    from hermes_cli.plugins_discovery import suppress_plugin_discovery

    require(get_hermes_home().resolve() == home)
    if grok:
        with installs_held(), suppress_plugin_discovery():
            return installed_grok(prompt, home, get_hermes_home)
    with installs_held(), suppress_plugin_discovery():
        from agent.codex_headers import codex_cloudflare_headers
        from agent.transports.codex import ResponsesApiTransport
        from hermes_cli.auth_codex import DEFAULT_CODEX_BASE_URL, resolve_codex_runtime_credentials
        from openai import OpenAI

        def create_client(**kwargs):
            headers = codex_cloudflare_headers(kwargs["api_key"], base_url=kwargs["base_url"])
            return OpenAI(**kwargs, default_headers=headers)

        require(get_hermes_home().resolve() == home)
        # A login lasts days. This renews it when it is about to run out. Only one answer runs at a time.
        renewing = True
        try:
            runtime = resolve_codex_runtime_credentials()
        finally:
            renewing = False
        return answer_once(prompt, ResponsesApiTransport(), create_client, runtime, DEFAULT_CODEX_BASE_URL)


def installed_grok(prompt, home, get_hermes_home):
    global renewing
    from agent.transports.codex import ResponsesApiTransport
    from hermes_cli.auth import AuthError
    from hermes_cli.auth_xai import resolve_xai_oauth_runtime_credentials
    from openai import DefaultHttpxClient, OpenAI
    from tools.xai_http import hermes_xai_default_headers

    def create_client(**kwargs):
        # The question may go to this one address only, so a redirect is a failure.
        return OpenAI(**kwargs, default_headers={**hermes_xai_default_headers(), **GROK_HEADERS}, http_client=DefaultHttpxClient(follow_redirects=False))

    require(get_hermes_home().resolve() == home)
    # A Grok login lasts hours, so most answers renew it. Only one answer runs at a time.
    renewing = True
    try:
        runtime = resolve_xai_oauth_runtime_credentials()
    except AuthError as error:
        if error.relogin_required or error.code == "xai_oauth_tier_denied":
            raise SignedOut from None
        raise
    finally:
        renewing = False
    return answer_grok(prompt, ResponsesApiTransport(), create_client, runtime)


def main(argv, stdin, stdout, answer=installed_answer):
    if list(argv) not in ([], ["grok"]):
        return 1
    try:
        prompt = stdin.read(MAX_PROMPT + 1)
        require(len(prompt) <= MAX_PROMPT and prompt.strip())
        with open(os.devnull, "w") as quiet, redirect_stdout(quiet), redirect_stderr(quiet):
            text = answer(prompt, grok=True) if argv else answer(prompt)
        print(json.dumps({"text": text, "tools": []}), file=stdout)
        return 0
    except SubscriptionLimit:
        return SUBSCRIPTION_LIMIT_EXIT
    except SignedOut:
        return SIGNED_OUT_EXIT
    except (Exception, SystemExit) as error:
        return failure_code(error)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:], sys.stdin, sys.stdout))
