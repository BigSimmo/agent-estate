# Paperclip Configuration Reference (`PAPERCLIP_*`)

All `PAPERCLIP_*` configuration keys for the lease sidecar, sweeper, and guard proxy are defined and validated in [paperclip-config-schema.mjs](../vm/services/paperclip-config-schema.mjs).

Inspect the sidecar's effective (masked) configuration and any validation/typo warnings via:

```bash
curl -fsS -H "Authorization: Bearer $WORKER_TOKEN" http://127.0.0.1:3102/ops/config | jq .
```

Secrets are always masked as `"[set]"` or `"[unset]"`. Unknown `PAPERCLIP_*` variables emit startup warnings with closest-match suggestions.

## Live vs. Default Values (Sidecar)

As recorded in [money-and-limits.md](money-and-limits.md) (20 Dec 2026), two sidecar WIP limits carry live VM overrides above their code defaults:

| Env Var | Type | Code Default | Bounds | Live VM Override | Notes |
| --- | --- | --- | --- | --- | --- |
| `PAPERCLIP_PC_GLOBAL_WIP` | `int` | `2` | `1..32` | **`4`** | Concurrent PC leases across all PC agents. Matches the 4-slot PC worker. |
| `PAPERCLIP_PROJECT_WIP` | `int` | `2` | `1..32` | **`4`** | Concurrent leases per Paperclip project (repo/issue locks still serialize checkouts). |
| `PAPERCLIP_CLOUD_LANE_WIP` | `int` | `2` | `1..32` | — | Concurrent cloud-lane leases on the PC worker. |
| `PAPERCLIP_CODER_WIP` | `int` | `1` | `1..4` | — | Jobs at once on the server's [coder worker](paperclip-coder-worker.md). |
| `PAPERCLIP_CODER_REPO_JOBS` | `boolean` | `false` | — | — | Let the coder worker take jobs that use a repository or a PC folder. |
| `PAPERCLIP_CODER_FIRST_MS` | `ms` | `20000` | `0..300000` | — | Head start a live, free coder worker gets before the PC takes a new run. |
| `PAPERCLIP_OPENCLAW_LOCAL_WIP` | `int` | `1` | `1..16` | — | Concurrent `openclaw-local` leases. |
| `PAPERCLIP_PC_CLAIMS_CLOUD_AGENTS` | `boolean` | `true` | — | `false` after cutover | Rollback switch (`1` lets PC claim cloud seats again). |
| `PAPERCLIP_QUEUE_TTL_MS` | `ms` | `300000` (5 min) | `1000..3600000` | — | Single remote-run registration wait TTL (capped by `maxQueueMs`). |
| `PAPERCLIP_MAX_QUEUE_WAIT_MS` | `ms` | `1800000` (30 min) | `1000..86400000` | — | Cumulative per-task queue budget before `queue_wait_exceeded`. |
| `PAPERCLIP_SIDECAR_HOST` | `string` | `127.0.0.1` | — | — | Loopback bind host. |
| `PAPERCLIP_SIDECAR_PORT` | `int` | `3102` | `0..65535` | — | Loopback bind port (`0` for ephemeral test ports). |
| `PAPERCLIP_SIDECAR_UPSTREAM_TIMEOUT_MS` | `ms` | `20000` | `500..120000` | — | Token check (`GET /api/agents/me`) timeout. |
| `PAPERCLIP_SIDECAR_BOARD_READ_TIMEOUT_MS` | `ms` | `45000` | `500..120000` | — | Board-read timeout for sidecar Paperclip GETs. |
| `PAPERCLIP_SIDECAR_REMOTE_RUNS_ONLY` | `boolean` | `false` | — | — | When `1`, disables legacy self-claiming from `todo`/wakeups. |
| `PAPERCLIP_WORKER_TOKEN_DISABLED` | `boolean` | `false` | — | — | When `1`, disables legacy shared worker token. |
| `PAPERCLIP_WORKER_TOKEN_EXPIRES_AT` | `string` | `""` | — | — | Optional ISO expiry for legacy shared worker token. |
| `PAPERCLIP_WORKER_KEYS_FILE` | `string` | `/etc/paperclip/worker-keys.json` | — | — | Per-worker hashed key registry. |
| `PAPERCLIP_AUTOMATION_KEY` | `secret` | `""` | — | `[set]` | Always masked in `/ops/config`. |
| `PAPERCLIP_WORKER_TOKEN` | `secret` | `""` | — | `[set]` | Always masked in `/ops/config`. |

## Key Sweeper Settings

| Env Var | Type | Code Default | Bounds / Values | Notes |
| --- | --- | --- | --- | --- |
| `PAPERCLIP_SWEEPER_STATE` | `string` | `/var/lib/paperclip-control/sweeper-state.json` | — | Persistent sweeper state file. |
| `PAPERCLIP_SWEEPER_WRITER_KEY` | `secret` | `""` | — | Always masked. |
| `PAPERCLIP_MAX_CONTINUATIONS_PER_ISSUE` | `int` | `5` | `0..100` | Loop guard cap. |
| `PAPERCLIP_CONTINUATION_WINDOW_MS` | `ms` | `21600000` (6h) | `60000..604800000` | Window for counting continuation runs. |
| `PAPERCLIP_STUCK_REASSIGN` | `enum` | `dry-run` | `off/dry-run/on` | Stuck-task reassignment mode. |
| `PAPERCLIP_STUCK_REASSIGN_APPLY` | `boolean` | `false` | — | Apply reassignment writes. |
| `PAPERCLIP_STALE_LOCK_RELEASE` | `boolean` | `true` | — | Release stale locks after 30 min. |
| `PAPERCLIP_QUEUED_HOLD_RELEASE` | `boolean` | `true` | — | Release never-started queued holds after takeover. |
| `PAPERCLIP_CLOSE_REQUEST` | `boolean` | `true` | — | Process authorized `CLOSE-REQUEST:` comments. |
| `PAPERCLIP_CLOSE_REQUEST_AGENT_IDS` | `csv` | `[]` | — | Allowed agent IDs for close requests. |
| `PAPERCLIP_RETRY_CAP` | `enum` | `report` | `off/report/apply` | Retry-cap pass mode. |
| `PAPERCLIP_RETRY_CAP_MAX_PER_RUN` | `int` | `3` | `0..100` | Max retry-cap blocks per sweep. |
| `PAPERCLIP_RETRY_CAP_BUDGET_MS` | `ms` | `45000` | `0..600000` | Retry-cap pass time budget. |
| `PAPERCLIP_PROOF_REOPEN` | `enum` | `on` | `off/report/dry/on` | Done-without-proof reopen mode. |
| `PAPERCLIP_HANDOFF_NOTE` | `enum` | `off` | `off/flag/require` | Hand-off note requirement. |
| `PAPERCLIP_NOTIFY_TELEGRAM_TOKEN` | `secret` | `""` | — | Always masked. |
| `PAPERCLIP_AUTOMATION_CHECK` | `boolean` | `true` | — | Automation register check toggle. |
| `PAPERCLIP_AUTOMATION_CHECK_INTERVAL_MS` | `ms` | `3600000` | `60000..86400000` | Minimum interval between register checks. |
| `PAPERCLIP_AGENT_ERROR_RECOVER` | `enum` | `on` | `on/report/off` | Recover agents left in error. Config faults alert once and do not retry. Never changes instance settings. |

## Guard Proxy Task-Ops Settings (F18)

| Env Var | Type | Code Default | Notes |
| --- | --- | --- | --- |
| `PAPERCLIP_GUARD_ALLOW_AGENT_TASK_OPS` | `boolean` | `true` | Global switch from PR #566. `0` restores strict legacy holds everywhere. |
| `PAPERCLIP_GUARD_TASK_OPS_AGENT_ALLOWLIST` | `csv` | `[]` | Optional opt-in list of agent slugs/IDs permitted fast-path task ops. Empty = unrestricted (PR #566 default). |
| `PAPERCLIP_GUARD_TASK_OPS_PROJECT_ALLOWLIST` | `csv` | `[]` | Optional opt-in list of project IDs/slugs/names permitted fast-path task ops. Empty = unrestricted (PR #566 default). |
| `PAPERCLIP_GUARD_TASK_OPS_PROJECT_DENYLIST` | `csv` | `[]` | Optional list of project IDs/slugs/names always denied fast-path task ops. |

Clinical, sign-off and private tasks (`clinicalOrPrivateMarks`) stay locked regardless of these settings, except that a finished task whose only mark is a private label can be closed as done.
