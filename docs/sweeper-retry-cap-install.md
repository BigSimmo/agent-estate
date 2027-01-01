# Sweeper retry cap (I87): install, dry run, undo

The sweeper's retry-cap pass (`runRetryCapPass` in `vm/services/paperclip-sweeper.mjs`) blocks a task that has had 3 or more "disposition repair exhausted" system notices in 24 hours. The first trial was too heavy and too aggressive, so it now ships **report-only** and cheap.

## What changed

| Setting | Default | Meaning |
| --- | --- | --- |
| `PAPERCLIP_RETRY_CAP` | `report` | `report`: writes nothing, lists candidates in the sweep report (`retryCap.candidates`, `retryCap.count`). `apply`: blocks tasks. `off`: no reads, no writes. Any other value is `report`. |
| `PAPERCLIP_RETRY_CAP_MAX_PER_RUN` | `3` | In `apply` mode, at most this many tasks are blocked per run. The rest are listed as held (`per_run_cap`) and picked up by later runs. |
| `PAPERCLIP_RETRY_CAP_BUDGET_MS` | `45000` | The pass stops reading when this much time is spent (`retryCap.timeBudgetHit`). |

Cost bounds (no extra listing calls): only tasks updated in the last 24 hours are considered; at most 40 comment reads per run (`retryCap.readLimitHit`); comments the sweeper already read earlier in the same sweep are reused (`retryCap.cacheHits`). A sweeper `--dry-run` never writes, even with `PAPERCLIP_RETRY_CAP=apply`.

When it blocks a task, the marker comment records the status it had: `[retry-cap I87] prior_status=in_progress ...`. The undo reads that.

After that block (and after Paperclip's own "press Retry" repair-exhaustion comment), `runRetryRecoverPass` closes the task if the whole assignment already has accepted completion evidence; otherwise it re-queues the assignee on a back-off (2 h, then 6 h, then 12 h, at most 3 times) instead of leaving the task blocked forever. A later named blocker is left blocked. Clinical, waiting-on-Josh, locked and ESTOP tasks stay held. Install `paperclip-friction-recover.mjs` beside the sweeper.

## Files to install

The sweeper imports the modules below (full import closure of `paperclip-sweeper.mjs` at this commit). PR 270 itself added no new import, and `paperclip-ops-common.mjs` was not changed by it. The first deploy still stopped on a second file, so the safe rule is: **compare every file below with the VM and copy each one that differs or is missing**. Do not copy only the sweeper.

| File (in `vm/services/`, installed to `/opt/paperclip/services/`) | sha256 |
| --- | --- |
| `paperclip-automation-checker.mjs` | `a41a15868ba5b1b3e57c62a5ef3ec01f7651ec56db5ac697a8e68a9f865e993b` |
| `paperclip-b10-gate.mjs` | `440aac685ec4ea9422af9edd99af8f4815792c00a6f48811a844dc64bcb644ee` |
| `paperclip-completion-evidence.mjs` | `60ec0417cfd71523a007160c48bc6497d52f86cd01e7e34270d859dddd6f1526` |
| `paperclip-discipline.mjs` | `190bace1e100ad21db7962268a8ef7ae29c5e148d96e5bd298a5cd2e342b02be` |
| `paperclip-freshness.mjs` | `48dca68a2067ea3974388e0bed266b2c4c56ec94480a36b848e856218b05bc60` |
| `paperclip-ops-common.mjs` | `d8a66d21fdd0290903c46140c5fe95b2ba46d4626c9d000116e1ae235860833a` |
| `paperclip-phi.mjs` | `71390e9971e6842c48b73a797190992e5adc37a46a86606b44922ad2db8b75ce` |
| `paperclip-shadow.mjs` | `2e645c6a62f85ff3989e0b74a4747e0c6e5c15281ae8527d51baa0393f3e6ca1` |
| `paperclip-spend-meter.mjs` | `ce9f6a08efd2db531be0b24f9b9dccd2c4089e3131baa5ef6be137846efa337d` |
| `paperclip-spend-readers.mjs` | `cd2a3d02a69f9471880b3468a3d4fb4d491205b6716336961b88a005a782c174` |
| `paperclip-sweeper.mjs` | `5f7be4bc422c33148d89a6b242cd267fee9d17113be724a78e1068fac237aae3` |

The hashes are of the files at the commit that merges this document; confirm with `sha256sum vm/services/<file>` in the repo checkout you copy from. On the VM, list the files that differ:

```
cd /opt/paperclip/services
for f in paperclip-sweeper.mjs paperclip-automation-checker.mjs paperclip-b10-gate.mjs paperclip-completion-evidence.mjs paperclip-discipline.mjs paperclip-freshness.mjs paperclip-ops-common.mjs paperclip-phi.mjs paperclip-shadow.mjs paperclip-spend-meter.mjs paperclip-spend-readers.mjs; do
  printf '%s ' "$f"; sha256sum "$f" 2>/dev/null | cut -d' ' -f1 || echo MISSING
done
```

**Later versions need one more file.** This table is for the version named above. Since 23 December 2026 `paperclip-phi.mjs` also imports `filter-switches.mjs`: install that first, or the sweeper will not start. Take the current list from `README.md`.

Compare each line with the table. Anything different, or `MISSING`, must be copied in the same step.

## Get a dry-run count (writes nothing)

After the files are in place, with the default `report` mode and a one-shot dry run:

```
sudo -u paperclip-auto bash -c 'set -a; . /etc/paperclip/paperclip.env; set +a; PAPERCLIP_RETRY_CAP=report node /opt/paperclip/services/paperclip-sweeper.mjs --dry-run' 2>&1 | grep -o '"retryCap":{[^}]*}'
```

(Use the same environment file the sweeper's systemd unit loads.) The output shows `mode`, `count` (candidates), `candidates` (identifiers), `scanned`, `commentReads`, `readLimitHit` and `timeBudgetHit`. The pass itself is bounded to about 45 seconds; time the whole run once (`time ...`) before trusting it on a 5-minute timer.

To count without installing anything, run the same command from a repo checkout copy of `vm/services/` in a scratch directory.

## Install

1. Back up: `sudo cp -a /opt/paperclip/services /opt/paperclip/services.bak-$(date +%F)`.
2. Copy every differing file from the table (not just the sweeper).
3. Smoke test the imports before the timer picks them up: `sudo -u paperclip-auto node --input-type=module -e "await import('/opt/paperclip/services/paperclip-sweeper.mjs')"`. It must print nothing and exit 0.
4. Leave `PAPERCLIP_RETRY_CAP` unset (it defaults to `report`), run the dry-run count above, and look at the candidates. Only if Josh wants tasks blocked, set `PAPERCLIP_RETRY_CAP=apply` in the sweeper's environment file and restart that unit. Start with the default of 3 per run.

## Undo

- **Stop the cap writing:** set `PAPERCLIP_RETRY_CAP=off` (or remove the line to return to `report`) and restart the sweeper unit. Tasks already blocked stay blocked until the next step.
- **Unblock what it blocked:** the sweeper finds blocked tasks carrying the `[retry-cap I87]` comment and sets each back to the `prior_status` written in it. Dry run first (lists only), then `--apply`:

```
sudo -u paperclip-auto bash -c 'set -a; . /etc/paperclip/paperclip.env; set +a; node /opt/paperclip/services/paperclip-sweeper.mjs --retry-cap-undo'
sudo -u paperclip-auto bash -c 'set -a; . /etc/paperclip/paperclip.env; set +a; node /opt/paperclip/services/paperclip-sweeper.mjs --retry-cap-undo --apply'
```

  `--apply` needs the writer key (`PAPERCLIP_SWEEPER_WRITER_KEY`), stops if ESTOP is active, and posts one `[retry-cap I87 undo]` comment per task. It skips tasks that are no longer blocked, are execution-locked, have no valid `prior_status` (for example blocked by the first trial, whose comment did not record it), or were already undone; those are listed under `held`. It never runs any other sweep step and never pings the healthcheck. An undone task is not capped again (the marker comment stays).
- **Roll back the code:** restore `/opt/paperclip/services.bak-<date>`.

Tests: `node --test vm/services/paperclip-sweeper.test.mjs`.

## Read-only tasks without a reviewer (Josh, 1 Jan 2027, 23:08 AWST)

"Agents may close finished read-only checks and reviews without another reviewer, except clinical, patient and emergency stop tasks."

- A task counts when it is marked `read_only=true` or labelled `read-only`, has no reviewer or review stage of its own, and shows no clinical, patient, emergency stop, private or Josh mark (`closesWithoutReviewer`).
- If such a task parks for a reviewer only because the reply had no proof line, `runMissingProofPass` closes it when the agent's newest reply says it is finished and carries valid proof, or asks the agent once. A newer comment from anyone, a reply that asks for a review, or a waiting approval leaves it on the usual review path. Proof is still required, and the emergency stop still pauses every write.
- `paperclip-freshness.mjs` waits three hours before adding a reviewer, so a task whose agent never answers is not left stuck.
- **Install:** `paperclip-friction-recover.mjs` and `paperclip-freshness.mjs` together, after comparing both with the live copies. **Undo:** put both saved copies back. No data changes shape.
