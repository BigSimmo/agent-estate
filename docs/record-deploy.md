# Record every install as a GitHub deployment

The hub's **Merged vs live** card (cloudflare-edge-hub `src/hubDeployGap.ts`) can only tell what is running on the Paperclip VM or the PC if each install is recorded as a GitHub deployment. Without one, the card shows "Unknown" for that repo forever. It never guesses "up to date".

## The step

Add this as the **last step of every install** to the VM (`/opt/paperclip`) or the PC (`C:\Users\joshs\.paperclip`), after the install is verified working. `<sha>` is the full commit you installed from, and `<repo>` is the repository it came from (for example `agent-estate`, `clinical-rag-mcp`, `josh-mcp-gateway`).

```sh
REPO=agent-estate          # repository the installed files came from
SHA=<full commit sha>      # the exact commit you installed
WHAT="installed on <vm|pc>: <short what>"
ID=$(jq -n --arg ref "$SHA" --arg d "$WHAT" \
  '{ref:$ref, environment:"production", auto_merge:false, required_contexts:[], description:$d}' \
  | gh api "repos/BigSimmo/$REPO/deployments" --input - --jq .id)
[ -n "$ID" ] || { echo "deployment create failed; no status sent" >&2; exit 1; }
gh api "repos/BigSimmo/$REPO/deployments/$ID/statuses" -f state=success -f environment=production
```

On the PC (Windows PowerShell):

```powershell
$Repo = 'agent-estate'                       # repository the installed files came from
$Sha  = '<full commit sha>'                  # the exact commit you installed
$What = 'installed on pc: <short what>'
$Body = @{ ref = $Sha; environment = 'production'; auto_merge = $false; required_contexts = @(); description = $What } |
  ConvertTo-Json -Compress
$Tmp = New-TemporaryFile
Set-Content -Path $Tmp -Value $Body -Encoding ascii
$Id = gh api "repos/BigSimmo/$Repo/deployments" --input $Tmp --jq .id
Remove-Item $Tmp
if (-not $Id) { throw 'deployment create failed; no status sent' }
gh api "repos/BigSimmo/$Repo/deployments/$Id/statuses" -f state=success -f environment=production
```

Both versions send `required_contexts` as an empty JSON array, which `-f`/`-F` flags cannot do reliably.

## Rules

- Record only after the install is verified. A failed or rolled-back install gets no record (or, after a rollback, record the commit you rolled back to).
- Use `environment=production`. The card ignores staging, preview and any other environment, and any ref that is not the repo's default branch history.
- The record carries no secrets and no patient data: only a commit, an environment and a short description.
- It changes nothing on the machine. It only tells GitHub, which sends a `deployment_status` webhook to the hub.

## Prerequisite

The repository needs an active webhook to `https://edge.joshsimpson.me/webhooks/github` with the `pull_request`, `deployment_status` and `workflow_run` events. Adding or changing a webhook is a repo-settings change, so it needs Josh's yes first.

## Undo

A wrong record can be marked inactive: `gh api "repos/BigSimmo/$REPO/deployments/$ID/statuses" -f state=inactive`. The next correct record replaces it on the card.
