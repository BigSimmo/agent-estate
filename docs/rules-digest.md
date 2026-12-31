# Shared rules digest

_Last updated: 2026-12-20 by Claude. Last checked: 2027-01-01 by Claude (partly: live install)._

Some agents cannot load the ai-rules repo: Dot, Claude Duet and the cloud Grok bot. They all read Paperclip. This small service copies the current shared rules (`core.md`) into one Paperclip document called `shared-rules`, every 30 minutes, so those agents can read the latest rules each run.

## What it does

- Reads the receipt the rules pull writes (`/var/lib/ai-rules-cloud/receipt.json`) and `core.md` from the install folder (`/opt/ai-rules`).
- Refuses to write (exit 2, nothing changed) if the receipt is missing, unreadable or not a successful install (`status` of `installed` or `unchanged`), if `core.md` is missing or empty, if the sha256 of `core.md` on disk differs from the one the receipt records for `core.md` (an install in progress, or a rollback), or if the receipt's `checked_utc` is missing or more than 2 hours old (`RULES_MAX_CHECK_AGE_MIN` overrides; it means the rules pull timer may be dead).
- Finishes normally and writes nothing while a new rules version is still on its 30-minute trial (`waiting-canary`), as long as the receipt was checked within those 2 hours. An overdue trial (`waiting-canary-overdue`) is still refused.
- Writes a short header (source commit, installed time, checked time, "read and follow", "say so if the checked time is more than 1 day old"), a hidden `<!-- rules-sha256: ... -->` marker (the `core.md` hash), then `core.md` unchanged.
- It does nothing if the marker matches and the stored checked time is within 12 hours of the receipt's. Otherwise it rewrites, so the page is refreshed at least twice a day without writing every 30 minutes. After a write it reads the document back and fails (exit 1) if the marker is not there.
- `--dry-run` prints the body and writes nothing.

Code: `vm/services/paperclip-rules-digest.mjs`. Tests: `node --test vm/services/paperclip-rules-digest.test.mjs`.

## Install on the VM

Do this only when Josh approves. Back up first.

1. Back up: `sudo cp -a /opt/paperclip/services /opt/paperclip/services.bak-$(date +%F)`.
2. Copy `paperclip-rules-digest.mjs`, `.service` and `.timer` into `/opt/paperclip/services/` and `/etc/systemd/system/`.
3. Add `PAPERCLIP_RULES_ISSUE_ID=<JOSA-id>` to `/etc/paperclip/paperclip.env`. Optional: `PAPERCLIP_RULES_WRITER_KEY` (otherwise `PAPERCLIP_SWEEPER_WRITER_KEY` is used), `RULES_DIR`, `RULES_RECEIPT`, `PAPERCLIP_RULES_BASE_URL` (default `http://127.0.0.1:3101`, loopback).
4. Test with the service's own user and environment. The env file is readable only by root and is loaded by systemd, so `sudo -u paperclip-auto` can't source it; run the dry run as a temporary unit instead: `sudo systemd-run --pipe --wait --collect -p User=paperclip-auto -p EnvironmentFile=/etc/paperclip/paperclip.env /usr/bin/node /opt/paperclip/services/paperclip-rules-digest.mjs --dry-run`. Then enable: `sudo systemctl daemon-reload && sudo systemctl enable --now paperclip-rules-digest.timer`.

**One-step undo:** `sudo systemctl disable --now paperclip-rules-digest.timer`. The document stays as it was; nothing else depends on it.

## Create the standing issue

In Paperclip, create an issue titled **Shared rules (read every run)** in project **Agent Ops**. Put its id (for example `JOSA-123`) in `PAPERCLIP_RULES_ISSUE_ID`. Live: JOSA-1361, installed 20 Dec 2026. The service creates the `shared-rules` document on its first run.

## Tell the agents

Add this one line to each agent's standing instructions:

> At the start of every run, read the Paperclip document shared-rules on issue <JOSA-id> and follow it; if it is missing or its 'checked' time is more than 1 day old, say so and continue under your last known rules.

Needed for: Dot, Claude Duet and the cloud Grok bot. Optional for Paperclip-run agents. Pasting the line into the Duet, Grok and Dot settings is Josh's step.
