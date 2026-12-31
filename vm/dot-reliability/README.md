# Dot reliability fixes (21 Dec 2026)

Josh's decision card "Apply all three" and "make auto-renewal for Dot". Root causes and evidence: project notes (dot-connection).

| Piece | Installed at | State | Undo |
| --- | --- | --- | --- |
| `dot-subscription-keepalive.sh` + `.service` + `.timer` | `/opt/paperclip/services/`, `/etc/systemd/system/` | LIVE 21 Dec 17:28 AWST, hourly | `systemctl disable --now dot-subscription-keepalive.timer`, remove files |
| `ensure-dot-accept-window-patch.mjs` (10 -> 30 min accept window) | `/opt/paperclip/patches/` | Applied to runtime `dot.js`; live only after the next `paperclip.service` restart. Paperclip also runs this patch at every start, as its own user. After any Paperclip version change, confirm it with `--check`. | Restore `/root/audit-fix-backups/dot-accept-window/dot.js.*`, restart |
| `vm/services/paperclip-dot-reoffer.*` (re-offer missed offers x3, release stalled accepted runs) | `/opt/paperclip/services/`, `/etc/systemd/system/` | NOT installed. Install after review: copy files, run once WITHOUT `--apply` (dry run) and check the log, then enable the timer. | `systemctl disable --now paperclip-dot-reoffer.timer` |

Unverified until the dry run: the run feed's exact field names (`errorCode`, `issueId`) and that a board comment wakes Dot with a fresh offer.
