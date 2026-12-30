# Independent review through a shared GitHub App

Use this supervised procedure when an independent review is requested or required. It grants no permissions. A successful review belongs to one reviewer, one pull request and one exact commit. Repository checks, owner decisions and holds still apply.

## Select the reviewer

The same evidence standard applies to Dot, Codex, Hermes and every other authorised reviewer. Choose one available agent with the right repository access, expertise, data permissions and remaining quota. Check the actual author, contributors, aliases and delegated work. Exclude anyone who wrote or fixed the change. The publishing GitHub account must also differ from the PR author.

Keep a single [review assignment](review-handover.md) with the repository, PR, full head SHA, base revision, round and assigned agent. If credit runs out, first check for a completed result and confirm the old attempt has stopped. Transfer once to an eligible independent backup. Do not transfer a private or explicitly pinned review. A late approval from the replaced reviewer cannot count. Preserve objections and unresolved threads.

## Check the evidence

1. Read the original Paperclip result and successful run. Match the assigned agent ID, issue, run, exact revision and current attempt. Reject edits, conflicting identities, stale results and unresolved execution locks. A name in a comment alone is insufficient.
2. Require a finding supported by code locations and tests or source inspection. Record missing access as inability to review. Do not translate an advisory remark into approval.
3. Before publication, read the live PR, all reviews and discussion again. Check for a changed base or head, duplicate verdicts and holds. Resolve any uncertainty before retrying a write.
4. An authorised publisher can relay the verified verdict using the existing reviewer App. Keep the original decision, canonical reviewer name and evidence. Include an opaque receipt reference. Do not distribute signing credentials or use a personal account.
5. Read back the GitHub actor, exact commit, verdict and link. Verify that [guard-review](guard-review.md) credits the expected reviewer on this commit. Record the evidence with the assignment. A green status for a low-risk change alone is insufficient.

A reviewer does not become a permanent approver by passing a test. Confirm independence on every change. Use qualified independent reviewers for safety-sensitive work and preserve the two-round limit. This procedure does not enable unattended submission or merge.
