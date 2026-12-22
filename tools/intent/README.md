# Plain-English request to draft task (F103)

The first slice of F103 turns one request in ordinary words into a JSON draft. The second slice lets a coordinator file an eligible request in Paperclip for triage.

The draft command works offline with no AI model calls.

## Run

From the repository root:

```
node tools/intent/intent-to-task.mjs --text "Please add a short README for the intent tool in agent-estate."
```

Or pipe one request on stdin:

```
printf '%s\n' "Research how the registry status view is generated." | node tools/intent/intent-to-task.mjs
```

Default output fields: `title`, `description`, `suggestedProject`, `suggestedAgent`, `kind` (`build`, `research` or `ops`), `needsOwnerYes`, and `reasons`.

`needsOwnerYes` is true when the wording touches money, keys or secrets, deletion, deploys, mail sending, or clinical content. Mail sending includes requests such as "Send an email …" and "Email Alex our weekly summary".

`--paperclip-json` prints the body a coordinator could later post to Paperclip create-task (`title`, `description`, optional `projectId` and `assigneeAgentId`, and `kvLabels`). The tool still does not send that body. The coordinator must add `companyId` and `requestId`.

## Routing

Project names come from `registry/projects/*.json`. Agent ids come from `registry/agents/*.json`. If the request does not name an agent, a simple route ladder is used: mail to `joshmail`, Notion docs to `notion-agent`, PC-bound ops to `hermes-local`, coding slices to `codex`, and cloud or off-PC coordination to `hermes-cloud`. Web wording adds a note about the browser ladder (API or MCP tool, then the agent browser, then the PC browser door).

## Patient details

If the request looks like it contains patient details, the tool exits `2` and prints a reason. It reuses `checkPaperclipPhi` in `vm/services/paperclip-phi.mjs`, which loads the vendored patient filter. This folder does not copy or change that filter. Use synthetic examples only.

## File for coordinator triage

From a Paperclip run authenticated with its signed agent token and with `PAPERCLIP_COMPANY_ID`, `PAPERCLIP_RUN_ID` and `PAPERCLIP_API_KEY` set, pipe one request on stdin and supply the stable UUID for that request.

```sh
printf '%s\n' 'Research how the registry status view is generated.' |
  node tools/intent/route-intent.mjs --request-id 7eb038ad-624b-4707-ad51-1d212869089f
```

This command sends one create request to the dedicated intake endpoint through the canonical Paperclip guard. Paperclip enforces private visibility, backlog status and null assignees before saving. The server records the authenticated source run. The intake text includes the suggested agent for the coordinator. Agent Estate, AI Rules and the Edge Hub file under Agent Ops. Requests directed to projects outside the intake list are held for routing review.

The shared privacy and secret checks run before sending. Requests flagged by the draft classifier are held locally. Wording checks are advisory. The backlog item treats the request as unverified, and the coordinator must verify provenance, scope and any applicable owner approvals through the existing process before assignment. Filing itself confers no authority and does not start work.

Use `filed` and its issue ID as the receipt. `held` and `refused` exit nonzero. If the POST receipt is uncertain, the command makes one authenticated GET via the dedicated receipt endpoint. The receipt must match the company, project, request UUID, authenticated origin run, private unassigned backlog state, and the digest of the canonical submitted title and description. Changed text cannot confirm an existing UUID. Repeat the lookup manually with `--reconcile`, the same stdin, original run identity and UUID. An inaccessible, ambiguous, missing or changed receipt stays `unconfirmed`. The CLI sends at most one POST, including on transport failure, and neither mode follows redirects.

Filing requires the version-pinned [Paperclip intake patch](../../vm/proposals/f103-intake/README.md). Servers without the patch cannot file through this CLI.

## Tests

```
node --test tools/intent/*.test.mjs
```
