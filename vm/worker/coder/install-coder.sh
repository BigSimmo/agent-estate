#!/usr/bin/env bash
# Installs the coder worker's files on the Paperclip server. Starts nothing, makes no key and signs in to nothing.
# It writes only to its own folder, its own user and its own unit file, so nothing already running is touched.
# The lease sidecar must already be the version that knows the "coder" profile: an older one would treat the coder key
# as a PC key. Steps, checks and undo: docs/paperclip-coder-worker.md.
# Usage, as root from the repository root:  bash vm/worker/coder/install-coder.sh [--files-only]
set -euo pipefail
FILES_ONLY=0; [ "${1:-}" = "--files-only" ] && FILES_ONLY=1
ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
LIVE="${LIVE_DIR:-/opt/paperclip}"
C="${CODER_DIR:-/opt/paperclip/coder}"
SYSTEMD_DIR="${SYSTEMD_INSTALL_DIR:-/etc/systemd/system}"
CODEX_VERSION="${CODEX_VERSION:-0.180.0}"
CLAUDE_VERSION="${CLAUDE_VERSION:-2.1.358}"

grep -q "CODER_RUN_AGENTS" "$LIVE/services/paperclip-lease-sidecar.mjs" && grep -q "'coder'" "$LIVE/services/paperclip-ops-common.mjs" || {
  echo "install-coder: the installed lease sidecar does not know the coder profile. Install that first." >&2; exit 1; }
# Guard files come from the live, approved copies, never from this checkout.
for f in services/paperclip-phi.mjs services/filter-switches.mjs services/vendor/patient-filter.mjs services/vendor/sensitive-patterns.json \
         worker/adapters/owner-approval.mjs worker/cloud-intake.mjs; do
  [ -r "$LIVE/$f" ] || { echo "install-coder: live guard file missing: $LIVE/$f" >&2; exit 1; }
done

install -d -m 0755 "$C" "$C/worker" "$C/worker/adapters" "$C/services" "$C/services/vendor"
# Links, so a later update of a guard file reaches this worker too (after a restart).
for f in services/paperclip-phi.mjs services/filter-switches.mjs services/vendor/patient-filter.mjs services/vendor/sensitive-patterns.json \
         worker/adapters/owner-approval.mjs worker/cloud-intake.mjs; do
  ln -sfn "$LIVE/$f" "$C/$f"
done
install -m 0644 "$ROOT/vm/services/paperclip-ops-common.mjs" "$C/services/"
install -m 0644 "$ROOT/vm/worker/paperclip-cloud-worker.mjs" "$ROOT/vm/worker/hub-checkin.mjs" "$ROOT/vm/services/paperclip-lease-client.mjs" "$C/worker/"
install -m 0644 "$ROOT/vm/services/paperclip-completion-evidence.mjs" "$C/worker/adapters/"
for f in run-codex run-claude paperclip-run-helper run-budget run-usage spawn-wrapper model-switchboard codex-api-lane \
         codex-task-disposition codex-github-job codex-sandbox codex-memory-space agents-browser claude-quota claude-weekly-monitor claude-allowance board-notice; do
  install -m 0644 "$ROOT/pc/adapters/$f.mjs" "$C/worker/adapters/"
done
install -m 0644 "$ROOT/pc/adapters/model-switchboard.json" "$C/worker/adapters/"
install -m 0755 "$ROOT/vm/worker/coder/coder-firewall.sh" "$ROOT/vm/worker/coder/coder-selfcheck.sh" "$ROOT/vm/worker/coder/coder-ready.sh" "$C/"
[ "$FILES_ONLY" = 1 ] && { echo "Files installed in $C."; exit 0; }

id paperclip-coder >/dev/null 2>&1 || useradd --system --user-group --no-create-home --home-dir /var/lib/paperclip-coder --shell /usr/sbin/nologin paperclip-coder
# Exact versions, owned by root, so a job can't change the program it runs under.
npm install --prefix "$C" --no-save --no-audit --no-fund --omit=dev "@openai/codex@$CODEX_VERSION" "@anthropic-ai/claude-code@$CLAUDE_VERSION"
chown -hR root:root "$C"; chmod -R go-w "$C/node_modules"
install -m 0644 "$ROOT/vm/worker/coder/paperclip-coder-worker.service" "$SYSTEMD_DIR/"
systemctl daemon-reload
echo "Installed, not started. Next: the worker key, the two sign-ins, then the checks in docs/paperclip-coder-worker.md."
