# Shared rules digest

Some agents cannot load the ai-rules repo: Dot, Claude Duet and the cloud Grok bot. They all read Paperclip. This small service copies the current shared rules (`core.md`) into one Paperclip document called `shared-rules`, every 30 minutes, so those agents can read the latest rules each run.

## What it does

- Reads the receipt the rules pull writes (`/var/lib/ai-rules-cloud/receipt.json`) and `core.md` from the install folder (`/opt/ai-rules`).
- Refuses to write if the receipt is missing, unreadable or not a successful install (`status` of `installed` or `unchanged`), or if `core.md` is missing or empty. It exits 2 and changes nothing.
- Writes a short header (source commit, install time, "read and follow", "say so if older than 2 days"), a hidden `rules-sha` marker, then `core.md` unchanged.
- If the marker already matches, it does nothing. After a write it reads the document back and fails (exit 1) if the marker is not there.
- `--dry-run` prints the body and writes nothing.

Code: `vm/services/paperclip-rules-digest.mjs`. Tests: `node --test vm/services/paperclip-rules-digest.test.mjs`.

## Install on the VM

Do this only when Josh approves. Back up first.

1. Back up: `sudo cp -a /opt/paperclip/services /opt/paperclip/services.bak-$(date +%F)`.
2. Copy `paperclip-rules-digest.mjs`, `.service` and `.timer` into `/opt/paperclip/services/` and `/etc/systemd/system/`.
3. Add `PAPERCLIP_RULES_ISSUE_ID=<JOSA-id>` to `/etc/paperclip/paperclip.env`. Optional: `PAPERCLIP_RULES_WRITER_KEY` (otherwise `PAPERCLIP_SWEEPER_WRITER_KEY` is used), `RULES_DIR`, `RULES_RECEIPT`, `PAPERCLIP_RULES_BASE_URL` (default `http://127.0.0.1:3101`, loopback).
4. Test: `node /opt/paperclip/services/paperclip-rules-digest.mjs --dry-run`, then enable: `sudo systemctl daemon-reload && sudo systemctl enable --now paperclip-rules-digest.timer`.

**One-step undo:** `sudo systemctl disable --now paperclip-rules-digest.timer`. The document stays as it was; nothing else depends on it.

## Create the standing issue

In Paperclip, create an issue titled **Shared rules (read every run)** in project **Agent Ops**. Put its id (for example `JOSA-123`) in `PAPERCLIP_RULES_ISSUE_ID`. The service creates the `shared-rules` document on its first run.

## Tell the agents

Add this one line to each agent's standing instructions:

> At the start of every run, read the Paperclip document shared-rules on issue <JOSA-id> and follow it; if it is missing or more than 2 days old, say so and continue under your last known rules.

Needed for: Dot, Claude Duet and the cloud Grok bot. Optional for Paperclip-run agents. Pasting the line into the Duet, Grok and Dot settings is Josh's step.
