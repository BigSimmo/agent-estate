#!/bin/bash
# SSH proxy over Cloudflare. The pass comes from a private file into the environment, never into arguments.
set -eu
f=/opt/data/secrets/cf-pc-ssh.env
[ "$(stat -c '%a %u' "$f")" = "600 $(id -u)" ] || { echo "cf-route: pass file missing or not private" >&2; exit 78; }
set -a; . "$f"; set +a
[ -n "${TUNNEL_SERVICE_TOKEN_ID:-}" ] && [ -n "${TUNNEL_SERVICE_TOKEN_SECRET:-}" ] || { echo "cf-route: pass incomplete" >&2; exit 78; }
exec /opt/data/cf-route/bin/cloudflared access ssh --hostname pc-ssh.joshsimpson.me
