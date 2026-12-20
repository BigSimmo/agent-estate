# Agent self-update with canary (F118)

`agent-self-update.mjs` checks each agent CLI (claude, codex, gemini/antigravity, grok, openclaw, hermes) against its latest version, updates ONE canary first, health-checks it (version + a no-op run command), and only continues if it is healthy. Serial only, so it respects the PC CPU ceiling. Default is a dry run.

Install: nothing to install. Write a config (see the header of the script: per agent `versionCmd`, `latestCmd`, `updateCmd`, `rollbackCmd` with `{prev}`, `healthCmd`, all as argv arrays) and set `canary`.
Dry run: `node agent-self-update.mjs --config cfg.json`
Apply: `node agent-self-update.mjs --config cfg.json --apply --max-agents 2 --report report.json`
The report records before/after versions and a rollback command per agent. A failed canary is rolled back and the rest are held.
Undo: run the `rollback` command shown for that agent in the report.
Tests: `node --test pc/scripts/agent-self-update.test.mjs`.
