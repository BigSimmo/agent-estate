# JOSA-996: runs no longer die in the queue

_Last updated: 2027-01-01 by Claude. Last checked: 2027-01-01 by Claude (partly: the server time-out)._

## What failed
JOSA-949 (openclaw-cloud) never started at 10:00Z and 10:13Z on 19 Dec 2026: "Run queued 762-825s before PC lease;
remaining server budget below safety margin". The live PC adapters measured the run budget from the heartbeat
run's start, so time spent waiting for a free PC slot used up the 15-minute budget before the work began.

## The fix
1. **Budget starts at the lease.** The PC worker passes `PAPERCLIP_LEASE_STARTED_AT` (from `lease.claimedAt`) to the
   adapter. `pc/adapters/run-budget.mjs` measures from it. The sidecar's own deadline is already
   `claimedAt + timeoutMs`, so both sides now use the same clock.
2. **Cloud runs skip the PC slots (interim until the JOSA-925 cutover).** hermes-cloud and openclaw-cloud leases
   on the PC profile no longer count toward `maxPcGlobalWip`; they have their own cap (`maxCloudLaneWip`, default 2,
   env `PAPERCLIP_CLOUD_LANE_WIP`). The PC worker runs one extra poll loop (`lane=cloud`) that takes only those seats,
   so they start even when all PC slots are busy. When `PAPERCLIP_PC_CLAIMS_CLOUD_AGENTS=0` the lane is empty.
3. **One task after 30 minutes, then stop.** The sidecar adds up the time each task's runs spend *queued* across retries (idle gaps between
   attempts do not count; a retry may queue only for what remains). At 30 minutes (10 before 20 Dec; env
   `PAPERCLIP_MAX_QUEUE_WAIT_MS`) the run ends `queue_wait_exceeded`
   (exit 75) and the sidecar raises exactly one Paperclip task. The 30-minute fail-fast hold starts only once Paperclip
   confirms that task (or, if it never confirms it, 30 minutes after the allowance ran out, so a failing alert cannot block the task forever); a failed post is retried on the next attempt, and an ambiguous one (timeout, reset, 5xx) is
   reconciled against the issue list (marker `queue-alert-key`) first so it is not duplicated. A granted lease clears the wait.

4. **Two jobs per project, one per repo (20 Dec 2026, JOSA-925 follow-up).** Before leasing a remote run the
   sidecar reads the project (`/api/projects/:id`) and fingerprints its code repositories (primary and other
   workspaces' `repoUrl`, normalised, hashes only). Jobs sharing a repo run one at a time, across projects too
   (`maxRepoWip`, default 1). Otherwise up to `maxProjectWip` jobs (default 2, env `PAPERCLIP_PROJECT_WIP`) from one
   project run at once, also when they share a plain workspace folder, as all PC jobs did before the first-time
   upgrade. Agents should use their own worktree. Fail-closed cases:
   - A project that can't be read runs one job at a time.
   - An older lease without fingerprints (todo, wakeup, reconciled, or remote from before this change) blocks its
     project.
   - A todo or wakeup candidate waits for any remote lease in its project.
   Cloud-lane leases count toward the project and repo limits. `PAPERCLIP_PROJECT_WIP=1` restores one job per project.
5. **Slow Paperclip no longer refuses runs (20 Dec 2026).** The registration token check (`GET /api/agents/me`,
   outside the claim lock) waits up to 20 s (`PAPERCLIP_SIDECAR_UPSTREAM_TIMEOUT_MS`), not 5 s. Board reads
   wait up to 45 s (`PAPERCLIP_SIDECAR_BOARD_READ_TIMEOUT_MS`; 15 s still cut off 4–37 s reads on 30 Dec). Other lock-held reads keep the short 5 s
   limit. The VM launcher
   (`paperclip-remote-run.mjs`) waits up to 30 s for the sidecar (cap raised from 5 s). Any 5xx the sidecar returns
   is logged to its journal with method, route (ids masked), error name, code and redacted text. Deploy the
   launcher and the sidecar together.

6. **Fewer Paperclip reads while runs queue (20 Dec 2026).** A claim scan reads the agent roster once, not once
   per queued run. A queued run whose board state isn't ready yet (run, issue or checkout) is re-read at most every
   `candidateRecheckMs` (5 s). On 20 Dec, per-run re-reads raised agent, run and issue reads ~15x and slowed
   Paperclip and the sweeper.

7. **Waiting runs queue longer (20 Dec 2026).** One registration now waits up to 5 min for a PC slot (env
   `PAPERCLIP_QUEUE_TTL_MS`, capped by `maxQueueMs`, 30 min since 31 Dec, was 5), up from 2 min. A task's total queued allowance is
   30 min, up from 10. With two PC slots and jobs longer than 2 min, most waiting runs used to expire and retry
   (11 in 3 min on 20 Dec), which added load and burned the allowance. Paperclip's own run timeout for the VM launcher
   must be longer than 5 min plus the job; check the agents' `timeoutSec` before deploying.
8. **Launcher rides through sidecar restarts (20 Dec 2026).** `paperclip-remote-run.mjs` treats connection
   refused/reset, request timeouts and HTTP 502/503/504 as transient, retrying register (connect failures only; a
   409 afterwards reads the existing run status, as before) and status polls with 1, 2, 4, 8 s (cap 15 s) backoff and
   jitter. The outage window is 90 s (`PAPERCLIP_REMOTE_RUN_OUTAGE_MS`, min 1000) before it counts as failure and
   cancels. Stalled response bodies are still not retried. A `TypeError` counts as transient only when it is a fetch connection
   failure (a `cause.code` or `code` such as ECONNREFUSED/ECONNRESET/EPIPE/ETIMEDOUT/UND_ERR_*); a bare `TypeError`
   is a programming error and is not retried. Worst-case outage tolerance is about 150 s: the 90 s window plus up to
   3 failed polls at the 30 s request cap.
9. **Orphaned remote leases settle (20 Dec 2026).** When a remote_run lease is revoked and the live run record is
   gone (restart), the sidecar now records the lost run in the ledger, so drain-readiness `unknownRuns` returns to 0.
   The run id stays fenced; nothing is replayed.
10. **No board reads when no PC slot is free (20 Dec 2026).** Per-run issue/project reads were already skipped when
    the PC global limit is full; the PC scan now also skips the todo/wakeup candidate fetch in that case. Project
    reads are cached per scan by project id.
11. **Skip-reason summary (20 Dec 2026).** When a scan leaves queued remote runs unclaimed, the sidecar counts why
    (`wip_pc_global_limit`, `wip_project_limit`, `wip_repo_limit`, `wip_cloud_lane_limit`, `wip_openclaw_local_limit`,
    `agent_not_ready`, `board_not_ready`, `issue_lease_held`) and logs one line at most every 60 s:
    `[sidecar] unclaimed queued=N reasons={...} activePc=X/Y`. Counts only, no ids. The latest scan's counts are also
    in `/worker-leases/drain-readiness` as `lastSkipReasons`.
12. **Queue budgets survive a restart (20 Dec 2026).** The per-task wait map is saved beside the state file as
    `<state>.queue-waits.json` (atomic temp+rename, at most every 5 s on change, flushed at shutdown), loaded at boot
    and pruned like the in-memory map. A missing file starts empty; a corrupt one starts empty and logs once. A
    restart therefore no longer gives a retrying job a fresh 30-min budget or a duplicate alert.

## Deploy (needs an independent `REVIEW: APPROVE` first)
Backups first: copy `~/.paperclip/adapters/paperclip-run-helper.mjs`, `~/.paperclip/pc-worker/paperclip-pc-worker.mjs`
and the VM files `paperclip-remote-run.mjs` and `paperclip-lease-sidecar.mjs` to dated `.bak-josa996` files.

1. VM: deploy `vm/services/paperclip-remote-run.mjs` (both queue failures emit the sweeper's existing
   no-replay marker), then `vm/services/paperclip-lease-sidecar.mjs`, restart the sidecar. Deploy this before
   the PC worker: its normal loops request `lane=pc` when the cloud loop is enabled. An older sidecar ignores
   lane selection and could give the extra loop PC work.
2. PC adapters: copy `pc/adapters/run-budget.mjs` into `~/.paperclip/adapters/`, then apply
   `pc/adapters/patches/JOSA-996-live-run-helper.patch` to the live helper (the repo copy of the helper lags the live
   one, so the patch targets the live file).
3. PC worker: merge this change into the live worker (the live worker also differs from the repo copy), restart it.

One-step undos: `PAPERCLIP_PC_WORKER_CLOUD_SLOTS=0` (no cloud lane); restore the `.bak-josa996` files.

Live check: retry JOSA-949-style openclaw-cloud work while 4 PC runs are active; it must start, and its first
comment must not be a "queued ... before PC lease" refusal.

## Check before deploy
The adapter still assumes nothing else kills the shim from the run's start. Confirm the Paperclip server's
process-adapter timeout for the PC seats is 0 or at least 10 min (queue cap) + the run budget; otherwise a run that
queued close to 10 minutes could be stopped by the server mid-run.
