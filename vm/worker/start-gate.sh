#!/usr/bin/env bash
# Decides whether the cloud worker may start again. Runs as root via ExecCondition=+, before any key is read.
# Every start reads all the worker's keys from 1Password, which has a daily limit shared by every agent. A fixed 15 s
# retry can use that limit up by itself, so quick failures in a row wait longer each time (15 s up to 15 min) and the
# 9th start is not made: the unit stops, and one Telegram message says so.
# A run that lasted CLOUD_START_HEALTHY_SEC clears the count. Start again by hand: systemctl start paperclip-cloud-worker
# Exit 0 = start now. Exit 1 = stay stopped (systemd does not restart a unit whose ExecCondition said no).
set -uo pipefail
umask 077
STATE="${CLOUD_START_STATE:-/run/paperclip-cloud-worker.starts}"   # "<quick failures> <epoch of last start>"; gone after a reboot
HEALTHY="${CLOUD_START_HEALTHY_SEC:-600}"
MAX="${CLOUD_START_MAX_FAILURES:-8}"
BASE="${CLOUD_START_BASE_SEC:-15}"
CAP="${CLOUD_START_CAP_SEC:-900}"
NOTIFY_ENV="${CLOUD_START_NOTIFY_ENV:-/etc/paperclip/notify.env}"
API="${CLOUD_START_NOTIFY_API:-https://api.telegram.org}"
DEFAULT_IMPACT="Hermes Cloud and OpenClaw Cloud can't take new Paperclip jobs until it is started."
LABEL="${CLOUD_START_LABEL:-The cloud job runner}"
IMPACT="${CLOUD_START_IMPACT:-$DEFAULT_IMPACT}"

setting() { sed -n "s/^[[:space:]]*$1=//p" "$NOTIFY_ENV" 2>/dev/null | tail -1 | tr -d "\"'\r"; }

alert() {
  local token chat text i
  token="$(setting PAPERCLIP_NOTIFY_TELEGRAM_TOKEN)"; chat="$(setting PAPERCLIP_NOTIFY_TELEGRAM_CHAT)"
  [ -n "$token" ] && [ -n "$chat" ] || { echo "start-gate: no alert sent, Telegram is not set up in $NOTIFY_ENV" >&2; return 1; }
  text="🔴 ${LABEL} has stopped. It failed to start $MAX times in a row, so it won't try again by itself. ${IMPACT} An agent should read its log first: a likely cause is the daily 1Password limit."
  for i in 1 2 3; do
    # The address holds the bot token, so it goes in on stdin and never on the command line.
    printf 'url = "%s/bot%s/sendMessage"\n' "$API" "$token" |
      curl --config - --ipv4 --silent --fail --max-time 15 --output /dev/null \
        --data-urlencode "chat_id=$chat" --data-urlencode "text=$text" && { echo "start-gate: alert sent"; return 0; }
    sleep "${CLOUD_START_ALERT_RETRY_SEC:-5}"
  done
  echo "start-gate: the alert could not be sent" >&2; return 1
}

failures=0; last=0
if [ -r "$STATE" ]; then read -r failures last _ < "$STATE" || true; fi
[[ "$failures" =~ ^[0-9]{1,6}$ && "$last" =~ ^[0-9]{1,12}$ ]] || { failures=0; last=0; }
now="$(date +%s)"; age=$((now - last))
if [ "$last" -eq 0 ] || [ "$age" -ge "$HEALTHY" ] || [ "$age" -lt 0 ]; then failures=0; else failures=$((failures + 1)); fi

if [ "$failures" -ge "$MAX" ]; then
  echo "start-gate: $failures quick failures in a row; staying stopped" >&2
  rm -f "$STATE"   # so a start by hand begins with a clean count
  alert || true
  exit 1
fi
if [ "$failures" -gt 0 ]; then
  wait=$((BASE * (1 << (failures - 1)))); [ "$wait" -le "$CAP" ] || wait="$CAP"
  echo "start-gate: quick failure $failures of $MAX; waiting ${wait}s before the next start"
  sleep "$wait"
fi
# If the count can't be kept, don't start: without it nothing limits the retries.
printf '%s %s\n' "$failures" "$(date +%s)" > "$STATE" || { echo "start-gate: cannot write $STATE; staying stopped" >&2; alert || true; exit 1; }
exit 0
