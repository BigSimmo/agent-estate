# guard-review status check

`.github/workflows/guard-review.yml` posts a commit status named `guard-review` on every PR head.

- **success** when an independent `REVIEW: APPROVE <exact head sha>` exists. With `"scope": "guard"` a PR that changes no guard file also passes.
- **Scope.** `"scope": "guard"` (risk-based review, josh, 21 Dec 2026: "only require a review for high risk PRs to prevent this backlog"): only PRs touching a high-risk path in the config (guards, ESTOP, patient filter/PHI, clinical, privacy, keys/secrets/tokens, approvals, deploy/install, auth, workflows, `AGENTS.md`) need that approval; every other PR passes this check once the PR body declares `AUTHOR-AGENT: <name>` and that agent comments `SELF-REVIEW: PASS <full head sha>` with a `REVIEWER: <same name>` line from the author's login; a trusted `REVIEW: CHANGES` holds it until a later independent approval. PR body edits re-run the check through the `PR body edited` workflow. A column-0 `RISK: high` line in the PR body or any trusted comment (author or reviewer) makes any PR need the approval, for risk that lives in behaviour rather than paths (deleting branches, live reassignment); nothing lowers it. `"scope": "all"` (20 Dec to 21 Dec 2026) made every PR need it and built a review backlog. Authors listed in `exemptAuthors` (real GitHub bot accounts, type Bot, only) are exempt unless they change a guard file. Why: on 20 Dec, 116 of 326 merged PRs across the estate had no approval on their head before merge, because every agent merges as the one BigSimmo login and nothing checked.
- **failure** otherwise. A new push changes the head sha, so the check fails again until re-approved.

How to approve: the PR body declares `AUTHOR-AGENT: <name>`. A different agent comments `REVIEW: APPROVE <head sha>` and, on its own line, `REVIEWER: <name>` (must differ from the author agent). The comment author must be OWNER, MEMBER or COLLABORATOR. A formal GitHub review in state APPROVED on the exact head sha from a different login also counts. A comment from a different GitHub login than the PR author needs no declarations.

Strict format (20 Dec 2026): the approval line must be exactly `REVIEW: APPROVE <full 40-character head sha>`, starting at the first column, with nothing after the sha. Short shas, indented or quoted lines and conditional text ("if tests pass") do not count. A later trusted comment with a line starting `REVIEW: CHANGES` cancels every approval posted before it; a fresh approval after it counts again. A PR with no author login needs the declarations even from another login, and an API listing over 3,000 items fails closed.

Triggers: `pull_request_target` (push/open/edit), `issue_comment` (created, edited, deleted, so removing an approval re-evaluates) and a 15-minute `schedule` that re-scans every open PR. There is deliberately no `pull_request_review` trigger: that event runs the workflow file from the PR head, so a PR could rewrite the workflow and post its own success. Formal APPROVED reviews still count; they are picked up at the next comment, push or scheduled scan. Each evaluation first posts `pending`, then success/failure; if the evaluation errors it posts `failure` so a stale success cannot survive.

Limit: any workflow in a same-repo PR can post a status with the same name, so this is an accident guard (like ai-rules' honour names), not a forgery guard; the schedule re-posts the real result.

The guard-file list lives in `tools/guard-review/guard-review.config.json`. The workflow runs the script from the default branch only and never runs PR code.

Tests: `node --test tools/guard-review/guard-review.test.mjs`.

Making `guard-review` a required status check is a ruleset change for the owner.
