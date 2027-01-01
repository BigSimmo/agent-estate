# Paperclip discipline (B10)

All switches default OFF, so merging changes nothing live. Code: `vm/services/paperclip-discipline.mjs`, wired into `vm/services/paperclip-sweeper.mjs`. Tests: `node --test vm/services/paperclip-discipline.test.mjs`.

| Feature | Switch (default off) | Effect |
| --- | --- | --- |
| F193 hand-off notes | `PAPERCLIP_HANDOFF_NOTE=flag` or `require` | Sweeper reassignment comments carry a Done / Left / Evidence note (600 characters max). A note written on the task (`metadata.handoffNote`) counts as provided; otherwise the sweeper generates one. `flag`: the hand-off proceeds and the comment records a flag when the note is invalid or auto-generated. `require`: the sweeper skips the reassignment (reported as `handoff_note_required`, one explanatory comment per task) unless a valid provided note exists. `checkHandoff(mode, note, {provided})` is the shared decision. |
| F105 hand-off by skill | `PAPERCLIP_HANDOFF_BY_SKILL=on` | Target agent is picked by declared skill (task label `skill:<name>`, `metadata.skills`, or the kvLabel `skill=<name>[,<name>]`, which the Paperclip connector can set) against the agent's `capabilities`, else a default map. The reason is logged in the hand-off comment, e.g. "chose codex: has repo-write + node-tests". No match falls back to the existing fallback order. |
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

## Sweeper autonomy (F91, F111, F106)

All three are off unless their switch is `on`/`1`/`true`/`yes`. With the switches unset the sweeper makes no extra API calls and its report has no new keys (`selfAssign`, `repairSelfcheck`, `nightShift`). Code: `vm/services/paperclip-discipline.mjs` (pure functions) and `vm/services/paperclip-sweeper.mjs`.

| Feature | Switch (default off) | Other settings | What it does |
| --- | --- | --- | --- |
| F91 self-assigning work | `PAPERCLIP_SELF_ASSIGN=on` | `PAPERCLIP_SELF_ASSIGN_MAX` (default 3 per sweep) | Idle agents (no active run or lease, under their concurrency limit) pick up open unassigned `todo`/`backlog` tasks whose `skill:` labels or `metadata.skills` they have (the F105 matching). Skips tasks with no project, a `hold` label, waiting-on-owner (`waiting-on-owner`, `needs-josh`, `needs=josh`) or clinical lane (`clinical` label or `lane=clinical`). PC agents (`hermes-local`, `openclaw-local`) are skipped when 4 or more PC jobs are active or the PC route is down, so cloud agents take the work. Needs the writer key; dry runs only plan. Each assignment gets a comment `Self-assigned (sweeper): self-assign chose <agent>: has <skills>`. Report key `selfAssign`. |
| F111 self-check after repair | `PAPERCLIP_REPAIR_SELFCHECK=on` | `PAPERCLIP_REPAIR_SELFCHECK_GRACE_MIN` (default 30) | Records each sweeper repair (reassign, stale-lock release, queued-hold release). On a later sweep it is proven by a run started since, a held lease, or status progress. With none of those after the grace it is marked unproven and escalated once: one comment plus the `needs=josh` flag, then the entry is dropped (never repeated silently). Report key `repairSelfcheck` lists recorded, checked (with outcome and evidence) and escalated. The orphan reconciler and recovery boundary run outside the sweeper and are not wired in; `recordRepair`/`evaluateRepair` are exported for them. |
| F106 night shift | `PAPERCLIP_NIGHT_SHIFT=on` | `PAPERCLIP_NIGHT_START` / `PAPERCLIP_NIGHT_END` (HH:MM Perth, default 22:00 / 06:00) | Tasks labelled `heavy`, `non-urgent` or `night`, or with the kvLabel `night=ok` (not `urgent` priority) are only started inside the window, and go first inside it. Outside it they stay queued, not failed: self-assign skips them and the sweeper does not re-wake them. Perth is UTC+8 with no daylight saving. Report key `nightShift`. |

Undo: remove the switch from `/etc/paperclip/paperclip.env` and restart the sweeper. Nothing persists except `repairChecks` in the sweeper state file, which is ignored when the switch is off and expires after 7 days.
