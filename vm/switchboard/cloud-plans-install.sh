#!/usr/bin/env bash
# Puts Claude Code and Antigravity on the Paperclip server for the Switchboard line only, each with its own login.
# Run as root, from a checkout of this repository, after "cloud-line-install.sh install".
#   get                          fetches the two exact programs and checks their fingerprints. Signs in to nothing.
#   sign-in claude|antigravity   the owner signs in once, through pc/scripts/switchboard-cloud-sign-in.ps1. The login is never shown or copied elsewhere.
#   sign-out claude|antigravity  removes this server's login, so the PC answers for that agent again.
# To cancel a login itself, remove Claude Code in the Claude account's settings, or Antigravity in the Google account's connected apps.
# It touches no other login, program, setting or service.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
umask 077
ROOT=/opt/switchboard-agents
LINE=/opt/switchboard-line/vm/switchboard
STATE=/var/lib/switchboard-line
WORKER=paperclip-worker
CLAUDE_URL=https://registry.npmjs.org/@anthropic-ai/claude-code-linux-x64/-/claude-code-linux-x64-2.1.358.tgz
CLAUDE_SHA256=b4867406bbf4053e627d466a46dde08b509962e4f0cd240deefc08ed440617d5
AGY_URL=https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.7-6098544143237120/linux-x64/cli_linux_x64.tar.gz
AGY_SHA256=aecc6f5f38c7b8176a3b8ce4e5bf43f400a07a23d81cd892cb24cfcf73ab2eb6
[ "$(id -u)" = 0 ] || { echo "run as root" >&2; exit 1; }

as_worker() { runuser -u "$WORKER" -- /usr/bin/env -i -C / "$@"; }

agent() {
  case "${1:-}" in
    claude) name=claude login=claude-login runner=/usr/bin/python3 signin="$HERE/claude-signin-quiet.py" ;;
    antigravity) name=antigravity login=antigravity-oauth-token-unified runner=/usr/bin/node signin="$LINE/agy-signin.mjs" ;;
    *) echo "claude or antigravity" >&2; exit 2 ;;
  esac
}

# Only the named file is taken out of the archive, and only the reviewed version is kept.
get() {
  local name=$1 url=$2 member=$3 sha=$4 fresh="$ROOT/$1/.$1.new"
  install -d -m 0750 -o root -g "$WORKER" "$ROOT" "$ROOT/$name"
  if [ -e "$ROOT/$name/$name" ] && echo "$sha  $ROOT/$name/$name" | sha256sum --quiet -c - 2>/dev/null; then echo "$name: already there"; return; fi
  curl -fsS --proto '=https' --max-time 600 "$url" | tar -xzO "$member" > "$fresh" || { rm -f "$fresh"; echo "$name: download failed" >&2; exit 1; }
  echo "$sha  $fresh" | sha256sum --quiet -c - || { rm -f "$fresh"; echo "$name: not the reviewed program" >&2; exit 1; }
  chown "root:$WORKER" "$fresh"; chmod 0550 "$fresh"
  mv -f "$fresh" "$ROOT/$name/$name"
  echo "$name: installed"
}

case "${1:-}" in
  get)
    [ "$(df --output=avail -BM /opt | tail -1 | tr -dc 0-9)" -ge 2500 ] || { echo "less than 2.5 GB free" >&2; exit 1; }
    get claude "$CLAUDE_URL" package/claude "$CLAUDE_SHA256"
    get antigravity "$AGY_URL" antigravity "$AGY_SHA256"
    ;;
  sign-in)
    agent "${2:-}"
    # The program runs as the line's own user, never root. Its folder sits inside one that only root can change, and that user
    # reads the finished login out, so a link put in its place can't make root open another file.
    work="$(mktemp -d /opt/.switchboard-sign-in.XXXXXX)"
    trap 'rm -rf "$work"; rm -f "$ROOT/$name/.$login.new"' EXIT
    chmod 0711 "$work"
    install -d -m 0700 -o "$WORKER" -g "$WORKER" "$work/own"
    if [ "$name" = claude ]; then install -m 0644 "$signin" "$work/sign-in"; signin="$work/sign-in"; fi # That user can't read the checkout.
    as_worker "$runner" "$signin" "$work/own/$login" "$ROOT/$name/$name"
    as_worker /bin/cat "$work/own/$login" > "$ROOT/$name/.$login.new"
    [ -s "$ROOT/$name/.$login.new" ] || { echo "no login was made" >&2; exit 1; }
    chown "root:$WORKER" "$ROOT/$name/.$login.new"; chmod 0440 "$ROOT/$name/.$login.new"
    mv -f "$ROOT/$name/.$login.new" "$ROOT/$name/$login"
    echo "$name: signed in on this server"
    ;;
  sign-out)
    agent "${2:-}"
    rm -f "$ROOT/$name/$login"
    as_worker /bin/rm -rf "$STATE/$name/runs" # A run that was cut off may have left a copy.
    echo "$name: signed out on this server"
    ;;
  *) echo "usage: $0 get | sign-in claude|antigravity | sign-out claude|antigravity" >&2; exit 2 ;;
esac
