#!/usr/bin/env bash
# Fills /run/paperclip-secrets (tmpfs, root-only) from the 1Password agent vault at every start of the worker unit (JOSA-560).
# Runs as root via ExecStartPre=+, on the VM only. Reads /etc/paperclip/cloud-secrets.map: one "<file-name> <op://...>"
# per line (references only, no values). The 1Password service account token is read from a root-only file, never printed.
# Fail closed: any missing reference or failed read stops the unit, and a partly written secret is removed.
set -euo pipefail
umask 077
MAP="${CLOUD_SECRETS_MAP:-/etc/paperclip/cloud-secrets.map}"
OP_TOKEN_FILE="${OP_SERVICE_ACCOUNT_TOKEN_FILE:-/etc/paperclip/op-service-account.token}"
DEST="${CLOUD_SECRETS_DIR:-/run/paperclip-secrets}"
GROUP="${CLOUD_SECRETS_GROUP:-paperclip-worker}"
OWNER="${CLOUD_SECRETS_OWNER:-paperclip-worker}"  # the service user owns its files: the reader refuses any group/other bits

[ -r "$MAP" ] || { echo "fetch-cloud-secrets: missing $MAP" >&2; exit 1; }
[ -r "$OP_TOKEN_FILE" ] || { echo "fetch-cloud-secrets: missing 1Password service account token file" >&2; exit 1; }
command -v op >/dev/null || { echo "fetch-cloud-secrets: op CLI not installed" >&2; exit 1; }

install -d -m 0750 -o root -g "$GROUP" "$DEST"
OP_SERVICE_ACCOUNT_TOKEN="$(cat "$OP_TOKEN_FILE")"
export OP_SERVICE_ACCOUNT_TOKEN

n=0
while read -r name ref _; do
  case "${name:-}" in ''|'#'*) continue ;; esac
  case "$name" in */*|..*) echo "fetch-cloud-secrets: bad file name in map" >&2; exit 1 ;; esac
  case "${ref:-}" in op://*) ;; *) echo "fetch-cloud-secrets: $name: reference must start with op://" >&2; exit 1 ;; esac
  tmp="$DEST/.$name.tmp"
  if ! timeout 60 op read --no-newline "$ref" > "$tmp" 2>/dev/null || [ ! -s "$tmp" ]; then
    rm -f "$tmp"; echo "fetch-cloud-secrets: could not read $name" >&2; exit 1
  fi
  chown "$OWNER:$GROUP" "$tmp"; chmod 0400 "$tmp"
  mv -f "$tmp" "$DEST/$name"
  n=$((n+1))
done < "$MAP"
echo "fetch-cloud-secrets: wrote $n secret file(s) to $DEST"
