# Paperclip discipline (B10)

All switches default OFF, so merging changes nothing live. Code: `vm/services/paperclip-discipline.mjs`, wired into `vm/services/paperclip-sweeper.mjs`. Tests: `node --test vm/services/paperclip-discipline.test.mjs`.

| Feature | Switch (default off) | Effect |
| --- | --- | --- |
| F193 hand-off notes | `PAPERCLIP_HANDOFF_NOTE=flag` or `require` | Sweeper reassignment comments carry a Done / Left / Evidence note (600 characters max). A note written on the task (`metadata.handoffNote`) counts as provided; otherwise the sweeper generates one. `flag`: the hand-off proceeds and the comment records a flag when the note is invalid or auto-generated. `require`: the sweeper skips the reassignment (reported as `handoff_note_required`, one explanatory comment per task) unless a valid provided note exists. `checkHandoff(mode, note, {provided})` is the shared decision. |
| F105 hand-off by skill | `PAPERCLIP_HANDOFF_BY_SKILL=on` | Target agent is picked by declared skill (task label `skill:<name>` or `metadata.skills`) against the agent's `capabilities`, else a default map. The reason is logged in the hand-off comment, e.g. "chose codex: has repo-write + node-tests". No match falls back to the existing fallback order. |
| F104 multi-day plans | `PAPERCLIP_PLAN_HOLD=on` | A task whose description has a `Milestones:` list and a future `Next milestone: YYYY-MM-DD` (AWST) is not re-woken or escalated as stale. Dates more than 14 days out count as 14 days, and a plan not updated in 14 days expires. Blocked and in-review rules are unchanged. |
| F16 agent lounge | `PAPERCLIP_AGENT_LOUNGE=on` | Needs `PAPERCLIP_AGENT_OPS_PROJECT_ID` and the writer key. Creates "Agent lounge <ISO week>" if absent and cancels older open lounge tasks, only those titled "Agent lounge …" whose description carries `<!-- agent-lounge -->`. Skips creating when the open-issue listing may be truncated. Report key `lounge` appears only when on. Safe to run every sweep. |

## Hand-off note template

```
Handoff note (max 600 characters):
Done: <what was done>
Left: <what is left>
Evidence: <where the proof is: comment, PR, file or run id>
```

## Plan template (F104)

```
Plan: <outcome in one line>
Milestones:
- M1 <YYYY-MM-DD>: <what will be true>
- M2 <YYYY-MM-DD>: <what will be true>
Next milestone: <YYYY-MM-DD>
```

Report at milestones only. Move the `Next milestone` date forward as each is met.

## Goals, not steps (F90, rules text for agents)

Josh gives an outcome. The agent plans it, does it and proves it. For work over a day, write the plan above on the task and report only at milestones. Finish with completion evidence (`vm/services/paperclip-completion-evidence.mjs`: a `[PROOF]` line that meets each acceptance item). Do not ask Josh for steps; ask only for a decision or approval you cannot give yourself. Token thrift (`docs/money-and-limits.md`) still applies.

## Install

Not installed by merging. To turn on later (Josh approves): back up `/opt/paperclip/services`, copy `paperclip-discipline.mjs` and the updated sweeper, add the switches to `/etc/paperclip/paperclip.env`, restart the sweeper. One-step undo: remove the switches (or restore the backup) and restart.
