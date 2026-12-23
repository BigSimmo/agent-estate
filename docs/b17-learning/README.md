# B17 Learning System Artifacts (`docs/b17-learning/`, JOSA-1529)

**Mode:** **Read-only documentation & report-mode preventive check specs** (`ship_mode: "report"` across all 12 `F65` checks; `F157` health tile contract is `mode: "read_only"`, `mutates_state: false`, `write_methods_allowed: []`).

## Contents (v2 Incident-Focused, `1,052` sanitised records)
- `b17_learning_report.md` — ranked 12-cluster incident taxonomy generated on `NVIDIA L4` (`BAAI/bge-large-en-v1.5` + `Qwen/Qwen2.5-14B-Instruct` 4-bit; `0` LLM fallbacks, `0` generic titles, `0` title repairs).
- `cluster_taxonomy.json` — structured cluster records & evidence refs (`48` Paperclip Lessons, `JOSA-1529`, `921` incident issues, `51` high-churn PRs, `31` known build problems; excluded `475` non-incident issues, `2` test/mug-colour reminders, `142` routine PRs).
- `f65_failure_to_lesson_checks.jsonl` — 12 failure-to-lesson preventive check specs (all `ship_mode="report"`).
- `f97_shared_playbooks.json` — 12 named operational playbooks (`PB-01`..`PB-12`).
- `f122_best_way_registry.json` — 12 preferred vs deprecated estate patterns (`BW-01`..`BW-12`).
- `f157_health_tile_spec.json` — read-only project health tile API & traffic-light contract.
- `f164_monthly_self_review_template.md` — monthly self-review checklist.
- `schemas.json` — JSON Schema definitions for all B17 outputs.

## Honest Caveats
- Cosine clustering `silhouette_score=0.0989` (vs v1 `0.1003`) reflects natural overlap across PR review, Paperclip, and ops incidents.
- All preventive check specs ship as `report` proposals only; none enable live enforcement automatically.

## Rollback
One step: `git revert <merge-sha>` (or close the PR before merge). Zero live config, Paperclip, or Notion changes.
