# Browser Use Cloud (`josh-shared`)

_Last updated: 2027-01-01 by Claude. Last checked: 2027-01-01 by Claude (partly: the PC copy)._

## Repository snapshot

The live installation is `C:\Users\joshs\Tools\browser-use-shared`. The live copy remains the source of truth; deployment from this repository is not wired. This directory is a snapshot, not an installation mechanism.

Shared Browser Use Cloud CLI and MCP tooling for autonomous public/non-sensitive web workflows with 1Password integration and phone-optimised human handover.

## What Is Installed

- **Shared profile:** `josh-shared` (`38acbc2e-fe4e-4e8a-8208-14789d43a39a`) on Browser Use Cloud, persisting cookies across Josh's local and cloud agent fleet.
- **Shared CLI (`bu-session` / `bu_session.py`):** Stdlib-only Python CLI (`bu-session.cmd` on `PATH`) with `bu_autonomy` (10 autonomous subcommands), `bu_v4_extras` (integration onboarding, cloud network-policy guardrails, workspaces, presigned uploads, and session queue/cost controls), and `bu_doctor` (read-only diagnostics) extensions.
- **MCP server (`browser-use --cli-mcp`):** Configured across Antigravity, Codex, Claude Code, Grok / `grok-headless`, and Gemini CLI with `BROWSER_USE_NO_UPDATE_CHECK=1` and `BH_OPEN_LIVE_URL=0`.
- **Cloud-only MCP wrapper (`bu_mcp_wrapper.py`):** Wraps `browser-use --cli-mcp` for every client that has the `browser-use` MCP so `browser_exec` runs only on an explicitly started cloud session and never touches local Chrome; it never auto-provisions or recreates a session.
- **Unattended Grok launcher:** `grok-headless.cmd` (`GROK_HOME=~/Tools/browser-use-shared/grok-headless`).
- **Skill (`browser-use-cloud/SKILL.md`):** Synced byte-for-byte across 7 local client skill roots (Antigravity, Codex, Grok, Claude Code, Grok Headless, Hermes Local, OpenClaw Local), verified by `bu-session doctor`.

> **Hard lines:** Public/non-sensitive sites and synthetic data only (never WA Health, banks, `my.gov.au`, webmail, `1password.com`, or patient data; `start`, `title`, and `act goto` fail closed on sensitive origins and non-`http(s)` URLs). Never attach to personal Chrome/Edge or port `9222`. Never print, log, or save `liveUrl`, `live_url_phone`, `phone_card`, `cdpUrl`, API keys, cookies, or passwords.

> **Per-agent profiles (F168):** set `BU_AGENT_ID` (or `--agent-id`) to use your own `josh-agent-<id>` profile instead of `josh-shared`. See [agent-browser-profiles.md](agent-browser-profiles.md); the shared fallback stays ON by default (`BU_AGENT_PROFILE_COMPAT_SHARED`).

> **Multi-agent safety rule:** Sibling agents share `josh-shared` concurrently. **NEVER run `bu-session stop-all`** when sibling agents may be active on `josh-shared` — track and stop ONLY your own `browser_id` (`bu-session stop <id>` or `stop_remote_daemon()`). Use `bu-session stop-mine` only to clean up sessions started on this PC.

## Fleet Coverage Matrix

| Client / Runtime | Browser Use Access | `SKILL.md` Root | Config / Notes |
| --- | --- | --- | --- |
| **Antigravity** (IDE & `agy`) | `browser-use` MCP (via `bu_mcp_wrapper.py`), `agentvault` MCP, `bu-session` CLI | `~/.gemini/config/skills/browser-use-cloud/SKILL.md` | `~/.gemini/config/mcp_config.json`; requires a separate explicitly authorised and budgeted `start_remote_daemon` (`au` proxy + `networkPolicyId`); never auto-starts |
| **Codex** | `browser-use` MCP (via `bu_mcp_wrapper.py`), `agentvault` MCP, `bu-session` CLI | `~/.agents/skills/browser-use-cloud/SKILL.md` | `~/.codex/config.toml`; checked by `bu-session doctor` |
| **Claude Code** | `browser-use` MCP (via `bu_mcp_wrapper.py`), `agentvault` MCP, `bu-session` CLI | `~/.claude/skills/browser-use-cloud/SKILL.md` | `~/.claude.json`; checked by `bu-session doctor` |
| **Grok / `grok-headless`** | `browser-use` MCP (via `bu_mcp_wrapper.py`) + `bu-session` CLI (`agentvault` in `~/.grok` only) | `~/.grok/skills/browser-use-cloud/SKILL.md` and `grok-headless/skills/browser-use-cloud/SKILL.md` | Interactive `~/.grok/config.toml`; unattended `grok-headless.cmd` (`grok-headless/config.toml`) isolates to `browser-use` (no `agentvault`) |
| **Hermes Local** | `browser-use` MCP (via `bu_mcp_wrapper.py`), `bu-session` CLI on `PATH`, `agentvault` MCP, local Hermes browser broker fallback | `~/AppData/Local/hermes/skills/josh-ops/browser-use-cloud/SKILL.md` | `~/.hermes` (`AppData\Local\hermes\config.yaml`) shares `josh-shared` cookies and silent CredMan `agentvault` / Rung 4 tooling |
| **OpenClaw Local** | `bu-session` CLI on `PATH` (no `browser-use` MCP entry in `openclaw.json`) | `~/.openclaw-windows-browser/skills/browser-use-cloud/SKILL.md` | Uses `bu-session` CLI for `josh-shared` alongside its isolated `.openclaw-windows-browser` profile |
| **Cloud Hermes / OpenClaw Cloud** | Browser Use Cloud API (`josh-shared` profile/account); Cloud Hermes can also run `bu-session` via tailnet SSH (`pc '...'`) | Managed in cloud workspace | Same `josh-shared` profile (`38acbc2e-fe4e-4e8a-8208-14789d43a39a`), ahead of Hostinger Chromium |
| **Gemini CLI** | **Deprecated (Google free-tier blocked):** MCP configured via `bu_mcp_wrapper.py` + `agentvault` | Uses Antigravity skill root (`~/.gemini/config/skills/...`) | `~/.gemini/settings.json` passes `bu-session doctor`, but Google blocks `free-tier` auth (`IneligibleTierError` / `UNSUPPORTED_CLIENT`, redirecting to Antigravity) |
| **ChatGPT / Dot** | **PC relay only:** No direct local MCP or CLI access | N/A (PC-relayed) | Reaches PC `bu-session` / `josh-shared` through its guarded PC relay (`dots-mode` / Codex Desktop link + optional Cloudflare Access service-token door; the Crosswalk fallback was retired 15 Dec 2026) |

## Quick Command Reference (`bu-session`)

| Command | Purpose |
| --- | --- |
| `bu-session preflight [--max-active 8] [--min-usd 0.50]` | Zero-spend multi-agent pre-flight check (`spend-hold.json`, balance, active concurrency cap); exits `1` if blocked |
| `bu-session start [--minutes 30] [--url URL] [--proxy au\|us\|none] [--record] [--network-policy ID\|--no-network-policy] [--show-live]` | Start a `josh-shared` cloud browser session (auto-applies cached cloud blocklist `networkPolicyId`, no proxy unless `--proxy` is given, fails closed on sensitive URLs) |
| `bu-session start --phone [--minutes 15] [--url URL] [--width W] [--height H]` | Start in mobile viewport (`430x844` default) for phone takeover |
| `bu-session snapshot <id> [--max-items 60]` | Single-call DOM/AX inspection (`needs_human`, headings, alerts, buttons, links, inputs) |
| `bu-session act <id> <action> [flags]` | Autonomous actions: `goto`, `click`, `type`, `press`, `scroll`, `wait-for`, `dismiss-banners`, `back`, `reload` |
| `bu-session tabs <id>` | List open `page` tabs (URL query/fragment stripped) |
| `bu-session switch-tab <id> <target>` | Switch active tab by 0-based index or target ID prefix |
| `bu-session screenshot <id> --out <path> [--full] [--allow-auth-screen]` | Capture PNG screenshot (refuses password/OTP screens by default) |
| `bu-session downloads <id> [--save-dir <dir>]` | List or safely save browser downloads (path-traversal protected) |
| `bu-session page <id>` | Read active tab `url`, `title`, and `readyState` via CDP |
| `bu-session title <id> [--url URL]` | Navigate CDP target and read document title (sensitive-origin protected) |
| `bu-session needs-login <id>` | Read-only check for password, OTP/2FA, CAPTCHA, or auth URL |
| `bu-session fill-login <id> [--submit]` | Blind-fill login from `BU_FILL_USERNAME` / `BU_FILL_PASSWORD` env vars only |
| `bu-session fill-code <id> [--submit]` | Fill the current agent-vault authenticator (TOTP) code from `BU_FILL_CODE` env only, on ordinary sites matching `BU_FILL_CODE_SITE`; `BU_CODE_FILL=off` disables |
| `bu-session resize <id> --mode phone\|desktop [--width W] [--height H]` | Switch active viewport between phone and desktop |
| `bu-session handover <id> [--site TEXT] [--action TEXT] [--no-prep] [--extend-to N]` | Return a private adaptive viewer for phone or desktop. Use `--mode desktop` to request desktop layout. |
| `bu-session wait-handover <id> [--timeout 300] [--poll 4]` | Wait for Hand back when the card reports `handback=button`. Direct provider links retain the older login check. |
| `bu-session resume <id> [--keep-phone] [--max-items 60]` | One-call post-takeover handback: restores desktop viewport, checks login state, and returns `snapshot` |
| `bu-session v4-run --task TEXT [--vault ID\|--no-vault] [--item ID --domains D1,D2] [--fields F1,F2] [--alias-prefix P] [--allowed-domains D1,D2] [--model M] [--agentmail] [--output-schema JSON\|@PATH] [--max-cost USD] [--keep-alive SEC] [--session-id ID] [--workspace-id ID] [--attach-file ID] [--judge] [--record] [--wait]` | Launch a hosted Browser Use V4 autonomous run (defaults to `gpt-6-luna`; supports per-item 1Password `secretBindings`, structured JSON output, AgentMail inbox, spend cap, workspace files, network policy, and recording) |
| `bu-session integrations-search [QUERY] [--limit N] [--connected-only]` | Search Browser Use Cloud's 2,156 available integrations or filter connected providers |
| `bu-session connect <provider>` / `integration-status <provider>` | Check or generate an OAuth connect URL for any of Browser Use Cloud's 2,156 integrations |
| `bu-session network-policy-ensure` / `network-policy-list` | Provision and cache `"josh-hard-lines-blocklist"` server-side on Browser Use Cloud (blocks WA Health, banks, gov portals, `1password.com`, webmail) |
| `bu-session workspace-list` / `workspace-create` / `workspace-upload <wid> --file PATH` | Manage Cloud Workspaces and upload non-sensitive files safely via presigned PUT |
| `bu-session browser-upload <bid> --file PATH` | Browser presigned multipart upload endpoint (note: currently returns HTTP 404 on Browser Use Cloud prod; use `workspace-upload` + `v4-run --attach-file` instead) |
| `bu-session v4-events <run_id> [--limit 30]` | Inspect sanitized event trace for a hosted V4 run (strips URLs/tokens for self-diagnosis) |
| `bu-session proxy-set <bid> <au\|us\|none>` | Switch proxy region live on an active browser session without restarting |
| `bu-session session-queue <sid> --text TEXT` / `session-cost <sid>` / `session-cost-cap <sid> [--max-cost USD]` | Queue follow-up instructions into a warm V4 session (returns queue ID; verify via `session-cost`) or inspect/cap session spend |
| `bu-session v4-handover <run_id> [--site TEXT] [--action TEXT] [--no-prep]` | Produce a mobile `phone_card` for a hosted V4 run |
| `bu-session v4-status <run_id>` / `v4-stop <run_id>` | Inspect metadata or stop/cancel a V4 run |
| `bu-session doctor [--json]` | Run read-only health checks across cloud, MCP, 8 client configs (`BH_OPEN_LIVE_URL=0` and no `AGENTVAULT_AUTH=desktop` drift), 7 skill roots, `agentvault`, `network_policy`, and Rung 4 |
| `bu-session stop <id>` | Stop **your own** session, save cookies back to `josh-shared`, and end billing |
| `bu-session stop-mine [--owner OWNER] [--include-handover]` | Stop active browsers started on this PC (keeps handed-over sessions unless `--include-handover`) |
| `bu-session list [--all]` / `watch <id> [--grace 75]` | Inspect active/recent sessions or run detached pre-timeout cookie saver |
| `bu-session stop-all` | **DANGER — NEVER run when sibling agents may be active** (kills every active session on `josh-shared`) |
| `bu-session whoami` / `integrations` / `profile-ensure` / `status <id>` / `test` | Check credits, `_1password` integration, profile ID, session cost, or run smoke check |

## Grok Bot Autonomous Pattern & 1Password

1. **Pre-flight before launch:** Run `bu-session preflight` (zero spend) to confirm no spend hold, sufficient balance, and open concurrency slots before `start`.
2. **Inspect before acting:** Run `bu-session snapshot <id>` (or `browser_exec` AX tree) to see page structure, alerts, interactive elements, and `needs_human`.
3. **Clear friction safely:** Use `bu-session act <id> dismiss-banners` for cookie/newsletter modals (strictly skips OAuth, payment, delete, or sign-in buttons).
4. **Verify every step:** Use `act`, `tabs`, `switch-tab`, `screenshot`, and `downloads`, confirming state changes with `snapshot` or `page`.
5. **3-layer authentication:**
   - **Layer 1 (`josh-shared` cookies):** Check `needs-login <id>` or `snapshot <id>` first to reuse existing sessions.
   - **Layer 2a (Browser Use Cloud `_1password` plugin — PRIMARY for `Agent Browser Logins`, zero PC code):** Uses Browser Use Cloud's connected `_1password` plugin directly on `josh-shared` with per-item `secretBindings` (`bu-session v4-run --task "Open <url> and sign in using login_username and login_password" --item <26-char-item-id> --domains <host> [--fields username,password,one-time-password] --wait`) so credentials (and TOTP if stored) are applied server-side without any PC prompt and cookies save straight back to `josh-shared` (or `--vault <id>` for `<=20`-binding vaults with optional `--allowed-domains`; never `Personal`).
   - **Layer 2b (`agentvault` MCP + `fill-login` — silent service-account in-tab fallback, zero PC code):** For an already-open `josh-shared` login tab, run `agentvault` `find_login` -> `agentvault` `run` in default CredMan service-account mode (`OP_LOAD_DESKTOP_APP_SETTINGS=false`, never `AGENTVAULT_AUTH=desktop` for `Agent Browser Logins`) injecting `BU_FILL_USERNAME` and `BU_FILL_PASSWORD` into `bu-session fill-login <id> --submit`.
   - **Layer 2b-code (`agentvault` MCP + `fill-code` — authenticator code on ordinary sites, F169):** after `fill-login`, if the site asks for an authenticator code, run `agentvault` `run` injecting `{"BU_FILL_CODE": {"item": "<login>", "otp": true, "vault": "Agent Browser Logins"}}` plus `BU_FILL_CODE_SITE=<site host, e.g. example.com>` into `bu-session fill-code <id> --submit`. The code never appears in output; `act type` still refuses code fields. **Authenticator codes only.** SMS and email codes, banking, government (`.gov`, `.gov.au`, `.gov.uk`, `.mil`, `.health`, `health.wa.gov.au`, myGov, ATO, Centrelink, Medicare), health, webmail, payment/checkout and 1Password sites stay Josh's (use Layer 3). https only; the page host must equal `BU_FILL_CODE_SITE` or be a subdomain of it. Off switch: `BU_CODE_FILL=off` (default on). Undo: revert the PR or set the switch.
   - **Layer 3 (human handover)**. Pause input and run `bu-session handover <id> --site ... --action ...`. Send only the appropriate card privately to Josh. For `handback=button`, run `bu-session wait-handover <id>` until `resumed=true`, then `bu-session resume <id>` on the same tab. A timeout or disconnect does not return control. On a direct provider card wait for Josh’s reply. Stop only your own browser after the task.
   
The PC viewer uses the local Hermes control page, Python aiohttp and the existing owner-only phone link service. It runs on demand for up to an hour or the remaining session lifetime, whichever is shorter. Open the single-use link on the preferred device. Issue another handover to change devices. Use Fit after rotating or zooming. Keyboard opens live typing and masked paste. More contains address, forward, layout, zoom, scrolling and full screen where supported. The native local takeover has a separate floating Hand back window. 

6. **Rung 4 local PC fallback:** When a workflow requires local PC access (for example localhost), use `%LOCALAPPDATA%\hermes\pc-control\agent-browser-live.py start --manual-private` and send the Cloudflare-gated `https://browser.joshsimpson.me/p/8448/#t=<secret>` link in chat without logging it.

## Cloud-only MCP wrapper and session safety

- `bu_mcp_wrapper.py` wraps `browser-use --cli-mcp` across Antigravity (`~/.gemini/config/mcp_config.json`), Gemini CLI (`~/.gemini/settings.json`), Codex (`~/.codex/config.toml`), Claude Code (`~/.claude.json`), Grok (`~/.grok/config.toml`), `grok-headless`, and Hermes Local (`AppData\Local\hermes\config.yaml`). Every `browser_exec` runs on the `josh-shared` cloud browser with Perth AU proxy (`proxyCountryCode="au"`) and the cached `josh-hard-lines-blocklist` (`networkPolicyId`) applied automatically; an absent/ended session returns an error without allocating or replaying; start separately only with scoped spending approval, `use_my_chrome()` is refused, a screenshot with no browser fails fast, and a call with no reply in 150 s quarantines the owned session against further execution/allocation (one explicit stop of the known session remains possible after an unknown execution). A stop acknowledgment is not provider-confirmed termination; retain the exact session receipt and obtain external provider terminal evidence before using a fresh wrapper. The only exception is the browser-vault gate (`vm/verification/browser-vault-gate.mjs`) run with `--allow-paid-starts 2`: it makes its second start in a fresh wrapper after a stop acknowledgment alone. A client cancellation before dispatch sends no child operation; cancellation after dispatch is remapped to the exact child request and quarantines the uncertain outcome, with late responses discarded instead of replayed under a reused client ID (only a late start receipt is recorded, so the owned session can be stopped). A start slower than the child's 50 s reply stays locked until `browser_exec` with code `""` returns its receipt (it allocates nothing); then only the one owned stop is allowed. A cell's own Python traceback is a definite answer and does not quarantine. This wrapper guards against accidental starts and replays; it is not a sandbox, and code in a cell can deliberately get round it. This wrapper does not implement a persistent cross-process provider reconciliation or spending gate: explicit starts still require separate budget authorisation. The cloud-only child must exist; never fall back to the stock local-capable MCP.
- **12 connected Browser Use Cloud integrations & where they run:** `github`, `gmail`, `googlecalendar`, `googledrive`, `notion`, `outlook`, `supabase`, `_1password`, `browser_use`, `cloudflare_mcp`, `one_drive`, and `sentry`. Native `_1password` (`--item`/`--vault`) and `AgentMail` (`--agentmail`) run directly inside API `bu-session v4-run` (which now defaults to `gpt-6-luna`; pass `--model bu-ultrafast` for ultra-fast scrapes). The other 11 Composio OAuth integrations power Browser Use Cloud dashboard UI runs; for direct autonomous API actions from local coding agents, pair Browser Use Cloud with the client's own native MCP/CLI connectors (`gmail`, `gcalendar`, `gdrive`, `outlook-local`, `notion_notion`, `cloudflare`, `sentry_sentry`, `gh`, `agentvault`). (WA Health Draft-Only and confirm-before-send hard lines govern all mail/calendar actions.)
- **Transient API resilience (`bu_session.call`):** Automatically retries idempotent `GET` calls and `PATCH /api/v4/browsers/<id>` `stop` calls on HTTP `429`/`502`/`503`/`504` or network hiccups (`0.5s`, `1.5s` backoff); never retries `POST` creations or `4xx` errors.
- `bu-session start` prints no live URL unless `--phone` or `--show-live`; use `handover` to give Josh the link. `--minutes` is 1–240 (use 60+ when a handover is likely).
- `bu-session handover <id> --extend-to 60` reopens the same page in a fresh browser when fewer minutes remain (the API cannot extend a running browser).
- `bu-session stop-mine [--owner X] [--include-handover]` stops browsers this PC started (ledger `~/.config/browser-harness/bu-started.jsonl`); handed-over browsers are kept by default.
- A detached `bu_session.py watch <id>` stops each browser ~75 s before its timeout so cookies are saved (a browser that just times out does not save state).
