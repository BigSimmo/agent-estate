#!/usr/bin/env bash
# Linux + root only (CI container or the VM before go-live). Runs the real fetch-cloud-secrets.sh with a stub `op`, then reads
# the installed files AS the service user through watchdog_gw.read_token (the strict reader). JOSA-560 review regression.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
[ "$(id -u)" = 0 ] || { echo "needs root"; exit 2; }
id paperclip-worker >/dev/null 2>&1 || { groupadd -r paperclip-worker; useradd -r -g paperclip-worker -s /usr/sbin/nologin paperclip-worker; }
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT; chmod 755 "$T"
mkdir "$T/bin"; printf '#!/bin/sh\nprintf "stub-secret-value"\n' > "$T/bin/op"; chmod 755 "$T/bin/op"
printf 'openclaw-cloud.token op://vault/item/field\n' > "$T/map"; printf 'x' > "$T/optoken"
PATH="$T/bin:$PATH" CLOUD_SECRETS_MAP="$T/map" OP_SERVICE_ACCOUNT_TOKEN_FILE="$T/optoken" CLOUD_SECRETS_DIR="$T/secrets" \
  bash "$HERE/../fetch-cloud-secrets.sh"
ls -l "$T/secrets/openclaw-cloud.token"
cp -r "$HERE/../adapters" "$T/adapters"; chmod -R a+rX "$T/adapters"
su -s /bin/sh paperclip-worker -c "python3 -c \"import sys; sys.path.insert(0, '$T/adapters'); import watchdog_gw as g; assert g.read_token('$T/secrets/openclaw-cloud.token') == 'stub-secret-value'; print('reader accepts installed credential')\""
# another user must not read it
if su -s /bin/sh nobody -c "cat '$T/secrets/openclaw-cloud.token'" >/dev/null 2>&1; then echo "FAIL: other user can read secret"; exit 1; fi
echo OK
