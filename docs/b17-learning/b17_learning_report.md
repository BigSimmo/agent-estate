# Task #8 v2 — B17 Learning System Report (JOSA-1529, Incident-Focused)

**Incident records:** 1052 (excluded 475 non-incident issues, 2 noise/test reminders, 142 routine PRs)
**Clusters:** 12 | **Silhouette:** `0.0989` (v1 baseline `0.1003`) | **LLM fallbacks:** 0 | **Generic titles:** 0 | **Title repairs:** 0
**Models:** `BAAI/bge-large-en-v1.5` + `Qwen/Qwen2.5-14B-Instruct` (bnb-4bit-24gb)

## Ranked Incident Root-Cause Taxonomy

| Rank | Descriptive Title | Category | Records | Severity | Root Cause |
| --- | --- | --- | --- | --- | --- |
| 1 | BigSimmo PR Churn: High Churn PRs | `owner_approval_or_routing` | 209 | 420.241 | Multiple high-churn PRs in the BigSimmo/agent-estate and BigSimmo/ai-rules repositories indicate issues with PR management and routing. |
| 2 | Paperclip PR Review Instant Ladder | `merge_and_review` | 131 | 258.125 | Instant reviewer ladder not implemented for PRs in Paperclip |
| 3 | Shared Patient Filter Deployment | `merge_and_review` | 135 | 257.77 | Multiple PRs and issues related to deploying the shared patient filter across different systems without proper coordination and review. |
| 4 | Supermemory Privacy Bug Testing | `guard_or_privacy_boundary` | 104 | 197.808 | Delayed Supermemory opt-outs after compaction and worker exit |
| 5 | PC CPU Overload with 4 Jobs | `pc_sidecar_and_vm` | 93 | 187.187 | Long Codex jobs combined with helper processes for each session causing PC CPU usage to reach 95-100% |
| 6 | Unified Notion Custom Agent Loop | `runaway_loop_or_token_spike` | 84 | 142.141 | The Unified Notion Custom Agent ('Josh Command') entered a loop due to triggering the token filter and re-running the same task text. |
| 7 | MCP Connector Read-Only Checks | `general_operations` | 75 | 134.566 | Read-only checks of MCP connectors across various environments were required to ensure stability and reliability. |
| 8 | Edge Hub PR Review and Deployment | `merge_and_review` | 68 | 134.249 | Multiple rounds of re-reviews required due to initial review issues and subsequent fixes. |
| 9 | OpenClaw Cron Job Overload | `general_operations` | 56 | 95.928 | The `readiness-sender` cron job in OpenClaw runs too frequently, causing excessive load and near exhaustion of the container's memory limit. |
| 10 | Ward-Flow PR Churn | `merge_and_review` | 40 | 82.075 | High churn in Ward-Flow PRs due to frequent updates and multiple contributors. |
| 11 | Dot Connectivity Tests | `general_operations` | 48 | 78.38 | Harmless connectivity tests for Dot were failing intermittently due to misconfiguration or transient network issues. |
| 12 | Personal Mail and Calendar Renewals Expiry | `general_operations` | 9 | 13.144 | Saved-search alerts triggered by personal mail and calendar renewals and expiry notifications. |

## Outputs
- `cluster_taxonomy.json` — ranked incident clusters & evidence refs
- `f65_failure_to_lesson_checks.jsonl` — failure-to-lesson + report-mode preventive check specs
- `f97_shared_playbooks.json` — reusable operational playbooks
- `f122_best_way_registry.json` — preferred vs deprecated estate patterns
- `f157_health_tile_spec.json` — read-only project health tile contract
- `f164_monthly_self_review_template.md` — monthly self-review checklist
- `b17_embeddings.npz` — GPU-computed embeddings & cluster assignments
