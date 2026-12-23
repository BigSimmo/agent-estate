# Build plan: a text-only route for hermes-cloud

`hermes-cloud` stays blocked (`UNSAFE_WAKE_REASONS`) until every step below is done and checked. The PC model must never answer under its name. This plan changes nothing on the VM by itself.

## What has to be true
- The answer comes from the VM's own Hermes install and login, as one stateless call: `tools=[]`, `store=false`, no memory write, no session file.
- Only the Switchboard PC host can call it, with a dedicated Cloudflare Access service token.
- The VM refuses when the hub stop covers `hermes-cloud` (global, `hermes` or `hermes-cloud`), and fails closed if it can't read the stop.

## 1. VM service (needs Josh's yes, rollout thread)
- Before writing code, read the VM layout: the Hermes home, its Python venv, and whether `hermes-answer.py`'s imports (`agent.transports.codex`, `hermes_cli.auth_codex`) resolve there with `resolve_codex_runtime_credentials(read_only=True)`. `hermes-answer.py` expects `LOCALAPPDATA` to locate the Hermes home, so the VM service must set it, or the script needs a small VM-path change that is reviewed separately.
- Add `vm/services/hermes-text-endpoint.py`, a standard-library HTTP server bound to `127.0.0.1` only. It:
  - accepts `POST /answer` with up to 4 KB of text;
  - checks the hub stop through the existing relay marker (`/var/lib/paperclip-control`), and refuses with 503 if the stop is set or unreadable;
  - runs `hermes-answer.py` unchanged as a subprocess with a 60 s limit;
  - returns its JSON line (`{"text", "tools": []}`), or 429 when it exits 75.
- Add a `hermes-text-endpoint.service` unit modelled on `paperclip-hub-estop-relay.service`, as an unprivileged user with `ProtectSystem=strict`, `ProtectHome=read-only`, no write paths except a private tmp, and `RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX`.
- Tests: refusal under each stop flag, refusal on an unreadable stop, the 4 KB limit, 75 maps to 429, and the reply shape. Use made-up text only.

## 2. Access rule and token (Josh's yes, Cloudflare)
- A tunnel hostname such as `hermes-text.joshsimpson.me`, pointing to `http://127.0.0.1:<port>` on the VM.
- A Cloudflare Access application for that hostname, with one Service Auth policy that allows only a new service token, `switchboard-pc-hermes-cloud`. There is no browser or email login.
- The token's client ID and secret go only into the PC host's 1Password item. The installer writes them to `%LOCALAPPDATA%\switchboard\keys\hermes-cloud.json`, with the ACL limited to the host user.

## 3. PC recipe (code PR, after 1 and 2 are live)
- Add a `hermes-cloud-answer.mjs` recipe. It sends `CF-Access-Client-Id` and `CF-Access-Client-Secret`, has a 90 s limit, and accepts only `{"text", "tools": []}`. A 503 maps to stopped, a 429 to limited (75), and a 401 or 403 to signed out (77).
- Move `hermes-cloud` from `UNSAFE_WAKE_REASONS` to `SAFE_WAKE_RECIPES` and pin the new file in `switchboard-checks.ps1`.
- Its replies need no label, because the answer is Hermes Cloud's own model and login.

## 4. Checks after each step
- VM: `curl -s 127.0.0.1:<port>/answer` with made-up text returns one JSON line. Setting the stop makes it return 503.
- Edge: a call without the token gets the Access login page or a 403. A call with the token gets the answer.
- PC: the codex-style canary (`Create the file ...`) gets text back, and no file is created on the VM.

## Undo
- VM: `systemctl disable --now hermes-text-endpoint`, then remove the unit and the script.
- Edge: delete the Access application and the tunnel hostname, then revoke the service token.
- PC: revert the recipe PR, which puts `hermes-cloud` back in `UNSAFE_WAKE_REASONS`.
