# Reaching the PC from Hermes Cloud

Picks a route to the PC, checks each route, and sends each plan once (JOSA-872, JOSA-960). **Nothing in production uses this yet.** Connecting it to real routes and switching over is a separate decision for Josh.

    node --test tools/pc-route/pc-route.test.mjs

- **Independent routes.** Each route names what it depends on. The local Hermes API runs through the same SSH link as guarded SSH, so when one fails to connect the other is skipped and the plan goes to a route that does not use that link, such as the Paperclip queue.
- **One send.** The turn to send is claimed on disk before anything leaves. If a reply is lost, only the same route is asked what happened. Another route is tried only when the first never had the plan and has agreed to refuse a late copy. A route that can't do that leaves the plan as "uncertain" for a person to settle.
- **Overload.** "Deferred" counts as delivered: the PC holds the work and runs it when it has room.
- **Health.** `check()` is meant to run every five minutes. Two failures in a row mark a route down and raise one alert; one more follows on recovery. `feed()` reports a route as unknown once its last check is over ten minutes old.

The state folder must be on a local disk shared by every caller. Records are kept, so a repeated plan always returns its first result.

Tests use a made-up PC. No real route, overload or failover has been exercised with this code.

## Real routes

`routes.mjs` is built but **not on**. It orders Cloudflare SSH, Tailscale SSH and the Paperclip queue (Tailscale first on the same LAN), and `runOnce()` sends a raw shell command at most once after an ESTOP check and a connect probe. A cut connection, timeout or ssh exit 255 after sending is "uncertain" and is never repeated. Nothing here calls a real host. Switching it on is a separate decision for Josh.

    node --test tools/pc-route/
