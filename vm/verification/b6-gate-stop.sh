#!/usr/bin/env bash
# ExecStopPost for the transient b6-cutover-gate unit (runbook step 5a).
# Usage: b6-gate-stop.sh <path to cutover.sh> <sidecar env file> [<Paperclip issue id to report on>]
# Undoes the cutover unless the gate passed (exit 0) or had an input error (exit 2); any signal, including a clean
# SIGTERM that systemd reports as success:TERM, undoes. Then it always reports the
# outcome to the journal and, when an issue id and board credentials are set, as a comment on that issue.
# Tokens come only from the environment (the unit's root-only EnvironmentFile) and are never printed.
set -uo pipefail
cutover=${1:?cutover.sh path}
env_file=${2:?sidecar env file}
issue=${3:-}
result="${SERVICE_RESULT:-unknown}:${EXIT_STATUS:-unknown}"
undo=skipped
case $result in
    success:0|exit-code:2) ;;
    *)
        if bash "$cutover" --env-file "$env_file" undo; then undo=ok; else undo="FAILED (exit $?)"; fi
        ;;
esac
msg="B6 cutover gate ended: ${result}; automatic undo: ${undo}"
printf '%s\n' "$msg" >&2
post_rc=0
if [[ -n $issue ]]; then
    if [[ -z ${PAPERCLIP_API_URL:-} || -z ${PAPERCLIP_API_KEY:-} ]]; then
        printf 'b6-gate-stop: no board credentials; result not posted\n' >&2
        post_rc=1
    else
        MSG=$msg ISSUE=$issue REPORT=${B6_GATE_REPORT:-/root/b6-gate.json} node -e '
            const fs = require("node:fs");
            let extra = "";
            try {
                const r = JSON.parse(fs.readFileSync(process.env.REPORT, "utf8"));
                extra = `\nGate report: pass=${r.pass === true} rounds=${r.rounds ?? "?"} elapsedMin=${r.elapsedMin ?? "?"}` +
                    (r.abortReason ? ` abortReason=${String(r.abortReason).slice(0, 300)}` : "") +
                    (r.error ? ` error=${String(r.error).slice(0, 300)}` : "") +
                    (Array.isArray(r.liveProbeIssues) && r.liveProbeIssues.length ? ` liveProbeIssues=${r.liveProbeIssues.join(",")} (cancel these)` : "");
            } catch { extra = "\nGate report: unreadable; [gate] probe issues may still be open on the board: cancel them"; }
            const url = `${process.env.PAPERCLIP_API_URL.replace(/\/+$/, "")}/api/issues/${encodeURIComponent(process.env.ISSUE)}/comments`;
            fetch(url, { method: "POST", redirect: "error", signal: AbortSignal.timeout(15000),
                headers: { authorization: `Bearer ${process.env.PAPERCLIP_API_KEY}`, "content-type": "application/json" },
                body: JSON.stringify({ body: process.env.MSG + extra }) })
              .then((res) => process.exit(res.ok ? 0 : 1), () => process.exit(1));' \
            || { printf 'b6-gate-stop: posting the result failed\n' >&2; post_rc=1; }
    fi
fi
# The unit's own result already shows the gate verdict; fail this step only if the undo failed.
[[ $undo != FAILED* ]] || exit 1
exit 0
