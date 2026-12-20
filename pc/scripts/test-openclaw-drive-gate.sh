#!/usr/bin/env bash
set -euo pipefail
source "$(dirname -- "$0")/openclaw-drive-gate.sh"

test_dir=$(mktemp -d)
trap 'rm -f -- "$test_dir"/openclaw-cloud-*; rmdir -- "$test_dir"' EXIT

before_slot=$(date -u -d '2026-12-19 20:24:59' +%s)
copy_time=$(date -u -d '2026-12-19 21:15:00' +%s)
retry_time=$(date -u -d '2026-12-19 22:30:00' +%s)
old="$test_dir/openclaw-cloud-20261212T202500Z.enc"
fresh="$test_dir/openclaw-cloud-20261219T202500Z.enc"
future="$test_dir/openclaw-cloud-20261226T202500Z.enc"

expect_missing() {
  if openclaw_weekly_archive "$test_dir" "$1"; then
    echo 'Expected the archive check to fail' >&2
    exit 1
  fi
}

expect_missing "$copy_time"
printf 'fixture\n' > "$old"
printf 'fixture checksum\n' > "$old.sha256"
[[ $(openclaw_weekly_archive "$test_dir" "$before_slot") == "$old" ]]
expect_missing "$copy_time"
printf 'fixture\n' > "$fresh"
expect_missing "$retry_time"
printf 'fixture checksum\n' > "$fresh.sha256"
printf 'fixture\n' > "$future"
printf 'fixture checksum\n' > "$future.sha256"
touch "$old"
[[ $(openclaw_weekly_archive "$test_dir" "$retry_time") == "$fresh" ]]

fail() { printf '%s\n' "$1" >&2; exit 1; }
require_openclaw_drive_verification ok
for state in skipped pending_90s; do
  if ( require_openclaw_drive_verification "$state" ); then
    echo "Expected Drive verification to fail for $state" >&2
    exit 1
  fi
done
echo 'OpenClaw Drive gate tests passed'
