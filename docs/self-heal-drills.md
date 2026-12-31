# Monthly self-healing practice drills (B8 F46)

The plan is to break something on purpose once a month and check the estate heals, or alerts exactly once. The script is `pc/scripts/self-heal-drill.mjs`. It needs only Node, and runs on the PC, the VM or a cloud box.

Merging this change installs nothing. The script does nothing until someone runs it with `--run`.

## What each drill proves

| Drill | What it breaks | Safe because | Pass means |
| --- | --- | --- | --- |
| `pc-asleep` | Nothing (read only) | One read of the hub summary | A PC check-in that is overdue shows as stale, never as ok. If the hub lists no PC check-ins the drill reports "not-supported". |
| `key` | A key: one call with a deliberately wrong token | The wrong token is random and never valid. The real token is used for one read afterwards | The hub refuses the wrong token (401/403) and the real token still gets 200. No token is printed or stored. |
| `quota` | A quota, simulated only | A single warn check-in "drill: quota" on the proof id. Warn counts as healthy, so no alert | The hub shows the id as warn (amber) with the reason and opens no incident, then clears. |
| `connection` | A connection: a synthetic FAIL check-in | Proof id only, no real service touched | One repair attempt, exactly one alert, then it clears after the ok check-in. |

The check-in drills use the hub's existing proof id `b8-gate-test`. The hub accepts any id that fits its pattern, but only this id can be retired afterwards. A made-up id would leave a row that goes stale after two days and raises a real alert. If the hub ever stops accepting the id, `connection` reports `blocked` instead of inventing another.

Known gap: the hub's "needs you" list only shows fail and stale, not warn. The quota drill therefore checks the agents tile (observed `warn`), not the needs-you list.

Cleanup always runs (a `finally`): it posts ok and retires the proof row. If cleanup fails, a passing drill is turned into a fail.

## Schedule

Planned, not installed: first Monday of each month, 10:00 AWST. Example timer: `vm/services/paperclip-self-heal-drill.timer` (with the `.service`). Expect **one drill alert** on the pager during the `connection` drill, about 5 to 10 minutes after the start. That alert is the pass signal. It names `b8-gate-test`.

## How to run

```
export EDGE_HUB_TOKEN_FILE=/path/to/token-file      # mode 0600; or set EDGE_HUB_TOKEN
# This must be the full hub token: the hub refuses to retire the drill row with a per-agent check-in key.
# EDGE_HUB_URL defaults to https://edge.joshsimpson.me
node pc/scripts/self-heal-drill.mjs                  # dry run (default): prints the plan, changes nothing
node pc/scripts/self-heal-drill.mjs --run all-safe   # run all four drills
node pc/scripts/self-heal-drill.mjs --run key        # one drill (comma list also works)
```

Options: `--results-dir DIR` (default `./drill-results`), `--timeout-min N` (default 10), `--poll-sec N` (default 30).

Results: one JSON file per drill (`timestamp`, `drill`, `result`, `pass`, `summary`, `evidence`, `cleanup`), plus a one-line plain-English summary per drill on screen. Exit code 1 if any drill failed; "blocked" and "not-supported" do not fail the run but need a look. Files hold no tokens.

## If a drill fails

1. Read the summary line and the result file.
2. `connection` timed out: check ESTOP is off (the hub does nothing while stopped), then check the hub's 5-minute cycle is running. Look at the incidents panel on the hub.
3. `connection` raised the alert but did not clear: post an ok check-in for `b8-gate-test` by hand, then re-run.
4. `key` failed: STOP. A wrong token being accepted is a security fault. Tell Josh now.
5. `pc-asleep` failed: a sleeping PC is shown as healthy. Raise it as a task for the hub owner.
6. "blocked": a drill incident is already open, the token was refused, or the hub rejected the id. Fix that and re-run.
7. Do not retry in a loop. The hub caps alerts at 3 per key per 24 hours, after which it sends one flapping alert.

## Needs Josh present

None of the four drills. Drills that would break something real stay manual, with Josh:

- Revoke or rotate a real key and prove the consumer recovers.
- Stop a real connection (tunnel, webhook, bridge) and prove it self-heals.
- Put the PC to sleep for real and prove it wakes and checks in.

Backup restore drills are separate (`docs/w5-monthly-restore-drill.md`).

## Install (example only, not done) and one-step undo

Install: copy the `.service` and `.timer` from `vm/services/` to `/etc/systemd/system/`, copy the script to `/opt/paperclip/scripts/`, put the token in a 0600 file, then `systemctl daemon-reload && systemctl enable --now paperclip-self-heal-drill.timer`. Run the dry run first.

Undo, one step: `systemctl disable --now paperclip-self-heal-drill.timer`. (Optionally remove the two unit files afterwards.)

## If a drill is killed part-way

Ctrl+C or a systemd stop runs the same cleanup (ok check-in, then retire) before the script exits. If the process is killed hard (kill -9, power loss) after the failing check-in, the `b8-gate-test` row stays failing and the hub alerts once. Clean up by hand: post an ok check-in for `b8-gate-test`, then retire it with the `last_seen_at` the hub returns (same two calls the script's cleanup makes), and close the alert.
