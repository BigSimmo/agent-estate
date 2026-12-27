#!/usr/bin/env bash
# Installs the cloud worker files on the Paperclip VM (JOSA-560). NOT run by the build.
# Under the 22–26 Dec 2026 rules, agents may deploy reversible non-guard updates with a backup, one-step undo, and
# verification after (plus risk-based independent review where required). Guard, ESTOP, patient-filter/PHI, secret
# scanner, permanent-delete, spend, and new-key changes still require Josh's exact words (JOSH-WORDS:, 24 Dec 2026;
# exact same-file guard rollout under 26 Dec 2026 excludes ESTOP and the patient filter). See docs/paperclip-cloud-worker-runbook.md.
# Usage (from the repository root, as root):  sudo vm/worker/install-worker.sh [--dry-run]   (or: sudo bash vm/worker/install-worker.sh)
set -euo pipefail
DRY=0; [ "${1:-}" = "--dry-run" ] && DRY=1
run() { if [ "$DRY" = 1 ]; then echo "+ $*"; else "$@"; fi; }
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
W=/opt/paperclip/worker
SVC=/opt/paperclip/services
CONTROL_DIR=/var/lib/paperclip-control

# Verify Python cryptography (needed by watchdog_gw.py for OpenClaw device signing).
if [ "$DRY" = 1 ]; then
  echo "+ python3 -c 'import cryptography'"
  python3 -c 'import cryptography' >/dev/null 2>&1 || echo "WARNING: Python package 'cryptography' is not installed (required by watchdog_gw.py)." >&2
else
  python3 -c 'import cryptography' >/dev/null 2>&1 || {
    echo "install-worker: Python package 'cryptography' is missing (required by watchdog_gw.py)." >&2
    exit 1
  }
fi

run install -d -m 0755 "$W" "$W/adapters" /var/lib/paperclip-worker/runs /var/log/paperclip-worker
[ -d "$CONTROL_DIR" ] || run install -d -m 0755 "$CONTROL_DIR"
id paperclip-worker >/dev/null 2>&1 || run useradd --system --home /var/lib/paperclip-worker --shell /usr/sbin/nologin paperclip-worker
run chown -R paperclip-worker:paperclip-worker /var/lib/paperclip-worker /var/log/paperclip-worker

run install -m 0644 "$ROOT/vm/worker/paperclip-cloud-worker.mjs" "$ROOT/vm/worker/hub-checkin.mjs" "$W/"
run install -m 0755 "$ROOT/vm/worker/fetch-cloud-secrets.sh" "$ROOT/vm/worker/start-gate.sh" "$W/"
run install -m 0644 "$ROOT/vm/worker/adapters/dispatch-cloud.mjs" "$ROOT/vm/worker/adapters/watchdog_gw.py" "$ROOT/vm/worker/adapters/openclaw-credit-balance.py" "$W/adapters/"
# The shared PC adapters run unchanged on Linux (platform branches inside them).
for f in paperclip-run-helper.mjs run-budget.mjs codex-api-lane.mjs run-hermes-cloud.mjs hermes-cloud-evidence.mjs cloud-dispatch-journal.mjs dispatch-guard-retry.mjs run-openclaw.mjs openclaw-rewake.mjs owner-approval.mjs openclaw-dpapi-task.py; do
  run install -m 0644 "$ROOT/pc/adapters/$f" "$W/adapters/"
done
# paperclip-run-helper.mjs imports the completion-evidence parser from its own folder (JOSA-543); the repository
# fallback path does not exist under /opt, so the parser is installed beside the worker's copy of the helper.
run install -m 0644 "$ROOT/vm/services/paperclip-completion-evidence.mjs" "$W/adapters/"
# The worker imports ../services/*, which resolves to /opt/paperclip/services (including paperclip-phi.mjs -> filter-switches.mjs -> ./vendor/patient-filter.mjs).
run install -d -m 0755 "$SVC" "$SVC/vendor"
run install -m 0644 "$ROOT/vm/services/paperclip-lease-sidecar.mjs" "$ROOT/vm/services/paperclip-ops-common.mjs" "$ROOT/vm/services/paperclip-phi.mjs" "$ROOT/vm/services/filter-switches.mjs" "$SVC/"
# Patient-filter files are installed only when absent; existing live copies are hash-checked and never overwritten silently.
for vf in patient-filter.mjs sensitive-patterns.json; do
  src="$ROOT/pc/worker/vendor/$vf"
  dst="$SVC/vendor/$vf"
  if [ ! -e "$dst" ]; then
    run install -m 0644 "$src" "$dst"
  elif [ "$(sha256sum "$src" | cut -d' ' -f1)" != "$(sha256sum "$dst" | cut -d' ' -f1)" ]; then
    echo "WARNING: $dst differs from $src; left untouched (patient filter requires Josh's exact words to change)." >&2
  fi
done
# cloud-intake.mjs lives in ai-rules (not this repo); copy it when AI_RULES_DIR is supplied, otherwise warn if absent.
if [ -n "${AI_RULES_DIR:-}" ] && [ -r "$AI_RULES_DIR/cloud-intake.mjs" ]; then
  run install -m 0644 "$AI_RULES_DIR/cloud-intake.mjs" "$W/cloud-intake.mjs"
elif [ ! -r "$W/cloud-intake.mjs" ]; then
  echo "WARNING: $W/cloud-intake.mjs is missing (copy from ai-rules/cloud-intake.mjs; worker fails closed until present)." >&2
fi
if [ -d "$CONTROL_DIR" ] && [ "$DRY" != 1 ]; then
  su -s /bin/sh paperclip-worker -c "test -r '$CONTROL_DIR'" >/dev/null 2>&1 ||
    echo "WARNING: paperclip-worker cannot read $CONTROL_DIR (ESTOP checks fail closed)." >&2
fi
run install -m 0644 "$ROOT/vm/worker/systemd/paperclip-cloud-worker.service" /etc/systemd/system/
[ -e /etc/paperclip/cloud-worker.env ] || run install -m 0640 -o root -g paperclip-worker "$ROOT/vm/worker/systemd/cloud-worker.env.example" /etc/paperclip/cloud-worker.env
run systemctl daemon-reload
echo "Installed. Not started: place the secrets map, then follow the runbook (Verify, then Cut over)."
