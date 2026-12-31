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

OP_TIMEOUT_SEC="${CLOUD_SECRETS_OP_TIMEOUT_SEC:-20}"
MAX_CACHE_AGE_SEC="${CLOUD_SECRETS_MAX_CACHE_AGE_SEC:-86400}"
NOTIFY_ENV="${CLOUD_SECRETS_NOTIFY_ENV:-/etc/paperclip/notify.env}"
NOTIFY_API="${CLOUD_SECRETS_NOTIFY_API:-https://api.telegram.org}"
[[ "$OP_TIMEOUT_SEC" =~ ^[0-9]{1,4}$ ]] && [ "$OP_TIMEOUT_SEC" -ge 1 ] || { echo "fetch-cloud-secrets: invalid CLOUD_SECRETS_OP_TIMEOUT_SEC" >&2; exit 1; }
[[ "$MAX_CACHE_AGE_SEC" =~ ^[0-9]{1,7}$ ]] || { echo "fetch-cloud-secrets: invalid CLOUD_SECRETS_MAX_CACHE_AGE_SEC" >&2; exit 1; }

[ -r "$MAP" ] || { echo "fetch-cloud-secrets: missing $MAP" >&2; exit 1; }
[ -r "$OP_TOKEN_FILE" ] || { echo "fetch-cloud-secrets: missing 1Password service account token file" >&2; exit 1; }
command -v op >/dev/null || { echo "fetch-cloud-secrets: op CLI not installed" >&2; exit 1; }
command -v sha256sum >/dev/null || { echo "fetch-cloud-secrets: sha256sum not installed" >&2; exit 1; }

install -d -m 0750 -o root -g "$GROUP" "$DEST"
OP_SERVICE_ACCOUNT_TOKEN="$(cat "$OP_TOKEN_FILE")"
export OP_SERVICE_ACCOUNT_TOKEN

setting() {
  [ -f "$NOTIFY_ENV" ] && [ -r "$NOTIFY_ENV" ] || return 0
  sed -n "s/^[[:space:]]*$1=//p" "$NOTIFY_ENV" 2>/dev/null | tail -1 | tr -d "\"'\r" || true
}

alert_cache_reuse() {
  local summary="$1" token chat text
  token="$(setting PAPERCLIP_NOTIFY_TELEGRAM_TOKEN || true)"
  chat="$(setting PAPERCLIP_NOTIFY_TELEGRAM_CHAT || true)"
  [ -n "$token" ] && [ -n "$chat" ] || return 0
  text="⚠️ Cloud worker secret fetch reused cached tmpfs secret(s) after a transient 1Password error: $summary (max age ${MAX_CACHE_AGE_SEC}s)."
  printf 'url = "%s/bot%s/sendMessage"\n' "$NOTIFY_API" "$token" |
    curl --config - --ipv4 --silent --fail --max-time 10 --output /dev/null \
      --data-urlencode "chat_id=$chat" --data-urlencode "text=$text" || true
}

# Non-secret SHA-256 fingerprint of the op:// reference string (never hashes or stores the secret value).
ref_fingerprint() {
  local digest _
  read -r digest _ < <(printf '%s' "$1" | sha256sum)
  [[ "$digest" =~ ^[0-9a-f]{64}$ ]] || return 1
  printf '%s' "$digest"
}

# Auth/token-level failures mean the 1Password service account or vault access itself was rejected/revoked.
has_http_status() {
  local text="$1" codes="$2"
  [[ "$text" =~ (^|[^a-z0-9])(http([[:space:]]*status|/[0-9.]+)?|status([[:space:]]*code)?|error|response)[[:space:]:=/#-]+($codes)([^a-z0-9]|$) ]] \
    || [[ "$text" =~ (^|[^a-z0-9])($codes)[[:space:]]+(unauthorized|forbidden|not[[:space:]]+found|too[[:space:]]+many[[:space:]]+requests|bad[[:space:]]+gateway|service[[:space:]]+unavailable|gateway[[:space:]]+timeout|could[[:space:]]+not|rate[[:space:]]+limit)([^a-z0-9]|$) ]]
}

is_auth_op_error() {
  local errf="$1" lower
  lower="$(tr '[:upper:]' '[:lower:]' < "$errf" 2>/dev/null || true)"
  if has_http_status "$lower" "401"; then
    return 0
  fi
  case "$lower" in
    *unauthorized*|*"not signed in"*|*"invalid token"*|*"service account token"*|*authentication*|*revoked*|*expired*|*"access denied"*)
      return 0
      ;;
  esac
  return 1
}

# Definitive failures (auth, permission, revoked, not-found, invalid/malformed reference) MUST NOT reuse cache
# and MUST invalidate cached secrets/fingerprints so a subsequent transient error cannot resurrect them.
is_definitive_op_error() {
  local errf="$1" lower
  if is_auth_op_error "$errf"; then
    return 0
  fi
  lower="$(tr '[:upper:]' '[:lower:]' < "$errf" 2>/dev/null || true)"
  if has_http_status "$lower" "403|404"; then
    return 0
  fi
  case "$lower" in
    *forbidden*|*"permission denied"*|*"not found"*|*"doesn't exist"*|*"does not exist"*|*"isn't an item"*|*"is not an item"*|*"isn't a vault"*|*"is not a vault"*|*"isn't a field"*|*"is not a field"*|*"no item"*|*"could not find"*|*"could not resolve"*|*"no such item"*|*"invalid reference"*|*"invalid secret reference"*|*"malformed"*)
      return 0
      ;;
  esac
  return 1
}

invalidate_all_mapped_caches() {
  local m_name _rest
  while read -r m_name _rest || [ -n "${m_name:-}" ]; do
    m_name="${m_name%$'\r'}"
    case "${m_name:-}" in ''|'#'*|.|..|*/*) continue ;; esac
    rm -f "$DEST/$m_name" "$DEST/.$m_name.ref.sha256"
  done < "$MAP"
}

# Returns a transient error class only when stderr/rc explicitly indicate a temporary rate-limit or network outage.
# Auth, credential, permission, invalid-reference, not-found, and unknown errors ALWAYS fail closed (return 1).
classify_transient_op_error() {
  local rc="$1" errf="$2" lower
  if is_definitive_op_error "$errf"; then
    return 1
  fi
  if [ "$rc" -eq 124 ]; then
    printf 'timeout'
    return 0
  fi
  lower="$(tr '[:upper:]' '[:lower:]' < "$errf" 2>/dev/null || true)"
  if has_http_status "$lower" "429|502|503|504"; then
    printf 'transient_rate_limit_or_network'
    return 0
  fi
  case "$lower" in
    *"rate limit"*|*"rate-limit"*|*ratelimit*|*"too many requests"*|*"daily limit"*|*"quota exceeded"*|*"temporary failure"*|*"temporarily unavailable"*|*"connection reset"*|*"connection refused"*|*"connection timed out"*|*"timed out"*|*"network is unreachable"*|*"no such host"*|*"dial tcp"*|*"i/o timeout"*|*"bad gateway"*|*"service unavailable"*|*"gateway timeout"*)
      printf 'transient_rate_limit_or_network'
      return 0
      ;;
  esac
  return 1
}

cache_is_reusable() {
  local path="$1" meta="$2" expected_fp="$3" mode mtime now age meta_mode meta_uid stored_fp
  [ "$MAX_CACHE_AGE_SEC" -gt 0 ] || return 1
  [[ "$expected_fp" =~ ^[0-9a-f]{64}$ ]] || return 1
  [ -f "$path" ] && [ ! -L "$path" ] && [ -s "$path" ] || return 1
  mode="$(stat -c '%a' -- "$path" 2>/dev/null || true)"
  [ "$mode" = "400" ] || return 1
  mtime="$(stat -c '%Y' -- "$path" 2>/dev/null || true)"
  [[ "$mtime" =~ ^[0-9]+$ ]] || return 1
  now="$(date +%s)"
  age=$((now - mtime))
  [ "$age" -ge 0 ] && [ "$age" -le "$MAX_CACHE_AGE_SEC" ] || return 1
  [ -f "$meta" ] && [ ! -L "$meta" ] && [ -r "$meta" ] && [ -s "$meta" ] || return 1
  meta_mode="$(stat -c '%a' -- "$meta" 2>/dev/null || true)"
  [ "$meta_mode" = "600" ] || [ "$meta_mode" = "400" ] || return 1
  meta_uid="$(stat -c '%u' -- "$meta" 2>/dev/null || true)"
  [ "$meta_uid" = "$(id -u)" ] || return 1
  stored_fp="$(tr -d '\r' < "$meta" 2>/dev/null || true)"
  [[ "$stored_fp" =~ ^[0-9a-f]{64}$ ]] || return 1
  [ "$stored_fp" = "$expected_fp" ] || return 1
  CACHE_AGE="$age"
  return 0
}

n=0
reused=()
while read -r name ref _ || [ -n "${name:-}" ]; do
  name="${name%$'\r'}"; ref="${ref%$'\r'}"
  case "${name:-}" in ''|'#'*) continue ;; esac
  case "$name" in .|..|*/*) echo "fetch-cloud-secrets: bad file name in map" >&2; exit 1 ;; esac
  case "${ref:-}" in
    op://*) ;;
    *)
      rm -f "$DEST/$name" "$DEST/.$name.ref.sha256" "$DEST/.$name.tmp" "$DEST/.$name.ref.sha256.tmp" "$DEST/.$name.err"
      echo "fetch-cloud-secrets: $name: reference must start with op://" >&2
      exit 1
      ;;
  esac
  fp="$(ref_fingerprint "$ref")"
  tmp="$DEST/.$name.tmp"
  meta="$DEST/.$name.ref.sha256"
  meta_tmp="$DEST/.$name.ref.sha256.tmp"
  errf="$DEST/.$name.err"
  rm -f "$tmp" "$meta_tmp" "$errf"
  op_rc=0
  timeout "$OP_TIMEOUT_SEC" op read --no-newline "$ref" > "$tmp" 2> "$errf" || op_rc=$?
  if [ "$op_rc" -eq 0 ] && [ -s "$tmp" ]; then
    rm -f "$errf"
    printf '%s\n' "$fp" > "$meta_tmp"
    chmod 0600 "$meta_tmp"
    chown "$OWNER:$GROUP" "$tmp"; chmod 0400 "$tmp"
    # Remove any prior reference fingerprint before swapping the secret so an interruption fails closed.
    rm -f "$meta"
    mv -f "$tmp" "$DEST/$name"
    mv -f "$meta_tmp" "$meta"
    n=$((n+1))
    continue
  fi
  rm -f "$tmp" "$meta_tmp"
  cls=""
  if [ "$op_rc" -ne 0 ] && cls="$(classify_transient_op_error "$op_rc" "$errf")"; then
    rm -f "$errf"
    CACHE_AGE=0
    if cache_is_reusable "$DEST/$name" "$meta" "$fp"; then
      echo "fetch-cloud-secrets: WARNING: reusing cached $name (age=${CACHE_AGE}s/${MAX_CACHE_AGE_SEC}s) after $cls" >&2
      reused+=("$name($cls,${CACHE_AGE}s)")
      continue
    fi
    echo "fetch-cloud-secrets: could not read $name ($cls; cached secret missing, invalid, expired, or reference changed)" >&2
    exit 1
  fi
  if [ "$op_rc" -eq 0 ]; then
    rm -f "$DEST/$name" "$meta" "$errf"
    echo "fetch-cloud-secrets: could not read $name (empty secret; invalidated cached secret)" >&2
  elif is_definitive_op_error "$errf"; then
    rm -f "$DEST/$name" "$meta"
    if is_auth_op_error "$errf"; then
      invalidate_all_mapped_caches
    fi
    rm -f "$errf"
    echo "fetch-cloud-secrets: could not read $name (definitive op error rc=$op_rc; invalidated cached secret)" >&2
  else
    rm -f "$DEST/$name" "$meta" "$errf"
    echo "fetch-cloud-secrets: could not read $name (non-transient op error rc=$op_rc; invalidated cached secret)" >&2
  fi
  exit 1
done < "$MAP"
if [ "${#reused[@]}" -gt 0 ]; then
  summary="$(IFS=', '; echo "${reused[*]}")"
  alert_cache_reuse "$summary"
fi
echo "fetch-cloud-secrets: wrote $n secret file(s) to $DEST (reused=${#reused[@]})"
