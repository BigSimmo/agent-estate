# Guard proxy: install, check, undo

_Last updated: 2026-12-27 by an agent. Last checked: 2027-01-01 by Claude (partly: live install)._

Use this for every change to `vm/services/paperclip-guard-proxy.mjs` or a file it imports (`paperclip-phi.mjs`, `filter-switches.mjs`,
`paperclip-ops-common.mjs`, `paperclip-me-cache.mjs`, `paperclip-upload-scan.mjs`, `paperclip-pdf-parser.mjs`,
`vendor/`). Install every imported file the change needs before the restart: the proxy will not start if one is missing.
Before restarting, check the staged copy loads: `node -e "import('/opt/paperclip/services/paperclip-guard-proxy.mjs')"` must exit without an error.

On 20 December 2026 a new body check refused Claude's sign-in renewals and the web login. Nobody noticed until saved
sign-ins ran out about three hours later. The sign-in check below shows that straight away.

1. Merge the PR with checks green, an independent review of the exact head and josh's exact words for that change (24 Dec 2026).
2. On the VM, copy the live file to `<file>.bak-<change>-<date>`, then install the reviewed file with the same owner and mode.
3. Restart: `sudo systemctl restart paperclip-guard-proxy`.
4. Check sign-ins: `node check-signin-passes.mjs` (source: `vm/scripts/`). It sends made-up credentials. All lines must say `PASS`.
   Exit code 2 means ESTOP is on: don't undo, run it again once Josh clears the stop.
5. If it exits 1, undo at once: copy the backup back and restart.
6. Confirm one real renewal: within the next few hours the Paperclip log shows `POST /mcp/oauth/token 200`. If the change
   touched sign-in, ask Josh to sign in once on the web.

## Staged `vendor/` files and filter-switch scope

`paperclip-guard-proxy.mjs` requires `/opt/paperclip/services/vendor/patient-filter.mjs` (and adjacent `sensitive-patterns.json`, exact byte-for-byte copies of `pc/worker/vendor/`) and fails closed at startup with `[paperclip-guard-proxy] FATAL (fail-closed): Missing required ./vendor/patient-filter.mjs` if absent — it never falls back to a weaker filter or skips screening.

`paperclip_upload_scan` being `false` (default, Josh #12, 23 Dec 2026) does **not** turn off all Paperclip PHI/secret checks:

| Surface | Switch | Effect when `paperclip_upload_scan` is `false` |
| --- | --- | --- |
| Attachment uploads (`isUpload`) | `paperclip_upload_scan` | Skips `scanUploadBody` **only** for a verified allowlisted own agent (`x-paperclip-upload-scanned: disabled`). Non-own and unverified callers are still scanned. |
| Refusal/audit log text (`logTextIsSensitive`) | *(none — always on)* | Still runs `checkSecrets`, `checkPaperclipPhi`, and `redactObjectPatientData`; fails closed to `[redacted]` on error. |
| MCP `tools/call` & REST `POST`/`PATCH`/`PUT` (`applyItem8RoutePolicy`) | `paperclip_privacy_filter` / `paperclip_secret_filter` / `outbound_secret_filter` | Unaffected by `paperclip_upload_scan`; core secrets/identifiers and unverified-caller restrictions remain enforced. |
