# Estate GitOps: Core VM Units, Drift Check, and Deploy-and-Record

This runbook covers the GitOps templates and tooling for the `paperclip-cloud` VM:

- **Templates (F6):** [../vm/systemd/](../vm/systemd/), [../vm/cloudflared/config.yml.example](../vm/cloudflared/config.yml.example), and [../vm/env/](../vm/env/).
- **Capture & drift check (F7):** [../vm/scripts/capture-live-config.sh](../vm/scripts/capture-live-config.sh) and [../vm/scripts/drift-check.mjs](../vm/scripts/drift-check.mjs).
- **Deploy & record (F8):** [../vm/scripts/deploy-and-record.sh](../vm/scripts/deploy-and-record.sh).

> **Live-confirmation status:** Templates were reconstructed from repository evidence because read-only SSH to `paperclip-cloud` failed (IAP returned `4033` not authorized; direct TCP:22 failed). Every live-only setting is marked `# NEEDS-LIVE-CONFIRMATION` and contains **zero secrets**.

## 1. Capture live VM config (secret-safe)

Run on the VM in dry-run mode first (the default writes nothing):

```sh
bash vm/scripts/capture-live-config.sh --root / --out /tmp/paperclip-capture
```

Review the listed units and counts, then capture redacted copies:

```sh
bash vm/scripts/capture-live-config.sh --root / --out /tmp/paperclip-capture --apply
```

What gets captured and redacted. Everything works from a safe list: what the script does not recognise is removed, not kept. Still read the output before you commit it.

- `/etc/systemd/system/{paperclip*.service,paperclip*.timer,cloudflared.service}` (and matching `*.d/*.conf` drop-ins): joins continued lines, drops comments and removes settings that are not on the safe list (for example `SetCredential=`). `Environment=` values follow the env-file rule below. In `Exec*=` lines only program paths, flags, small numbers and loopback addresses stay; other words, other web addresses and whatever follows a secret-named flag become `<REDACTED>`.
- `/etc/paperclip/*.env` -> `env/*.env.example`: clears every variable matching `TOKEN|KEY|SECRET|PASSWORD|PASS|AUTH|CREDENTIAL|URL|DSN|WEBHOOK|CLIENT_ID|COOKIE|PRIVATE|CERT|BEARER|SIGNATURE|SALT|PEPPER|PWD` (or the whole word `PAT`, `PIN`, `OTP` or `PSK`) and any non-safe string; preserves numeric WIP/port values, safe mode flags, loopback hosts, and `/var/lib|opt|etc|run/paperclip*` paths.
- `/etc/cloudflared/config.{yml,yaml}` -> `cloudflared/config.<ext>.example`: keeps only a short list of known-safe keys, each with a value of the expected shape (`credentials-file` path only, loopback services only), and never copies `*.json` credentials.

Never commit raw `/etc/paperclip/*.env` or `/etc/cloudflared/*.json` files.

## 2. Reconcile `# NEEDS-LIVE-CONFIRMATION`

Compare `/tmp/paperclip-capture` against the checked-in templates and update every `# NEEDS-LIVE-CONFIRMATION` entry. Remove each marker, the one in the header comment included, once its line is confirmed: `deploy-and-record.sh` refuses a file that still has one.

- **`paperclip.service`**: confirm `User`/`Group`, Node 24 binary path, `OnFailure=paperclip-alert@%n.service`, and which `ensure-*` patch scripts are wired into `ExecStartPre`. Never make `paperclip.service` depend on `paperclip-lease-sidecar.service` (see [paperclip-cloud-worker-runbook.md](paperclip-cloud-worker-runbook.md)).
- **`paperclip-lease-sidecar.env.example`**: live overrides recorded in [money-and-limits.md](money-and-limits.md) are `PAPERCLIP_PC_GLOBAL_WIP=4` and `PAPERCLIP_PROJECT_WIP=4` (code defaults in `vm/services/paperclip-lease-sidecar.mjs` are `2` and `2`). Confirm current live values.
- **`paperclip-sweeper.timer`**: confirm whether the live cadence is `30min` (per `README.md`, 26 Dec 2026) or `5min` (per `docs/automation-register.json`).
- **`paperclip-watchdog.service` / `.timer`**: the watchdog executable is not checked into this repo; confirm its live path and confirm it refreshes `/var/lib/paperclip-control/status.json` within 15 minutes (`vm/scripts/run-staging-qa.sh`).
- **`vm/cloudflared/config.yml.example`**: confirm whether `paperclip.joshsimpson.me` routes to `http://127.0.0.1:3101` (guard proxy) or Caddy — never expose `:3100` directly.

## 3. Generate manifest and enable nightly drift check

Generate the deterministic SHA-256 manifest from the reviewed checkout (`vm/services/*.mjs`, `vm/worker/*.mjs`, `vm/systemd/*`, excluding `*.test.mjs`, plus the units and `*.d/*.conf` drop-ins under `vm/services`, `vm/worker/systemd` and `vm/scripts`):

```sh
node vm/scripts/drift-check.mjs --generate-manifest --root . --out /opt/paperclip/estate-manifest.json
```

Two kinds of file sit in a separate `copies` list, which the drift check reads and `deploy-and-record.sh` ignores: the patient filter (`pc/worker/vendor/` -> `/opt/paperclip/services/vendor/`) and the worker's copy of `paperclip-lease-client.mjs`.

Run a check manually (exits `1` when drift is found with `--fail-on-drift`, and `2` when it could not check, for example because the manifest is empty):

```sh
node vm/scripts/drift-check.mjs --check --manifest /opt/paperclip/estate-manifest.json --live-root / --fail-on-drift --json
```

To enable nightly drift reporting to Edge Hub (`POST /api/checkin`, schema matching `vm/worker/hub-checkin.mjs`, secret-free counters only, `note <= 200` chars):

1. Install `vm/scripts/drift-check.mjs` to `/opt/paperclip/scripts/drift-check.mjs`.
2. Create `/etc/paperclip/paperclip-drift-check.env` (`0640 root:paperclip-auto`) with `EDGE_HUB_CHECKIN_URL` and `EDGE_HUB_CHECKIN_KEY_FILE=/run/paperclip-secrets/edge-hub-checkin.key`.
3. Install `vm/systemd/paperclip-drift-check.service` and `vm/systemd/paperclip-drift-check.timer` to `/etc/systemd/system/`.
4. Enable: `sudo systemctl daemon-reload && sudo systemctl enable --now paperclip-drift-check.timer`.

Drift classifications: `identical`, `drifted`, `live_only`, `missing_live`. `live_only` includes any added drop-in for a Paperclip or cloudflared unit, or for every service at once (`service.d/`). `/opt/paperclip/worker/cloud-intake.mjs` comes from ai-rules, so it shows as `live_only` where it is installed.

## 4. Deploy and record

Use `deploy-and-record.sh` instead of ad-hoc copying. Dry-run is the default and makes no changes:

```sh
bash vm/scripts/deploy-and-record.sh \
  --commit <full-40-char-sha> \
  --files vm/services/example.mjs \
  --verify-cmd "node --input-type=module -e \"await import('/opt/paperclip/services/example.mjs')\"" \
  --record-github
```

Add `--apply` to back up overwritten files to a timestamped directory under `/root/audit-fix-backups/deploy-and-record/`, install atomically, run syntax + `--verify-cmd` checks, and (only after verification passes) record a `production` GitHub deployment with `required_contexts: []` per [record-deploy.md](record-deploy.md).

- **Unconfirmed templates:** a file that still contains `NEEDS-LIVE-CONFIRMATION` is refused, in a dry run too.
- **Manifest paths:** `--manifest` may only send a file to the place this script itself maps it to; anything else is refused.
- **Guard / safety file gate & activation:** the guard proxy, everything it imports (such as `filter-switches.mjs` and `paperclip-ops-common.mjs`), and any guard, emergency-stop, approval or patient-filter file, unit or drop-in are refused unless both `--confirm-guard-approval` and `--activate-cmd <cmd>` (e.g. `sudo systemctl restart paperclip-guard-proxy`) are passed after completing the approvals and checks in [guard-proxy-install.md](guard-proxy-install.md). `--activate-cmd` runs after installation and before `--verify-cmd` / `check-signin-passes.mjs` (so checks hit the newly installed version), and re-runs with `DEPLOY_PHASE=rollback` / `DEPLOY_PHASE=undo` if files are restored.
- **Systemd unit mapping:** `.service`/`.timer`/`.socket` units and their `*.d/*.conf` drop-ins under `vm/services/`, `vm/worker/systemd/` and `vm/scripts/` (as well as `vm/systemd/`) map to `/etc/systemd/system/`. Unexpected nested unit paths or non-unit files under `vm/worker/systemd/` fail closed.
- **Owner and mode:** a replaced file keeps the live file's owner, group and mode, and so does a rollback or undo.
- **Emergency stop on:** if the sign-in check exits `2`, sign-ins could not be checked. The files stay installed, nothing is recorded as a success, and the script exits `3`. Don't undo; run the check again once Josh clears the stop.
- **Automatic rollback:** if installation, hash checking, syntax checking, activation, `--verify-cmd`, or sign-in checks fail, the script restores every backed-up file, removes newly added files, reactivates the restored version (when `--activate-cmd` had started), and records no GitHub deployment.
- **One-step undo:** each run prints its exact undo command (`bash vm/scripts/deploy-and-record.sh --undo <backup-dir>`, including `--activate-cmd` when used).
