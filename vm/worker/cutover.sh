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

make_scratch() {
    scratch=$(mktemp -d -- "$env_file.cutover.XXXXXXXX")
    trap 'rm -f -- "$scratch/snapshot" "$scratch/restored" "$scratch/env"; rmdir -- "$scratch"' EXIT
}

# Reads the sidecar's worker token from the env file (or CUTOVER_WORKER_TOKEN) without printing it.
worker_token() {
    token=${CUTOVER_WORKER_TOKEN:-}
    [[ -n $token ]] && return 0
    local line
    while IFS= read -r line || [[ -n $line ]]; do
        line=${line%$'\r'}
        if [[ $line =~ ^[[:blank:]]*PAPERCLIP_WORKER_TOKEN[[:blank:]]*=[[:blank:]]*(.*)$ ]]; then
            token=${BASH_REMATCH[1]}
            token=${token%"${token##*[!$' \t']}"}
            token=${token#\"}; token=${token%\"}; token=${token#\'}; token=${token%\'}
        fi
    done < "$env_file"
    [[ -n $token ]] || fail 'no worker token for the drain check (set CUTOVER_WORKER_TOKEN)'
}

# The runbook drain conditions, checked by the script itself rather than only asserted with --drain-ok.
drain_check() {
    worker_token
    local body
    body=$(printf 'Authorization: Bearer %s\n' "$token" | curl -fsS --max-time 5 --noproxy '*' -H @- \
        "${CUTOVER_DRAIN_URL:-http://127.0.0.1:3102/worker-leases/drain-readiness}" 2>/dev/null) \
        || fail 'drain-readiness check failed or unreachable'
    unset token
    DRAIN_BODY=$body node -e '
        let j; try { j = JSON.parse(process.env.DRAIN_BODY); } catch { process.exit(1); }
        const zero = ["inFlightAdmissions", "queued", "running", "terminalUncollected", "activeLeases", "unknownRuns"];
        const ok = j && j.ok === true && j.sidecarIdle === true && j.bootReconciliationPending === false &&
            zero.every((k) => j[k] === 0);
        process.exit(ok ? 0 : 1);' || fail 'sidecar is not drained'
}

undo_command() {
    printf 'sudo bash %q --env-file %q undo\n' "$(realpath -- "${BASH_SOURCE[0]}")" "$env_file"
}

case "$action" in
    drill)
        # A drill only copies bytes, so an unparsable env still drills; flip will refuse it later.
        flipped=$( { read_flag; printf '%s' "$state"; } 2>/dev/null ) || true
        [[ $flipped != 0 ]] || fail 'already cut over: a drill now would back up the flipped env; undo first'
        [[ ! -e $env_file.preflip ]] || fail 'a pre-flip backup is pinned: undo first'
        make_scratch
        backup="$env_file.drill.$(date -u +%Y%m%dT%H%M%S%NZ).${scratch##*.}"
        cp -- "$env_file" "$scratch/snapshot"
        chmod 0600 -- "$scratch/snapshot"
        cp -- "$scratch/snapshot" "$scratch/restored"
        diff -q -- "$env_file" "$scratch/restored" >/dev/null 2>&1 || fail 'drill restore diff failed'
        # Only publish backups from successful drills.
        mv -T -- "$scratch/snapshot" "$backup"
        printf '%s\n' "$backup"
        ;;
    flip)
        newest_backup
        [[ -n $backup ]] || fail 'run a successful drill before flip'
        age=$(( $(date +%s) - $(stat -c %Y -- "$backup") ))
        (( age >= 0 && age < 86400 )) || fail 'run a fresh drill before flip'
        cmp -s -- "$backup" "$env_file" || fail 'sidecar env changed after drill'
        read_flag
        [[ $state != 0 ]] || fail 'already cut over'
        [[ ! -e $env_file.preflip ]] || fail 'a pre-flip backup is already pinned: undo first'
        drain_check
        make_scratch
        # Pin the pre-flip env so undo always restores it, whatever drills run later.
        cp -p -- "$backup" "$env_file.preflip"
        chmod 0600 -- "$env_file.preflip"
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
        mv -T -- "$scratch/env" "$env_file"
        if ! systemctl restart paperclip-lease-sidecar >/dev/null 2>&1; then
            printf 'cutover: sidecar restart failed. After checking drain, undo with:\n' >&2
            undo_command >&2
            exit 1
        fi
        undo_command
        ;;
    undo)
        if [[ -f $env_file.preflip && ! -L $env_file.preflip ]]; then
            backup=$env_file.preflip
        else
            newest_backup
        fi
        [[ -n $backup ]] || fail 'no drill backup to restore'
        make_scratch
        cp -p -- "$env_file" "$scratch/env"
        cat -- "$backup" > "$scratch/env"
        mv -T -- "$scratch/env" "$env_file"
        if [[ $backup == "$env_file.preflip" ]]; then
            mv -T -- "$backup" "$env_file.preflip.restored.$(date -u +%Y%m%dT%H%M%SZ)"
        fi
        systemctl restart paperclip-lease-sidecar >/dev/null 2>&1 || fail 'env restored but sidecar restart failed'
        ;;
    status)
        read_flag
        newest_backup
        printf '%s=%s\nbackup=%s\n' "$flag" "$state" "${backup:-none}"
        if [[ -e $env_file.preflip ]]; then printf 'preflip=%s\n' "$env_file.preflip"; fi
        ;;
esac
