# Weekly Agent Performance & Value Scorecard (`pc/scripts/agent_scorecard/`)

**Mode:** **Read-only reporting CLI** (pure Python stdlib, zero ML dependencies, zero live mutations, self-contained HTML with zero external CDNs/fonts/JS).

## What it produces
From sanitised Paperclip + GitHub JSON/JSONL exports (`paperclip_agents.json`, `paperclip_issues.jsonl`, `github_prs.jsonl`):
- `scorecard_data.json` — per-agent completion rate, blocked ratio, cycle times, PR review rounds, retry proxy, composite score, and 95% bootstrap CIs (agents with `n < 5` flagged `insufficient_n=true`; missing fields such as token counts marked `unavailable_in_export`, never fabricated).
- `scorecard_report.md` — five-second summary + ranked Markdown table + honest data-gap notes.
- `scorecard_report.html` — single-file self-contained interactive visual report (inline SVG CI bars + weekly sparkline + sortable table, zero external URLs).
- `sha256_manifest.json` — SHA-256 digests and byte sizes.

## Usage
```powershell
python -B pc\scripts\agent_scorecard\scorecard.py --self-test
python -B pc\scripts\agent_scorecard\scorecard.py --input-dir path\to\sanitised --out-dir path\to\out --bootstraps 4000
python -B -m unittest pc.scripts.agent_scorecard.test_scorecard
```

## Rollback
One step: `git revert <merge-sha>` (or close the PR before merge). Zero cron/scheduled tasks or live services are modified.
