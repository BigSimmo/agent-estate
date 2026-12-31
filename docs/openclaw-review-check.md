# Checking an OpenClaw review route

Use a disposable documentation-only draft. Keep it unmerged.

1. Check the assigned worker's connection before dispatch. If it reports HTTP 403, record the refusal and stop. A successful Windows check proves only the Windows route.
2. Record the PR author, assigned reviewer and full head commit. Keep separate records for OpenClaw Local and OpenClaw Cloud. A heartbeat cannot count as a review.
3. If an earlier dispatch has an unknown outcome, keep its reservation and check the task, gateway and GitHub for effects. Do not resend it or start a second review of that head.
4. For a fresh assignment, require an authenticated reviewer response with specific evidence from the diff. Verify the successful run, author separation and current head again before publication. Stop if a matching verdict already exists.
5. Read the published review back from GitHub. Match its account, reviewer attribution, verdict and commit to the original evidence. Record any missing proof as incomplete.

This exercise grants no merge permission and makes no change to the [handover rules](review-handover.md).
