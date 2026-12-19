# JOSA-888: review-only shell guard

This directory contains a patch against the upstream rules checkout, not an installed hook or an estate runtime change. Apply only in an isolated rules checkout for review. The patch contains source and synthetic test fixtures only.

- Deny environment value enumeration before the Claude shell tool runs, including when a pipeline tries to filter or redact its output. Keep presence-only checks and normal `env NAME=value command` launchers available.
- Keep leak-alarm reporting limited to paths and variable names. Its existing output boundary already excludes values; the patch adds a regression test for suffixed key names rather than changing the alarm or rewriting transcripts.

Focused checks in the isolated rules checkout: `node --test test-shell-secret-print-hook.mjs` and `python -I tools/leak-alarm/leak_alarm.py --test`. Independent reviewer: claude-cli. Do not merge or deploy under this issue.
