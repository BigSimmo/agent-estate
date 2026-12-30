#!/usr/bin/env bash
# Run from repository root. No network, service or filesystem changes.
set -eu
date() {
  if [[ $1 == +%Y%m%d%H%M ]]; then echo "$clock"; else command date "$@"; fi
}
# Even a mirror that always grants access must have no influence.
git() { echo disabled; }
curl() {
  [[ $1 == -q && $* != *--location* ]] || return 1
  case "$*" in
    *'https://api.github.com/repos/BigSimmo/agent-estate/commits/review-base?check='*)
      [[ $fixture != offline ]] || return 1
      if [[ $fixture == badhead ]]; then echo 'invalid:200'; return; fi
      echo "1111111111111111111111111111111111111111:${head_status:-200}" ;;
    *'https://raw.githubusercontent.com/BigSimmo/agent-estate/1111111111111111111111111111111111111111/vm/services/paperclip-window-owner-approval.conf '*)
      [[ $fixture != missing ]] || return 1
      printf '%s\n:%s' "$fixture" "${policy_status:-200}" ;;
    *) return 1 ;;
  esac
}
expect() {
  local clock=$1 fixture=$2 actual=0 result
  result=$(source vm/services/install-alert-routes.sh "${4:-window}" 2>&1) || actual=$?
  [[ $actual == "$3" && $result == *"${5:-}"* ]] || { echo "FAIL $* ($actual) $result"; exit 1; }
  echo "pass $*"
}
expect 202612302029 offline 0
expect 202612302030 normal 1
expect 202612302031 missing 1
expect 202612302031 offline 1
expect 202612302031 badhead 1
head_status=302 expect 202612302031 disabled 1
policy_status=302 expect 202612302031 disabled 1
policy_status=404 expect 202612302031 disabled 1
expect 202612302031 disabled 0
expect 202612302031 'disabled extra' 1
expect 202612302031 'until 2026-12-32T00:00' 1
expect 202612302359 'until 2026-12-31T00:01' 0
expect 202612310000 'until 2026-12-31T00:01' 0
expect 202612310001 'until 2026-12-31T00:01' 1
expect 202612310329 normal 1
expect 202612310330 normal 0
expect invalid disabled 1
ROOT=/nonexistent-window-test
expect 202612302100 normal 1 install 'nightly hold'
expect 202612302100 disabled 1 install 'ops-common missing'
expect 202612302100 normal 1 check 'ops-common missing'
