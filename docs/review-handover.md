# Review handover

**Do not deploy this revision yet.** The sweeper lacks a transactional review writer. In write mode this proposal refuses mutations with `atomic_review_write_unavailable`. A server implementation must check issue identity, assignment, version, commit, policy, outstanding comments, recovery, runs, leases and destination eligibility including quota and capacity in the same transaction as each mutation. Reject conflicts and re-evaluate on the next sweep. The simulated writer in tests does not establish this production guarantee.

`vm/services/paperclip-review-handover.mjs` runs inside the 5-minute sweeper. When a reviewer does not start, dies or runs out of time, it stops that run and gives the job to one other agent, once. It records verdicts on the task so they cannot be lost. It never posts to GitHub, approves or merges.

Merging this repository installs nothing. Once installed it only reports, until `SWEEPER_REVIEW_HANDOVER=on`.

## Asking for a review

Use one full commit throughout the description, including the verdict template. A recovery blocker, active recovery action or uncleared monitor holds the job. Reconcile the original dispatch before retrying.

Create one Paperclip task per review. The older router and the 24-hour cadence leave these tasks alone.

- **Labels:** `kind=review`, `handover=auto`, `author=<author agent>`, `head=<full 40-character commit>`. For the short second check also `round=2`. There is no round three.
- **Description:** start with `[hermes-cloud-only]` for Hermes Cloud, or its adapter may send the job to the PC. Name the repository and the same full commit, say what a mistake could harm, and say how to open the code. If the commit changes, change the label and the text together; a job whose text does not name its commit is not run.
- **Ask for this answer, at the first column, on the task:** `VERDICT <full commit>: APPROVE` or `VERDICT <full commit>: CHANGES`, with every must-fix listed in one go. A reviewer that cannot open the change writes `CANNOT-REVIEW: <why>` and the job moves straight away.
- **Limits:** `only=<agent>` or `private=true` stops a job from ever moving. Text that mentions private code, patient information or PC-only work does the same. `pc=ok` lets the PC reviewer be chosen. `size=small` lets OpenClaw Cloud be chosen, because its long answers can be lost.

## Reviews without the labels

A review task without these labels is only ever closed, never moved: when its assigned agent posts a verdict at the start of a line for the exact commit named in the task. A clinical task, or one waiting on Josh, is always left for Josh.

## What it does

| Seen | Action |
| --- | --- |
| No start within 30 minutes (longer or shorter limits per agent are in `REVIEWERS`) | Stop the run, prove it ended, look once more for a verdict, take the job off that reviewer, check it all again, then assign the next one |
| The old run restarts during the move | Stop it. If it won't stop, nobody is assigned; the next sweep carries on, and an hour's wait is reported once |
| Run ended with no verdict | Same, after 10 minutes' grace |
| Moved once already | Keep it where it is, label it `handover=stuck`, alert once |
| Nobody on the usual reviewer list | Hold until a listed reviewer meets the route and capacity limits |
| Approval from the replaced reviewer | Does not count |
| A fault the replaced reviewer found in the same commit | Still counts, and is recorded even if the replacement never answers or nobody is free |
| Agent list, run feed or worker leases unreadable | Change nothing |

Silence is never an approval. To move a job by hand, change the assignee first and comment afterwards: a comment can wake the old agent, which then blocks the move.

## Install

1. Back up `paperclip-sweeper.mjs` from the live folder. Stop if it differs from the version this change was built on.
2. Copy `paperclip-review-handover.mjs` first, then `paperclip-sweeper.mjs`. The sweeper imports the new file, so the other order breaks it.
3. Check the import and do one dry run, as in [sweeper-retry-cap-install.md](sweeper-retry-cap-install.md).
4. Leave the mode at `report` for a day and read `reviewHandover` in the sweeper's report. Then set `SWEEPER_REVIEW_HANDOVER=on`.

## Undo

Set `SWEEPER_REVIEW_HANDOVER=off`. To remove it completely, restore the saved `paperclip-sweeper.mjs`, then delete the new file. Jobs already moved stay with their new reviewer.

Tests: `node --test vm/services/paperclip-review-handover.test.mjs`.
