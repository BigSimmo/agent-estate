# Hub emergency stop relay

_Last updated: 2026-12-24 by Claude. Last checked: 2027-01-01 by Claude (partly: live install)._

Every 60 seconds the Paperclip VM reads `GET https://edge.joshsimpson.me/api/estop/state` (public, no credentials) and mirrors the global emergency stop onto `/var/lib/paperclip-control/ESTOP`. This remains the only poll until the authenticated read below is configured.

## Individual stops

Use the relay's dedicated environment file for the following bindings. Keep credentials out of source control, command lines and logs. Never load the full Paperclip environment.

- `EDGE_HUB_TOKEN_FILE` enables the second poll. Point it at an existing protected, service-readable hub bearer file (mode 0600). Only `GET https://edge.joshsimpson.me/api/estop` receives that credential. URL overrides apply only to the public request. A check-in key cannot read this endpoint.
- Set `PAPERCLIP_COMPANY_ID` to the company configured on the guard. Prefer the private socket below. Existing installations without it can still use `PAPERCLIP_API_KEY` for an authorised operator through the loopback guard. The socket needs no Paperclip key on the relay and never falls back to HTTP.

### Optional private guard socket

The guard accepts one systemd descriptor named `paperclip-estop-relay`. Its listener only serves a projected roster (ID, name and status) and pauses agents verified against that company. It refuses other companies, request bodies, credentials, cancellations, resumes and TCP callers. The proxy uses its existing sweeper writer internally and checks ESTOP before and after the roster lookup. No operator allowlist changes are needed.

For an approved installation, back up the current guard, relay and units first. Keep the guard's existing `PAPERCLIP_COMPANY_ID` and writer binding. Install the matching scripts, `vm/services/paperclip-estop-relay.socket` and `vm/services/paperclip-hub-estop-relay.service.d/agent-socket.conf` at the corresponding service and systemd paths. Create the dedicated system group `paperclip-estop-relay` without login members. Only the relay unit receives that supplementary group. Never grant it to the shared `paperclip-auto` account. Keep the socket in root-owned `/run` with mode 0660.

Reload systemd and start the socket unit before restarting the guard so it inherits the descriptor. Verify the [guard sign-in check](guard-proxy-install.md), the protected socket permissions, the relay unit's roster read and a dry run. An empty hub list alone does not verify roster access. To undo, restore the prior files and unit configuration, disable the socket, reload systemd and restart the guard. Preserve all stop markers and existing pauses.

The relay reads `agent_stops.agents[].agent`. With a nonempty list it reads `GET /api/companies/<company>/agents` on the local guard. Supply an exact Paperclip ID or a unique display-name slug. Names ignore case and treat spaces, dots, underscores and hyphens as equivalent separators (`Codex Cloud` becomes `codex-cloud`). Use the exact Paperclip ID for irregular aliases such as `joshmail` for `Hermes Mail`. Any collision, including a name shadowing another ID, is refused.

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
- Fail-closed defaults to **10 minutes**. The first failed poll starts the clock. The first failed poll at or after the threshold stops all VM jobs. The marker uses `by: "hub-relay"` and reason `hub-unreachable`, so a later fresh clear can release it when the configured reads agree and remaining individual pauses are accounted for. A local stop is never overwritten. An explicit `PAPERCLIP_HUB_ESTOP_FAIL_CLOSED_AFTER_MIN` controls existing overrides.
- Only `https` on `edge.joshsimpson.me` or `hub.joshsimpson.me` is accepted. `PAPERCLIP_HUB_ESTOP_URL` changes the URL; `PAPERCLIP_HUB_ESTOP_ALLOW_HOST=<host>` allows one more host. Redirects are not followed.
- A URL with a port other than 443 is refused. The public response is capped at 64 KiB. The authenticated response is capped at 256 KiB to fit the hub's list even with multibyte reasons. Both caps apply to `Content-Length` and the body read.
- A marker the relay or `readEstop` can't open, or whose folder it can't reach, counts as a stop. Only a marker that is certainly missing is no stop. If the relay itself may not enter the folder or read the marker, a stop that is due fails with `write_failed` and exit code 1; it is never taken for somebody else's stop. So before installing, check that every service using `paperclip-ops-common.mjs` can reach its stop folder: `/var/lib/paperclip-control`, or the one in its own `PAPERCLIP_ESTOP_FILE`.
- Every run that isn't a dry run leaves a note in `hub-estop-relay.health` beside the marker: when it finished, and since when a stop, or one agent's pause, has not landed here. A pause held back while the whole server is stopped doesn't count. A name that Paperclip has no agent for is noted apart (`unknown_agent`). While Paperclip can't be asked, a named agent that last read back as paused (`settled`) doesn't count either. The [alert job](alert-routes.md) reads the note. If it can't be written, the stop still works, and after 3 minutes the alert job asks the hub itself.
- If the count of failed polls can't be saved, the 10-minute rule can't come due, so the run prints an `ERROR` line and exits 1.
- `--dry-run` prints the decision and writes nothing (including the failure-counter state file and the health note).

## Limits you should know

- **Pull model.** During an outage the relay cannot see a new global stop until a successful poll. The ten-minute default limits that window, measured from the first failed poll and applied on the next qualifying poll. The local stop remains available during an outage.
- **The relay only clears when the hub answers `stopped: false` and `corrupt: false`, both real booleans, with a fresh `server_time`.** If the hub answer lacks `corrupt` or sends it as anything other than a boolean, the relay never clears. That is safe, but a mirrored stop may then need a manual clear (move `ESTOP` aside).
- The read-then-write window is milliseconds; the re-check narrows it but is not an atomic lock.
- Clock skew larger than the allowed window makes a live hub look unreachable. Fix the clocks, or raise `PAPERCLIP_HUB_ESTOP_MAX_SKEW_SEC` only if you understand the replay risk.

Code: `vm/services/paperclip-hub-estop-relay.mjs` (`decideRelay` is the pure decision). Tests: `node --test vm/services/paperclip-hub-estop-relay.test.mjs`. `paperclip-hub-estop-contract.test.mjs` runs the relay and the readers on replies printed by the hub's own code (`fixtures/hub-estop-replies.json`). After a change to the hub's stop replies, print them again with `fixtures/make-hub-estop-replies.mjs`.

## Install on the VM

**Install only after the hub endpoint is live.** Check first: `curl -s https://edge.joshsimpson.me/api/estop/state` must print JSON with `stopped`, `corrupt`, `effective_expiry` and `server_time` (and no `reason`). Until then the relay would only log `http_401`/`http_404` and change nothing. Do this only when Josh approves. Back up first. This restarts nothing else: it adds one timer and one short-lived job. The guard proxy, sidecar, sweeper and Paperclip itself are untouched.

1. Back up: `sudo cp -a /opt/paperclip/services /opt/paperclip/services.bak-$(date +%F)`.
2. Copy `paperclip-hub-estop-relay.mjs` to `/opt/paperclip/services/` (it imports `paperclip-ops-common.mjs`, already there), and `paperclip-hub-estop-relay.service` and `.timer` to `/etc/systemd/system/`.
3. Put any overrides in `/etc/paperclip/hub-estop-relay.env` (the unit loads only this file). Check `PAPERCLIP_HUB_ESTOP_FAIL_CLOSED_AFTER_MIN` in particular. An old explicit `0` disables the outage timer. An unset value uses the ten-minute default.
4. Check `/var/lib/paperclip-control` is writable by `paperclip-auto` (the job needs to write and rename the marker there, and to keep the failure-counter state file).
5. Dry run first: `sudo -u paperclip-auto node /opt/paperclip/services/paperclip-hub-estop-relay.mjs --dry-run`. Expect `action=none` while the hub is clear.
6. Enable: `sudo systemctl daemon-reload && sudo systemctl enable --now paperclip-hub-estop-relay.timer`. Check with `systemctl list-timers paperclip-hub-estop-relay.timer` and `journalctl -u paperclip-hub-estop-relay -n 5`.

**One-step undo:** `sudo systemctl disable --now paperclip-hub-estop-relay.timer`. A marker the relay wrote stays until the hub clears it or someone removes it by hand; that is the safe direction.
