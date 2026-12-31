#!/usr/bin/env bash
# Installs a named set of vm/services program files on the Paperclip VM from one exact commit. See usage below.
# It never restarts or enables a service, never touches vendor/ (the patient filter), env files or keys,
# and does not install unit files. A failed install puts every file back.
set -Eeuo pipefail

usage() {
  cat >&2 <<'USAGE'
usage (dry run is the default and changes nothing):
  sudo bash vm/scripts/install-server-set.sh --commit <full 40-character sha> [--dry-run|--apply] FILE...
  sudo bash vm/scripts/install-server-set.sh --undo <backup folder>
FILE is a bare name under vm/services, for example paperclip-sweeper.mjs
USAGE
  exit 2
}
die() { echo "STOP: $*" >&2; exit 1; }
sum() { sha256sum "$1" | cut -d' ' -f1; }

MODE=dry COMMIT='' UNDO_DIR='' APPLY=0 DRY=0
FILES=()
while [ $# -gt 0 ]; do
  case "$1" in
    --commit) [ $# -ge 2 ] || usage; COMMIT=$2; shift 2 ;;
    --apply) APPLY=1; shift ;;
    --dry-run) DRY=1; shift ;;
    --undo) [ $# -ge 2 ] || usage; UNDO_DIR=$2; shift 2 ;;
    -*) usage ;;
    *) FILES+=("$1"); shift ;;
  esac
done
# Both flags given: the safe one wins.
if [ "$APPLY" = 1 ] && [ "$DRY" = 0 ]; then MODE=apply; fi
if [ -n "$UNDO_DIR" ]; then
  [ ${#FILES[@]} = 0 ] && [ -z "$COMMIT" ] && [ "$APPLY$DRY" = 00 ] || usage
  MODE=undo
fi

R="${ROOT:-}"                       # test prefix only
SVC=$R/opt/paperclip/services
ADAPTERS=$R/opt/paperclip/worker/adapters
EVIDENCE_FILE=paperclip-completion-evidence.mjs
BASE=$R/root/audit-fix-backups/server-set
STATE=$BASE/installed.tsv           # file <tab> commit <tab> sha256
REPO="$(cd "$(dirname "$0")/../.." && pwd)"

lock() {
  [ -n "$R" ] || [ "$(id -u)" = 0 ] || die "run as root"
  mkdir -p "$BASE"; chmod 700 "$BASE"
  exec 9>"$BASE/.lock"
  flock -n 9 || die "another install or undo is running"
}

# Copy $1 over $2 in one rename, with $3's owner, group and mode.
place() {
  local tmp="${2:?}.install-tmp.$$"
  rm -f "${tmp:?}"
  cp "$1" "$tmp" && chown --reference="$3" "$tmp" && chmod --reference="$3" "$tmp" && mv -f "$tmp" "$2" || { rm -f "${tmp:?}"; return 1; }
}

# Put the state lines for the files in backup $1 back to what they were before that install.
restore_state() {
  local dir=$1 tmp="$STATE.tmp.$$"
  { cat "$STATE" 2>/dev/null || true; } | awk -F'\t' 'NR==FNR { touched[$1]=1; next } !($1 in touched)' "$dir/manifest.tsv" - > "$tmp" || return 1
  awk -F'\t' 'NR==FNR { touched[$1]=1; next } ($1 in touched)' "$dir/manifest.tsv" "$dir/state.before" >> "$tmp" || return 1
  mv -f "$tmp" "$STATE"
}

# Restore every file in backup $1 (and any synced worker-adapter copy recorded in adapters.tsv).
restore() {
  local dir=$1 bad=0 f existed old new
  while IFS=$'\t' read -r f existed old new; do
    rm -f "${SVC:?}/${f:?}".install-tmp.*
    if [ "$existed" = 1 ]; then
      if [ -f "$SVC/$f" ] && [ "$(sum "$SVC/$f")" = "$old" ]; then continue; fi
      if place "$dir/files/$f" "$SVC/$f" "$dir/files/$f" && [ "$(sum "$SVC/$f")" = "$old" ]; then echo "restored $f"
      else echo "COULD NOT RESTORE $f: copy $dir/files/$f back by hand" >&2; bad=1; fi
    elif [ -e "$SVC/$f" ]; then
      if rm -f "${SVC:?}/${f:?}"; then echo "removed $f (it was new)"; else echo "COULD NOT REMOVE $f" >&2; bad=1; fi
    fi
  done < "$dir/manifest.tsv"
  if [ -f "$dir/adapters.tsv" ]; then
    while IFS=$'\t' read -r f existed old new; do
      rm -f "${ADAPTERS:?}/${f:?}".install-tmp.*
      if [ "$existed" = 1 ]; then
        if [ -f "$ADAPTERS/$f" ] && [ "$(sum "$ADAPTERS/$f")" = "$old" ]; then continue; fi
        if place "$dir/adapters/$f" "$ADAPTERS/$f" "$dir/adapters/$f" && [ "$(sum "$ADAPTERS/$f")" = "$old" ]; then echo "restored adapter copy $f"
        else echo "COULD NOT RESTORE adapter copy $f: copy $dir/adapters/$f back by hand" >&2; bad=1; fi
      elif [ -e "$ADAPTERS/$f" ]; then
        if rm -f "${ADAPTERS:?}/${f:?}"; then echo "removed adapter copy $f (it was new)"; else echo "COULD NOT REMOVE adapter copy $f" >&2; bad=1; fi
      fi
    done < "$dir/adapters.tsv"
  fi
  restore_state "$dir" || { echo "COULD NOT RESTORE the state file $STATE" >&2; bad=1; }
  return $bad
}

if [ "$MODE" = undo ]; then
  [ -f "$UNDO_DIR/manifest.tsv" ] && [ -f "$UNDO_DIR/state.before" ] || die "not a backup folder: $UNDO_DIR"
  lock
  # Check everything first, so an undo is all or nothing.
  while IFS=$'\t' read -r f existed old new; do
    [[ $f =~ ^[A-Za-z0-9_][A-Za-z0-9_.-]*$ ]] || die "bad file name in the manifest"
    if [ "$existed" = 1 ]; then
      [ -f "$UNDO_DIR/files/$f" ] && [ "$(sum "$UNDO_DIR/files/$f")" = "$old" ] || die "the backup of $f is missing or changed"
    fi
    [ ! -L "$SVC/$f" ] || die "$f is now a symlink"
    if [ -e "$SVC/$f" ]; then
      now=$(sum "$SVC/$f")
      [ "$now" = "$new" ] || [ "$now" = "$old" ] || die "$f was changed after this install; nothing undone"
    fi
  done < "$UNDO_DIR/manifest.tsv"
  if [ -f "$UNDO_DIR/adapters.tsv" ]; then
    while IFS=$'\t' read -r f existed old new; do
      [[ $f =~ ^[A-Za-z0-9_][A-Za-z0-9_.-]*$ ]] || die "bad adapter file name in the manifest"
      if [ "$existed" = 1 ]; then
        [ -f "$UNDO_DIR/adapters/$f" ] && [ "$(sum "$UNDO_DIR/adapters/$f")" = "$old" ] || die "the adapter backup of $f is missing or changed"
      fi
      [ ! -L "$ADAPTERS/$f" ] || die "adapter copy $f is now a symlink"
      if [ -e "$ADAPTERS/$f" ]; then
        now=$(sum "$ADAPTERS/$f")
        [ "$now" = "$new" ] || [ "$now" = "$old" ] || die "adapter copy $f was changed after this install; nothing undone"
      fi
    done < "$UNDO_DIR/adapters.tsv"
  fi
  restore "$UNDO_DIR" || die "undo did not finish"
  echo "UNDONE. No service was restarted: restart the ones that loaded the undone files."
  exit 0
fi

[ ${#FILES[@]} -gt 0 ] || usage
[[ $COMMIT =~ ^[0-9a-f]{40}$ ]] || die "--commit must be a full 40-character commit id"
g() { git -C "$REPO" "$@"; }
g rev-parse --git-dir >/dev/null || die "cannot read the repository at $REPO (run from a checkout git trusts)"
dirty=$(g status --porcelain) || die "cannot check the working tree"
[ -z "$dirty" ] || die "the working tree is not clean"
g cat-file -e "$COMMIT^{commit}" 2>/dev/null || die "unknown commit $COMMIT"

TMP=$(mktemp -d)
APPLYING=0 BK=''
finish() {
  local code=$?
  trap - EXIT INT TERM HUP
  set +e
  if [ "$APPLYING" = 1 ]; then
    echo "install failed; putting every file back" >&2
    if restore "$BK" >&2; then echo "UNDONE: the server files are as before" >&2
    else echo "UNDO INCOMPLETE: see above; backup in $BK" >&2; fi
    [ "$code" != 0 ] || code=1
  fi
  rm -rf "${TMP:?}"
  exit "$code"
}
trap finish EXIT
trap 'exit 130' INT TERM HUP
trap '' PIPE   # a closed output pipe must not kill an install half way

# Relative imports of a file, as bare names ("vendor/x.mjs" keeps its folder).
imports() {
  { grep -oE "(\bfrom|\bimport)[[:space:]]*\(?[[:space:]]*['\"]\./[^'\"]+['\"]" "$1" || true; } | sed -E "s/.*['\"]\.\/([^'\"]+)['\"]/\1/" | sort -u
}

syntax() { # file-to-check, name
  case $2 in
    *.mjs|*.js) node --check "$1" ;;
    *.json) node -e 'JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"))' "$1" ;;
    *.sh) bash -n "$1" ;;
    *.py) python3 -I -c 'import sys; compile(open(sys.argv[1],"rb").read(), sys.argv[1], "exec")' "$1" ;;
  esac
}

# Extract and vet the named files before anything on the server is changed.
declare -A WANT=() GITMODE=()
mkdir "$TMP/new"
for f in "${FILES[@]}"; do
  [[ $f =~ ^[A-Za-z0-9_][A-Za-z0-9_.-]*\.(mjs|js|json|py|sh)$ ]] || die "not a bare program file name under vm/services: $f"
  case ${f,,} in
    patient-filter*|sensitive-patterns*|*.env|*.env.*|*.test.*|test_*|install-*) die "this script never installs $f" ;;
  esac
  [ -z "${WANT[$f]:-}" ] || die "$f is named twice"
  entry=$(g ls-tree "$COMMIT" -- "vm/services/$f")
  [ -n "$entry" ] || die "vm/services/$f is not in commit $COMMIT"
  GITMODE[$f]=${entry%% *}
  case ${GITMODE[$f]} in 100644|100755) ;; *) die "$f is not a plain file in the commit" ;; esac
  g cat-file blob "$COMMIT:vm/services/$f" > "$TMP/new/$f"
  WANT[$f]=$(sum "$TMP/new/$f")
  syntax "$TMP/new/$f" "$f" || die "$f does not pass its syntax check in commit $COMMIT"
done

[ -d "$SVC" ] || die "no services folder at $SVC"
for f in "${FILES[@]}"; do
  if [ -e "$SVC/$f" ] || [ -L "$SVC/$f" ]; then
    [ -f "$SVC/$f" ] && [ ! -L "$SVC/$f" ] || die "$SVC/$f is not a plain file"
  fi
  case $f in *.mjs|*.js) ;; *) continue ;; esac
  # Everything a file imports must be in the set or already on the server.
  while read -r dep; do
    [ -n "$dep" ] || continue
    [ -z "${WANT[$dep]:-}" ] || continue
    [ -f "$SVC/$dep" ] || die "$f imports $dep, which is neither named nor installed"
    case $dep in */*) continue ;; esac
    if g cat-file -e "$COMMIT:vm/services/$dep" 2>/dev/null && [ "$(g cat-file blob "$COMMIT:vm/services/$dep" | sha256sum | cut -d' ' -f1)" != "$(sum "$SVC/$dep")" ]; then
      echo "WARNING: $f imports $dep; the installed copy differs from this commit. Name it too if the change needs it."
    fi
  done < <(imports "$TMP/new/$f")
done

# Order: ops-common, then each file after the files it imports; the sweeper and guard proxy are taken last.
ORDER=()
declare -A SEEN=()
visit() {
  local f=$1 dep
  [ -z "${SEEN[$f]:-}" ] || return 0
  SEEN[$f]=1
  while read -r dep; do
    if [ -n "$dep" ] && [ -n "${WANT[$dep]:-}" ]; then visit "$dep"; fi
  done < <(imports "$TMP/new/$f")
  ORDER+=("$f")
}
[ -z "${WANT[paperclip-ops-common.mjs]:-}" ] || visit paperclip-ops-common.mjs
for f in "${FILES[@]}"; do
  case $f in paperclip-sweeper.mjs|paperclip-guard-proxy.mjs) ;; *) visit "$f" ;; esac
done
for f in "${FILES[@]}"; do visit "$f"; done

# Which services load these files: follow importers across the commit's services, then read its unit files.
mkdir "$TMP/all"
while read -r p; do
  case $p in *.test.mjs) ;; *.mjs|*.service|*.timer) g cat-file blob "$COMMIT:$p" > "$TMP/all/${p##*/}" ;; esac
done < <(g ls-tree --name-only "$COMMIT" vm/services/)
declare -A HIT=()
for f in "${ORDER[@]}"; do HIT[$f]=1; done
grew=1
while [ $grew = 1 ]; do
  grew=0
  for p in "$TMP/all"/*.mjs; do
    [ -e "$p" ] && [ -z "${HIT[${p##*/}]:-}" ] || continue
    while read -r dep; do
      if [ -n "$dep" ] && [ -n "${HIT[$dep]:-}" ]; then HIT[${p##*/}]=1; grew=1; break; fi
    done < <(imports "$p")
  done
done
report_services() {
  local f u found=() timers=()
  for f in "${!HIT[@]}"; do
    case $f in
      paperclip-guard-proxy.mjs) found+=(paperclip-guard-proxy) ;;
      paperclip-sweeper.mjs) found+=(paperclip-sweeper) ;;
      paperclip-lease-sidecar.mjs) found+=(paperclip-lease-sidecar paperclip-cloud-worker) ;;
    esac
    for u in "$TMP/all"/*.service; do
      [ -e "$u" ] || continue
      grep -E '^ExecStart' "$u" | grep -qF "/$f" || continue
      u=${u##*/}; u=${u%.service}
      if [ -e "$TMP/all/$u.timer" ]; then timers+=("$u"); else found+=("$u"); fi
    done
  done
  # The cloud worker also imports ops-common directly.
  [ -z "${WANT[paperclip-ops-common.mjs]:-}" ] || found+=(paperclip-cloud-worker)
  [ "$SYNC_EVIDENCE_ADAPTER" != 1 ] || found+=(paperclip-cloud-worker)
  echo "Nothing was restarted."
  [ ${#found[@]} = 0 ] || echo "Would need a restart to load the new files: $(printf '%s\n' "${found[@]}" | sort -u | xargs)"
  [ ${#timers[@]} = 0 ] || echo "Timer jobs that pick the files up on their next run: $(printf '%s\n' "${timers[@]}" | sort -u | xargs)"
  [ ${#found[@]} != 0 ] || [ ${#timers[@]} != 0 ] || echo "No known service loads these files; check by hand."
  [ -z "${HIT[paperclip-guard-proxy.mjs]:-}" ] || echo "Guard proxy: after its restart run the sign-in check (docs/guard-proxy-install.md)."
  if [ -n "${WANT[$EVIDENCE_FILE]:-}" ]; then
    if [ "$SYNC_EVIDENCE_ADAPTER" = 1 ]; then
      echo "Adapter copy synced: $ADAPTERS/$EVIDENCE_FILE"
    elif [ -d "$ADAPTERS" ]; then
      echo "Adapter copy already matches: $ADAPTERS/$EVIDENCE_FILE"
    else
      echo "Note: $ADAPTERS is absent; only $SVC/$EVIDENCE_FILE is updated."
    fi
  elif [ -f "$SVC/$EVIDENCE_FILE" ] && [ -f "$ADAPTERS/$EVIDENCE_FILE" ] && [ ! -L "$ADAPTERS/$EVIDENCE_FILE" ]; then
    if [ "$(sum "$SVC/$EVIDENCE_FILE")" != "$(sum "$ADAPTERS/$EVIDENCE_FILE")" ]; then
      echo "WARNING: $ADAPTERS/$EVIDENCE_FILE differs from $SVC/$EVIDENCE_FILE; name $EVIDENCE_FILE to sync both."
    fi
  fi
}

check_sync_evidence_adapter() {
  SYNC_EVIDENCE_ADAPTER=0
  if [ -n "${WANT[$EVIDENCE_FILE]:-}" ] && [ -d "$ADAPTERS" ]; then
    if [ -e "$ADAPTERS/$EVIDENCE_FILE" ] || [ -L "$ADAPTERS/$EVIDENCE_FILE" ]; then
      [ -f "$ADAPTERS/$EVIDENCE_FILE" ] && [ ! -L "$ADAPTERS/$EVIDENCE_FILE" ] || die "$ADAPTERS/$EVIDENCE_FILE is not a plain file"
      if [ "$(sum "$ADAPTERS/$EVIDENCE_FILE")" != "${WANT[$EVIDENCE_FILE]}" ]; then
        SYNC_EVIDENCE_ADAPTER=1
      fi
    else
      SYNC_EVIDENCE_ADAPTER=1
    fi
  fi
}

check_sync_evidence_adapter

echo "commit $COMMIT"
for f in "${ORDER[@]}"; do
  if [ ! -e "$SVC/$f" ]; then what="new"; elif [ "$(sum "$SVC/$f")" = "${WANT[$f]}" ]; then what="unchanged content"; else what="replace"; fi
  echo "  $f: $what ${WANT[$f]}"
  if [ "${GITMODE[$f]}" = 100755 ] && [ -e "$SVC/$f" ] && [ ! -x "$SVC/$f" ]; then
    echo "  WARNING: $f is executable in git but not on the server; the server's permissions are kept"
  fi
done
if [ -n "${WANT[$EVIDENCE_FILE]:-}" ] && [ -d "$ADAPTERS" ]; then
  if [ ! -e "$ADAPTERS/$EVIDENCE_FILE" ]; then awhat="new"
  elif [ "$SYNC_EVIDENCE_ADAPTER" = 1 ]; then awhat="replace"
  else awhat="unchanged content"; fi
  echo "  $ADAPTERS/$EVIDENCE_FILE: $awhat ${WANT[$EVIDENCE_FILE]}"
fi
if [ "$MODE" = dry ]; then
  report_services
  echo "DRY RUN: nothing was changed. Add --apply to install."
  exit 0
fi

lock
check_sync_evidence_adapter
BK=$BASE/$(date -u +%Y%m%dT%H%M%SZ)-$$
mkdir "$BK" "$BK/files"
cp "$STATE" "$BK/state.before" 2>/dev/null || : > "$BK/state.before"
# Every backup and the whole manifest exist before the first file changes.
for f in "${ORDER[@]}"; do
  if [ -e "$SVC/$f" ]; then
    cp -p "$SVC/$f" "$BK/files/$f"
    chown --reference="$SVC/$f" "$BK/files/$f"
    printf '%s\t1\t%s\t%s\n' "$f" "$(sum "$BK/files/$f")" "${WANT[$f]}"
  else
    printf '%s\t0\t-\t%s\n' "$f" "${WANT[$f]}"
  fi
done > "$BK/manifest.tsv"
if [ "$SYNC_EVIDENCE_ADAPTER" = 1 ]; then
  mkdir "$BK/adapters"
  if [ -e "$ADAPTERS/$EVIDENCE_FILE" ]; then
    cp -p "$ADAPTERS/$EVIDENCE_FILE" "$BK/adapters/$EVIDENCE_FILE"
    chown --reference="$ADAPTERS/$EVIDENCE_FILE" "$BK/adapters/$EVIDENCE_FILE"
    printf '%s\t1\t%s\t%s\n' "$EVIDENCE_FILE" "$(sum "$BK/adapters/$EVIDENCE_FILE")" "${WANT[$EVIDENCE_FILE]}" > "$BK/adapters.tsv"
  else
    printf '%s\t0\t-\t%s\n' "$EVIDENCE_FILE" "${WANT[$EVIDENCE_FILE]}" > "$BK/adapters.tsv"
  fi
fi
echo "backup $BK"

APPLYING=1
for f in "${ORDER[@]}"; do
  if [ -e "$SVC/$f" ]; then
    like=$SVC/$f
  else
    # A new file takes the services folder's owner; execute comes from git.
    like=$TMP/like.$f
    : > "$like"
    chown --reference="$SVC" "$like"
    if [ "${GITMODE[$f]}" = 100755 ]; then chmod 0755 "$like"; else chmod 0644 "$like"; fi
  fi
  place "$TMP/new/$f" "$SVC/$f" "$like"
  [ "$(sum "$SVC/$f")" = "${WANT[$f]}" ] || die "$f: hash differs after copying"
  syntax "$SVC/$f" "$f" || die "$f: failed its check after copying"
  echo "installed $f"
done
if [ "$SYNC_EVIDENCE_ADAPTER" = 1 ]; then
  if [ -e "$ADAPTERS/$EVIDENCE_FILE" ]; then
    alike=$ADAPTERS/$EVIDENCE_FILE
  else
    alike=$TMP/like.adapter.$EVIDENCE_FILE
    : > "$alike"
    chown --reference="$ADAPTERS" "$alike"
    chmod 0644 "$alike"
  fi
  place "$TMP/new/$EVIDENCE_FILE" "$ADAPTERS/$EVIDENCE_FILE" "$alike"
  [ "$(sum "$ADAPTERS/$EVIDENCE_FILE")" = "${WANT[$EVIDENCE_FILE]}" ] || die "adapter $EVIDENCE_FILE: hash differs after copying"
  syntax "$ADAPTERS/$EVIDENCE_FILE" "$EVIDENCE_FILE" || die "adapter $EVIDENCE_FILE: failed its check after copying"
  echo "synced adapter copy $EVIDENCE_FILE"
fi

cp "$STATE" "$TMP/state" 2>/dev/null || : > "$TMP/state"
{
  awk -F'\t' 'NR==FNR { touched[$1]=1; next } !($1 in touched)' "$BK/manifest.tsv" "$TMP/state"
  for f in "${ORDER[@]}"; do printf '%s\t%s\t%s\n' "$f" "$COMMIT" "${WANT[$f]}"; done
} > "$STATE.tmp.$$"
mv -f "$STATE.tmp.$$" "$STATE"
APPLYING=0

report_services
echo "INSTALLED. Undo in one step: sudo bash vm/scripts/install-server-set.sh --undo $BK"
