"""Checks the Cloudflare route to the Paperclip machine by reading the login greeting only. No login, no command, no PC load.
Speaks after two misses in a row and once on recovery (JOSA-1894)."""
import json, os, select, stat, subprocess, sys, time
D = "/opt/data/cf-route/"; PASS = "/opt/data/secrets/cf-vm-ssh.env"

def greeting(limit=25):
    s = os.stat(PASS)
    if stat.S_IMODE(s.st_mode) != 0o600 or s.st_uid != os.getuid():
        return False
    env = {k: os.environ[k] for k in ("PATH", "HOME") if k in os.environ}
    for line in open(PASS):
        k, _, v = line.strip().removeprefix("export ").partition("=")
        if k.startswith("TUNNEL_SERVICE_TOKEN_"):
            env[k] = v.strip("'\"")
    p = subprocess.Popen([D + "bin/cloudflared", "access", "ssh", "--hostname", "vm-ssh.joshsimpson.me"],
                         stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env=env)
    try:
        return bool(select.select([p.stdout], [], [], limit)[0]) and os.read(p.stdout.fileno(), 64).startswith(b"SSH-2.0")
    finally:
        p.kill(); p.wait()

def update(old, ok, now):
    """Pure. Returns new state and the line to send, if any."""
    misses = 0 if ok else old.get("misses", 0) + 1
    down = misses >= 2 or (old.get("down", False) and not ok)
    line = ""
    if down != old.get("down", False):
        line = ("🟡 The Cloudflare route to the Paperclip machine is down. Tailscale is separate and this check does not cover it."
                if down else "🟢 The Cloudflare route to the Paperclip machine is back.")
    return {"misses": misses, "down": down, "checked": now, "last_ok": now if ok else old.get("last_ok")}, line

def main():
    f = D + "vm-health.json"
    try: old = json.load(open(f))
    except (OSError, ValueError): old = {}
    try: ok = greeting()
    except OSError: ok = False
    new, line = update(old, ok, int(time.time()))
    with open(f + ".tmp", "w") as h: json.dump(new, h)
    os.replace(f + ".tmp", f)
    if line: print(line)

if __name__ == "__main__":
    main()
