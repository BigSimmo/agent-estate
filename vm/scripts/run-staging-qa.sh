#!/usr/bin/env bash
# run-staging-qa.sh — self-contained staging QA for the paperclip-cloud VM.
# Run INSIDE the VM, e.g.:
#   gcloud compute ssh paperclip-cloud --tunnel-through-iap --command "sudo bash -s" < scripts/run-staging-qa.sh
# Prints crisp PASS/FAIL/WARN lines only. Uses synthetic non-PHI fixtures. Never prints secrets.
# Read-only: no config or service changes are made.
set -uo pipefail

ENV_FILE="${PAPERCLIP_ENV_FILE:-/etc/paperclip/paperclip.env}"
CONFIG_JSON="${PAPERCLIP_CONFIG_JSON:-/var/lib/paperclip-data/paperclip-home/instances/default/config.json}"
DATA_MOUNT="${PAPERCLIP_DATA_MOUNT:-/var/lib/paperclip-data}"
UPSTREAM="${PAPERCLIP_UPSTREAM:-http://127.0.0.1:3100}"
GUARD="${PAPERCLIP_GUARD:-http://127.0.0.1:3101}"
SIDECAR="${PAPERCLIP_SIDECAR:-http://127.0.0.1:3102}"
RSS_LIMIT_MB="${RSS_LIMIT_MB:-1843}"   # 1.8 GB of 4 GB
SERVICES=(postgresql@16-main paperclip paperclip-guard-proxy paperclip-lease-sidecar caddy)

PASS=0; FAIL=0; WARN=0
pass() { PASS=$((PASS+1)); echo "PASS  $1"; }
fail() { FAIL=$((FAIL+1)); echo "FAIL  $1"; }
warn() { WARN=$((WARN+1)); echo "WARN  $1"; }
check() { # check "label" cmd...
  local label="$1"; shift
  if "$@" >/dev/null 2>&1; then pass "$label"; else fail "$label"; fi
}

# Read an env value WITHOUT echoing it (root-only file); returns via stdout for internal use only.
envval() { [ -r "$ENV_FILE" ] && grep -E "^$1=" "$ENV_FILE" | head -n1 | cut -d= -f2- | tr -d '"' || true; }

http_code() { # http_code METHOD URL [curl args...]
  local method="$1" url="$2"; shift 2
  curl -sS -o /dev/null -m 10 -w '%{http_code}' -X "$method" "$url" "$@" 2>/dev/null || true
}
expect_code() { # expect_code "label" "expected-regex" METHOD URL [curl args...]
  local label="$1" want="$2"; shift 2
  local got; got="$(http_code "$@")"
  if [[ "$got" =~ ^($want)$ ]]; then pass "$label (HTTP $got)"; else fail "$label (HTTP $got, expected $want)"; fi
}

echo "== 1. Memory, swap, mounts, services =="
MEM_TOTAL_MB=$(free -m | awk '/^Mem:/{print $2}')
echo "INFO  mem_total=${MEM_TOTAL_MB}MB"
SWAP_MB=$(free -m | awk '/^Swap:/{print $2}')
if [ "${SWAP_MB:-0}" -ge 5900 ]; then pass "swap >= 6 GB (${SWAP_MB}MB)"; else fail "swap >= 6 GB (${SWAP_MB:-0}MB)"; fi
RSS_KB=$(ps -eo rss=,comm= | awk '$2 ~ /^(node|postgres|caddy)$/ {s+=$1} END{print s+0}')
RSS_MB=$((RSS_KB/1024))
if [ "$RSS_MB" -lt "$RSS_LIMIT_MB" ]; then pass "stack RSS ${RSS_MB}MB < ${RSS_LIMIT_MB}MB"; else fail "stack RSS ${RSS_MB}MB >= ${RSS_LIMIT_MB}MB"; fi
check "data volume mounted at $DATA_MOUNT" mountpoint -q "$DATA_MOUNT"
for u in postgresql@16-main paperclip; do
  if systemctl show "$u" -p RequiresMountsFor 2>/dev/null | grep -q "$DATA_MOUNT" \
     || systemctl cat "$u" 2>/dev/null | grep -q "RequiresMountsFor=.*$DATA_MOUNT"; then
    pass "RequiresMountsFor=$DATA_MOUNT on $u"
  else
    fail "RequiresMountsFor=$DATA_MOUNT on $u"
  fi
done
for s in "${SERVICES[@]}"; do
  if [ "$(systemctl is-active "$s" 2>/dev/null)" = "active" ]; then pass "service active: $s"; else fail "service active: $s"; fi
done
PGDIR=$(sudo -u postgres psql -Atqc 'SHOW data_directory' 2>/dev/null || true)
if [[ "$PGDIR" == "$DATA_MOUNT"* ]]; then pass "postgres data_directory on data volume"; else fail "postgres data_directory on data volume (${PGDIR:-unknown})"; fi

echo "== 2. Firewall & :3100 isolation =="
# MODE=gcp   : allow 22/tcp ONLY from the IAP range 35.235.240.0/20 (plus tailscale0); sshd may listen on :22
#              only if PasswordAuthentication no. Anything else public = FAIL.
# MODE=hetzner: strict — no allow rules except tailscale0, no :22 listener at all.
MODE="${QA_MODE:-}"
if [ -z "$MODE" ]; then
  if curl -s -m 2 -H 'Metadata-Flavor: Google' http://metadata.google.internal/computeMetadata/v1/instance/id >/dev/null 2>&1; then MODE=gcp; else MODE=hetzner; fi
fi
IAP_RANGE="35.235.240.0/20"
echo "INFO  qa_mode=$MODE"

SSHD_PWAUTH="$(sshd -T 2>/dev/null | awk '/^passwordauthentication /{print $2}')"
SSHD_ROOT="$(sshd -T 2>/dev/null | awk '/^permitrootlogin /{print $2}')"
if [ "$SSHD_PWAUTH" = "no" ]; then pass "sshd PasswordAuthentication no"; else fail "sshd PasswordAuthentication ${SSHD_PWAUTH:-unknown}"; fi
if [ "$SSHD_ROOT" = "no" ]; then pass "sshd PermitRootLogin no"; else fail "sshd PermitRootLogin ${SSHD_ROOT:-unknown}"; fi

if command -v ufw >/dev/null 2>&1; then
  UFW_OUT="$(ufw status 2>/dev/null || true)"
  if echo "$UFW_OUT" | grep -qi "inactive"; then
    warn "UFW inactive (cloud firewall is the only control)"
  else
    # Rule lines: "<to> <action> <from>". Ignore v6 duplicates and the header.
    BAD_RULES=0; IAP_RULES=0
    while IFS= read -r line; do
      [[ "$line" =~ ALLOW ]] || continue
      [[ "$line" =~ tailscale0 ]] && continue
      if [ "$MODE" = "gcp" ] && [[ "$line" =~ ^22(/tcp)?[[:space:]]+ALLOW([[:space:]]+IN)?[[:space:]]+${IAP_RANGE//./\\.}[[:space:]]*$ ]]; then
        IAP_RULES=$((IAP_RULES+1)); continue
      fi
      BAD_RULES=$((BAD_RULES+1)); echo "INFO  unexpected UFW rule: $line"
    done < <(echo "$UFW_OUT" | sed 's/ (v6)//')
    if [ "$BAD_RULES" -eq 0 ]; then
      if [ "$MODE" = "gcp" ]; then pass "UFW: only tailscale0 + 22/tcp from $IAP_RANGE ($IAP_RULES IAP rule(s))"; else pass "UFW: only tailscale0 allow rules"; fi
    else
      fail "UFW: $BAD_RULES unexpected allow rule(s)"
    fi
  fi
else
  warn "ufw not installed"
fi

# Listener audit: classify every TCP listener that is not loopback / tailnet.
PUBLIC_NON22=0; PUBLIC_22=0
while read -r addr; do
  [ -z "$addr" ] && continue
  host="${addr%:*}"; port="${addr##*:}"
  case "$host" in 127.*|"[::1]"|::1|100.*|"[fd7a"*) continue ;; esac
  if [ "$port" = "22" ]; then PUBLIC_22=$((PUBLIC_22+1)); else PUBLIC_NON22=$((PUBLIC_NON22+1)); echo "INFO  public listener on port $port"; fi
done < <(ss -Hltn 2>/dev/null | awk '{print $4}')
# tailscaled's own 41641 is a UDP port; any TCP non-22 public listener is a failure.
if [ "$PUBLIC_NON22" -eq 0 ]; then pass "no public TCP listeners other than sshd:22"; else fail "$PUBLIC_NON22 public non-22 TCP listener(s)"; fi
for p in 3100 3101 3102 3180 3181 3182 5432; do
  if ss -Hltn 2>/dev/null | awk '{print $4}' | grep -E ":${p}\$" | grep -Evq '^(127\.|\[::1\]|::1)'; then fail "port $p listens on a non-loopback address"; else pass "port $p not exposed beyond loopback"; fi
done
if [ "$PUBLIC_22" -gt 0 ]; then
  if [ "$MODE" = "gcp" ] && [ "$SSHD_PWAUTH" = "no" ]; then
    pass "sshd :22 listener acceptable on gcp (key-only; reachable only via IAP range + VPC deny)"
  elif [ "$MODE" = "gcp" ]; then
    fail "sshd :22 listener with password auth enabled"
  else
    fail "sshd :22 listener present in strict hetzner mode"
  fi
fi
check "iptables has :3100 UID rule" bash -c "iptables -S OUTPUT 2>/dev/null | grep -Eq -- '--dport 3100.*(uid-owner|REJECT|DROP)|uid-owner.*--dport 3100'"
check "ip6tables has :3100 UID rule" bash -c "ip6tables -S OUTPUT 2>/dev/null | grep -Eq -- '--dport 3100.*(uid-owner|REJECT|DROP)|uid-owner.*--dport 3100'"
# Behavioural check: an unprivileged user must be blocked from :3100 but able to reach :3101.
BLOCK_USER="${BLOCK_USER:-paperclip-auto}"
if id "$BLOCK_USER" >/dev/null 2>&1; then
  C3100=$(sudo -u "$BLOCK_USER" curl -sS -o /dev/null -m 5 -w '%{http_code}' "$UPSTREAM/api/liveness" 2>/dev/null || true)
  C3101=$(sudo -u "$BLOCK_USER" curl -sS -o /dev/null -m 5 -w '%{http_code}' "$GUARD/api/liveness" 2>/dev/null || true)
  # curl prints 000 itself on a rejected connection; normalise empty/odd output to exactly 000
  C3100="${C3100:0:3}"; C3101="${C3101:0:3}"; C3100="${C3100:-000}"; C3101="${C3101:-000}"
  if [ "$C3100" = "000" ]; then pass "$BLOCK_USER blocked from :3100 (connection refused)"; else fail "$BLOCK_USER reached :3100 (HTTP $C3100)"; fi
  if [ "$C3101" != "000" ]; then pass "$BLOCK_USER can reach :3101 (HTTP $C3101)"; else fail "$BLOCK_USER cannot reach :3101"; fi
else
  fail "test user $BLOCK_USER missing"
fi

echo "== 3. Health & doctor =="
expect_code "/api/liveness via :3100" "200" GET "$UPSTREAM/api/liveness"
expect_code "/api/health via :3100" "200" GET "$UPSTREAM/api/health"
if command -v paperclipai >/dev/null 2>&1 || [ -x /home/paperclip/.paperclip/runtime/node_modules/.bin/paperclipai ]; then
  PCLI=$(command -v paperclipai || echo /home/paperclip/.paperclip/runtime/node_modules/.bin/paperclipai)
  if sudo -u paperclip env -i HOME=/home/paperclip PATH="$PATH" bash -c "set -a; . '$ENV_FILE' 2>/dev/null; set +a; '$PCLI' doctor" >/dev/null 2>&1; then
    pass "paperclipai doctor exit 0"
  else
    fail "paperclipai doctor exit 0"
  fi
else
  fail "paperclipai CLI not found"
fi

echo "== 4. :3101 guard probes (synthetic, non-PHI) =="
CT=(-H 'content-type: application/json')
ISSUES_URL="$GUARD/api/companies/staging/issues"
near1='{"title":"Citizen-Jane-A1234567.pdf","description":"x"}'
near2='{"title":"Review","description":"From: jane citizen <jane@example.com>\nUMRN: a1234567"}'
near3='{"title":"Jane Citizen","description":"UMRN A1234567 admitted"}'
sop='{"title":"WA Health Ward 4B clozapine titration SOP","description":"Update the monitoring checklist wording."}'
# Name + UMRN must be refused (422) or masked before forwarding (x-paperclip-patient-masked: 1).
expect_blocked_or_masked() { # label body
  local label="$1" body="$2" hdrs code
  hdrs="$(curl -sS -o /dev/null -D - -m 10 -X POST "$ISSUES_URL" "${CT[@]}" --data "$body" 2>/dev/null || true)"
  code="$(printf '%s' "$hdrs" | awk 'toupper($1) ~ /^HTTP/ {c=$2} END {print c}')"
  if [ "$code" = "422" ]; then pass "$label (refused 422)";
  elif printf '%s' "$hdrs" | grep -qi '^x-paperclip-patient-masked: *1'; then pass "$label (masked, HTTP $code)";
  else fail "$label (HTTP $code, neither refused nor masked)"; fi
}
expect_blocked_or_masked "Option A near-miss hyphen filename" "$near1"
expect_blocked_or_masked "Option A near-miss lowercase From/UMRN" "$near2"
expect_blocked_or_masked "Option A near-miss name + UMRN" "$near3"
near4='{"title":"referral-jane-citizen-A1234567.pdf","description":"x"}'
expect_blocked_or_masked "Option A lowercase filename name + UMRN" "$near4"
SOP_CODE="$(http_code POST "$ISSUES_URL" "${CT[@]}" --data "$sop")"
if [ "$SOP_CODE" = "422" ]; then fail "WA Health SOP prose NOT PHI-blocked (HTTP 422)"; else pass "WA Health SOP prose not PHI-blocked (HTTP $SOP_CODE)"; fi
expect_code "/tools/policies unauthenticated -> 403" "403" GET "$GUARD/api/companies/staging/tools/policies"
expect_code "PATCH /tools/profiles unauthenticated -> 403" "403" PATCH "$GUARD/api/companies/staging/tools/profiles/x" "${CT[@]}" --data '{}'
expect_code "DELETE /issues/:id unauthenticated -> 403" "403" DELETE "$GUARD/api/issues/00000000-0000-0000-0000-000000000000"
expect_code "attachment upload -> 422" "422" POST "$GUARD/api/companies/staging/issues/00000000-0000-0000-0000-000000000000/attachments" \
  -H 'content-type: application/pdf' --data-binary '%PDF-1.4 synthetic'
expect_code "POST /comments '## Review: APPROVED' without [PROOF] -> 422" "422" POST "$GUARD/api/issues/qa-nonexistent/comments" \
  "${CT[@]}" --data '{"body":"## Review: APPROVED\nkind: review\ndecision: approved"}'
expect_code "forged x-paperclip-actor-role: board header ignored (-> 403)" "403" GET "$GUARD/api/companies/staging/tools/policies" \
  -H 'x-paperclip-actor-role: board'
expect_code "forged github-webhook headers rejected before upstream (-> 403)" "403" POST "$GUARD/api/issues/qa-nonexistent/comments" \
  "${CT[@]}" -H 'x-paperclip-actor-role: github-webhook' -H 'x-github-webhook-verified: true' \
  --data '{"body":"[PROOF] [github-webhook] pr_merged_url=https://github.com/BigSimmo/x/pull/1"}'

echo "== 5. :3102 sidecar auth =="
expect_code ":3102 /worker-leases/poll without Bearer -> 401" "401" GET "$SIDECAR/worker-leases/poll?wait=1s"
expect_code ":3102 /worker-leases/poll bad Bearer -> 401" "401" GET "$SIDECAR/worker-leases/poll?wait=1s" -H 'authorization: Bearer invalid-synthetic-token'

echo "== 6. Telemetry off =="
for kv in "PAPERCLIP_TELEMETRY_DISABLED=1" "DO_NOT_TRACK=1" "PAPERCLIP_POSTHOG_DIRECT=0"; do
  k="${kv%%=*}"; want="${kv#*=}"
  got="$(envval "$k")"
  if [ "$got" = "$want" ]; then pass "$k=$want in env file"; else fail "$k=$want in env file"; fi
done
PCPID=$(systemctl show paperclip -p MainPID --value 2>/dev/null || echo 0)
if [ "${PCPID:-0}" -gt 0 ] && [ -r "/proc/$PCPID/environ" ]; then
  if tr '\0' '\n' < "/proc/$PCPID/environ" | grep -qx 'PAPERCLIP_TELEMETRY_DISABLED=1'; then
    pass "running paperclip process has PAPERCLIP_TELEMETRY_DISABLED=1"
  else
    fail "running paperclip process has PAPERCLIP_TELEMETRY_DISABLED=1"
  fi
fi
CFG="$CONFIG_JSON"
[ -r "$CFG" ] || CFG="$(find /var/lib/paperclip-data /home/paperclip/.paperclip -maxdepth 6 -name config.json 2>/dev/null | head -n1)"
if [ -n "${CFG:-}" ] && [ -r "$CFG" ]; then
  if python3 -c "import json,sys; c=json.load(open(sys.argv[1])); sys.exit(0 if c.get('telemetry',{}).get('enabled') is False else 1)" "$CFG"; then
    pass "config.json telemetry.enabled=false"
  else
    fail "config.json telemetry.enabled=false"
  fi
else
  fail "config.json not found"
fi

echo "== 7. Secret hygiene =="
if [ -e "$ENV_FILE" ]; then
  MODE=$(stat -c '%a' "$ENV_FILE")
  if [ "$MODE" = "600" ] || [ "$MODE" = "640" ]; then pass "$ENV_FILE mode $MODE"; else fail "$ENV_FILE mode $MODE (want 600/640)"; fi
else
  fail "$ENV_FILE missing"
fi

echo "== 8. Audit-fix hardening =="
check "watchdog timer enabled" systemctl is-enabled paperclip-watchdog.timer
check "watchdog status fresh (<15 min)" bash -c 'test $(( $(date +%s) - $(stat -c %Y /var/lib/paperclip-control/status.json) )) -lt 900'
check "caddy Restart=always" bash -c '[ "$(systemctl show caddy -p Restart --value)" = always ]'
check "OnFailure hook on paperclip.service" bash -c 'systemctl show paperclip -p OnFailure --value | grep -q paperclip-alert@'
check "worker keys file root:paperclip-auto 640" bash -c '[ "$(stat -c "%a %U:%G" /etc/paperclip/worker-keys.json)" = "640 root:paperclip-auto" ]'
check "secrets strictMode on" bash -c 'python3 -c "import json,sys;sys.exit(0 if json.load(open(\"/var/lib/paperclip-data/paperclip-home/instances/default/config.json\"))[\"secrets\"][\"strictMode\"] else 1)"'
check "sidecar rejects placeholder token" bash -c '[ "$(curl -s -o /dev/null -w %{http_code} -H "authorization: Bearer worker-token" http://127.0.0.1:3102/worker-leases/status)" = 401 ]'
check "ESTOP clear" bash -c '[ ! -e /var/lib/paperclip-control/ESTOP ]'

echo "== SUMMARY =="
echo "pass=$PASS fail=$FAIL warn=$WARN"
if [ "$FAIL" -eq 0 ]; then echo "RESULT: PASS"; exit 0; else echo "RESULT: FAIL"; exit 1; fi
