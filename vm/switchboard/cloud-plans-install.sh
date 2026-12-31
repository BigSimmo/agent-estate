#!/usr/bin/env bash
# Puts Claude Code and Antigravity on the Paperclip server for the Switchboard line only, each with its own login.
# Run as root, from a checkout of this repository, after "cloud-line-install.sh install".
#   get                          fetches the two exact programs and checks their fingerprints. Signs in to nothing.
#   sign-in claude|antigravity   the owner signs in once, in this window. The login is never shown again or copied elsewhere.
#   sign-out claude|antigravity  removes this server's login, so the PC answers for that agent again.
# To cancel a login itself, remove Claude Code in the Claude account's settings, or Antigravity in the Google account's connected apps.
# It touches no other login, program, setting or service.
set -euo pipefail
umask 077
ROOT=/opt/switchboard-agents
LINE=/opt/switchboard-line/vm/switchboard
WORKER=paperclip-worker
CLAUDE_URL=https://registry.npmjs.org/@anthropic-ai/claude-code-linux-x64/-/claude-code-linux-x64-2.1.358.tgz
CLAUDE_SHA256=b4867406bbf4053e627d466a46dde08b509962e4f0cd240deefc08ed440617d5
AGY_URL=https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.7-6098544143237120/linux-x64/cli_linux_x64.tar.gz
AGY_SHA256=aecc6f5f38c7b8176a3b8ce4e5bf43f400a07a23d81cd892cb24cfcf73ab2eb6
[ "$(id -u)" = 0 ] || { echo "run as root" >&2; exit 1; }

agent() {
  case "${1:-}" in
    claude) name=claude login=claude-login signin=claude-signin.mjs ;;
    antigravity) name=antigravity login=antigravity-oauth-token-unified signin=agy-signin.mjs ;;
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
    [ -t 0 ] && [ -t 1 ] || { echo "this needs a real window" >&2; exit 1; }
    # The program runs as the line's own user, not root. Its finished login is then moved where that user can only read it.
    work="$(mktemp -d /var/lib/switchboard-line/.sign-in.XXXXXX)"
    trap 'rm -rf "$work"' EXIT
    chown "$WORKER:$WORKER" "$work"
    runuser -u "$WORKER" -- env -i /usr/bin/node "$LINE/$signin" "$work/$login" "$ROOT/$name/$name"
    [ -f "$work/$login" ] && [ ! -L "$work/$login" ] && [ -s "$work/$login" ] || { echo "no login was made" >&2; exit 1; }
    install -m 0440 -o root -g "$WORKER" "$work/$login" "$ROOT/$name/.$login.new"
    mv -f "$ROOT/$name/.$login.new" "$ROOT/$name/$login"
    echo "$name: signed in on this server"
    ;;
  sign-out) agent "${2:-}"; rm -f "$ROOT/$name/$login"; echo "$name: signed out on this server" ;;
  *) echo "usage: $0 get | sign-in claude|antigravity | sign-out claude|antigravity" >&2; exit 2 ;;
esac
