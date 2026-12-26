#!/usr/bin/env bash
# Installs the server's answering line (cloud-line.mjs). Run as root on the Paperclip server, from a checkout of this repository.
#   install   copies the listed files and the unit. Starts nothing.
#   pair      reads a one-time OpenClaw code on stdin and makes this line's own read-and-send device, once.
#   start     starts the line now and at every boot.
#   undo      stops the line and keeps it off. The PC answers again at once. Files, key and device stay for a later start.
# It touches no Paperclip file, setting or service. /etc/paperclip/switchboard-secrets.map must already name the key:
#   line.key  op://<agent vault>/<item>/credential
set -euo pipefail
UNIT=switchboard-cloud-line.service
ROOT=/opt/switchboard-line
STATE=/var/lib/switchboard-line
here="$(cd "$(dirname "$0")" && pwd)"
repo="$(cd "$here/../.." && pwd)"
[ "$(id -u)" = 0 ] || { echo "run as root" >&2; exit 1; }

case "${1:-}" in
  install)
    systemctl is-active --quiet "$UNIT" && { echo "stop the line first (undo)" >&2; exit 1; }
    fresh="$(mktemp -d /opt/.switchboard-line.XXXXXX)"
    trap 'rm -rf "$fresh"' EXIT
    while read -r file; do install -D -m 0644 -o root -g root "$repo/$file" "$fresh/$file"; done < "$here/cloud-line-files.txt"
    chmod -R u=rwX,go=rX "$fresh"
    if [ -e "$ROOT" ]; then mv "$ROOT" "$ROOT.before-$(date -u +%Y%m%dT%H%M%SZ)"; fi
    mv "$fresh" "$ROOT"
    trap - EXIT
    install -m 0644 -o root -g root "$here/$UNIT" "/etc/systemd/system/$UNIT"
    systemctl daemon-reload
    (cd "$ROOT" && find . -type f | sort | xargs sha256sum)
    ;;
  pair)
    install -d -m 0700 -o paperclip-worker -g paperclip-worker "$STATE"
    systemd-run --quiet --pipe --wait --collect -p User=paperclip-worker -p EnvironmentFile=/etc/paperclip/cloud-worker.env \
      -p Environment="SWITCHBOARD_STATE=$STATE" /usr/bin/node "$ROOT/vm/switchboard/cloud-openclaw.mjs" pair
    ;;
  start)
    [ -s "$STATE/openclaw-device.json" ] || { echo "pair first" >&2; exit 1; }
    [ "$(stat -c '%u %a' /etc/paperclip/switchboard-secrets.map)" = "0 600" ] || { echo "switchboard-secrets.map must be root's and 0600" >&2; exit 1; }
    systemctl enable --now "$UNIT"
    sleep 5
    systemctl is-active "$UNIT"
    ;;
  undo) systemctl disable --now "$UNIT" ;;
  *) echo "usage: $0 install|pair|start|undo" >&2; exit 2 ;;
esac
