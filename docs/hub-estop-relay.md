# Hub emergency stop relay

Every 60 seconds the Paperclip VM reads `GET https://edge.joshsimpson.me/api/estop/state` (public, no credentials) and mirrors the global emergency stop onto `/var/lib/paperclip-control/ESTOP`. This remains the only poll until the authenticated read below is configured.

## Individual stops

Use the relay's dedicated environment file for the following bindings. Keep credentials out of source control, command lines and logs. Never load the full Paperclip environment.

- `EDGE_HUB_TOKEN_FILE` enables the second poll. Point it at an existing protected, service-readable hub bearer file (mode 0600). Only `GET https://edge.joshsimpson.me/api/estop` receives that credential. URL overrides apply only to the public request. A check-in key cannot read this endpoint.
- `PAPERCLIP_COMPANY_ID` and `PAPERCLIP_API_KEY` identify the company and an existing operator agent authorised to pause through the guard. Keep the operator credential separate from the hub bearer. The relay needs no board key. Verify the operator can read the roster and the existing guard allows the pause before relying on this route.

The relay reads `agent_stops.agents[].agent`. With a nonempty list it reads `GET /api/companies/<company>/agents` on the local guard (`127.0.0.1:3101`). Supply an exact Paperclip ID or a unique display-name slug. Names ignore case and treat spaces, dots, underscores and hyphens as equivalent separators (`Codex Cloud` becomes `codex-cloud`). Use the exact Paperclip ID for irregular aliases such as `joshmail` for `Hermes Mail`. Any collision, including a name shadowing another ID, is refused.

A matching agent already paused needs no write. Otherwise the relay sends one `POST /api/agents/<id>/pause` per target through that guard. Paperclip pauses can cancel running jobs and prevent new handouts. The next poll checks the roster again, including after a lost reply. A dry run only reads and reports the number planned.

Only Josh can lift the individual hub stop and resume the agent in Paperclip. An empty list, expiry of a global stop or disabling the timer never resumes an agent. An unresolved name, missing local configuration or refused pause fails the run visibly. Other valid targets still get their pauses. The guard blocks writes during global ESTOP. If the global stop clears while a target still needs pausing, the relay holds its marker and reports `agent_pause_held_by_estop`. Josh must resolve the overlap before the relay can clear it. No guard is bypassed.

Either fresh endpoint can impose a global stop. A missing, malformed or corrupt agent listing in a fresh authenticated response stops everyone immediately. An unavailable or stale authenticated response prevents a clear, fails the run and counts towards the optional outage timer when the public response does not already require a stop. A valid individual stop still applies if the public read fails.

## What it does

- Hub says `stopped: true` or `corrupt: true`: writes the marker with `by: "hub-relay"` and the fixed reason `hub-estop`. The public endpoint returns exactly `{stopped, corrupt, effective_expiry, server_time}` and no reason; the relay reads only those fields (strict booleans for `stopped` and `corrupt`) and ignores anything else. The hub's `effective_expiry` is passed on only if it is in the future; otherwise the stop is permanent until cleared.
- Hub says `stopped: false` and `corrupt: false`: moves the marker aside to `ESTOP.cleared-<timestamp>` (evidence kept, nothing deleted), and only if its `by` is exactly `hub-relay`. A stop set locally or by anyone else is never cleared, and an unreadable marker is never cleared.
- A stop already active from someone else is never overwritten or relabelled (re-checked just before the write). An expired local marker is inert and does not block a hub stop.
- A stop the relay already mirrored is rewritten only to strengthen it (the hub extended the expiry or made it permanent).
- If the hub stops but the marker cannot be written (permissions, full disk), the run prints an `ERROR` line and exits 1, so `systemctl status` and the journal show a failure.
- If the public read is unavailable (10 s timeout, non-200, invalid JSON, missing fields or stale timestamp), it cannot clear a marker. Public-only failures exit 0 unless a required stop write fails. No response bodies are printed.
- `server_time` must parse and must sit within 120 seconds of the VM clock (`PAPERCLIP_HUB_ESTOP_MAX_SKEW_SEC`, default 120). A missing, invalid, stale, or future timestamp is treated as unavailable, so a replayed or cached answer cannot apply or clear a stop.
- After 5 consecutive failed polls (`PAPERCLIP_HUB_ESTOP_FAIL_ALERT_AFTER`, default 5) the run prints one `WARNING HUB_UNREACHABLE` line. Later failed polls stay quiet until a good hub answer resets the counter. The count lives in `/var/lib/paperclip-control/hub-estop-relay.state` (same directory as the marker; no secret).
- Optional fail-closed is **off by default**. Set `PAPERCLIP_HUB_ESTOP_FAIL_CLOSED_AFTER_MIN` to a positive number of minutes only if you want the VM to write ESTOP after that long with no usable hub answer. The marker uses `by: "hub-relay"` and reason `hub-unreachable`, so a later good `stopped: false` / `corrupt: false` answer can clear it. A local stop is never overwritten. Leave this unset so a hub outage does not freeze every agent.
- Only `https` on `edge.joshsimpson.me` or `hub.joshsimpson.me` is accepted. `PAPERCLIP_HUB_ESTOP_URL` changes the URL; `PAPERCLIP_HUB_ESTOP_ALLOW_HOST=<host>` allows one more host. Redirects are not followed.
- A URL with a port other than 443 is refused. The public response is capped at 64 KiB. The authenticated response is capped at 256 KiB to fit the hub's list even with multibyte reasons. Both caps apply to `Content-Length` and the body read.
- `--dry-run` prints the decision and writes nothing (including the failure-counter state file).

## Limits you should know

- **Pull model: if the hub is unreachable while it is stopped, the relay does not stop the VM** unless you turned on `PAPERCLIP_HUB_ESTOP_FAIL_CLOSED_AFTER_MIN`. By default the relay never starts a stop because of an error. The local stop (writing the marker by hand) is still available. After five failed polls it does warn once (`HUB_UNREACHABLE`).
- **The relay only clears when the hub answers `stopped: false` and `corrupt: false`, both real booleans, with a fresh `server_time`.** If the hub answer lacks `corrupt` or sends it as anything other than a boolean, the relay never clears. That is safe, but a mirrored stop may then need a manual clear (move `ESTOP` aside).
- The read-then-write window is milliseconds; the re-check narrows it but is not an atomic lock.
- Clock skew larger than the allowed window makes a live hub look unreachable. Fix the clocks, or raise `PAPERCLIP_HUB_ESTOP_MAX_SKEW_SEC` only if you understand the replay risk.

Code: `vm/services/paperclip-hub-estop-relay.mjs` (`decideRelay` is the pure decision). Tests: `node --test vm/services/paperclip-hub-estop-relay.test.mjs`.

## Install on the VM

**Install only after the hub endpoint is live.** Check first: `curl -s https://edge.joshsimpson.me/api/estop/state` must print JSON with `stopped`, `corrupt`, `effective_expiry` and `server_time` (and no `reason`). Until then the relay would only log `http_401`/`http_404` and change nothing. Do this only when Josh approves. Back up first. This restarts nothing else: it adds one timer and one short-lived job. The guard proxy, sidecar, sweeper and Paperclip itself are untouched.

1. Back up: `sudo cp -a /opt/paperclip/services /opt/paperclip/services.bak-$(date +%F)`.
2. Copy `paperclip-hub-estop-relay.mjs` to `/opt/paperclip/services/` (it imports `paperclip-ops-common.mjs`, already there), and `paperclip-hub-estop-relay.service` and `.timer` to `/etc/systemd/system/`.
3. Optional settings (`PAPERCLIP_HUB_ESTOP_URL`, `PAPERCLIP_HUB_ESTOP_ALLOW_HOST`, `PAPERCLIP_HUB_ESTOP_MAX_SKEW_SEC`, `PAPERCLIP_HUB_ESTOP_FAIL_ALERT_AFTER`, `PAPERCLIP_HUB_ESTOP_FAIL_CLOSED_AFTER_MIN`) go in `/etc/paperclip/hub-estop-relay.env` (the unit loads only this file, never `paperclip.env`, so no other secret reaches the relay). Skip the file to use the defaults. Leave `PAPERCLIP_HUB_ESTOP_FAIL_CLOSED_AFTER_MIN` unset unless you have decided that a long hub outage should freeze the VM.
4. Check `/var/lib/paperclip-control` is writable by `paperclip-auto` (the job needs to write and rename the marker there, and to keep the failure-counter state file).
5. Dry run first: `sudo -u paperclip-auto node /opt/paperclip/services/paperclip-hub-estop-relay.mjs --dry-run`. Expect `action=none` while the hub is clear.
6. Enable: `sudo systemctl daemon-reload && sudo systemctl enable --now paperclip-hub-estop-relay.timer`. Check with `systemctl list-timers paperclip-hub-estop-relay.timer` and `journalctl -u paperclip-hub-estop-relay -n 5`.

**One-step undo:** `sudo systemctl disable --now paperclip-hub-estop-relay.timer`. A marker the relay wrote stays until the hub clears it or someone removes it by hand; that is the safe direction.
