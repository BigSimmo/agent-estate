# Guard proxy: install, check, undo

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
