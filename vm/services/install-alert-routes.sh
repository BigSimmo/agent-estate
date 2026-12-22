#!/usr/bin/env bash
# Installs the alert routes job on the Paperclip server. Run as root: bash -s <check|install|verify|block-telegram|unblock-telegram|undo>
# Holds no secrets. /etc/paperclip/alert-routes.env must already exist (see docs/alert-routes.md).
set -euo pipefail
SHA=fb45fa7821a52bf6eef1b9ca7527c139912be820
RAW="${RAW:-https://raw.githubusercontent.com/BigSimmo/agent-estate/$SHA/vm/services}"
R="${ROOT:-}"                       # test prefix only
SVC=$R/opt/paperclip/services; UNIT=$R/etc/systemd/system; ENVD=$R/etc/paperclip
BK=$R/root/audit-fix-backups/alert-routes
NAME=paperclip-alert-routes; OWNER="${OWNER:-root:root}"
DROP=$UNIT/$NAME.service.d
FILES="
858fe81229d48342cf35d8e8d6a37217437f4531c8c06a2b3c42b37ab8af0250 $NAME.mjs $SVC
e3d35f089402506db41b9572afc4824bbb7c7562ac2c29690453c87d525a33c7 quiet-hours.mjs $SVC
e5f6ad5e92f609d83382f75304ae73c156da49653f6b739a31fbe1e7971ddaf5 quiet-hours.json $SVC
89e4700965fdf01aa5327e5ac90ece6f0771d0dd329ecef9d7687ee890fa79e5 $NAME.service $UNIT
74c737a0935e6fb79633ed635237444834042704e53c3ecfc37c9647c92fd40e $NAME.timer $UNIT
"
die() { echo "STOP: $*" >&2; exit 1; }
sum() { sha256sum "$1" | cut -d' ' -f1; }

check() {
  local hm; hm=$((10#$(TZ=Australia/Perth date +%H%M)))
  if (( hm >= 2030 || hm < 330 )); then [ "${1:-}" = readonly ] || die "no server changes 20:30-03:30 AWST"; fi
  [ -f "$SVC/paperclip-ops-common.mjs" ] || die "ops-common missing"
  grep -q 'export function readEstop' "$SVC/paperclip-ops-common.mjs" || die "readEstop missing"
  local estop; estop=$(sed -n 's/^PAPERCLIP_ESTOP_FILE=//p' "$ENVD/paperclip.env" | tail -1)
  [ -n "$estop" ] || die "no emergency stop path set"
  [ ! -e "$estop" ] || die "the emergency stop is on; installing now would send a loud alert"
  for k in PAPERCLIP_NOTIFY_TELEGRAM_TOKEN PAPERCLIP_NOTIFY_TELEGRAM_CHAT; do grep -qE "^$k=.+" "$ENVD/notify.env" || die "$k missing"; done
  while read -r want f dir; do [ -n "$want" ] || continue
    if [ -e "$dir/$f" ] && [ "$(sum "$dir/$f")" != "$want" ]; then die "a different $f is already there"; fi
  done <<<"$FILES"
  echo "check ok"
}

envcheck() {
  local e=$ENVD/alert-routes.env k
  [ -f "$e" ] || die "alert-routes.env missing"
  [ "$(stat -c '%a %U:%G' "$e")" = "600 $OWNER" ] || die "alert-routes.env must be 600 $OWNER"
  for k in PUSHOVER_APP_TOKEN PUSHOVER_USER_KEY HEALTHCHECKS_ALERT_ROUTES_PING_URL; do [ "$(grep -cE "^$k=.+" "$e")" = 1 ] || die "$k missing or repeated"; done
}

run() { systemd-run --quiet --pipe --wait --collect -p User=paperclip-auto -p EnvironmentFile=/etc/paperclip/paperclip.env \
  -p EnvironmentFile=/etc/paperclip/notify.env -p EnvironmentFile=/etc/paperclip/alert-routes.env \
  /usr/bin/node /opt/paperclip/services/$NAME.mjs "$1"; }

undo() {
  systemctl disable --now $NAME.timer 2>/dev/null || true
  systemctl stop $NAME.service 2>/dev/null || true
  rm -rf "$DROP"
  # Remove only files this script added and nothing has changed since.
  if [ -f "$BK/added" ]; then
    while read -r want f dir; do [ -n "$want" ] || continue
      if grep -qxF "$dir/$f" "$BK/added" && [ -f "$dir/$f" ] && [ "$(sum "$dir/$f")" = "$want" ]; then
        case $f in quiet-hours.*) grep -lE "quiet-hours\.mjs" "$SVC"/*.mjs 2>/dev/null | grep -vqE "/($NAME|quiet-hours)\.mjs$" && { echo "kept $f: another job uses it"; continue; };; esac
        rm "$dir/$f"; echo "removed $f"
      fi
    done <<<"$FILES"
    rm "$BK/added"
  fi
  systemctl daemon-reload
  echo "UNDONE. Now pause the alert-routes check in Healthchecks, or it will alert."
}

install_all() {
  check; envcheck
  local tmp; tmp=$(mktemp -d); mkdir -p "$BK"; chmod 700 "$BK"; touch "$BK/added"
  while read -r want f dir; do [ -n "$want" ] || continue
    curl -fsS -m 30 -o "$tmp/$f" "$RAW/$f" || die "download failed: $f"
    [ "$(sum "$tmp/$f")" = "$want" ] || die "hash mismatch: $f"
  done <<<"$FILES"
  trap 'echo "failed, undoing" >&2; trap - ERR; undo; exit 1' ERR
  while read -r want f dir; do [ -n "$want" ] || continue
    [ -e "$dir/$f" ] && continue
    echo "$dir/$f" >> "$BK/added"
    install -m 0644 "$tmp/$f" "$dir/$f"
  done <<<"$FILES"
  rm -rf "$tmp"
  systemctl daemon-reload
  systemd-analyze verify "$UNIT/$NAME.service" "$UNIT/$NAME.timer"
  local out; out=$(run --dry-run); echo "$out"
  grep -q '"up":{"telegram":true,"pushover":true}' <<<"$out"
  grep -q '"sent":\[\]' <<<"$out"
  systemctl enable --now $NAME.timer
  systemctl start $NAME.service
  trap - ERR
  verify
}

verify() {
  systemctl is-active $NAME.timer
  systemctl show $NAME.service -p Result -p ExecMainStatus
  systemctl list-timers $NAME.timer --no-pager | sed -n 2p
  journalctl -u $NAME.service -n 20 --no-pager -o cat | grep '"event":"alert_routes"' | tail -1
}

case "${1:-}" in
  check) check readonly ;;
  install) install_all ;;
  verify) verify ;;
  # EnvironmentFile beats Environment=, so the wrong chat has to come from a later file.
  block-telegram) mkdir -p "$DROP"; echo 'PAPERCLIP_NOTIFY_TELEGRAM_CHAT=1' > "$DROP/blocked.env"; printf '[Service]\nEnvironmentFile=/etc/systemd/system/%s.service.d/blocked.env\n' $NAME > "$DROP/blocked.conf"; systemctl daemon-reload; echo blocked ;;
  unblock-telegram) rm -rf "$DROP"; systemctl daemon-reload; echo unblocked ;;
  loud-test) run --loud-test ;;
  undo) undo ;;
  *) echo "usage: check|install|verify|loud-test|block-telegram|unblock-telegram|undo" >&2; exit 2 ;;
esac
