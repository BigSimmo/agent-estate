#!/usr/bin/env bash
# Installs the cloud worker files on the Paperclip VM (JOSA-560). NOT run by the build: deploying is a separate step
# that needs Josh's approval and an independent review of this change first (see docs/paperclip-cloud-worker-runbook.md).
# Usage (from the repository root, as root):  sudo vm/worker/install-worker.sh [--dry-run]   (or: sudo bash vm/worker/install-worker.sh)
set -euo pipefail
DRY=0; [ "${1:-}" = "--dry-run" ] && DRY=1
run() { if [ "$DRY" = 1 ]; then echo "+ $*"; else "$@"; fi; }
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
W=/opt/paperclip/worker

run install -d -m 0755 "$W" "$W/adapters" /var/lib/paperclip-worker/runs /var/log/paperclip-worker
id paperclip-worker >/dev/null 2>&1 || run useradd --system --home /var/lib/paperclip-worker --shell /usr/sbin/nologin paperclip-worker
run chown -R paperclip-worker:paperclip-worker /var/lib/paperclip-worker /var/log/paperclip-worker

run install -m 0644 "$ROOT/vm/worker/paperclip-cloud-worker.mjs" "$ROOT/vm/worker/hub-checkin.mjs" "$W/"
run install -m 0644 "$ROOT/vm/services/paperclip-lease-client.mjs" "$W/"
run install -m 0755 "$ROOT/vm/worker/fetch-cloud-secrets.sh" "$ROOT/vm/worker/start-gate.sh" "$W/"
run install -m 0644 "$ROOT/vm/worker/adapters/dispatch-cloud.mjs" "$ROOT/vm/worker/adapters/watchdog_gw.py" "$ROOT/vm/worker/adapters/openclaw-credit-balance.py" "$W/adapters/"
# The shared PC adapters run unchanged on Linux (platform branches inside them).
for f in paperclip-run-helper.mjs run-budget.mjs codex-api-lane.mjs run-hermes-cloud.mjs hermes-cloud-evidence.mjs cloud-dispatch-journal.mjs dispatch-guard-retry.mjs run-openclaw.mjs openclaw-rewake.mjs owner-approval.mjs openclaw-dpapi-task.py; do
  run install -m 0644 "$ROOT/pc/adapters/$f" "$W/adapters/"
done
# paperclip-run-helper.mjs imports the completion-evidence parser from its own folder (JOSA-543); the repository
# fallback path does not exist under /opt, so the parser is installed beside the worker's copy of the helper.
run install -m 0644 "$ROOT/vm/services/paperclip-completion-evidence.mjs" "$W/adapters/"
# The worker imports ../services/*, which resolves to /opt/paperclip/services (already deployed beside the sidecar).
run install -m 0644 \
  "$ROOT/vm/services/paperclip-ops-common.mjs" \
  "$ROOT/vm/services/paperclip-config-schema.mjs" \
  "$ROOT/vm/services/paperclip-agent-credits.mjs" \
  "$ROOT/vm/services/paperclip-availability.mjs" \
  "$ROOT/vm/services/paperclip-lease-sidecar.mjs" \
  /opt/paperclip/services/
run install -m 0644 "$ROOT/vm/worker/systemd/paperclip-cloud-worker.service" /etc/systemd/system/
[ -e /etc/paperclip/cloud-worker.env ] || run install -m 0640 -o root -g paperclip-worker "$ROOT/vm/worker/systemd/cloud-worker.env.example" /etc/paperclip/cloud-worker.env
run systemctl daemon-reload
echo "Installed. Not started: place the secrets map, then follow the runbook (Verify, then Cut over)."
