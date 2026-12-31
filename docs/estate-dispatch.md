# Estate Dispatch Architecture & Runbook (Milestone M6: F16–F19)

This document summarizes the shared lease client (F16), event-driven dispatch wakeup and 5-minute fast sweeper passes (F17), granular task-ops allowlist scoping (F18), and typed configuration loader (F19).

## F16 — Shared Lease Client (`paperclip-lease-client.mjs`)

Both workers now delegate lease-sidecar HTTP calls (`poll`, `heartbeat`, `complete`, `release`) to [paperclip-lease-client.mjs](../vm/services/paperclip-lease-client.mjs):

- Enforces `redirect: "error"`, explicit `AbortSignal` timeouts, and strict receipt validation (`ok`, `action`, `leaseId`, optional `runId`/`issueId`/`disposition`).
- Preserves exact `409`/`410` fencing behavior and never logs failure response bodies.
- Retries `complete` only on HTTP `503` `{ error: "ownership_unconfirmed", leaseId }` inside the retry deadline.
- Supports `strictExpiry` (`Number.isSafeInteger` on cloud worker) and `raceAbort` (immediate abort resolution on PC worker against stalled fetches).
- Deployment:
  - VM cloud worker: `vm/worker/install-worker.sh` installs `vm/services/paperclip-lease-client.mjs` into `/opt/paperclip/worker/paperclip-lease-client.mjs` beside `paperclip-cloud-worker.mjs`.
  - Windows PC worker: copy `vm/services/paperclip-lease-client.mjs` beside `paperclip-pc-worker.mjs` (`pc-worker/paperclip-lease-client.mjs`). In a repository checkout, both workers fall back to `vm/services/paperclip-lease-client.mjs` automatically (matching `pc/adapters/paperclip-run-helper.mjs`).

## F17 — Event-Driven Sidecar Wakeup & 5-Min Fast Sweeper Passes

### Sidecar push wakeup
- `vm/services/paperclip-lease-sidecar.mjs` maintains an in-memory `wakeupWaiters` set and monotonic `wakeupSeq`.
- `GET /worker-leases/poll` waits race `pollIntervalMs` (default `1500ms`) against `wakeupWaiters`, waking waiting workers immediately (typically `<20ms`) while preserving polling fallback and abort cleanup.
- Wakeups fire automatically when:
  1. `POST /remote-runs` admits a run to the queue (`remote_run_queued`).
  2. An authenticated caller posts to `POST /worker-leases/notify` (`{ "reason": "..." }`).

### Fast sweeper passes (`--fast-passes`)
- `node /opt/paperclip/services/paperclip-sweeper.mjs --apply-usage-retry --fast-passes` executes **only** time-critical recovery passes:
  - Expired lease candidates
  - Stale execution lock release
  - Queued-hold release
  - Retry cap / retry recovery / missing-proof / repeat-block / continuation cap
  - Close requests
  - Hub cleared alerts & agent-error alert auto-close
  - Usage retries
- Slow digests and audits (morning brief, spend meter, weekly spot audit, automation register check, task hygiene, owner suggestions, done-without-proof scan, blocked proof reads, review router/handover) stay on the 30-minute full sweep.
- Fast passes record `state.lastFastSweepAt` (leaving `state.lastSweepAt` owned by the full sweep) and skip `pingSweeperHealthcheck` so a broken full sweep is never masked.

### Timer Enablement Runbook (VM, requires Josh approval)
1. Install updated services (`paperclip-lease-sidecar.mjs`, `paperclip-config-schema.mjs`, `paperclip-sweeper.mjs`) into `/opt/paperclip/services/`.
2. Install the fast sweep systemd units:
   ```bash
   sudo install -m 0644 vm/services/paperclip-sweeper-fast.service /etc/systemd/system/
   sudo install -m 0644 vm/services/paperclip-sweeper-fast.timer /etc/systemd/system/
   ```
3. Ensure `/var/lib/paperclip-control` (already in `ReadWritePaths` for `sweeper-state.json`) and any pre-existing `/var/lib/paperclip-control/paperclip-sweeper.lock` are writable by `paperclip-auto` so `flock` can create/open the lock file under `ProtectSystem=strict`.
4. Wrap the existing 30-minute full sweep `ExecStart` with matching `flock -n /var/lib/paperclip-control/paperclip-sweeper.lock` so full and fast sweeps never overlap.
5. Reload and enable the timer:
   ```bash
   sudo systemctl daemon-reload
   sudo systemctl restart paperclip-lease-sidecar
   sudo systemctl enable --now paperclip-sweeper-fast.timer
   systemctl list-timers paperclip-sweeper-fast.timer
   ```
6. Rollback:
   ```bash
   sudo systemctl disable --now paperclip-sweeper-fast.timer
   ```

## F18 — Granular Per-Agent & Per-Project Task-Ops Allowlist (RISK: high / NEEDS-JOSH)

Layers opt-in scoping cleanly on top of merged PR #566 (`PAPERCLIP_GUARD_ALLOW_AGENT_TASK_OPS`, default on) inside [paperclip-guard-proxy.mjs](../vm/services/paperclip-guard-proxy.mjs):

- `PAPERCLIP_GUARD_TASK_OPS_AGENT_ALLOWLIST` (comma-separated agent slugs or IDs)
- `PAPERCLIP_GUARD_TASK_OPS_PROJECT_ALLOWLIST` (comma-separated project IDs, slugs, `urlKey`, or names)
- `PAPERCLIP_GUARD_TASK_OPS_PROJECT_DENYLIST` (comma-separated project IDs, slugs, `urlKey`, or names)

Semantics:
1. **Default unchanged:** When all three variables are unset/empty, behavior is identical to merged PR #566.
2. **Clinical, sign-off and private tasks never get the fast path:** `clinicalOrPrivateMarks` returns `false` from `allowAgentTaskOpsFor`, and closing one gives `422 owner_closes_only`, whatever the lists say. One exception: a finished task (valid proof, no open child tasks) whose only mark is a private label closes as done. Any other sign of a patient, clinical work, a sign-off, an approval, a hold or Josh, in any field, keeps it locked, and an agent cannot clear that sign first. Other owner marks follow the flag and the lists.
3. **Denylist beats allowlist:** Any match in `PAPERCLIP_GUARD_TASK_OPS_PROJECT_DENYLIST` disables the fast path.
4. **Non-empty allowlists restrict fast path:** Unlisted agents or projects fall back to legacy strict checks (proof, open children, owner-close, signed approval, terminal status, blocked reason).
5. **Missing metadata fails closed:** If project scoping is configured and issue/project metadata cannot be read, `allowAgentTaskOpsFor` returns `false`.

## F19 — Typed Config Loader & `/ops/config`

See [paperclip-config-reference.md](paperclip-config-reference.md) for the live-vs-default table (including `PAPERCLIP_PC_GLOBAL_WIP=4` and `PAPERCLIP_PROJECT_WIP=4` live vs code default `2`).
