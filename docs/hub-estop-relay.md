# Hub emergency stop relay

The cloud hub (`https://edge.joshsimpson.me`) has a global emergency stop. This small service makes the Paperclip VM obey it. Every 60 seconds it reads `GET https://edge.joshsimpson.me/api/estop/state` (public, read-only, no credentials sent; the older `/api/estop` needs auth, so the relay would always be refused there) and mirrors the answer onto the VM's own stop marker, `/var/lib/paperclip-control/ESTOP`.

This is a pull relay. It does not add a push endpoint, and it does not need a stored secret on the VM.

## What it does

- Hub says `stopped: true` or `corrupt: true`: writes the marker with `by: "hub-relay"` and the fixed reason `hub-estop`. The public endpoint returns exactly `{stopped, corrupt, effective_expiry, server_time}` and no reason; the relay reads only those fields (strict booleans for `stopped` and `corrupt`) and ignores anything else. The hub's `effective_expiry` is passed on only if it is in the future; otherwise the stop is permanent until cleared.
- Hub says `stopped: false` and `corrupt: false`: moves the marker aside to `ESTOP.cleared-<timestamp>` (evidence kept, nothing deleted), and only if its `by` is exactly `hub-relay`. A stop set locally or by anyone else is never cleared, and an unreadable marker is never cleared.
- A stop already active from someone else is never overwritten or relabelled (re-checked just before the write). An expired local marker is inert and does not block a hub stop.
- A stop the relay already mirrored is rewritten only to strengthen it (the hub extended the expiry or made it permanent).
- If the hub stops but the marker cannot be written (permissions, full disk), the run prints an `ERROR` line and exits 1, so `systemctl status` and the journal show a failure.
- Hub unreachable, slow (10 s timeout), not 200, not JSON, missing fields, or a stale `server_time`: touches nothing and exits 0, unless the optional fail-closed setting below is on. It prints one line per run and never prints response bodies.
- `server_time` must parse and must sit within 120 seconds of the VM clock (`PAPERCLIP_HUB_ESTOP_MAX_SKEW_SEC`, default 120). A missing, invalid, stale, or future timestamp is treated as unavailable, so a replayed or cached answer cannot apply or clear a stop.
- After 5 consecutive failed polls (`PAPERCLIP_HUB_ESTOP_FAIL_ALERT_AFTER`, default 5) the run prints one `WARNING HUB_UNREACHABLE` line. Later failed polls stay quiet until a good hub answer resets the counter. The count lives in `/var/lib/paperclip-control/hub-estop-relay.state` (same directory as the marker; no secret).
- Optional fail-closed is **off by default**. Set `PAPERCLIP_HUB_ESTOP_FAIL_CLOSED_AFTER_MIN` to a positive number of minutes only if you want the VM to write ESTOP after that long with no usable hub answer. The marker uses `by: "hub-relay"` and reason `hub-unreachable`, so a later good `stopped: false` / `corrupt: false` answer can clear it. If a temporary hub-relay stop is already in place, fail-closed rewrites it as a permanent stop so the old expiry cannot lift it during the outage. A local stop is never overwritten. Leave this unset so a hub outage does not freeze every agent.
- Only `https` on `edge.joshsimpson.me` or `hub.joshsimpson.me` is accepted. `PAPERCLIP_HUB_ESTOP_URL` changes the URL; `PAPERCLIP_HUB_ESTOP_ALLOW_HOST=<host>` allows one more host. Redirects are not followed.
- A URL with a port other than 443 is refused. A response over 64 KB (by `Content-Length` or while reading) is dropped.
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
