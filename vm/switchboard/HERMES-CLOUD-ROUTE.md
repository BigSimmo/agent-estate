# A text-only route for hermes-cloud

## Current route: SSH from the PC host

Hermes Cloud is hosted by its maker and runs the maker's image. Only `/opt/data` survives, Josh has no Fly app to deploy, and a merge to our fork can't reach it. So the tunnel and image plan below can't be deployed, and it is kept only as a record.

`hermes-cloud-ssh.mjs` uses the PC's existing `hermes-cloud` SSH login. Each question carries the pinned Python on stdin, runs once with the server's own `/opt/hermes` install and `/opt/data` login, and leaves nothing behind.

- **Needs:** the PC awake, Tailscale up, and the `hermes-cloud` host key already in `known_hosts`.
- **Stop:** the PC host refuses or ends a run on a global, `hermes` or `hermes-cloud` stop. It ends the SSH session at once. A model call already made on the server may still finish, for at most 65 seconds, and its answer is dropped.
- **Breaks if:** an update to Hermes moves the imports in `hermes-cloud-answer.py`. The route then refuses with no answer.
- **Undo:** revert the change that added this route, then reinstall the PC trial files.

## Superseded: tunnel and image plan (not deployable)

`hermes-cloud` stays blocked (`UNSAFE_WAKE_REASONS`) until every step below is done and checked. The PC model must never answer under its name. This plan changes nothing on the server by itself.

## What has to be true
- The answer comes from the VM's own Hermes install and login, as one stateless call: `tools=[]`, `store=false`, no memory write, no session file.
- Only the Switchboard PC host can call it, with a dedicated Cloudflare Access service token.
- A hub stop covering `hermes-cloud` (global, `hermes` or `hermes-cloud`) refuses the question before it is sent. The PC host checks it, and the server has its own kill switch.

## Layout seen on 24 Dec 2026 (read-only)
- hermes-cloud is a Fly.io machine (ssh alias `hermes-cloud`), user `hermes` (uid 10000). It has **no systemd**. Services run under s6 (`main-hermes`, and `gateway-default` with a log, under `/run/hermes-service`). The 1Password op daemon and dbus also run.
- `HOME=/opt/data` and the code is in `/opt/hermes`. Python is `/opt/hermes/.venv/bin/python`, where `openai`, `agent`, `hermes_cli`, `agent.transports.codex` and `hermes_cli.auth_codex` all import.
- `/var/lib/paperclip-control`, `/etc/cloudflared` and the estop relay are **not** on this machine. They're on `paperclip-vm`.

## 1. Server-side answer script and service (needs Josh's yes)
- `hermes-answer.py` can't run unchanged. It looks for the install under `%LOCALAPPDATA%\hermes\hermes-agent`. Add `hermes-cloud-answer.py`, a reviewed copy that takes the install as `/opt/hermes` and checks `get_hermes_home()` against the actual Fly home (confirm with `/opt/hermes/.venv/bin/python -I -c "from hermes_constants import get_hermes_home; print(get_hermes_home())"`). It keeps the same `tools=[]`, `store=False`, audit-hook and payload checks, with tests ported from `test_hermes_answer.py`.
- Add `hermes-text-endpoint.py`, a standard-library HTTP server bound to `127.0.0.1`. It accepts `POST /answer` with up to 4 KB, runs the answer script with a 60 s limit, returns its JSON line, maps exit 75 to 429, and refuses everything else.
- Run it as a new s6 service (`hermes-text`) as user `hermes`, next to `main-hermes`. It never touches the gateway or memory. A kill switch: the service only answers while the root-owned `/etc/hermes-text/enabled` exists.
- **Stop:** this machine has no hub stop marker, and the PC host already refuses a hermes-cloud question when the hub stop covers it (global, `hermes`, `hermes-cloud`). As a second layer, the endpoint refuses unless the request carries a fresh Access JWT (see step 2), so a stopped or revoked PC can't reach it.

### Drafted (not deployed)
- `hermes-cloud-answer.py` loads `hermes-answer.py` and reuses its `answer_once`, `prevent_mutations` and `main` unchanged. Only the install (`/opt/hermes`) and home (`/opt/data`, to confirm on the machine) differ.
- `hermes-text-endpoint.py` is standard library only and listens on 127.0.0.1:8765. It verifies the Access JWT itself (RS256 against the team's certs, audience, issuer, expiry, and `common_name` equal to the service token's client ID), runs one answer at a time, and logs no requests. It returns 503 while the kill-switch file is missing (checked before and after each answer) or the config is unset. Cert fetches are serialised and tried at most once every 30 s, and a failed fetch fails closed. Connections time out after 10 s.
- `hermes-text.s6-run` is the s6 run script, run as user `hermes`. Root owns the code (`/opt/switchboard`, with `hermes-answer.py` beside it), the env directory `/etc/hermes-text/env` (one file each for ACCESS_TEAM_DOMAIN, ACCESS_AUD and ACCESS_CLIENT_ID, none of them secret) and the kill switch `/etc/hermes-text/enabled`, so the hermes user can't switch it on or change it.
- Tests: `test_hermes_cloud.py` uses synthetic RSA keys and no network.

## 2. How the PC reaches it (Josh's yes, Cloudflare and Fly)
- Prefer no public Fly port. Run `cloudflared` as a second s6 service on the Fly machine, with a new named tunnel to `hermes-text.joshsimpson.me`. That needs a tunnel credential, stored as a Fly secret.
- A Cloudflare Access application on that hostname, with one Service Auth policy for a new service token, `switchboard-pc-hermes-cloud`. No browser login.
- The endpoint also checks the `Cf-Access-Jwt-Assertion` header against the team's Access certs, so a request that bypasses the tunnel is refused.
- The token's client ID and secret go into the PC host's 1Password item. The installer writes them to `%LOCALAPPDATA%\switchboard\keys\hermes-cloud.json`, with the ACL limited to the host user.

## 3. PC recipe (code PR, after 1 and 2 are live)
- Add a `hermes-cloud-answer.mjs` recipe. It sends `CF-Access-Client-Id` and `CF-Access-Client-Secret`, has a 90 s limit, and accepts only `{"text", "tools": []}`. A 503 maps to stopped, a 429 to limited (75), and a 401 or 403 to signed out (77).
- Move `hermes-cloud` from `UNSAFE_WAKE_REASONS` to `SAFE_WAKE_RECIPES` and pin the new file in `switchboard-checks.ps1`.
- Its login is its own, but the model is fixed by `hermes-answer.py`, so its replies carry a label.

## 4. Checks after each step
- Fly machine: `curl -s 127.0.0.1:<port>/answer` without a JWT is refused. With the kill switch file removed, it's refused.
- Edge: a call without the token gets the Access login page or a 403. A call with the token gets the answer.
- PC: the codex-style canary (`Create the file ...`) gets text back, and no file is created on the VM.

## Undo
- Fly machine: delete `/etc/hermes-text/enabled` (instant off), then remove the `hermes-text` and `cloudflared` s6 services and the two scripts, and unset the Fly secret.
- Edge: delete the Access application and the tunnel hostname, then revoke the service token.
- PC: revert the recipe PR, which puts `hermes-cloud` back in `UNSAFE_WAKE_REASONS`.
