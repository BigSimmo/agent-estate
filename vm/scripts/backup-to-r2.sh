#!/usr/bin/env bash
# Nightly 03:00 AWST age-encrypted backup to dedicated Cloudflare R2 bucket `paperclip-backups`.
# Strictly excludes data/backups/**, run-logs/**, db/**, logs/**, codex-home/**, and secrets/*.key.
set -euo pipefail

export TZ="Australia/Perth"
TIMESTAMP="$(date +%Y%m%d-%H%M%S)"
STAGE_DIR="$(mktemp -d /tmp/paperclip-r2-backup.XXXXXX)"
ARCHIVE_NAME="paperclip-cloud-${TIMESTAMP}.tar.gz"
ENCRYPTED_NAME="${ARCHIVE_NAME}.age"
PAPERCLIP_INSTANCE="${PAPERCLIP_HOME:-/var/lib/paperclip-data/paperclip-home}/instances/default"
R2_REMOTE="${R2_REMOTE:-r2}"
R2_BUCKET="${R2_BUCKET:-paperclip-backups}"

cleanup() {
  rm -rf "${STAGE_DIR}"
}
trap cleanup EXIT

if [[ -z "${AGE_RECIPIENT:-}" ]]; then
  echo "ERROR: AGE_RECIPIENT is not set." >&2
  exit 1
fi

echo "=== [1/4] Dumping PostgreSQL (paperclip) ==="
# Dump full schema + data; exclude bulky historical heartbeat_run_events rows if needed via pg_dump
sudo -u postgres pg_dump --format=custom --compress=6 paperclip > "${STAGE_DIR}/paperclip.pgdump"

echo "=== [2/4] Staging Config, Custom Skills & Small Storage (<1 MB) ==="
mkdir -p "${STAGE_DIR}/instance"
for rel in config.json skills data/storage; do
  if [[ -e "${PAPERCLIP_INSTANCE}/${rel}" ]]; then
    tar -C "${PAPERCLIP_INSTANCE}" \
      --exclude='data/backups' \
      --exclude='data/backups/*' \
      --exclude='run-logs' \
      --exclude='run-logs/*' \
      --exclude='db' \
      --exclude='db/*' \
      --exclude='logs' \
      --exclude='logs/*' \
      --exclude='codex-home' \
      --exclude='codex-home/*' \
      --exclude='secrets' \
      --exclude='secrets/*' \
      -cf - "${rel}" | tar -C "${STAGE_DIR}/instance" -xf -
  fi
done

echo "=== [3/4] Creating Age-Encrypted Archive ==="
tar -C "${STAGE_DIR}" -czf "${STAGE_DIR}/${ARCHIVE_NAME}" paperclip.pgdump instance
age -r "${AGE_RECIPIENT}" ${AGE_RECIPIENT_2:+-r "${AGE_RECIPIENT_2}"} -o "${STAGE_DIR}/${ENCRYPTED_NAME}" "${STAGE_DIR}/${ARCHIVE_NAME}"
rm -f "${STAGE_DIR}/${ARCHIVE_NAME}" "${STAGE_DIR}/paperclip.pgdump"
LOCAL_SHA256="$(sha256sum "${STAGE_DIR}/${ENCRYPTED_NAME}" | awk '{print $1}')"
if [[ ! "${LOCAL_SHA256}" =~ ^[0-9a-f]{64}$ ]]; then
  echo "ERROR: failed to compute SHA-256 for ${ENCRYPTED_NAME}" >&2; exit 1
fi
printf '%s  %s\n' "${LOCAL_SHA256}" "${ENCRYPTED_NAME}" > "${STAGE_DIR}/${ENCRYPTED_NAME}.sha256"

echo "=== [4/4] Uploading to Dedicated R2 Bucket (${R2_REMOTE}:${R2_BUCKET}) ==="
# R2 occasionally answers the first PUT with 501 NotImplemented; retry generously.
RCLONE_RETRY_FLAGS=(--retries 5 --low-level-retries 10 --retries-sleep 10s)
rclone copyto "${RCLONE_RETRY_FLAGS[@]}" "${STAGE_DIR}/${ENCRYPTED_NAME}" "${R2_REMOTE}:${R2_BUCKET}/daily/${ENCRYPTED_NAME}"
rclone copyto "${RCLONE_RETRY_FLAGS[@]}" "${STAGE_DIR}/${ENCRYPTED_NAME}.sha256" "${R2_REMOTE}:${R2_BUCKET}/daily/${ENCRYPTED_NAME}.sha256"
# Verify the upload: remote size must match, object must carry the age header, and sidecar SHA-256 must match.
LOCAL_SIZE="$(stat -c %s "${STAGE_DIR}/${ENCRYPTED_NAME}")"
REMOTE_SIZE="$(rclone size --json "${R2_REMOTE}:${R2_BUCKET}/daily/${ENCRYPTED_NAME}" | python3 -c 'import json,sys;print(json.load(sys.stdin)["bytes"])')"
if [[ "${LOCAL_SIZE}" != "${REMOTE_SIZE}" ]]; then
  echo "ERROR: R2 size mismatch (local ${LOCAL_SIZE}, remote ${REMOTE_SIZE})" >&2; exit 1
fi
if [[ "$(rclone cat --count 21 "${R2_REMOTE}:${R2_BUCKET}/daily/${ENCRYPTED_NAME}")" != "age-encryption.org/v1" ]]; then
  echo "ERROR: uploaded object lacks the age header" >&2; exit 1
fi
REMOTE_SIDECAR="$(rclone cat "${R2_REMOTE}:${R2_BUCKET}/daily/${ENCRYPTED_NAME}.sha256")"
REMOTE_SHA256="$(printf '%s\n' "${REMOTE_SIDECAR}" | awk 'NR==1{print $1}')"
REMOTE_SHA256_FILE="$(printf '%s\n' "${REMOTE_SIDECAR}" | sed -n '1{s/^[0-9a-f]\{64\}[[:space:]]\+\*\?//;p}')"
if [[ ! "${REMOTE_SHA256}" =~ ^[0-9a-f]{64}$ ]] || [[ "${REMOTE_SHA256}" != "${LOCAL_SHA256}" ]] || [[ "${REMOTE_SHA256_FILE}" != "${ENCRYPTED_NAME}" ]]; then
  echo "ERROR: R2 sidecar SHA-256 mismatch (local ${LOCAL_SHA256}, remote ${REMOTE_SHA256:-missing})" >&2; exit 1
fi
echo "Verified upload: ${REMOTE_SIZE} bytes, age header OK, sha256=${LOCAL_SHA256}"
# Prune >30d backups from R2 (backup-retention lifecycle backstop). A prune failure is a warning,
# not a backup failure: the bucket's 30-day lifecycle rule is the primary expiry.
if ! rclone delete --min-age 30d "${R2_REMOTE}:${R2_BUCKET}/daily"; then
  echo "WARNING: R2 prune failed; relying on bucket lifecycle rule" >&2
fi

if [[ -n "${DEADMAN_HEARTBEAT_URL:-}" ]]; then
  curl -fsSL -X POST "${DEADMAN_HEARTBEAT_URL}" \
    -H "CF-Access-Client-Id: ${DEADMAN_CF_ACCESS_CLIENT_ID:-}" \
    -H "CF-Access-Client-Secret: ${DEADMAN_CF_ACCESS_CLIENT_SECRET:-}" \
    -H "Content-Type: application/json" \
    -d "{\"job\":\"paperclip-r2-backup\",\"status\":\"ok\",\"artifact\":\"${ENCRYPTED_NAME}\",\"sha256\":\"${LOCAL_SHA256}\",\"ts\":\"$(date -Iseconds)\"}" >/dev/null || \
    echo "WARNING: Dead-man heartbeat POST failed (backup itself succeeded)." >&2
fi

echo "Backup complete: ${R2_REMOTE}:${R2_BUCKET}/daily/${ENCRYPTED_NAME}"
