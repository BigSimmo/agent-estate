#!/usr/bin/env bash
set -euo pipefail
umask 077
export LC_ALL=C

flag=PAPERCLIP_PC_CLAIMS_CLOUD_AGENTS

fail() {
    printf 'cutover: %s\n' "$*" >&2
    exit 1
}

usage() {
    fail 'usage: cutover.sh --env-file /absolute/path {drill|flip --drain-ok|undo|status}'
}

[[ $# -ge 3 && $1 == --env-file && $2 == /* ]] || usage
[[ $2 != *$'\n'* && $2 != *$'\r'* ]] || usage
env_file=$(realpath -s -- "$2")
action=$3
shift 3
case "$action" in
    flip) [[ $# == 1 && $1 == --drain-ok ]] || fail 'flip requires --drain-ok' ;;
    drill|undo|status) [[ $# == 0 ]] || usage ;;
    *) usage ;;
esac

# Serialize against other cutover invocations even when the env file is replaced.
exec 9<"${env_file%/*}/"
flock -n 9 || fail 'another cutover command is running in this directory'
[[ -f $env_file && ! -L $env_file && -r $env_file ]] || fail 'expected a readable regular sidecar env file'

# Only prints an allowlisted state. Env content, including TOKEN, KEY and
# SECRET assignments, is suppressed entirely in output and diagnostics.
read_flag() {
    local line key value
    local assignment='^[[:blank:]]*([a-zA-Z_][a-zA-Z0-9_]*)[[:blank:]]*=[[:blank:]]*(.*)$'
    local ignored='^[[:blank:]]*([#;].*)?$'
    local double_quoted='^"([^"\]|\.)*"[[:blank:]]*$'
    local single_quoted="^'[^']*'[[:blank:]]*$"
    state=unset
    while IFS= read -r line || [[ -n $line ]]; do
        line=${line%$'\r'}
        [[ $line =~ $ignored ]] && continue
        [[ $line =~ $assignment ]] || fail 'unsupported sidecar env assignment'
        key=${BASH_REMATCH[1]}
        value=${BASH_REMATCH[2]}
        # Multi-line assignments can make a flag-looking line part of another value.
        case "$value" in
            \"*) [[ $value =~ $double_quoted ]] || fail 'unsupported quoted sidecar env assignment' ;;
            \'*) [[ $value =~ $single_quoted ]] || fail 'unsupported quoted sidecar env assignment' ;;
            *\\) fail 'unsupported continued sidecar env assignment' ;;
        esac
        [[ $key == "$flag" ]] || continue
        [[ $state == unset ]] || fail 'duplicate cutover flag assignment'
        value=${value%"${value##*[!$' \t']}"}
        case "$value" in
            0|'"0"'|"'0'") state=0 ;;
            1|'"1"'|"'1'") state=1 ;;
            *) fail 'invalid cutover flag assignment' ;;
        esac
    done < "$env_file"
}

newest_backup() {
    backup=
    local candidate
    for candidate in "$env_file".drill.*; do
        [[ -f $candidate && ! -L $candidate ]] || continue
        if [[ -z $backup || $candidate -nt $backup ]]; then
            backup=$candidate
        fi
    done
}

# Keeps the newest two of a glob's regular files; older ones are removed.
prune_keep_two() {
    local -a files
    mapfile -t files < <(ls -1t -- "$@" 2>/dev/null || true)
    local f
    for f in "${files[@]:2}"; do
        [[ -f $f && ! -L $f ]] && rm -f -- "$f"
    done
}

make_scratch() {
    scratch=$(mktemp -d -- "$env_file.cutover.XXXXXXXX")
    trap 'rm -f -- "$scratch/snapshot" "$scratch/restored" "$scratch/env" "$scratch/preflip" ${db_snap:+"$db_snap"}; rmdir -- "$scratch"' EXIT
}

# Reads one env assignment's value from a file without printing it (quotes stripped).
env_value() {
    local name=$1 file=$2 line
    value=
    while IFS= read -r line || [[ -n $line ]]; do
        line=${line%$'\r'}
        if [[ $line =~ ^[[:blank:]]*([a-zA-Z_][a-zA-Z0-9_]*)[[:blank:]]*=[[:blank:]]*(.*)$ && ${BASH_REMATCH[1]} == "$name" ]]; then
            value=${BASH_REMATCH[2]}
            value=${value%"${value##*[!$' \t']}"}
            value=${value#\"}; value=${value%\"}; value=${value#\'}; value=${value%\'}
        fi
    done < "$file"
}

# Reads the sidecar's worker token from the env file (or CUTOVER_WORKER_TOKEN) without printing it.
worker_token() {
    token=${CUTOVER_WORKER_TOKEN:-}
    [[ -n $token ]] && return 0
    env_value PAPERCLIP_WORKER_TOKEN "$env_file"
    token=$value
    unset value
    [[ -n $token ]] || token=${PAPERCLIP_WORKER_TOKEN:-}
    [[ -n $token ]] || fail 'no worker token for the sidecar checks (set CUTOVER_WORKER_TOKEN)'
}

loopback_url() {
    [[ $1 =~ ^https?://(127\.0\.0\.1|\[::1\]|localhost)(:[0-9]+)?/[^[:space:]@]*$ ]] || fail 'sidecar URLs must be loopback'
}

drain_url=${CUTOVER_DRAIN_URL:-http://127.0.0.1:3102/worker-leases/drain-readiness}
status_url=${CUTOVER_STATUS_URL:-http://127.0.0.1:3102/worker-leases/status}
verify_sec=${CUTOVER_VERIFY_SEC:-90}
[[ $verify_sec =~ ^[0-9]{1,5}$ ]] || fail 'CUTOVER_VERIFY_SEC must be whole seconds'
verify_sec=$((10#$verify_sec))
loopback_url "$drain_url"
loopback_url "$status_url"

sidecar_get() {
    worker_token
    body=$(printf 'Authorization: Bearer %s\n' "$token" | curl -fsS --max-time 5 --noproxy '*' -H @- "$1" 2>/dev/null) || body=
    unset token
}

# The runbook drain conditions, checked by the script itself rather than only asserted with --drain-ok.
drain_check() {
    sidecar_get "$drain_url"
    [[ -n $body ]] || fail 'drain-readiness check failed or unreachable'
    DRAIN_BODY=$body node -e '
        let j; try { j = JSON.parse(process.env.DRAIN_BODY); } catch { process.exit(1); }
        const zero = ["inFlightAdmissions", "queued", "running", "terminalUncollected", "activeLeases", "unknownRuns", "unadoptableRuns"];
        const ok = j && j.ok === true && j.sidecarIdle === true && j.bootReconciliationPending === false &&
            zero.every((k) => j[k] === 0);
        process.exit(ok ? 0 : 1);' || fail 'sidecar is not drained'
}

# Waits until the restarted sidecar reports the expected claim mode (and, for a flip, a fresh cloud poll).
verify_mode() {
    local want=$1 deadline=$(( $(date +%s) + verify_sec ))
    while :; do
        sidecar_get "$status_url"
        if [[ -n $body ]] && STATUS_BODY=$body WANT=$want node -e '
            let j; try { j = JSON.parse(process.env.STATUS_BODY); } catch { process.exit(1); }
            const want = process.env.WANT === "true";
            if (!j || j.ok !== true || j.pcClaimsCloudAgents !== want) process.exit(1);
            if (want) process.exit(0);
            const now = Date.now();
            const fresh = Object.entries(j.lastPoll || {}).some(([k, v]) =>
                (k === "cloud" || k === "cloud:cloud") && v && Number.isFinite(v.at) && now - v.at <= 120000 && now - v.at >= -5000);
            process.exit(fresh ? 0 : 1);'; then
            return 0
        fi
        (( $(date +%s) < deadline )) || return 1
        sleep 3
    done
}

# Restarting the sidecar must not take Paperclip down with it.
dependency_check() {
    local deps
    deps=$(systemctl show -p RequiredBy,BoundBy,ConsistsOf --value paperclip-lease-sidecar 2>/dev/null) || fail 'cannot read sidecar dependencies'
    [[ $deps != *paperclip.service* ]] || fail 'paperclip.service depends on the sidecar: a sidecar restart would restart it'
}

paperclip_pid() {
    systemctl show -p MainPID --value paperclip 2>/dev/null || printf 'unknown'
}

restart_sidecar() {
    local before after
    before=$(paperclip_pid)
    systemctl restart paperclip-lease-sidecar >/dev/null 2>&1 || return 1
    after=$(paperclip_pid)
    [[ $before == "$after" ]] || printf 'cutover: warning: paperclip.service MainPID changed during the sidecar restart\n' >&2
    return 0
}

print_status() {
    read_flag
    newest_backup
    printf '%s=%s\nbackup=%s\n' "$flag" "$state" "${backup:-none}"
    if [[ -e $env_file.preflip || -L $env_file.preflip ]]; then printf 'preflip=%s\n' "$env_file.preflip"; fi
}

# Writes the flag line of the current env to the given state (1, or unset = remove), changing nothing else.
write_flag() {
    local want=$1
    if [[ $want == unset ]]; then
        sed -E "/^[[:blank:]]*$flag[[:blank:]]*=/d" -- "$env_file" > "$scratch/env" || fail 'could not prepare the restored env'
    else
        sed -E "/^[[:blank:]]*$flag[[:blank:]]*=/ {
            /\r$/ s/.*/$flag=$want\r/
            /\r$/! s/.*/$flag=$want/
        }" -- "$env_file" > "$scratch/env" || fail 'could not prepare the restored env'
    fi
}

# Puts back the pre-flip flag value (from the pinned pre-flip env, or the newest drill), stops the cloud
# worker and waits for the sidecar to report the PC claim mode. Only the flag line changes, so other env
# edits made since the flip survive. Every step checks itself, because flip calls this with errexit off.
do_undo() {
    local rc=0 pinned= saved_env=$env_file current
    if [[ -e $env_file.preflip || -L $env_file.preflip ]]; then
        [[ -f $env_file.preflip && ! -L $env_file.preflip ]] || fail 'pre-flip backup is not a regular file: restore by hand'
        backup=$env_file.preflip
        pinned=1
    else
        newest_backup
    fi
    [[ -n $backup ]] || fail 'no drill backup to restore'
    read_flag
    current=$state
    env_file=$backup read_flag
    env_file=$saved_env
    [[ $state != 0 ]] || fail 'the backup is itself cut over: restore by hand'
    if [[ $current != 0 && -z $pinned ]]; then
        printf 'cutover: not cut over; nothing to undo\n' >&2
        print_status
        return 0
    fi
    # Record the drain state before acting (informational: undo must still work when the sidecar is busy or down).
    body=$( { sidecar_get "$drain_url"; printf '%s' "$body"; } 2>/dev/null ) || body=
    if [[ -n $body ]]; then
        DRAIN_BODY=$body node -e '
            let j; try { j = JSON.parse(process.env.DRAIN_BODY); } catch { process.exit(0); }
            const k = ["inFlightAdmissions", "queued", "running", "terminalUncollected", "activeLeases", "unknownRuns", "unadoptableRuns"];
            console.error("cutover: drain before undo: " + k.map((x) => `${x}=${Number.isFinite(j?.[x]) ? j[x] : "?"}`).join(" "));' || true
    else
        printf 'cutover: drain before undo: unreadable\n' >&2
    fi
    ( dependency_check ) 2>/dev/null || printf 'cutover: warning: paperclip.service may depend on the sidecar; the restart could restart it\n' >&2
    if ! systemctl disable --now paperclip-cloud-worker >/dev/null 2>&1; then
        printf 'cutover: warning: could not disable and stop the cloud worker\n' >&2
        rc=1
        systemctl stop paperclip-cloud-worker >/dev/null 2>&1 || true
    fi
    local worker_rc=0 worker_state
    worker_state=$(systemctl is-active paperclip-cloud-worker 2>/dev/null) || worker_rc=$?
    case "$worker_rc:$worker_state" in
        3:inactive|3:failed|4:inactive|4:unknown|4:'') ;;
        0:*) fail 'cloud worker is still active after stop; refusing to restore PC claims while both workers can poll' ;;
        *) fail "cloud worker state is not safely inactive (${worker_state:-exit $worker_rc}); refusing to restore PC claims" ;;
    esac
    # With the flag already restored (a retry after a failed restart or check), only redo the runtime steps.
    if [[ $current == 0 ]]; then
        [[ -n ${scratch:-} ]] || make_scratch
        cp -p -- "$env_file" "$scratch/env" || fail 'could not stage the restored env'
        write_flag "$state"
        local check
        check=$( { env_file=$scratch/env read_flag; printf '%s' "$state"; } ) || fail 'restored env does not parse'
        [[ $check == "$state" ]] || fail 'restored env has the wrong flag'
        mv -T -- "$scratch/env" "$env_file" || fail 'could not publish the restored env'
    else
        printf 'cutover: flag already restored; retrying the restart and check\n' >&2
    fi
    restart_sidecar || fail 'env restored but sidecar restart failed'
    if ! verify_mode true; then
        printf 'cutover: env restored but the sidecar does not report PC claim mode\n' >&2
        rc=1
    fi
    if [[ -n $pinned && $rc == 0 ]]; then
        mv -T -- "$backup" "$env_file.preflip.restored.$(date -u +%Y%m%dT%H%M%SZ)" || fail 'could not retire the pre-flip pin'
    fi
    print_status || rc=1
    return "$rc"
}

# Without the setting a drill cannot back up the sidecar state, and the new sidecar refuses to start.
require_state_file_setting() {
    env_value PAPERCLIP_SIDECAR_STATE_FILE "$env_file"
    [[ -n $value ]] || fail 'PAPERCLIP_SIDECAR_STATE_FILE is not set in the env file; nothing was changed'
    unset value
}

undo_command() {
    printf 'sudo bash %q --env-file %q undo\n' "$(realpath -- "${BASH_SOURCE[0]}")" "$env_file"
}

case "$action" in
    drill)
        # A drill only copies bytes, so an unparsable env still drills; flip will refuse it later.
        flipped=$( { read_flag; printf '%s' "$state"; } 2>/dev/null ) || true
        [[ $flipped != 0 ]] || fail 'already cut over: a drill now would back up the flipped env; undo first'
        [[ ! -e $env_file.preflip && ! -L $env_file.preflip ]] || fail 'a pre-flip backup is pinned: undo first'
        require_state_file_setting
        dependency_check
        unit=$(systemctl show -p FragmentPath --value paperclip-lease-sidecar 2>/dev/null) || unit=
        [[ -n $unit && -f $unit ]] || fail 'cannot find the sidecar unit file'
        systemd-analyze verify "$unit" >/dev/null 2>&1 || fail 'sidecar unit does not verify'
        db_snap=
        make_scratch
        stamp="$(date -u +%Y%m%dT%H%M%S%NZ).${scratch##*.}"
        backup="$env_file.drill.$stamp"
        cp -- "$env_file" "$scratch/snapshot"
        chmod 0600 -- "$scratch/snapshot"
        cp -- "$scratch/snapshot" "$scratch/restored"
        diff -q -- "$env_file" "$scratch/restored" >/dev/null 2>&1 || fail 'drill restore diff failed'
        # Sidecar state, consistent SQLite run ledger snapshot, and unit go into a root-only tarball beside the env backup.
        env_value PAPERCLIP_SIDECAR_STATE_FILE "$env_file"
        members=("$unit")
        [[ -f $value ]] || printf 'cutover: warning: the sidecar state file does not exist yet; the state backup holds only the unit file\n' >&2
        [[ -f $value ]] && members+=("$value")
        db_file="$value.runs.sqlite"
        db_base=
        if [[ -f $db_file ]]; then
            db_base=$(basename -- "$db_file")
            db_snap="$scratch/$db_base"
            if command -v sqlite3 >/dev/null 2>&1; then
                sq_snap=${db_snap//\'/\'\'}
                sqlite3 "$db_file" ".timeout 10000" ".backup '$sq_snap'" >/dev/null 2>&1 || fail 'drill sqlite backup failed'
            elif command -v python3 >/dev/null 2>&1; then
                python3 - "$db_file" "$db_snap" <<'PY' >/dev/null 2>&1 || fail 'drill sqlite backup failed'
import sqlite3, sys
src = sqlite3.connect(sys.argv[1], timeout=10)
dst = sqlite3.connect(sys.argv[2])
try:
    src.backup(dst)
finally:
    dst.close()
    src.close()
PY
            else
                fail 'drill requires sqlite3 or python3 to back up the run ledger'
            fi
            chmod 0600 -- "$db_snap"
        fi
        unset value
        tar_args=(--absolute-names)
        [[ -n $db_base ]] && tar_args+=(-C "$scratch" "$db_base")
        tar -cf "$env_file.drillstate.$stamp.tar" "${tar_args[@]}" -- "${members[@]}" 2>/dev/null || fail 'drill state backup failed'
        chmod 0600 -- "$env_file.drillstate.$stamp.tar"
        # Only publish backups from successful drills.
        mv -T -- "$scratch/snapshot" "$backup"
        prune_keep_two "$env_file".drill.*
        prune_keep_two "$env_file".drillstate.*.tar
        printf '%s\n' "$backup"
        tarball="$env_file.drillstate.$stamp.tar"
        printf 'state backup: %s sha256=%s\n' "$tarball" "$(sha256sum -- "$tarball" | cut -d' ' -f1)" >&2
        ;;
    flip)
        require_state_file_setting
        newest_backup
        [[ -n $backup ]] || fail 'run a successful drill before flip'
        age=$(( $(date +%s) - $(stat -c %Y -- "$backup") ))
        (( age >= 0 && age < 86400 )) || fail 'run a fresh drill before flip'
        cmp -s -- "$backup" "$env_file" || fail 'sidecar env changed after drill'
        read_flag
        [[ $state != 0 ]] || fail 'already cut over'
        [[ ! -e $env_file.preflip && ! -L $env_file.preflip ]] || fail 'a pre-flip backup is already pinned: undo first'
        systemctl is-enabled --quiet paperclip-cloud-worker 2>/dev/null || fail 'enable and start the cloud worker before flip (systemctl enable --now paperclip-cloud-worker)'
        systemctl is-active --quiet paperclip-cloud-worker 2>/dev/null || fail 'start the cloud worker before flip (systemctl enable --now paperclip-cloud-worker)'
        dependency_check
        drain_check
        make_scratch
        cp -p -- "$backup" "$scratch/preflip"
        chmod 0600 -- "$scratch/preflip"
        cp -p -- "$env_file" "$scratch/env"
        sed -E "/^[[:blank:]]*$flag[[:blank:]]*=/ {
            /\r$/ s/.*/$flag=0\r/
            /\r$/! s/.*/$flag=0/
        }" -- "$env_file" > "$scratch/env"
        if [[ $state == unset ]]; then
            if [[ -s $env_file && -n $(tail -c 1 -- "$env_file") ]]; then
                printf '\n' >> "$scratch/env"
            fi
            printf '%s=0\n' "$flag" >> "$scratch/env"
        fi
        # Pin the pre-flip env atomically (a hard link never overwrites), then publish the flip.
        ln -T -- "$scratch/preflip" "$env_file.preflip" || fail 'could not pin the pre-flip backup'
        printf 'cutover: flipping; if this session drops, undo with: ' >&2
        undo_command >&2
        mv -T -- "$scratch/env" "$env_file"
        if ! restart_sidecar; then
            printf 'cutover: sidecar restart failed. After checking drain, undo with:\n' >&2
            undo_command >&2
            exit 1
        fi
        if ! verify_mode false; then
            printf 'cutover: the sidecar did not confirm the cloud route; undoing\n' >&2
            do_undo >&2 || printf 'cutover: automatic undo did not fully confirm; check status
' >&2
            exit 1
        fi
        undo_command
        ;;
    undo)
        do_undo
        ;;
    status)
        print_status
        ;;
esac
