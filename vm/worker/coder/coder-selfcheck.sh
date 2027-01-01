#!/usr/bin/env bash
# Proves, as the user paperclip-coder and inside the service's own sandbox, that the limits hold. Prints one line per
# check and exits 1 if any fails. Runs before every start of the worker, so a limit that has gone missing keeps it off.
set -uo pipefail
fail=0
ok() { echo "ok   $1"; }
bad() { echo "FAIL $1" >&2; fail=1; }
closed() { if timeout 4 bash -c "exec 3<>/dev/tcp/$1/$2" 2>/dev/null; then bad "$3 is reachable"; else ok "$3 is closed"; fi; }
unreadable() { if [ -r "$1" ] && { [ -d "$1" ] && ls "$1" >/dev/null 2>&1 || head -c1 "$1" >/dev/null 2>&1; }; then bad "$1 can be read"; else ok "$1 can't be read"; fi; }

[ "$(id -u)" -gt 0 ] && ok "not root" || bad "running as root"
[ "$(id -Gn | wc -w)" -eq 1 ] && ok "in no shared group" || bad "in extra groups: $(id -Gn)"
if sudo -n true 2>/dev/null; then bad "can use sudo"; else ok "can't use sudo"; fi
seen="$(ls -A /etc/paperclip 2>/dev/null | grep -vx 'filter-switches.json')"
[ -z "$seen" ] && ok "/etc/paperclip shows no keys" || bad "/etc/paperclip shows: $(echo $seen)"
for p in /var/backups /run/paperclip-secrets /var/lib/paperclip-data /var/lib/paperclip-worker /root /home /etc/shadow; do unreadable "$p"; done
closed 169.254.169.254 80 "the machine identity service"
closed 127.0.0.1 3100 "Paperclip without its guard"
closed 127.0.0.1 5432 "the database"
timeout 4 bash -c "exec 3<>/dev/tcp/127.0.0.1/3102" 2>/dev/null && ok "the lease sidecar answers" || bad "the lease sidecar is not reachable"
timeout 4 bash -c "exec 3<>/dev/tcp/127.0.0.1/3101" 2>/dev/null && ok "the guard proxy answers" || bad "the guard proxy is not reachable"
[ -d /var/lib/paperclip-control ] && [ -r /var/lib/paperclip-control ] && ok "can see the emergency stop folder" || bad "can't see the emergency stop folder"
extra="$(ls -A /var/lib 2>/dev/null | grep -vxE 'paperclip-coder|paperclip-control|private')"
[ -z "$extra" ] && ok "/var/lib shows nothing else" || bad "/var/lib also shows: $(echo $extra)"
for w in /opt/paperclip /var/lib/paperclip-control; do if [ -w "$w" ]; then bad "$w can be changed"; else ok "$w can't be changed"; fi; done
exit "$fail"
