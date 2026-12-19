# GitHub App switch for agents — 19 Dec 2026

Private detail for the public ai-rules ledger entries EE-20261219-150636ae and EE-20261219-152741r5.
No keys or tokens are recorded here.

## Identity
- App: "BigSimmo agents", bot login `bigsimmo-agents[bot]`, bot user id 370986807.
- Commit identity for agent work, if wanted: `bigsimmo-agents[bot] <370986807+bigsimmo-agents[bot]@users.noreply.github.com>` (not set anywhere yet: no clean per-agent git config exists on the PC).
- Private key: 1Password "Agent API Keys" vault, item "GitHub App – agents" (field `credential`). It is stored there with spaces instead of line breaks; every install re-wraps it to 64-character PEM lines.
- Helper: ai-rules `scripts/github-app-token.mjs` (`check`, `token`, `credential`). Wrapper: `scripts/gh-agent.mjs` (PR 612), which refuses raw `gh api` writes and token-printing commands (auth, alias, extension, config, --show-token).

## PC (approved by josh: card 14:50 AWST, "ok please unblock" 14:59, card 15:16 "Yes, merge and point agents")
- Key: `%USERPROFILE%\.ssh\agents\github-app-agents.pem`, ACL joshs only.
- Global git: `credential.https://github.com.helper` = "" then `!node C:/Users/joshs/ai-rules/scripts/github-app-token.mjs credential`. Gist and other hosts unchanged. josh's own gh login is kept for admin.
- gh shim folder `%USERPROFILE%\.agent-bin` (`gh.cmd`, `gh`), first on PATH for agents only:
  - Hermes: `%LOCALAPPDATA%\hermes\gateway-service\Hermes_Gateway.vbs` (live at next gateway restart; the 15:27 restart was refused by a HealthWA catch-up lock).
  - OpenClaw node: `%USERPROFILE%\Tools\OpenClaw\Integrations\openclaw.cmd`.
  - Paperclip adapters: `%USERPROFILE%\.paperclip\adapters\spawn-wrapper.mjs` (env PATH).
  - Codex: `%USERPROFILE%\.codex\config.toml` `[shell_environment_policy.set] PATH` (static snapshot of the 19 Dec Windows PATH; refresh if tools are installed later).
  - Limit: the shim only catches gh run through a shell; a program that launches gh.exe directly still uses josh's login.
- Backups and undo: `%USERPROFILE%\Backups\claude-work\github-app-switch-20261219\` (git config, gh hosts, ruleset JSONs, launcher copies under `agents\`). Undo per file: copy it back.
- Verification: helper `check` ok (19 repos); test branch push actor `bigsimmo-agents[bot]`; test PR BigSimmo/openclaw-pc-integrations#3 opened and closed through the wrapper, author `app/bigsimmo-agents`.

## Rulesets ("default-branch-safety", rules: deletion, non_fast_forward, pull_request with 0 approvals, plus checks)
- agent-estate 29208850: GitGuardian Security Checks.
- openclaw-hermes-config-backups 29208843: GitGuardian Security Checks, rehearsal.
- openclaw-pc-integrations 29208791: GitGuardian Security Checks, python.
- hermes-agent 29208782: no required checks.
- ward-flow-backup 29208814: not changed yet (first read failed on a loop-built API path, not a Ward rule).
- Undo: PUT the saved JSON from the PC backup folder.

## Hermes Cloud (approved: "yes cloud hosts", 15:38 AWST)
- Key fetched by the host itself with its own 1Password service access, stored at `/opt/data/.ssh/agents/github-app-agents.pem` (mode 600).
- Scripts in `/opt/data/ai-rules-scripts/`. `/opt/data/bin/gh` now runs gh-agent (real gh at `/opt/data/libexec/gh`). Global git credential helper switched to the app.
- Not changed: `GH_TOKEN` and `GITHUB_TOKEN` in `/opt/data/.env` (other Hermes tools may read them). Revoke that PAT once nothing else needs it.
- Backups and undo: `/opt/data/Backups/github-app-switch-20261219/` (`gh.wrapper`, `env.bak`, `gitconfig.txt`).

## Paperclip VM
- No change: no gh, no GitHub token in its configs or services; ai-rules is pulled anonymously.

## Guard findings (fixed or noted)
- The PC host hook's pre-check read the raw JSON payload, where a line break is the two characters `\n`, so a gh command on its own line skipped the boundary check. Fixed by ai-rules PR 619 (escapes read in pairs; raw and converted text both tested).
- The hook refuses every raw `gh api` write from Claude shells whatever the token, with a message that says "Ward" even for other repos. Typed gh commands pass.

## Hermes Cloud token move (19 Dec 2026, 16:40 AWST; josh: "please can you go ahead and fix and unblock for me")
- `/opt/data/bin/pr-engine` is now a small launcher: it fetches an app token, then runs the real engine (`/opt/data/libexec/pr-engine.py`, unchanged copy of ai-rules `tools/pr_engine.py`) with the real gh. Verified: `pr-engine sweep --json` ok. If pr-engine is ever redeployed over that path, re-add the launcher.
- GitHub skill helper `skills/software-development/github/scripts/gh-env.sh` now prefers an app token (API check 200). A skill-hub update may overwrite it.
- `/opt/data/.env`: GH_TOKEN and GITHUB_TOKEN lines commented out ("retired 2026-12-19"); added GITHUB_APP_ID, GITHUB_APP_INSTALLATION_ID, GITHUB_APP_PRIVATE_KEY_PATH (Hermes skills hub supports app auth natively).
- Gateway restarted via s6 (`/command/s6-svc -r /run/hermes-service/gateway-default`); new processes carry the app settings and no old token. No other file under /opt/data or /root holds the old token. It is not josh's PC gh login token.
- Backups: `/opt/data/Backups/github-app-switch-20261219/` (`pr-engine.orig`, `gh-env.sh.orig`, `env.bak2`). Undo: copy each back, then restart the gateway the same way.
- Old token: safe for josh to revoke; nothing reads it now.
