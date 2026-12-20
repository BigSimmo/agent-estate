# Record every install as a GitHub deployment

The hub's **Merged vs live** card (cloudflare-edge-hub `src/hubDeployGap.ts`) can only tell what is running on the Paperclip VM or the PC if each install is recorded as a GitHub deployment. Without one, the card shows "Unknown" for that repo forever. It never guesses "up to date".

## The step

Add this as the **last step of every install** to the VM (`/opt/paperclip`) or the PC (`C:\Users\joshs\.paperclip`), after the install is verified working. `<sha>` is the full commit you installed from, and `<repo>` is the repository it came from (for example `agent-estate`, `clinical-rag-mcp`, `josh-mcp-gateway`).

```sh
REPO=agent-estate          # repository the installed files came from
SHA=<full commit sha>      # the exact commit you installed
ID=$(gh api "repos/BigSimmo/$REPO/deployments" \
  -f ref="$SHA" -f environment=production -F auto_merge=false -F 'required_contexts[]' \
  -f description="installed on <vm|pc>: <short what>" --jq .id)
gh api "repos/BigSimmo/$REPO/deployments/$ID/statuses" -f state=success -f environment=production
```

On Windows PowerShell, set `$REPO`/`$SHA` the same way and run the same two `gh api` calls.

## Rules

- Record only after the install is verified. A failed or rolled-back install gets no record (or, after a rollback, record the commit you rolled back to).
- Use `environment=production`. The card ignores staging, preview and any other environment, and any ref that is not the repo's default branch history.
- The record carries no secrets and no patient data: only a commit, an environment and a short description.
- It changes nothing on the machine. It only tells GitHub, which sends a `deployment_status` webhook to the hub.

## Prerequisite

The repository needs an active webhook to `https://edge.joshsimpson.me/webhooks/github` with the `pull_request`, `deployment_status` and `workflow_run` events. Adding or changing a webhook is a repo-settings change, so it needs Josh's yes first.

## Undo

A wrong record can be marked inactive: `gh api "repos/BigSimmo/$REPO/deployments/$ID/statuses" -f state=inactive`. The next correct record replaces it on the card.
