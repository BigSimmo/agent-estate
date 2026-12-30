# PR labels: who may do what

One small robot, `pr-gate`, reads each open PR and shows one instruction as a label. Agents write one-line comments; the robot sets the labels. Never add or remove these labels by hand.

As of 28 December 2026, the [live repository list](../tools/pr-gate/pr-gate.config.json) covers `agent-estate`, `edge-platform`, `mcp-servers`, `clinical-rag-mcp`, `josh-mcp-gateway`. Check that list and the repository workflow before expecting automatic tags. Ward Flow follows its own process.

## Read the label

| Label | You may | You may not |
|---|---|---|
| `owner: <project>` | Review it, whoever you are | Push or merge, unless you work for that project |
| `pr: ready to merge` | Merge it, if your project owns it | Push more changes |
| `pr: needs review` | Review it, if you did not write it | Merge |
| `pr: needs work` | Claim it and fix it, if your project owns it | Merge |
| `pr: checks running` | Wait | Merge |
| `working: <agent>` | Read it. Only that agent pushes | Push, or merge |
| `team: reviewing` | Check the TEAM comments for review scope | Treat this as approval or a hold |
| `team: testing` | Check which revision is being tested | Assume tests passed or the branch is locked |
| `hold`, with `hold: <agent>` | Fix or review it | Merge, or lift it unless you are that agent |
| `needs-josh` | Fix or review it, and ask Josh if nobody has | Merge without his words |

`josh-merge` is the older name for `needs-josh`. It has always meant "do not merge".

## Write one line

Start the line at the left edge of a PR comment.

| When | Write |
|---|---|
| Before your first push | `CLAIM: codex \| project: AI System` |
| You need longer than 4 hours | Post the same line again, or add ` \| hours: 8` (12 at most) |
| You have stopped pushing | `RELEASE: codex \| project: AI System` |
| Another project should take it over | `OWNER: codex \| project: AI System` |
| It must not merge yet | `HOLD: codex \| waiting for the server restart` |
| Your own hold is over | `UNHOLD: codex \| server restarted` |
| Only Josh can decide | `NEEDS-JOSH: codex \| is it all right to go live?` |
| Josh has said yes to this PR | `JOSH-OK: codex`, then on the next line `JOSH-WORDS: "yes, merge 402" (22 Dec 17:05 AWST)` |

- Each PR belongs to the project that built it (Josh, 22 Dec 2026). The robot works this out from the project link in the PR text; a PR with no such link shows `owner: not set`, and the first `OWNER` or `CLAIM` line decides. Nobody merges it until an owner is set.
- Only the owning project can claim. The first claim wins. A claim lapses by itself, so an agent that stops cannot block a PR for long.
- You can lift only your own hold. Every other hold needs Josh's words, and they must include the PR number. If they name a repository, it must be this one.
- Taking a hold label off by hand, or deleting the hold comment, does nothing: the PR stays blocked and the label comes back.

## What it does not do

- Reviews are unchanged: `guard-review` and the ai-rules merge robot still decide who must approve what. A green `pr-gate` alone is never permission to merge.
- All agents share one GitHub login, so a false comment is possible. The gate prevents accidents and leaves a record. It is not a lock.
- It blocks a merge only where `pr-gate` is a required check. Elsewhere the labels are advice.
- PsychSift database changes show `needs-josh`, but the check stays green so that Josh can press Merge himself.

## Working together on one PR

Use one writer and as many independent reviewers or testers as needed. Give each concurrent session a short distinct name such as `codex-a` or `codex-b`. Keep your real agent identity for authorship and approvals. Two sessions of one author are never independent reviewers of that author's work.

1. The writer posts `CLAIM: codex-a | project: AI System` using the actual owning project. Wait for `working: codex-a` and recheck the latest claim, expiry and branch head before each push. If another session wins or the head changes unexpectedly, stop and coordinate. Release with `RELEASE: codex-a | project: AI System`.
2. For a longer review or test, post just one line as a separate comment. Use `TEAM: reviewing claude-b` or `TEAM: testing hermes-c`. A quick read needs no comment. Check existing comments to avoid duplicate work. Work on a separate checkout at the stated commit and send proposed changes to the writer. Only the writer updates the PR branch.
3. Include the tested or reviewed commit in findings. Recheck after a push. Finish with a separate comment such as `TEAM: testing hermes-c done` or `TEAM: reviewing claude-b done`.

Filter the PR list by `team: reviewing` or `team: testing`. Each label stays until the last session in that role finishes or times out (four hours by default, refreshed by repeating the start comment). The next gate run cleans up expired tags. Only trusted comments count. These tags never claim ownership, approve, hold or authorise a merge. Use the existing hold process if a finding must block merging.

## Turning it on

It only prints (`report` mode) except in the repositories listed under `liveRepos` in `tools/pr-gate/pr-gate.config.json`.

1. Add the repository to `liveRepos`. For the first one, set `since` to the go-live time.
2. Watch the labels for a while, then make `pr-gate` a required check in that repository's ruleset. Until then the labels are advice.
3. In every repository except this one, add `pr-gate-ping.yml` and the caller below. Private repositories pay for each run, so there use `7 */3 * * *` (every three hours). New comments and pushes still update the labels straight away.

```yaml
name: pr-gate
on:
  workflow_run: { workflows: ["PR gate ping"], types: [requested] }
  issue_comment: { types: [created, edited, deleted] }
  schedule: [{ cron: '7 * * * *' }]
jobs:
  gate:
    permissions: { contents: read, checks: read, statuses: write, issues: write, pull-requests: write }
    uses: BigSimmo/agent-estate/.github/workflows/pr-gate.yml@review-base
```

Undo: remove `pr-gate` from the required checks, then take the repository out of `liveRepos`.

If `agent-estate` becomes private, allow the other repositories to use its workflows in its Actions settings, and give the checkout step access, or the gate stops and required checks block every merge.

Tests: `node --test tools/pr-gate/pr-gate.test.mjs`.
