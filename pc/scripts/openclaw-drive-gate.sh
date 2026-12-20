# Sourced by the estate Drive copy on the PC. The producer runs every Sunday
# at 04:25 AWST (Saturday 20:25 UTC) and publishes the archive with its checksum.
openclaw_weekly_archive() {
  local directory=$1 now=$2 weekday midnight slot cutoff latest path name
  weekday=$(date -u -d "@$now" +%w) || return 1
  midnight=$((now - now % 86400))
  slot=$((midnight - (weekday + 1) % 7 * 86400 + 20 * 3600 + 25 * 60))
  if (( slot > now )); then
    slot=$((slot - 7 * 86400))
  fi
  cutoff=$(date -u -d "@$slot" +%Y%m%dT%H%M%SZ) || return 1
  latest=$(date -u -d "@$now" +%Y%m%dT%H%M%SZ) || return 1

  local selected=''
  for path in "$directory"/openclaw-cloud-*.enc; do
    name=${path##*/}
    [[ $name =~ ^openclaw-cloud-([0-9]{8}T[0-9]{6}Z)\.enc$ ]] || continue
    [[ ${BASH_REMATCH[1]} < $cutoff || ${BASH_REMATCH[1]} > $latest ]] && continue
    [[ -f $path && -s $path ]] || continue
    [[ $path > $selected ]] && selected=$path
  done
  [[ -n $selected && -f $selected.sha256 && -s $selected.sha256 ]] || return 1
  printf '%s\n' "$selected"
}

require_openclaw_drive_verification() {
  [[ $1 == ok ]] || fail "OpenClaw Cloud Drive copy could not be verified ($1)"
}
