# JOSA-980 retry and change-ledger coverage

| Path | Contract and coverage |
| --- | --- |
| `pc/adapters/run-hermes-cloud.mjs`: explicit PC dispatch guard refusal | Three definitive refusals per company, issue and role on the adapter host. The third refusal stops subsequent automatic dispatch and raises a backlog child with a stable Paperclip idempotency key. A lost create response can replay the same key; a confirmed create quiets subsequent wakes. The guard and existing reservation for uncertain dispatches are unchanged. |
| `vm/services/paperclip-sweeper.mjs`: continuation, quota and stale re-wake | Existing code reports reconciliation rather than performing an unfenced wake. The continuation threshold is a rolling diagnostic, not a durable three-attempt budget. The sweeper automation key cannot create issues through the guard; a scoped escalation path remains necessary. |
| `vm/services/paperclip-sweeper.mjs`: startup open-issues read | At most three HTTP reads per sweep, including any legacy-route fallback. This does not cap retries across sweep invocations or create a task during a Paperclip outage. |
| `pc/bridges/bridge_state.py`: Notion dispatch retry | Quarantines at three by default, matching the PC helper. The production caller is not tracked here. Quarantine is not a follow-up task. |
| Other adapter and cron retries | Not changed by this checkpoint. A readiness/status poll is not a new dispatch; a recurring cron's next scheduled occurrence is not a retry of the last occurrence. Retry ownership must be traced to the scheduler or caller that actually repeats the operation. |

The PC guard budget is host-local and independent for execution and review. It does not share state across hosts or automatically reset with a new wake or status version. For a verified manual recovery, stop the runner for the issue and back up/rename the affected directory under `.paperclip/dispatch-guard-retries` before intentionally permitting new attempts. Do not remove the existing cloud-dispatch reservation for a send whose outcome is unknown.

The canonical audit trail for live estate changes is `BigSimmo/ai-rules:main:ledger/estate-edits.jsonl`. Use its `estate_ledger.py` validator/writer; local files and generated views are not independent ledgers. Each live change needs one AWST timestamp, actual actor, change summary and one-step undo, plus post-change verification. Record against the canonical branch via the approved workflow; a local write alone is not shared proof. A review-snapshot PR is not a deployment.
