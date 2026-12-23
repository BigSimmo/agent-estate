#!/usr/bin/env python3
"""Opens a login on each route to the PC and closes it. Sends no command, uses no model.
Prints one line after two misses in a row and one on recovery. Silent otherwise (JOSA-1894)."""
import json, os, subprocess, tempfile, time

DIR = os.environ.get("PC_ROUTE_DIR", "/opt/data/cf-route")
ROUTES = {
    "cloudflare": (DIR + "/config", "pc-cf"),
    "tailscale": (os.environ.get("PC_SSH_CONFIG", "/opt/data/pc-ssh/config"), "pc"),
}
OTHER = {"cloudflare": "tailscale", "tailscale": "cloudflare"}
LABEL = {"cloudflare": "Cloudflare", "tailscale": "Tailscale"}


def probe(config, host, timeout=75):
    with tempfile.TemporaryDirectory(dir=DIR + "/run") as d:
        opts = ["ssh", "-F", config, "-o", f"ControlPath={d}/s"]
        try:
            r = subprocess.run(opts + ["-o", "ControlMaster=yes", "-o", "ControlPersist=10", "-o", "ConnectTimeout=20", "-fN", host],
                               stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=timeout)
            return r.returncode == 0 and os.path.exists(d + "/s")
        except subprocess.TimeoutExpired:
            return False
        finally:
            if os.path.exists(d + "/s"):
                try:
                    subprocess.run(opts + ["-O", "exit", host], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=5)
                except subprocess.TimeoutExpired:
                    pass


def allowed():
    """Same safety check as pc, including ESTOP. Anything but a clean pass means do not log in."""
    try:
        return subprocess.run(["python3", "-B", "/opt/data/scripts/preflight_safety.py", "check", "--route", "pc", "--command", "hostname"],
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=20).returncode == 0
    except (OSError, subprocess.TimeoutExpired):
        return False


def update(state, results, now):
    """Pure. Returns the new state and the lines to send."""
    new, changed = {}, []
    for name, ok in results.items():
        old = state.get(name, {})
        misses = 0 if ok else old.get("misses", 0) + 1
        down = old.get("down", False)
        if not down and misses >= 2:
            down = True; changed.append(name)
        elif down and ok:
            down = False; changed.append(name)
        new[name] = {"misses": misses, "down": down, "checked": now, "last_ok": now if ok else old.get("last_ok")}
    lines = []
    if changed and all(v["down"] for v in new.values()):
        lines.append("🔴 Neither route to your PC is answering. It may be off, asleep or overloaded.")
    else:
        for name in changed:
            if new[name]["down"]:
                lines.append(f"🟡 The {LABEL[name]} route to your PC is down. {LABEL[OTHER[name]]} is carrying the work.")
            else:
                lines.append(f"🟢 The {LABEL[name]} route to your PC is back.")
    return new, lines


def main():
    if not allowed():
        return
    path = DIR + "/health.json"
    try:
        with open(path) as f:
            state = json.load(f)
    except (OSError, ValueError):
        state = {}
    results = {n: probe(*r) for n, r in ROUTES.items()}
    new, lines = update(state, results, int(time.time()))
    with open(path + ".tmp", "w") as f:
        json.dump(new, f)
    os.replace(path + ".tmp", path)
    with open(DIR + "/down.tmp", "w") as f:
        f.write("".join(n + "\n" for n, v in new.items() if v["down"]))
    os.replace(DIR + "/down.tmp", DIR + "/down")
    if lines:
        print("\n".join(lines))


if __name__ == "__main__":
    main()
