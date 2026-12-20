# Hub emergency stop relay

The cloud hub (`https://edge.joshsimpson.me`) has a global emergency stop. This small service makes the Paperclip VM obey it. Every 60 seconds it reads `GET /api/estop` (public, read-only, no credentials sent) and mirrors the answer onto the VM's own stop marker, `/var/lib/paperclip-control/ESTOP`.

## What it does

- Hub says `stopped: true` or `corrupt: true`: writes the marker with `by: "hub-relay"` and reason `hub-estop: <hub reason>` (cleaned, at most 150 characters). The hub's `effective_expiry` is passed on only if it is in the future; otherwise the stop is permanent until cleared.
- Hub says `stopped: false` and `corrupt: false`: moves the marker aside to `ESTOP.cleared-<timestamp>` (evidence kept, nothing deleted), and only if its `by` is exactly `hub-relay`. A stop set locally or by anyone else is never cleared, and an unreadable marker is never cleared.
- A stop already set by someone else is never overwritten or relabelled.
- Hub unreachable, slow (10 s timeout), not 200, not JSON, or missing fields: touches nothing and exits 0. It never starts a stop just because the hub is down. It prints one line per run and never prints response bodies.
- Only `https` on `edge.joshsimpson.me` or `hub.joshsimpson.me` is accepted. `PAPERCLIP_HUB_ESTOP_URL` changes the URL; `PAPERCLIP_HUB_ESTOP_ALLOW_HOST=<host>` allows one more host. Redirects are not followed.
- `--dry-run` prints the decision and writes nothing.

Code: `vm/services/paperclip-hub-estop-relay.mjs` (`decideRelay` is the pure decision). Tests: `node --test vm/services/paperclip-hub-estop-relay.test.mjs`.

## Install on the VM

Do this only when Josh approves. Back up first. This restarts nothing else: it adds one timer and one short-lived job. The guard proxy, sidecar, sweeper and Paperclip itself are untouched.

1. Back up: `sudo cp -a /opt/paperclip/services /opt/paperclip/services.bak-$(date +%F)`.
2. Copy `paperclip-hub-estop-relay.mjs` to `/opt/paperclip/services/` (it imports `paperclip-ops-common.mjs`, already there), and `paperclip-hub-estop-relay.service` and `.timer` to `/etc/systemd/system/`.
3. Check `/var/lib/paperclip-control` is writable by `paperclip-auto` (the job needs to write and rename the marker there).
4. Dry run first: `sudo -u paperclip-auto node /opt/paperclip/services/paperclip-hub-estop-relay.mjs --dry-run`. Expect `action=none` while the hub is clear.
5. Enable: `sudo systemctl daemon-reload && sudo systemctl enable --now paperclip-hub-estop-relay.timer`. Check with `systemctl list-timers paperclip-hub-estop-relay.timer` and `journalctl -u paperclip-hub-estop-relay -n 5`.

**One-step undo:** `sudo systemctl disable --now paperclip-hub-estop-relay.timer`. A marker the relay wrote stays until the hub clears it or someone removes it by hand; that is the safe direction.
