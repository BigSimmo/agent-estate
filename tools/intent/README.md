# Plain-English request to draft task (F103)

This is the first safe slice of plan feature F103. You give it one request in ordinary words. It prints a JSON draft of a Paperclip task. A person or the coordinator still decides whether to create that task.

It never creates a task, never assigns work, and never runs anything. It makes no network calls and no AI model calls.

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

## Tests

```
node --test tools/intent/intent-to-task.test.mjs
```
