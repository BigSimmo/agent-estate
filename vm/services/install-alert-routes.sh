#!/usr/bin/env bash
# Installs the alert routes job on the Paperclip server. Run as root: bash -s <check|install|verify|block-telegram|unblock-telegram|undo>
# Holds no secrets. Telegram must already be set up. Pushover and Healthchecks are optional (see docs/alert-routes.md).
set -euo pipefail
SHA=8d7841e38111a1d65a95c5045fe017276df2f7d5
RAW="${RAW:-https://raw.githubusercontent.com/BigSimmo/agent-estate/$SHA/vm/services}"
R="${ROOT:-}"                       # test prefix only
SVC=$R/opt/paperclip/services; UNIT=$R/etc/systemd/system; ENVD=$R/etc/paperclip
BK=$R/root/audit-fix-backups/alert-routes
NAME=paperclip-alert-routes; OWNER="${OWNER:-root:root}"
DROP=$UNIT/$NAME.service.d
FILES="
e8b50f247017ef92a5f94e982383cfe5883790882d68f8e050d192056fae7926 $NAME.mjs $SVC
43120ce58db11f55d50915d59a51a91c204f8fb13ce9cfb1f451d82b0bde7359 quiet-hours.mjs $SVC
e5f6ad5e92f609d83382f75304ae73c156da49653f6b739a31fbe1e7971ddaf5 quiet-hours.json $SVC
d1ff16c36baac664f5ee26644a057b462d74761a3e78fad249eecba6b1da8f7b $NAME.service $UNIT
74c737a0935e6fb79633ed635237444834042704e53c3ecfc37c9647c92fd40e $NAME.timer $UNIT
"
die() { echo "STOP: $*" >&2; exit 1; }
sum() { sha256sum "$1" | cut -d' ' -f1; }

# Any doubt about the emergency stop counts as "on".
stopcheck() {
  local p
  [ "$(grep -cE '^[[:space:]]*PAPERCLIP_ESTOP_FILE[[:space:]]*=' "$ENVD/paperclip.env")" = 1 ] || die "the emergency stop path isn't set exactly once"
  ! grep -qE '^[[:space:]]*PAPERCLIP_ESTOP_FILE[[:space:]]*=' "$ENVD/notify.env" || die "notify.env also sets the emergency stop path"
  p=$(sed -nE 's/^PAPERCLIP_ESTOP_FILE=//p' "$ENVD/paperclip.env" | tr -d '\r')
  if [[ $p =~ ^\"([^\"]*)\"[[:space:]]*$ || $p =~ ^\'([^\']*)\'[[:space:]]*$ ]]; then p=${BASH_REMATCH[1]}; fi
  [[ $p =~ ^/[A-Za-z0-9._/-]+$ ]] || die "can't read the emergency stop path"
  [ -d "$(dirname "$p")" ] || die "the emergency stop folder is missing"
  [ ! -e "$p" ] && [ ! -L "$p" ] || die "the emergency stop is on; installing now would send a loud alert"
}

# A cloud Git mirror may lag behind a revocation. Ask GitHub for the current
# reviewed commit and pin the policy read to it. Never follow a redirect.
window_policy() {
  local sha reply
  sha=$(curl -q -fsS --max-time 10 --max-filesize 128 -H 'Accept: application/vnd.github.sha' \
    -H 'Cache-Control: no-cache' "https://api.github.com/repos/BigSimmo/agent-estate/commits/review-base?check=$(date +%s)" \
    -w ':%{http_code}') || return 1
  [[ $sha =~ ^([0-9a-f]{40}):200$ ]] || return 1
  sha=${BASH_REMATCH[1]}
  reply=$(curl -q -fsS --max-time 10 --max-filesize 128 \
    "https://raw.githubusercontent.com/BigSimmo/agent-estate/$sha/vm/services/paperclip-window-owner-approval.conf" \
    -w ':%{http_code}') || return 1
  [[ $reply == *:200 ]] || return 1
  printf '%s' "${reply%:200}"
}

window() {
  local now hm policy end stamp
  now=$(TZ=AWST-8 date +%Y%m%d%H%M) || die "clock unavailable"
  [[ $now =~ ^[0-9]{12}$ ]] || die "invalid clock"
  hm=$((10#${now:8}))
  if (( hm >= 330 && hm < 2030 )); then echo "Outside the nightly hold"; return; fi
  policy=$(window_policy 2>/dev/null) || die "nightly hold 20:30-03:30 AWST (no verified exception)"
  if [[ $policy == disabled ]]; then echo "Nightly hold disabled by owner"; return; fi
  if [[ $policy =~ ^until[[:space:]]([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2})$ ]]; then
    end=${BASH_REMATCH[1]}
    stamp=$(TZ=AWST-8 date -d "${end/T/ }" +%Y%m%d%H%M) || die "invalid expiry"
    now=$(TZ=AWST-8 date +%Y%m%d%H%M) || die "clock unavailable"
    if [[ $now =~ ^[0-9]{12}$ && $stamp =~ ^[0-9]{12}$ && $now < $stamp ]]; then
      echo "Nightly hold suspended until $end AWST"; return
    fi
  fi
  die "nightly hold 20:30-03:30 AWST"
}

check() {
  if [ "${1:-}" != readonly ]; then window; fi
  [ -f "$SVC/paperclip-ops-common.mjs" ] || die "ops-common missing"
  grep -q 'export function readEstop' "$SVC/paperclip-ops-common.mjs" || die "readEstop missing"
  stopcheck
  for k in PAPERCLIP_NOTIFY_TELEGRAM_TOKEN PAPERCLIP_NOTIFY_TELEGRAM_CHAT; do grep -qE "^$k=.+" "$ENVD/notify.env" || die "$k missing"; done
  while read -r want f dir; do [ -n "$want" ] || continue
    if [ -e "$dir/$f" ] && [ "$(sum "$dir/$f")" != "$want" ]; then die "a different $f is already there"; fi
  done <<<"$FILES"
  echo "check ok"
}

has() { [ -f "$ENVD/alert-routes.env" ] && grep -qE "^$1=.+" "$ENVD/alert-routes.env"; }

# Telegram is required (see check), so there is never no route at all. Says plainly which optional ones are missing.
envcheck() {
  local e=$ENVD/alert-routes.env k
  if [ -e "$e" ]; then
    [ "$(stat -c '%a %U:%G' "$e")" = "600 $OWNER" ] || die "alert-routes.env must be 600 $OWNER"
    for k in PUSHOVER_APP_TOKEN PUSHOVER_USER_KEY HEALTHCHECKS_ALERT_ROUTES_PING_URL; do [ "$(grep -cE "^$k=" "$e")" -le 1 ] || die "$k repeated"; done
  fi
  if has PUSHOVER_APP_TOKEN; then has PUSHOVER_USER_KEY || die "PUSHOVER_USER_KEY missing"
  elif has PUSHOVER_USER_KEY; then die "PUSHOVER_APP_TOKEN missing"
  else echo "NOT SET UP: Pushover. Alerts will go by Telegram only, so nothing arrives if Telegram fails."; fi
  has HEALTHCHECKS_ALERT_ROUTES_PING_URL || echo "NOT SET UP: Healthchecks. Nobody will be told if this server dies."
}

run() { systemd-run --quiet --pipe --wait --collect -p User=paperclip-auto -p EnvironmentFile=/etc/paperclip/paperclip.env \
  -p EnvironmentFile=/etc/paperclip/notify.env -p EnvironmentFile=-/etc/paperclip/alert-routes.env \
  /usr/bin/node /opt/paperclip/services/$NAME.mjs "$1"; }

# Removes only this script's own test drop-in.
unblock() { rm -f "$DROP/blocked.conf" "$DROP/blocked.env"; rmdir "$DROP" 2>/dev/null || true; }

undo() {
  systemctl disable --now $NAME.timer 2>/dev/null || true
  systemctl stop $NAME.service 2>/dev/null || true
  unblock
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
  local pushover=null; if has PUSHOVER_APP_TOKEN; then pushover=true; fi
  grep -q '"up":{"telegram":true,"pushover":'$pushover'}' <<<"$out"
  grep -q '"sent":\[\]' <<<"$out"
  (stopcheck)
  local from; from=$(date +%s)
  systemctl enable --now $NAME.timer
  systemctl start $NAME.service
  # One more try, so a single dropped ping doesn't undo a good install.
  if ! verify "$from"; then sleep "${RETRY_WAIT:-30}"; from=$(date +%s); systemctl start $NAME.service; verify "$from"; fi
  trap - ERR
  echo "INSTALLED"
}

# Healthy means: a report since the given time (default: the last 10 minutes) that saved its state, reached every
# route that is set up and pinged the outside watcher if there is one.
verify() {
  local from=${1:-$(( $(date +%s) - 600 ))} report pushover=null pinged=null
  if has PUSHOVER_APP_TOKEN; then pushover=true; fi
  if has HEALTHCHECKS_ALERT_ROUTES_PING_URL; then pinged=true; fi
  [ "$(systemctl is-active $NAME.timer)" = active ] || { echo "NOT HEALTHY: timer is not running" >&2; return 1; }
  report=$(journalctl -u $NAME.service --since "@$from" --no-pager -o cat | grep '"event":"alert_routes"' | tail -1) || true
  echo "${report:-no report}"
  REPORT=$report PUSHOVER=$pushover PINGED=$pinged node -e '
    let r; try { r = JSON.parse(process.env.REPORT); } catch { process.exit(1); }
    process.exit(r.dryRun === false && r.ok === true && r.stateSaved === true && r.up?.telegram === true && String(r.up?.pushover) === process.env.PUSHOVER && String(r.pinged) === process.env.PINGED ? 0 : 1);
  ' || { echo "NOT HEALTHY: see the report above" >&2; return 1; }
  echo "HEALTHY"
}

case "${1:-}" in
  window) window ;;
  check) check readonly ;;
  install) install_all ;;
  verify) verify ;;
  # EnvironmentFile beats Environment=, so the wrong chat has to come from a later file.
  block-telegram) has PUSHOVER_APP_TOKEN || die "Telegram is the only route; blocking it would silence every alert"; mkdir -p "$DROP"; echo 'PAPERCLIP_NOTIFY_TELEGRAM_CHAT=1' > "$DROP/blocked.env"; printf '[Service]\nEnvironmentFile=/etc/systemd/system/%s.service.d/blocked.env\n' $NAME > "$DROP/blocked.conf"; systemctl daemon-reload; echo blocked ;;
  unblock-telegram) unblock; systemctl daemon-reload; echo unblocked ;;
  loud-test) run --loud-test ;;
  undo) undo ;;
  *) echo "usage: window|check|install|verify|loud-test|block-telegram|unblock-telegram|undo" >&2; exit 2 ;;
esac
