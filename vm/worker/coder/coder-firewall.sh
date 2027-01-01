#!/usr/bin/env bash
# Network limits for everything run by the Linux user paperclip-coder (Codex, Claude Code and whatever they start).
# Runs as root from paperclip-coder-worker.service before the worker starts. Any error stops the start.
#
# Allowed: the public internet over HTTPS/HTTP, name lookup, and two local doors: the guard proxy (3101) and the lease
# sidecar (3102). Refused: every other local service (Paperclip itself on 3100, the database, tunnels), the cloud
# machine's own identity service (169.254.169.254), the private network (Tailscale and LAN ranges) and mail ports.
set -euo pipefail
USER_NAME="${CODER_USER:-paperclip-coder}"
NFT="${CODER_NFT:-nft}"
ID="$(id -u "$USER_NAME")"
[ "$ID" -gt 0 ] || { echo "coder-firewall: refusing to limit uid $ID" >&2; exit 1; }
# One transaction: the old table is replaced, never missing in between.
"$NFT" -f - <<RULES
table inet paperclip_coder {}
delete table inet paperclip_coder
table inet paperclip_coder {
  chain out {
    type filter hook output priority 0; policy accept;
    meta skuid $ID jump limits
  }
  # Only packets owned by that user get here. Packets with no owner (resets, data still going out after a program closed
  # its connection) belong to everyone on this server and must never be refused.
  chain limits {
    ip daddr 127.0.0.53 meta l4proto { tcp, udp } th dport 53 accept
    ip daddr 127.0.0.1 tcp dport { 3101, 3102 } accept
    oifname "lo" reject
    ip daddr { 0.0.0.0/8, 10.0.0.0/8, 100.64.0.0/10, 127.0.0.0/8, 169.254.0.0/16, 172.16.0.0/12, 192.168.0.0/16, 224.0.0.0/3 } reject
    ip6 daddr { ::1, fc00::/7, fe80::/10, ff00::/8 } reject
    tcp dport { 80, 443 } accept
    reject
  }
}
RULES
RULES_NOW="$("$NFT" list table inet paperclip_coder)"
case "$RULES_NOW" in
  *"jump limits"*reject*) ;;
  *) echo "coder-firewall: rules are not in place" >&2; exit 1 ;;
esac
