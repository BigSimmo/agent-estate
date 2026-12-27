<!-- BEGIN:shared-browser-use-cloud (added 2026-12-06 by Grok Bot at Josh's request) -->
## Shared browser (Browser Use Cloud)
- One shared cloud browser for every agent: profile `josh-shared` (id `38acbc2e-fe4e-4e8a-8208-14789d43a39a`) on Browser Use account joshsimpson@outlook.com.au (project `cac11730`). Key: `C:\Users\joshs\.config\browser-harness\auth.json` (read by the tools only; never open, print or copy it).
- Tools: `bu-session` (start/status/stop/list/stop-all/test; `title <id> --url URL` reads a page) or `browser-use` CLI / its MCP server `browser-use --cli-mcp` (`start_remote_daemon("name", profileName="josh-shared")` then `stop_remote_daemon()` with no arguments). Hermes broker stays the fallback.
- Start -> work -> ALWAYS stop (stopping saves cookies and ends billing). One browser at a time unless parallel work is truly needed; check `bu-session list` shows none left running.
- liveUrl, cdpUrl and keys are secrets: never paste them in chat, logs, memory, PRs or posts. Only Josh gets the live link (add `&fit=1` for his phone) so he can watch or take over.
- Logins: 1Password via `opVaultId` on V4 runs (read-only service account; never Personal vault). Pause for 2FA, passkeys, payments and consent screens as usual.
- Spend: no weekly cap; account credit is the ceiling (check `bu-session whoami`); report when it drops under US$2. Keep tests to cents.
<!-- END:shared-browser-use-cloud -->
