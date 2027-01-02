# Paperclip deployment source

_Last updated: 2027-01-01 by Claude. Last checked: 2027-01-01 by Claude (partly: installed copies)._

This repository is the reviewable source snapshot. Merging a pull request updates this repository only; deploying to the PC or the VM is a separate step. Under the 19 Dec 2026 rule an agent may deploy without asking Josh (except a guard, which needs his exact words for that change, 24 Dec 2026), after taking a backup and noting a one-step undo, then verifying it works and recording the deploy in the ledger. The hard lines in `AGENTS.md` still apply. The table lists only the main deploy paths; most non-test files under `pc/` and `vm/` are not listed (about 270 of 369 on 27 Dec 2026, for example `pc/worker/`, most of `pc/scripts/`, `vm/switchboard/` and `vm/verification/`), so check a file's deployed path before installing it.

| Repository path | Deployed path |
| --- | --- |
| `pc/adapters/model-switchboard.json` | `C:\Users\joshs\.paperclip\adapters\model-switchboard.json` |
| `pc/adapters/model-switchboard.mjs` | `C:\Users\joshs\.paperclip\adapters\model-switchboard.mjs` |
| `pc/adapters/openclaw-dpapi-task.py` | `C:\Users\joshs\.paperclip\adapters\openclaw-dpapi-task.py` |
| `pc/adapters/paperclip-run-helper.mjs` | `C:\Users\joshs\.paperclip\adapters\paperclip-run-helper.mjs` |
| `pc/adapters/run-agy.mjs` | `C:\Users\joshs\.paperclip\adapters\run-agy.mjs` |
| `pc/adapters/run-claude-desktop.mjs` | `C:\Users\joshs\.paperclip\adapters\run-claude-desktop.mjs` |
| `pc/adapters/run-claude.mjs` | `C:\Users\joshs\.paperclip\adapters\run-claude.mjs` |
| `pc/adapters/agents-browser.mjs` | `C:\Users\joshs\.paperclip\adapters\agents-browser.mjs` (imported by `run-claude.mjs`; install both together) |
| `pc/adapters/claude-allowance.mjs` | `C:\Users\joshs\.paperclip\adapters\claude-allowance.mjs` (imported by `run-claude.mjs`; install it first; does nothing until `PAPERCLIP_CLAUDE_ALLOWANCE=on`) |
| `pc/adapters/run-codex.mjs` | `C:\Users\joshs\.paperclip\adapters\run-codex.mjs` |
| `pc/adapters/codex-sandbox.mjs` | `C:\Users\joshs\.paperclip\adapters\codex-sandbox.mjs` (imported by `run-codex.mjs`; install it with it. Default is unchanged: full access. `PAPERCLIP_CODEX_SANDBOX=auto` turns the sandbox on, removing it turns it off) |
| `pc/adapters/codex-github-job.mjs` | `C:\Users\joshs\.paperclip\adapters\codex-github-job.mjs` (imported by `run-codex.mjs`; used only by sandboxed runs) |
| `pc/adapters/codex-github-mcp.mjs` | `C:\Users\joshs\.paperclip\adapters\codex-github-mcp.mjs` (started by Codex for sandboxed runs) |
| `pc/adapters/run-usage.mjs` | `C:\Users\joshs\.paperclip\adapters\run-usage.mjs` (imported by `run-claude.mjs`, `run-codex.mjs` and `run-agy.mjs`; install it with them) |
| `pc/adapters/run-grok.mjs` | `C:\Users\joshs\.paperclip\adapters\run-grok.mjs` |
| `pc/adapters/run-hermes-cloud.mjs` | `C:\Users\joshs\.paperclip\adapters\run-hermes-cloud.mjs` |
| `pc/adapters/run-hermes-local.mjs` | `C:\Users\joshs\.paperclip\adapters\run-hermes-local.mjs` |
| `pc/adapters/run-openclaw.mjs` | `C:\Users\joshs\.paperclip\adapters\run-openclaw.mjs` |
| `pc/adapters/spawn-wrapper.mjs` | `C:\Users\joshs\.paperclip\adapters\spawn-wrapper.mjs` |
| `pc/adapters/test-paperclip-blockers-regression.mjs` | `C:\Users\joshs\.paperclip\adapters\test-paperclip-blockers-regression.mjs` |
| `pc/adapters/test-paperclip-run-helper.mjs` | `C:\Users\joshs\.paperclip\adapters\test-paperclip-run-helper.mjs` |
| `pc/adapters/tests/route-guard.test.mjs` | `C:\Users\joshs\.paperclip\adapters\tests\route-guard.test.mjs` |
| `pc/bridges/board-review-launcher.vbs` | `C:\Users\joshs\.paperclip\bridges\board-review-launcher.vbs` |
| `pc/bridges/bridge_state.py` | `C:\Users\joshs\.paperclip\bridges\bridge_state.py` |
| `pc/bridges/enable-remote-access.ps1` | `C:\Users\joshs\.paperclip\bridges\enable-remote-access.ps1` |
| `pc/bridges/held-alerts-digest.py` | `C:\Users\joshs\.paperclip\bridges\held-alerts-digest.py` |
| `pc/bridges/notion-dispatch-launcher.vbs` | `C:\Users\joshs\.paperclip\bridges\notion-dispatch-launcher.vbs` |
| `pc/bridges/notion-sync-launcher.vbs` | `C:\Users\joshs\.paperclip\bridges\notion-sync-launcher.vbs` |
| `pc/bridges/openclaw-health-probe.py` | `C:\Users\joshs\.paperclip\bridges\openclaw-health-probe.py` |
| `pc/bridges/test_paperclip_notion_sync.py` | `C:\Users\joshs\.paperclip\bridges\test_paperclip_notion_sync.py` |
| `pc/scripts/ensure-claude-acp-quota-patch.mjs` | `C:\Users\joshs\.paperclip\scripts\ensure-claude-acp-quota-patch.mjs` |
| `pc/scripts/ensure-durable-prp-limit-patch.mjs` | `C:\Users\joshs\.paperclip\scripts\ensure-durable-prp-limit-patch.mjs` |
| `pc/scripts/ensure-mcp-oauth-resource-patch.mjs` | `C:\Users\joshs\.paperclip\scripts\ensure-mcp-oauth-resource-patch.mjs` |
| `pc/scripts/ensure-oauth-reliability-patch.mjs` | `C:\Users\joshs\.paperclip\scripts\ensure-oauth-reliability-patch.mjs` |
| `pc/scripts/ensure-supermemory-chat-readiness.mjs` | `C:\Users\joshs\.paperclip\scripts\ensure-supermemory-chat-readiness.mjs` |
| `pc/scripts/ensure-windows-codex-auth-patch.mjs` | `C:\Users\joshs\.paperclip\scripts\ensure-windows-codex-auth-patch.mjs` |
| `pc/scripts/log-pipe-redactor.mjs` | `C:\Users\joshs\.paperclip\scripts\log-pipe-redactor.mjs` |
| `pc/scripts/paperclip-handoff.mjs` | `C:\Users\joshs\.paperclip\scripts\paperclip-handoff.mjs` |
| `pc/scripts/paperclip-mcp-http.mjs` | `C:\Users\joshs\.paperclip\scripts\paperclip-mcp-http.mjs` |
| `pc/scripts/paperclip-retry-agent.ps1` | `C:\Users\joshs\.paperclip\scripts\paperclip-retry-agent.ps1` |
| `pc/scripts/paperclip-watchdog-launcher.vbs` | `C:\Users\joshs\.paperclip\scripts\paperclip-watchdog-launcher.vbs` |
| `pc/scripts/provision-org.mjs` | `C:\Users\joshs\.paperclip\scripts\provision-org.mjs` |
| `pc/scripts/prune-paperclip-backups.ps1` | `C:\Users\joshs\.paperclip\scripts\prune-paperclip-backups.ps1` |
| `pc/scripts/pull-r2-backup-pc.ps1` | `C:\Users\joshs\.paperclip\scripts\pull-r2-backup-pc.ps1` |
| `pc/scripts/test-claude-cli-post-reset.ps1` | `C:\Users\joshs\.paperclip\scripts\test-claude-cli-post-reset.ps1` |
| `pc/scripts/Test-HermesPaperclipConnection.ps1` | `C:\Users\joshs\.paperclip\scripts\Test-HermesPaperclipConnection.ps1` |
| `pc/scripts/test-paperclip-blockers-regression.mjs` | `C:\Users\joshs\.paperclip\scripts\test-paperclip-blockers-regression.mjs` |
| `pc/scripts/test-paperclip-handoff.mjs` | `C:\Users\joshs\.paperclip\scripts\test-paperclip-handoff.mjs` |
| `pc/scripts/test-paperclip-restart-locking.ps1` | `C:\Users\joshs\.paperclip\scripts\test-paperclip-restart-locking.ps1` |
| `pc/scripts/win32-wsl-dot-runner.mjs` | `C:\Users\joshs\.paperclip\scripts\win32-wsl-dot-runner.mjs` |
| `vm/services/paperclip-guard-proxy.mjs` | `/opt/paperclip/services/paperclip-guard-proxy.mjs` |
| `vm/services/paperclip-upload-scan.mjs` | `/opt/paperclip/services/paperclip-upload-scan.mjs` (imported by the guard proxy; required at startup) |
| `vm/services/paperclip-me-cache.mjs` | `/opt/paperclip/services/paperclip-me-cache.mjs` (imported by the guard proxy) |
| `vm/services/paperclip-lease-sidecar.mjs` | `/opt/paperclip/services/paperclip-lease-sidecar.mjs` |
| `vm/services/paperclip-ops-common.mjs` | `/opt/paperclip/services/paperclip-ops-common.mjs` |
| `vm/services/paperclip-config-schema.mjs` | `/opt/paperclip/services/paperclip-config-schema.mjs` (imported by the sweeper and sidecar; install it first) |
| `vm/services/paperclip-orphan-reconciler.mjs` | `/opt/paperclip/services/paperclip-orphan-reconciler.mjs` |
| `vm/services/paperclip-phi.mjs` | `/opt/paperclip/services/paperclip-phi.mjs` |
| `vm/services/filter-switches.mjs` | `/opt/paperclip/services/filter-switches.mjs` (imported by `paperclip-phi.mjs`; install it first) |
| `vm/services/paperclip-remote-run.mjs` | `/opt/paperclip/services/paperclip-remote-run.mjs` |
| `vm/services/paperclip-sweeper.mjs` | `/opt/paperclip/services/paperclip-sweeper.mjs` |
| `vm/services/paperclip-friction-recover.mjs` | `/opt/paperclip/services/paperclip-friction-recover.mjs` (imported by the sweeper; install it first) |
| `vm/services/paperclip-recovery-guards.mjs` | `/opt/paperclip/services/paperclip-recovery-guards.mjs` (imported by many of the files below; install it first) |
| `vm/services/paperclip-fallback-chooser.mjs` | `/opt/paperclip/services/paperclip-fallback-chooser.mjs` (imported by the sweeper; install it first) |
| `vm/services/paperclip-repeat-block.mjs` | `/opt/paperclip/services/paperclip-repeat-block.mjs` (imported by the sweeper; install it first) |
| `vm/services/paperclip-write-check.mjs` | `/opt/paperclip/services/paperclip-write-check.mjs` (used by the sweeper; install it first; no switch) |
| `vm/services/paperclip-working-agents.mjs` | `/opt/paperclip/services/paperclip-working-agents.mjs` (used by the sweeper; install it first; no switch) |
| `vm/services/paperclip-paid-pause.mjs` | `/opt/paperclip/services/paperclip-paid-pause.mjs` (used by the sweeper; install it first; does nothing until its switch is set) |
| `vm/services/paperclip-night-safe.mjs` | `/opt/paperclip/services/paperclip-night-safe.mjs` (used by the sweeper; install it first; does nothing until its switch is set) |
| `vm/services/paperclip-daily-check-job.mjs` | `/opt/paperclip/services/paperclip-daily-check-job.mjs` (used by the sweeper; install it first; does nothing until its switch is set) |
| `vm/services/paperclip-second-check.mjs` | `/opt/paperclip/services/paperclip-second-check.mjs` (used by the sweeper; install it first; does nothing until its switch is set) |
| `vm/services/paperclip-proof-close.mjs` | `/opt/paperclip/services/paperclip-proof-close.mjs` (used by the sweeper; install it first; does nothing until its switch is set) |
| `vm/services/paperclip-blocked-sort.mjs` | `/opt/paperclip/services/paperclip-blocked-sort.mjs` (used by the sweeper; install it first; does nothing until its switch is set) |
| `vm/services/paperclip-seen-before.mjs` | `/opt/paperclip/services/paperclip-seen-before.mjs` (used by the sweeper; install it first; does nothing until its switch is set) |
| `vm/services/paperclip-hygiene.mjs` | `/opt/paperclip/services/paperclip-hygiene.mjs` (imported by the sweeper; install it first) |
| `vm/services/paperclip-agent-error-recover.mjs` | `/opt/paperclip/services/paperclip-agent-error-recover.mjs` (imported by the sweeper; install it first) |
| `vm/services/paperclip-cost-ledger.mjs` | `/opt/paperclip/services/paperclip-cost-ledger.mjs` (imported by the sweeper; install it first) |
| `vm/services/paperclip-vm-diagnostics.mjs` | `/opt/paperclip/services/paperclip-vm-diagnostics.mjs` |
| `vm/services/paperclip-vm-diagnostics.service` | `/etc/systemd/system/` |
| `vm/services/paperclip-inbox-drain.mjs` | `/opt/paperclip/services/paperclip-inbox-drain.mjs` |
| `vm/services/paperclip-inbox-drain.service`, `vm/services/paperclip-inbox-drain.timer` | `/etc/systemd/system/` |
| `vm/scripts/paperclip-r2-restore-drill.mjs` | `/opt/paperclip/scripts/paperclip-r2-restore-drill.mjs` |
| `vm/scripts/paperclip-db-hot-indexes.mjs` | `/opt/paperclip/scripts/paperclip-db-hot-indexes.mjs` (dry-run unless `--apply`; see `docs/paperclip-db-load.md`) |
| `vm/scripts/paperclip-heartbeat-snapshot-retention.mjs` | `/opt/paperclip/scripts/paperclip-heartbeat-snapshot-retention.mjs` (dry-run unless `--apply`) |
| `vm/scripts/paperclip-pg-stat-statements.mjs` | `/opt/paperclip/scripts/paperclip-pg-stat-statements.mjs` (never restarts Postgres) |
| `vm/scripts/paperclip-r2-restore-drill.service`, `vm/scripts/paperclip-r2-restore-drill.timer` | `/etc/systemd/system/` |
| `vm/services/paperclip-failed-run-notes.mjs` | `/opt/paperclip/services/paperclip-failed-run-notes.mjs` (imported by the sweeper; install it first) |
| `vm/services/paperclip-work-alerts.mjs` | `/opt/paperclip/services/paperclip-work-alerts.mjs` (imported by the sweeper; install it first) |
| `vm/services/paperclip-hub-cleared-alerts.mjs` | `/opt/paperclip/services/paperclip-hub-cleared-alerts.mjs` (imported by the sweeper; install it first) |
| `vm/services/paperclip-alert-routes.mjs` | `/opt/paperclip/services/paperclip-alert-routes.mjs` (the alert routes job; also imported by `paperclip-hub-cleared-alerts.mjs`, so install it first) |
| `vm/services/quiet-hours.mjs` | `/opt/paperclip/services/quiet-hours.mjs` (imported by `paperclip-alert-routes.mjs`; install it first) |
| `vm/services/paperclip-spend-meter.mjs` | `/opt/paperclip/services/paperclip-spend-meter.mjs` (imported by the sweeper) |
| `vm/services/paperclip-spend-readers.mjs` | `/opt/paperclip/services/paperclip-spend-readers.mjs` (imported by the sweeper) |
| `vm/services/paperclip-shadow.mjs` | `/opt/paperclip/services/paperclip-shadow.mjs` (imported by the sweeper) |
| `vm/services/paperclip-automation-checker.mjs` | `/opt/paperclip/services/paperclip-automation-checker.mjs` (imported by the sweeper) |
| `vm/services/paperclip-automation-census.mjs` | `/opt/paperclip/services/paperclip-automation-census.mjs` (imported by the checker; install both together) |
| `vm/services/paperclip-connector-signins.mjs` | `/opt/paperclip/services/paperclip-connector-signins.mjs` (imported by the checker; install it first) |
| `vm/services/paperclip-automation-direct-checks.mjs` | `/opt/paperclip/services/paperclip-automation-direct-checks.mjs` (imported by the checker and sweeper; install all three together) |
| `vm/services/paperclip-automation-listings.mjs` | `/opt/paperclip/services/paperclip-automation-listings.mjs` (imported by the checker; install with it) |
| `vm/services/paperclip-schedule-list.mjs` | `/opt/paperclip/services/paperclip-schedule-list.mjs` (needs the listings, census and `paperclip-phi.mjs` modules beside it) |
| `vm/services/paperclip-schedule-list.service`, `vm/services/paperclip-schedule-list.timer` | `/etc/systemd/system/` |
| `vm/services/paperclip-cloud-schedule-list.mjs`, `vm/services/paperclip_cloud_schedule_hermes.py`, `vm/services/paperclip_cloud_schedule_openclaw.py` | `/opt/paperclip/services/` (needs the listings, census and `paperclip-phi.mjs` modules beside them, and the cloud worker in `/opt/paperclip/worker/adapters/`) |
| `vm/services/paperclip-cloud-schedule-list.service`, `vm/services/paperclip-cloud-schedule-list.timer` | `/etc/systemd/system/` |
| `vm/services/paperclip-b10-gate.mjs` | `/opt/paperclip/services/paperclip-b10-gate.mjs` (imported by the sweeper) |
| `vm/services/paperclip-discipline.mjs` | `/opt/paperclip/services/paperclip-discipline.mjs` (imported by the sweeper) |
| `vm/services/paperclip-freshness.mjs` | `/opt/paperclip/services/paperclip-freshness.mjs` (imported by the sweeper) |
| `vm/services/paperclip-availability.mjs` | `/opt/paperclip/services/paperclip-availability.mjs` (see [availability rollout](docs/paperclip-agent-availability.md)) |
| `vm/services/paperclip-availability-alerts.mjs` | `/opt/paperclip/services/paperclip-availability-alerts.mjs` (see [availability rollout](docs/paperclip-agent-availability.md)) |
| `vm/services/paperclip-agent-credits.mjs` | `/opt/paperclip/services/paperclip-agent-credits.mjs` (imported by the sweeper; install it first) |
| `vm/services/paperclip-review-handover.mjs` | `/opt/paperclip/services/paperclip-review-handover.mjs` (imported by the sweeper; install it first) |
| `vm/services/paperclip-completion-evidence.mjs` | `C:\Users\joshs\.paperclip\adapters\paperclip-completion-evidence.mjs` |
| `vm/services/paperclip-completion-evidence.mjs` | `/opt/paperclip/services/paperclip-completion-evidence.mjs` |
| `vm/worker/paperclip-cloud-worker.mjs` | `/opt/paperclip/worker/paperclip-cloud-worker.mjs` |
| `vm/worker/fetch-cloud-secrets.sh` | `/opt/paperclip/worker/fetch-cloud-secrets.sh` |
| `vm/worker/adapters/dispatch-cloud.mjs` | `/opt/paperclip/worker/adapters/dispatch-cloud.mjs` |
| `vm/worker/adapters/watchdog_gw.py` | `/opt/paperclip/worker/adapters/watchdog_gw.py` |
| `vm/worker/systemd/paperclip-cloud-worker.service` | `/etc/systemd/system/paperclip-cloud-worker.service` |
| `vm/worker/systemd/cloud-worker.env.example` | `/etc/paperclip/cloud-worker.env (first install only)` |
| `vm/worker/cloud-secrets.map.example` | `template for /etc/paperclip/cloud-secrets.map (not installed)` |
| `vm/worker/install-worker.sh` | `run once from the repository; not deployed` |
| pc/adapters/run-hermes-cloud.mjs, run-openclaw.mjs, paperclip-run-helper.mjs, owner-approval.mjs, openclaw-dpapi-task.py, run-budget.mjs, codex-api-lane.mjs, hermes-cloud-evidence.mjs, out-of-usage.mjs, cloud-dispatch-journal.mjs, dispatch-guard-retry.mjs, openclaw-rewake.mjs, peer-task-changes.mjs (same files as the PC copies) | `/opt/paperclip/worker/adapters/ on the VM, as well as the PC adapters folder` |
| `vm/services/paperclip-completion-evidence.mjs` | `/opt/paperclip/worker/adapters/paperclip-completion-evidence.mjs` (beside the VM cloud worker's copy of `paperclip-run-helper.mjs`; `vm/worker/install-worker.sh` installs it) |

The cloud worker (JOSA-560, phase 1) is described in `docs/paperclip-cloud-worker-runbook.md`: install, verify, cut over and roll back.

The Hermes upstream memory patient mask (JOSA-985) has a [separate staging and rollback runbook](hermes/README.md). It is not part of the Paperclip worker installer.

## Money and token reporting (B12)

Two parts, both alert only. Nothing here stops or blocks an agent.

- **Per-run token use** (`pc/adapters/run-usage.mjs`): after a Claude, Codex or Antigravity run, the adapter reads that run's own session file (for Antigravity, the launched conversation's `transcript.jsonl` under `~/.gemini/antigravity-cli/brain/`, plus any subagent conversations verified from its own log) and posts one Paperclip cost event per model (tokens only, `costStatus` `unpriced`, `costCents` `"0"`; idempotency key `<run id>:<model>`). No prompt or reply text is sent. It fails open: a failed report never changes the adapter's exit code or output. Antigravity (`run-agy.mjs`) skips reporting when it cannot identify the launched conversation. Set `PAPERCLIP_USAGE_REPORT=0` in the adapter environment to turn reporting off; leave it unset to keep it on. Reports also need `PAPERCLIP_COMPANY_ID`, `PAPERCLIP_AGENT_ID`, `PAPERCLIP_RUN_ID`, `PAPERCLIP_API_KEY` and `PAPERCLIP_API_URL`, which Paperclip sets for each run. Session files are read from `CLAUDE_CONFIG_DIR` (default `~/.claude`), `CODEX_HOME` (default `~/.codex`) and the home directory's `.gemini` folder (Antigravity). Rows without a valid timestamp at or after the run start are not counted, so resumed sessions do not inflate the totals.
- **Monthly spend meter** (`vm/services/paperclip-spend-meter.mjs`): the sweeper writes the daily `spend-meter-YYYY-MM-DD` document on JOSA-770 after 07:00 AWST, with forecast alerts at 80% and 100% of the cap. The cap is read in one place, `PAPERCLIP_SPEND_CAP_AUD` in the sweeper's environment (default 60, the A$60/month cap). The document carries `<!-- spend-cap-aud=N -->` so the hub reads the same cap. It also carries one `<!-- spend-reading {...} -->` JSON line (`v`, `month`, `aud`, `cap_aud`, `complete`, `as_of`; `aud` is `null` when unknown) for other scripts; `tools/spend-meter/spend_reading.py` reads it, alert only. Paperclip agent `budgetMonthlyCents` stays 0, because Paperclip's own budget is a hard stop. Changing the cap is Josh's decision.

## Sweeper outside watch (deploy day)

Create the `paperclip-sweeper` check in Healthchecks.io. Set the period to the sweeper timer's interval on the VM (30 minutes as of 26 Dec 2026) and the grace period to a little over one more interval (35 minutes). Route alerts to Josh's existing Telegram integration.

Set `HEALTHCHECKS_SWEEPER_PING_URL` in the sweeper service's private environment to the check's HTTPS ping URL on `hc-ping.com`. Keep the URL out of git. When set, completed CLI sweeps, including previews, send a success ping, or a `/fail` ping if the pass throws. The 5-minute fast passes (`--fast-passes`) and the one-shot undo commands send no ping. Leave the variable unset to disable pings.

If the first open-issues read fails because Paperclip is still starting after a restart (connection error, HTTP 5xx, or a non-JSON reply), the sweeper retries for up to 60 seconds before it throws and sends `/fail`. A 4xx reply still fails immediately.

A sweep also needs a recent complete automation check (the schedule directory read, every write landed). When none has finished for three hours, including when the check is switched off, the sweeper sends `/log` instead of a success ping. Healthchecks.io records it without counting it, so the check runs out and alerts. To test it, set `PAPERCLIP_AUTOMATION_CHECK=off` for just over three hours, confirm the alert arrives, then remove the setting.

If only one job's own evidence source is unreadable, that job is listed under "Could not check" and gets its own alert after a day; the outside watch stays quiet.

## Automation checks: job list and undo

The automation checker reads the reviewed job list from `docs/automation-register.json` on `review-base`, so a merged change takes effect without a separate install. If that copy is unreadable, invalid, or would stop watching more than a quarter of the active jobs, it uses the installed `/opt/paperclip/automation-register.json` and says so on the Automation freshness page. This needs the repository to be public; if it becomes private, the checker falls back to the installed copy. Set `PAPERCLIP_AUTOMATION_REGISTER_SOURCE=installed` to pin the installed copy.

## Server schedule listing (not installed by merging)

`paperclip-schedule-list` writes this server's systemd timers and cron jobs to `/var/lib/paperclip-schedules/server.md` every hour. The automation checker compares it with the register and reports jobs that are unlisted, gone or no longer scheduled. It runs as root with read access only, to read user crontabs. It writes no Paperclip data.

- **Install:** back up `/opt/paperclip/services/`, copy the files to the paths above, then `systemctl daemon-reload` and `systemctl enable --now paperclip-schedule-list.timer`. Start the service once and check the file.
- **Activate:** register the listed jobs first (add each `server-timer-` or `server-cron-` id as an alias on its record), then set `server-schedule-listing` to `active` with a `firstEvidenceDueAt`. Until then the checker ignores the file.
- **Undo:** `systemctl disable --now paperclip-schedule-list.timer`, and set the record back to `paused`.

## Cloud schedule listings (not installed by merging)

`paperclip-cloud-schedule-list` writes the Hermes Cloud and OpenClaw Cloud cron jobs to `/var/lib/paperclip-schedules/hermes-cloud.md` and `openclaw-cloud.md` every 6 hours. It runs as `paperclip-worker` and is a new, read-only use of the cloud worker's dispatch access. It starts no jobs and calls no models.

- **Install:** back up `/opt/paperclip/services/`, copy the files to the paths above, then `systemctl daemon-reload` and `systemctl enable --now paperclip-cloud-schedule-list.timer`. Start the service once and check both files.
- **Activate:** register the listed jobs first, then add `"listing": true` and `"maxGapMinutes": 1560` to the `checker` of `hermes-cloud-cron-jobs` or `openclaw-cloud-cron-jobs`. Until then the checker does not read the file.
- **Undo:** `systemctl disable --now paperclip-cloud-schedule-list.timer`, and remove `listing` and set `maxGapMinutes` back to `"unknown"` on those records.

The PC list (`pc/scripts/schedule-list/`) is not uploaded or read by the checker yet.

## Completion evidence deployment

Stage the same parser revision beside every consumer before updating any of them: the PC adapters folder, `/opt/paperclip/services/` for the sweeper, and `/opt/paperclip/worker/adapters/` for the VM cloud worker's copy of the run helper, which imports it from its own folder. The repository fallback is not an installation path. Check both hashes against the release file, run `node --test deployment-layout.test.mjs` from the repository root, and check staged imports on each target. Preserve prior versions as a matched rollback set. Do not activate a partial install or treat the layout test as proof of live checkout provenance.

## Paperclip proven-close

The sweeper reports eligible blocked issues and holds their automatic close with
`atomic_close_unavailable` when no higher-priority hold applies. Neither
`--apply-usage-retry` nor `--apply` enables an automatic close in this revision.
An invocation without `--daemon` or an apply flag previews actions and prints a warning.

The status-only automation guard requires current assignee ACK, assignment-scoped
proof, a recorded stall in that assignment, and no open children. After checking
the board's terminal decisions, it re-reads the issue immediately before forwarding
the PATCH. Paperclip's `expectedStatusVersion` supports backlog-to-todo only.
The PATCH remains unconditional: an issue or its evidence can change after the
last relevant read. Keep scheduled proven-close on hold until Paperclip can enforce
the close preconditions atomically.

The board owns any future activation. After atomic closure is available and tested,
save a dated copy of `/etc/systemd/system/paperclip-sweeper.service` before changing
its `ExecStart`. Apply the supported activation setting, reload systemd, and verify
the effective command and a controlled eligible closure. To undo, restore the saved
unit and reload systemd as one rollback operation, then verify the original command.

## Paperclip VM emergency stops

The [VM relay](docs/hub-estop-relay.md) checks the public global stop every 60 seconds. Individual stops need the existing hub token file, company ID and either the private guard socket or an authorised Paperclip operator credential. The socket lets the relay check the company roster and pause agents without giving it an operator key. Only Josh can lift an individual stop or resume an agent. Without the token file setting the relay checks the global stop only.

**Outage policy.** The first failed poll starts the clock. At the first failed poll ten minutes or more later, the relay stops **all VM jobs**. This includes outages and failures of the configured authenticated read. Five consecutive failures trigger a warning. An explicitly corrupt stop list stops everyone immediately. A fresh confirmed clear can release the relay's marker once outstanding individual stops are accounted for. See the [relay runbook](docs/hub-estop-relay.md) for wiring and recovery checks.

## OpenClaw PC node ESTOP guard (merged to this repository; install status not verified here)

Closes the "OpenClaw PC node" gap in the ai-rules ESTOP table (`HOOKS.md`) for the Windows Browser node once installed. Until then that row stays "Pending".

| Repository path | Deployed path |
| --- | --- |
| `pc/openclaw/browsernode-estop-guard.cjs` | `C:\Users\joshs\Tools\OpenClaw\BrowserNode\estop-guard.cjs` |
| `pc/patches/openclaw-browsernode-supervisor-estop.patch` | applied to `C:\Users\joshs\Tools\OpenClaw\BrowserNode\supervisor.py` (local repo `C:\Users\joshs\Tools\OpenClaw`, `git apply`) |

- **What it does:** the supervisor starts the node with `--require estop-guard.cjs` (forwarded by the OpenClaw launcher to the worker). The guard wraps the `ws` WebSocket the gateway client uses. Each `node.invoke.request` frame (every exec, file, dir, browser, screen and canvas action the gateway routes to this node) first runs `node C:\Users\joshs\ai-rules\scripts\estop.mjs check --json` (the shared parser; `HERMES_ESTOP_CHECK_SCRIPT` overrides the path, `HERMES_ESTOP_PATH` the ESTOP file). Exit 0 passes the frame unchanged (no stop, released or lapsed). Exit 10 (active) or 3 (corrupt), or a missing script, refuses it. A crash, timeout or unclear result is asked once more (10 s for the first try, 30 s for both) and then refused. When refused: the gateway gets `node.invoke.result` `ok:false`, code `ESTOP_ACTIVE`, and the node host sees a renamed, ignored frame with the same `seq`. If the guard cannot attach it exits (code 78). If `estop-guard.cjs` is missing, the patched supervisor does not start the worker (`node_estop_guard_missing`). Both paths fail closed.
- **Install (an agent does this once Josh has approved that guard change in his exact words, 24 Dec 2026 rule: back up the supervisor and any existing guard first, note the one-step undo, verify, and record it in the ledger; pick a quiet moment, outside 21:00-07:00 AWST per [daily-rhythm.md](docs/daily-rhythm.md)):** copy the guard to the deployed path, `git apply` the patch in `C:\Users\joshs\Tools\OpenClaw`, then restart the **OpenClaw Windows Browser** task the way `BrowserNode/README.md` describes. Check for a fresh `node_heartbeat_attached` in `supervisor.log`, and that a harmless shell command still runs. Undo: restore the backed-up `supervisor.py`, remove `estop-guard.cjs`, and restart the task. After that, change the ai-rules `HOOKS.md` OpenClaw row to cover the Windows Browser node.
- **Not covered:** the WinUI Tray / Store companion node (**Windows Node (JOSH)**, `OpenClawTray`, MCP `:8765`) is a separate compiled app and has no equivalent hook here. The hosted gateway (`openclaw_hosted`) and its own tools are also not covered. Node actions already running when a stop is set keep running; only new invokes are refused.
- **Tests:** `node --test pc/openclaw/test-browsernode-estop-guard.mjs`. ESTOP files are temp files only. The real-parser cases need ai-rules `scripts/estop.mjs` and are skipped without it.

## Human status decisions are final for agents (JOSA-804, 19 Dec 2026)

A board user cancelled JOSA-804 with a comment; the comment woke the assigned agent, Paperclip core moved
the issue to `in_progress` for that run, and the run report set it back to `blocked`. Three layers now stop this:

- **Guard proxy** (`vm/services/paperclip-guard-proxy.mjs`): a non-board key (agent or automation) cannot change
  the `status` of a `cancelled`/`done` issue, cannot override a board user's latest `cancelled`/`done` decision
  (read from the issue activity with the board key), and cannot check out a `cancelled`/`done` issue.
  G31 agent reopen is built but OFF by default: Paperclip has no conditional status write, so the owner-decision
  check cannot be atomic with the reopen. With `PAPERCLIP_GUARD_AGENT_REOPEN=1` an agent key may move a
  `cancelled`/`done` issue back to `backlog`, `todo`, `in_progress` or `in_review` when the PATCH carries a non-empty
  `reason` (or `reopenReason`) field (a `comment` alone does not count); the issue is re-read last and must be
  unchanged, and a human cancelled/done decision that lands during the write is restored with the board key. Leave it
  off until the upstream transition can be made conditional. Closing still needs the `[PROOF]` checks.
  Attachment uploads (G32): plain text files (strict UTF-8) and multipart text parts are scanned (text and file names)
  with the shared secret and patient filters and forwarded untouched. A PDF passes only if all its text
  could be read (`paperclip-pdf-parser.mjs`: standard fonts and encodings, Flate and ASCII85 streams, no images, forms or
  attachments) and the filters find nothing. Text that may be hidden (white, clipped, covered, off the page) is still
  screened, and the page is screened again without it; the scanner does not prove what a reader sees. Names or numbers
  written one character at a time are refused; answer boxes, option lists and weekday headers are not. Everything else
  that cannot be read is refused, as are patient details and secrets, all with 422. `PAPERCLIP_GUARD_UPLOADS=0` restores the blanket
  refusal; there is no name-only exception for unreadable files. Status-change refusals are HTTP 409
  `status_change_refused` with a `reason` and are logged. If the issue or its activity cannot be read, the status
  change is refused (fail closed for `status` only); comment-only PATCHes still go through. Board keys are unaffected.
- **Run reports** (`pc/adapters/paperclip-run-helper.mjs` `reportRunResult`): before writing `blocked`, `done` or
  `in_review`, the adapter reads the issue activity. If a board user's latest status decision is `cancelled`/`done`,
  or a board user changed the status after the run started, the result is posted as a comment only. A server or
  network error on the activity read blocks only the `blocked` write; a 401/403/404 leaves the check to the proxy.
- **Comment wakes**: waking the assignee on a comment, and moving a cancelled issue to `in_progress` for that run,
  is Paperclip core behaviour, not code in this repository. The lease sidecar already admits only `todo` issues
  (legacy claims) or `in_progress` server-created runs, so it never checks out a cancelled/done issue itself; the
  two layers above keep the human's decision. A core-reopened issue can still be left `in_progress` until a
  board user or the sweeper tidies it.

## Import exclusions

Runtime state, credentials, logs, databases, backups and host-specific code are outside this snapshot. Some tracked scripts contain host-specific settings; review those settings before sharing or deploying a copy. The proxy still uses its installed vendor dependency. This list is kept in line with `AGENTS.md`: do not import excluded host-specific scripts unless explicitly approved.

The deployment table includes the tracked Hermes Cloud adapter. The following source paths were omitted because they refer to private infrastructure. Each was checked absent from the repository on 19 Dec 2026.

- `pc/bridges/cf-worker/src/index.js`
- `pc/bridges/notion-to-hermes-cloud.py`
- `pc/bridges/paperclip-board-review.py`
- `pc/bridges/paperclip-notion-sync.py`
- `pc/bridges/task-reminders.py`
- `pc/bridges/test_notion_to_hermes_cloud.py`
- `pc/bridges/test_paperclip_board_review.py`
- `pc/bridges/test_task_reminders.py`
- `pc/bridges/test-hermes-cloud-delegation.ps1`
- `pc/bridges/verify-hermes-cloud-ceo.ps1`
- `pc/scripts/ensure-oauth-origin-patch.mjs`
- `pc/scripts/paperclip-broadcast.mjs`
- `pc/scripts/paperclip-status.ps1`
- `pc/scripts/paperclip-watchdog.ps1`
- `pc/scripts/patch-common.mjs`
- `pc/scripts/test-paperclip-broadcast.mjs`
- `pc/scripts/test-paperclip-watchdog-alerts.ps1`
- `pc/scripts/verify-all.mjs`

`pc/adapters/run-hermes-cloud.mjs` was on this list but is in the repository (and in the table above), so it is no longer excluded. `pc/bridges/test_paperclip_notion_sync.py` is present but loads `paperclip-notion-sync.py`, which is excluded, so it cannot run from a clean checkout.

## Retired components

Crosswalk is retired (15 Dec 2026; relay and OpenClaw connector removed 18 Dec 2026). `pc/bridges/crosswalk-to-paperclip.py` was removed from this repository. Paperclip holds tasks, discussion, Deferred and Lessons. The `crosswalk_task_id` column in `bridge_state.py` is unused and left in place to avoid a schema migration. The old Telegram `remote_ask` / `/admin yes` approval route is retired; since 19 Dec 2026 (JOSA-993), verified Telegram owner approvals go through `ai-rules` `channel_approval.py` (numeric ID allowlist), on hosts where its adapter is installed, while ESTOP release and agent resume remain owner-only. `telegram_task` in the orphan reconciler only captures Josh's `Task:` messages.

## Model switchboard (F201)

To change which model does which job, edit `pc/adapters/model-switchboard.json`. It lists, per adapter (`claude`, `codex`, `grok`), the `default` model, the `light` model used for review and read-only runs, and for `claude` the `subagent` model. The change takes effect on the next run after the PC copy is updated (copy `model-switchboard.json` and `model-switchboard.mjs` next to the `run-*.mjs` files). Copy `model-switchboard.mjs` to the PC with or before the `run-*.mjs` files, because they import it and a missing `.mjs` crashes the adapter; a missing `.json` is safe. Order of precedence: an explicit `--model` flag, then the existing env overrides (for example `PAPERCLIP_CLAUDE_MODEL`), then the file, then the built-in defaults. If the file is missing or invalid the adapters log one warning and use the built-in defaults, so a bad edit never stops a run. Set `PAPERCLIP_MODEL_SWITCHBOARD` to use a file at another path.
