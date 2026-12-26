#!/usr/bin/env python3
"""Every five minutes: check both routes to the PC (JOSA-1894). Silent unless a route goes down or comes back."""
import glob, os, runpy, time
# Tell the outside alarm this machine is alive. If these stop, Healthchecks.io messages Josh.
try:
    import subprocess
    for name in ("hermes-cloud", "paperclip-sweeper"):  # the second is sent only if Paperclip answers
        subprocess.run(["python3", "-B", "/opt/data/cf-route/outside-alarm/ping.py", name], stdin=subprocess.DEVNULL,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=30)
except (OSError, subprocess.SubprocessError):
    pass
# Tidy after killed calls: only folders over 15 minutes old with no open link in them.
for d in glob.glob("/opt/data/cf-route/run/*/"):
    try:
        if time.time() - os.stat(d).st_mtime > 900 and not os.path.lexists(d + "s"):
            if os.path.exists(d + "e"):
                os.unlink(d + "e")
            os.rmdir(d)
    except OSError:
        pass
runpy.run_path("/opt/data/cf-route/health.py", run_name="__main__")
# If the job link to Hermes on the PC is not answering, rebuild it over whichever route works (JOSA-1894).
try:
    import subprocess, urllib.request
    try:
        urllib.request.urlopen("http://127.0.0.1:18642/health", timeout=10).close()
    except OSError:
        subprocess.run(["/opt/data/bin/pc-tunnel"], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                       timeout=50, env={**os.environ, "PC_TUNNEL_SECONDS": "40"})
except (OSError, subprocess.SubprocessError):
    pass
# Durable watch log: one line per check, survives restarts (JOSA-1894).
try:
    import json
    d = json.load(open("/opt/data/cf-route/health.json"))
    with open("/opt/data/cf-route/watch.log", "a") as f:
        f.write(json.dumps([int(time.time())] + [d[k]["misses"] for k in ("cloudflare", "tailscale")]) + "\n")
except (OSError, ValueError, KeyError):
    pass
# Cloudflare route to the Paperclip machine: reads the login greeting only (JOSA-1894).
try:
    runpy.run_path("/opt/data/cf-route/vm_health.py", run_name="__main__")
except Exception as e:
    print("🟡 The Paperclip route check itself failed:", type(e).__name__)
