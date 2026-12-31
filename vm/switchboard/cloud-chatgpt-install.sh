#!/usr/bin/env bash
# Gives the Switchboard line its own copy of Hermes and its own logins: ChatGPT for Codex and Hermes Local, and Grok for Grok Bot.
# Run as root on the Paperclip server, from a checkout of this repository, with the line already installed.
#   get       fetches the exact reviewed Hermes, its locked packages and its Python. Signs in to nothing.
#   sign-in [grok]   prints one page and one short code for the owner to enter there. The login itself is never shown.
#   sign-out [grok]  removes this server's login, so the PC answers instead.
# To cancel the login itself, use ChatGPT's or Grok's settings. It touches no other login, program, setting or service.
set -euo pipefail
umask 077
ROOT=/opt/switchboard-agents/chatgpt
LINE=/opt/switchboard-line/vm/switchboard
LOGIN=/var/lib/switchboard-line/chatgpt
WORKER=paperclip-worker
HERMES=c7c848d38065ebfda71c7b576d2b375d2e398c7f # The one that estate-snapshot.yml tests.
UV=https://github.com/astral-sh/uv/releases/download/0.11.32/uv-x86_64-unknown-linux-gnu.tar.gz
UV_SHA256=aab924fd522efd06f1c5f3b93a243864fc453132c94b2dc49f1371b528a4b967
[ "$(id -u)" = 0 ] || { echo "run as root" >&2; exit 1; }

as_worker() { runuser -u "$WORKER" -- /usr/bin/env -i -C / "$@"; }

case "${2:-}" in
  "") name=chatgpt folder=hermes ;;
  grok) name=grok folder=hermes-grok ;;
  *) echo "only grok can be named" >&2; exit 2 ;;
esac

case "${1:-}" in
  get)
    if [ "$(cat "$ROOT/ready" 2>/dev/null)" = "$HERMES" ]; then echo "already there"; exit 0; fi
    [ "$(df --output=avail -BM /opt | tail -1 | tr -dc 0-9)" -ge 2500 ] || { echo "less than 2.5 GB free" >&2; exit 1; }
    work="$(mktemp -d /opt/.switchboard-chatgpt.XXXXXX)"
    trap 'rm -rf "$work"' EXIT
    cd "$work"
    curl -fsSL --proto '=https' --max-time 300 -o uv.tgz "$UV"
    echo "$UV_SHA256  uv.tgz" | sha256sum --quiet -c -
    tar -xzf uv.tgz --strip-components=1
    export UV_CACHE_DIR="$work/cache" UV_NO_CONFIG=1
    mkdir new
    # A commit's name is the fingerprint of its files, so Git itself refuses any other version.
    git init -q hermes
    git -C hermes fetch -q --depth 1 https://github.com/BigSimmo/hermes-agent.git "$HERMES"
    git -C hermes archive "$HERMES" -o "$work/hermes.tar"
    mkdir new/app && tar -xf hermes.tar -C new/app
    ./uv python install -q 3.14.6 --install-dir "$work/python" --no-bin
    mv "$(readlink -f "$work/python/cpython-3.14.6-linux-x86_64-gnu")" new/python
    ./uv export -q --project new/app --python new/python/bin/python3.14 --frozen --no-emit-project --output-file requirements.txt >/dev/null
    ./uv pip install -q --python new/python/bin/python3.14 --only-binary :all: --require-hashes --no-deps --target new/packages -r requirements.txt
    rm -rf new/app/tests new/app/website new/app/apps new/app/.venv
    echo "$HERMES" > new/ready
    chown -R "root:$WORKER" new; chmod -R u=rwX,g=rX,o= new
    install -d -m 0750 -o root -g "$WORKER" "$(dirname "$ROOT")"
    rm -rf "$ROOT"; mv new "$ROOT"
    echo "installed"
    ;;
  sign-in)
    [ -e "$ROOT/ready" ] || { echo "get first" >&2; exit 1; }
    as_worker /usr/bin/mkdir -p "$LOGIN"
    as_worker /usr/bin/node "$LINE/hermes-signin.mjs" "$LOGIN/$folder/auth.json" ${2:+"$2"}
    echo "$name: signed in on this server"
    ;;
  sign-out)
    as_worker /bin/rm -rf "$LOGIN/$folder"
    echo "$name: signed out on this server"
    ;;
  *) echo "usage: $0 get | sign-in [grok] | sign-out [grok]" >&2; exit 2 ;;
esac
