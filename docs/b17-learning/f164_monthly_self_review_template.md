# F164 Monthly Self-Review Template (JOSA-1529, v2 Incident-Focused)

> Generated: 2026-12-23T12:50:11Z | Clusters: 12 | Incident records: 1052 | Silhouette: 0.0989 (v1 baseline: 0.1003)

## 1. Five-Second Health Snapshot
- Overall estate light: `GREEN / AMBER / RED`
- Tasks completed vs blocked vs reopened (from `#38` Scorecard):
- Review rounds p50 / p90 (target p90 <= 2):
- Runaway-loop alerts / false positives (target FPR < 2%):
- Any privacy, secret, or ESTOP incidents? (must list honestly):

## 2. Top Recurring Failure Clusters to Audit
- [ ] Rank 1: **BigSimmo PR Churn: High Churn PRs** (209 incidents, severity 420.241) — still recurring?
- [ ] Rank 2: **Paperclip PR Review Instant Ladder** (131 incidents, severity 258.125) — still recurring?
- [ ] Rank 3: **Shared Patient Filter Deployment** (135 incidents, severity 257.77) — still recurring?
- [ ] Rank 4: **Supermemory Privacy Bug Testing** (104 incidents, severity 197.808) — still recurring?
- [ ] Rank 5: **PC CPU Overload with 4 Jobs** (93 incidents, severity 187.187) — still recurring?
- [ ] Rank 6: **Unified Notion Custom Agent Loop** (84 incidents, severity 142.141) — still recurring?

## 3. Preventive Checks Verification (F65)
- [ ] `F65-01` (pre_pr): High number of open PRs in BigSimmo repos
- [ ] `F65-02` (runtime_guard): PR creation in agent repos
- [ ] `F65-03` (pre_pr): PR involves shared components deployment
- [ ] `F65-04` (runtime_guard): Delayed Supermemory opt-outs after compaction and worker exit
- [ ] `F65-05` (runtime_guard): PC CPU usage exceeds 90%
- [ ] `F65-06` (pre_pr): Task wording contains sensitive or blocked tokens

## 4. Retire, Condense, or Promote
- Rules/playbooks unused for 30+ days (candidate to archive):
- Report-mode checks with >=24h clean output ready to enforce:
- New row(s) to propose for `docs/KNOWN-BUILD-PROBLEMS.md`:
- Single highest-value change for next month (one low-risk PR):

## 5. Sign-Off Note
- Reviewer agent & date:
- Items needing Josh's explicit yes (hard lines only):
