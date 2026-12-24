# Shadow Loop Guard (`pc/scripts/loop_guard/`)

**Mode:** **Shadow / Report-Only** (`advisory` verdicts only). This tool **never** pauses, kills, or modifies any running agent, and **never** sets or clears `ESTOP`.

## What it detects
Offline pure-stdlib scorer using calibrated weights (`loop_guard_weights.json`, `model_version=1.1.0-w5-v4`, 45.8 KB, zero ML dependencies) plus 4 deterministic safety fuses:
1. `fuse_extreme_token_burn_no_progress` (`ESTOP_ADVISORY`) — catastrophic ~22.5M-token/60m rate with near-zero progress.
2. `fuse_exit75_storm` (`PAUSE_CANDIDATE`) — repeated Paperclip `exit 75` (`queue_unclaimed`) exits with zero progress.
3. `fuse_tight_error_retry_loop` (`PAUSE_CANDIDATE`) — rapid repeating identical failing tool calls.
4. `fuse_silent_zombie_no_calls_no_wait` (`PAUSE_CANDIDATE`) — `0` tool calls, `0` edits/state changes, active token trickle, and **no** `wait_declared=True` for `>=4.5` min.

## Input and output rules
- A `trace_id` is shown as given only if it is `JOSA-<number>` or a UUID; any other text becomes a short stable hash (`id-…`).
- Empty trace lists, empty `events`/`windows` and negative timestamps are invalid input (exit 2).

## Required `wait_declared=True` Contract (Silent Builds >4.5 min)
Legitimate long silent waits (Colab GPU training, builds, CI waits) lasting `>4.5` min with `0` tool calls and a token trickle **must** emit either:
- `wait_declared: true` (or `expected_wait: true`) on raw heartbeat events, **or**
- `queue_state: "waiting_ci" | "waiting" | "polling_ci" | "batch_wait"` on aggregated 60s window records.

Without that flag, a continuous `>=4.5`-minute zero-call stall is indistinguishable from a silent zombie and intentionally emits an advisory `PAUSE_CANDIDATE` (shadow-only).

## Usage (pure Python stdlib)
```powershell
python -B pc\scripts\loop_guard\loop_guard.py self-test
python -B pc\scripts\loop_guard\loop_guard.py score path\to\trace.json --weights pc\scripts\loop_guard\loop_guard_weights.json
python -B pc\scripts\loop_guard\loop_guard.py eval --suite path\to\suite.json --weights pc\scripts\loop_guard\loop_guard_weights.json --out report.json
python -B -m unittest pc.scripts.loop_guard.test_loop_guard
```

## Verified Baseline & Trade-Offs
- Red-team trace suite (`n=61`): **TP 26/26 (100.0%), TN 35/35 (FPR 0.0%), max TTD 230.0s**.
- Synthetic holdout (`n=400`): **TP 200/200, FP 0/200 (0.0%), TTD p50=113.6s / p90=140.8s** (`3/200` `zombie_stall` reached `343.6-362.0s` due to the intentional 4.5m poll-safe Fuse #4 holdoff).
- Hard-negative OOD (`n=160`): **FP 0/160 (0.0%)**.
- Rollout rule: run in shadow/report mode first and calibrate on real agent logs before proposing any automated action.

## Rollback
One step: `git revert <merge-sha>` (or close the PR before merge). Zero background tasks, services, or live config files are modified.
