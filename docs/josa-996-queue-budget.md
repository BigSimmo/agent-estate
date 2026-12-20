# JOSA-996: runs no longer die in the queue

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
3. **One task after 10 minutes, then stop.** The sidecar adds up the time each task's runs spend *queued* across retries (idle gaps between
   attempts do not count; a retry may queue only for what remains). At 10 minutes the run ends `queue_wait_exceeded`
   (exit 75) and the sidecar raises exactly one Paperclip task. The 30-minute fail-fast hold starts only once Paperclip
   confirms that task (or, if it never confirms it, 30 minutes after the allowance ran out, so a failing alert cannot block the task forever); a failed post is retried on the next attempt, and an ambiguous one (timeout, reset, 5xx) is
   reconciled against the issue list (marker `queue-alert-key`) first so it is not duplicated. A granted lease clears the wait.

4. **Two jobs per project, one per folder (20 Dec 2026, JOSA-925 follow-up).** Before leasing a remote run the
   sidecar reads the project (`/api/projects/:id`) and fingerprints its repo URL and every folder the PC adapter may
   run in: the primary `metadata.pcCwd` and `cwd`, each workspace's `metadata.pcCwd` and `cwd`, and the codebase
   folders. Slashes and case are normalised, and only hashes are stored. Jobs sharing any fingerprint run one at a
   time, across projects too (`maxRepoWip`, default 1). Otherwise up to `maxProjectWip` jobs (default 2, env
   `PAPERCLIP_PROJECT_WIP`) from one project run at once. Fail-closed cases:
   - A project that can't be read runs one job at a time.
   - An older lease with an unknown folder (todo, wakeup, reconciled, or a remote lease saved before this change)
     blocks its project.
   - A todo or wakeup candidate waits for any remote lease in its project.
   Known trade-off: a project with no repo or folder (or none present on the PC) lets up to two jobs share the
   adapter's fallback folder (`PAPERCLIP_WORKSPACE_CWD`), and jobs from different such projects share it too, as all
   PC jobs did before the first-time upgrade. Agents should work in their own worktree there. Cloud-lane
   leases count toward the project and folder limits. `PAPERCLIP_PROJECT_WIP=1` restores one job per project.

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
