# Backup retention policy

_Last updated: 2026-12-19 by Claude. Last checked: 2027-01-01 by Claude (partly: live clean-up runs)._

Status: draft, 19 Dec 2026. It fits the central hub design: hosts send backups to
Cloudflare storage (R2), and one cloud job copies a dated, encrypted set to
Google Drive / System. Deletions under this policy need josh's exact words until
he approves the policy itself. After that, the hub job applies it.

> Google Drive is exempt: owner rule 19 Dec 2026 (P49) says anything saved in Drive is kept. This policy prunes PC and R2 copies only and never deletes or trashes a Drive file. The PC pruner refuses a Drive path.

## What to keep

| Backup | Where | Keep |
|---|---|---|
| Daily service backups (Hermes Cloud, Paperclip, Edge Hub) | R2, plus the Drive copy | 7 daily, 4 weekly (Sunday), 3 monthly (1st) |
| Weekly host backups (OpenClaw Cloud, BrowserNode, estate kit) | R2, plus the Drive copy | 4 weekly, 3 monthly |
| Code bundles (Ward Flow, repository bundles) | Drive | 4 weekly, 3 monthly; GitHub already holds the history |
| Diagnostics and logs | Wherever they are made | 30 days |

## Rules that override the table

1. Never remove the newest copy that passed a restore drill, even when the
   table would.
2. Keep only one copy of exact duplicates (same name, size and SHA-256),
   and keep the oldest upload.
3. Never delete a checksum file while its backup exists. A checksum file
   whose backup is missing is listed for review, not deleted.
4. Do not commit encrypted backups to git repositories. Git history keeps
   every copy, so the repository only grows. Existing repositories are
   frozen as they are and are not rewritten.
5. Before any delete, write a list (path, size, SHA-256, rule applied) to the
   Paperclip task. Delete only what is on that list, then record the result.
6. Do not delete anything while a restore drill is running or has failed for
   that service.

## Restore proof

Each service is restored once a month into an isolated copy, with no live
connections or real credentials. It counts only when it reaches a health
check. The result (date, level reached, evidence) goes on the Paperclip task
and the dashboard's "last restore test" tile. Levels: 1 found + checksum,
2 decrypts, 3 extracts complete, 4 starts in isolation, 5 health check and
counts match.
