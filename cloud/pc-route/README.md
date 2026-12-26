# Two routes from Hermes Cloud to the PC (JOSA-1894)

`pc` runs one PowerShell command on the PC. It tries the routes in `/opt/data/cf-route/order`, one name per line: `cloudflare`, `tailscale`. With no order file it uses Tailscale only.

- **A route counts once its login is open.** Nothing has been sent by then, so trying the next route is safe.
- **The command goes once.** If the link is cut after that, `pc` exits 255 and says the command may already have run. It does not try the other route. The existing exact read-only list still retries.
- **Same checks on both routes.** `preflight_safety.py` (which includes ESTOP) runs before each login and again before sending. The PC's own gate and SSH key are the same on both.
- **Fails closed.** `proxy.sh` refuses if the pass file is missing, incomplete or not private. `pc` then uses Tailscale.
- **Not covered.** The Paperclip VM to Hermes Cloud link stays on Tailscale only. The Paperclip queue also relies on Cloudflare, so it is not a backup for the Cloudflare route.

`health.py` opens and closes a login on each route every five minutes. It uses no model and sends no command. It speaks after two misses in a row and once on recovery. It runs the same safety check first and stays out if that refuses. A route it finds down is tried last for the next 15 minutes.

## Links that back each other up

- `pc_tunnel.sh` (live at `/opt/data/scripts/`) keeps the Hermes API link to the PC open. It uses Tailscale, or Cloudflare when Tailscale is not ready or `health.py` has marked it down. The safety check, lock, login key and pinned PC identity are the same on both.
- `pc_route_health.py` (live at `/opt/data/scripts/`) is the five-minute job. It pings the outside alarm, runs `health.py`, rebuilds the API link if it does not answer, adds a line to `watch.log`, then runs `vm_health.py`.
- `vm_health.py` checks the Cloudflare route to the Paperclip VM by reading the login greeting only. No login, no command.
- `outside-alarm/ping.py` tells Healthchecks.io that Hermes Cloud is alive. If the pings stop, Healthchecks.io messages Josh. Links live in `/opt/data/secrets/outside-alarm.json`, mode 600, never in the repo. It also sends the `paperclip-sweeper` ping, but only when Paperclip's own health page answers `ok`. So that check watches the Paperclip server, not each sweep. If the sweeper is ever given its own ping (see the main README), remove this one first or it will hide a stuck sweeper.

## Files on Hermes Cloud

- `/opt/data/bin/pc`: this helper
- `/opt/data/cf-route/`: `order`, `config` (SSH alias `pc-cf`, same pinned host key as `pc`), `proxy.sh`, `health.py`, `bin/cloudflared` (2026.12.2, sha256 `758796d8fdea3c095a6899865e50a7a80b99d12d63a6e0e881ac14dcb1da51c2`)
- `/opt/data/secrets/cf-pc-ssh.env`: the pass, mode 600, never in the repo

On the PC, the Windows service `AgentSshTunnel` runs the tunnel from `C:\ProgramData\AgentSshTunnel`.

## Undo

Tailscale first again, takes effect on the next command:

    echo tailscale > /opt/data/cf-route/order

Old helper back: copy the saved `pc` from `/opt/data/backups/` over `/opt/data/bin/pc`.

## Tests

    python3 cloud/pc-route/test_pc_route.py
    python3 cloud/pc-route/test_health.py
    python3 cloud/pc-route/test_vm_health.py
    (cd cloud/pc-route/outside-alarm && python3 -m unittest test_ping)

All use fakes only.
