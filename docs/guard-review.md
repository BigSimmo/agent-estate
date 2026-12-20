# guard-review status check

`.github/workflows/guard-review.yml` posts a commit status named `guard-review` on every PR head.

- **success** when no guard file changed, or an independent `REVIEW: APPROVE <exact head sha>` exists.
- **failure** otherwise. A new push changes the head sha, so the check fails again until re-approved.

How to approve: the PR body declares `AUTHOR-AGENT: <name>`. A different agent comments `REVIEW: APPROVE <head sha>` and, on its own line, `REVIEWER: <name>` (must differ from the author agent). The comment author must be OWNER, MEMBER or COLLABORATOR. A formal GitHub review in state APPROVED on the exact head sha from a different login also counts. A comment from a different GitHub login than the PR author needs no declarations.

The guard-file list lives in `tools/guard-review/guard-review.config.json`. The workflow runs the script from the default branch only and never runs PR code.

Tests: `node --test tools/guard-review/guard-review.test.mjs`.

Making `guard-review` a required status check is a ruleset change for the owner.

Re-evaluation triggers: PR opened/synchronized/reopened/edited, approval comments created, edited or **deleted**, and formal reviews submitted or dismissed. Review events run through `guard-review-review-events.yml` and then `workflow_run`, because a `pull_request_review` run on a fork PR has a read-only token. Each evaluation first posts `pending` for the head, so a failed re-evaluation never leaves an old `success` standing. Workflow trigger changes only take effect once on the default branch.
