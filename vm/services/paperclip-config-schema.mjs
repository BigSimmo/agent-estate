// Typed & validated PAPERCLIP_* configuration loader (F19).
// - Validates types and bounds, falling back safely to defaults with warnings.
// - Warns on unknown PAPERCLIP_* env vars with Levenshtein typo suggestions.
// - Strictly masks all secret values as "[set]" or "[unset]" for public inspection (/ops/config).
// Node 24 ESM, zero external deps.

const TRUE_VALUES = new Set(['1', 'true', 'yes', 'on']);
const FALSE_VALUES = new Set(['0', 'false', 'no', 'off']);

const SECRET_NAME_RE = /(?:_KEY|_TOKEN|_SECRET|_PASSWORD)$/;

export const CONFIG_SCHEMA = Object.freeze({
  // Sidecar
  PAPERCLIP_SIDECAR_HOST: { type: 'string', default: '127.0.0.1', service: 'sidecar', description: 'Bind host for the lease sidecar' },
  PAPERCLIP_SIDECAR_PORT: { type: 'int', default: 3102, min: 0, max: 65535, service: 'sidecar', description: 'Bind port for the lease sidecar (0 for ephemeral)' },
  PAPERCLIP_SIDECAR_STATE_FILE: { type: 'string', default: '', service: 'sidecar', description: 'Path to durable lease state JSON (+ .runs.sqlite ledger)' },
  PAPERCLIP_SIDECAR_UPSTREAM_TIMEOUT_MS: { type: 'ms', default: 20_000, min: 500, max: 120_000, service: 'sidecar', description: 'Upstream token-verification timeout in ms' },
  PAPERCLIP_SIDECAR_BOARD_READ_TIMEOUT_MS: { type: 'ms', default: 45_000, min: 500, max: 120_000, service: 'sidecar', description: 'Board-read timeout in ms for sidecar Paperclip GETs' },
  PAPERCLIP_SIDECAR_REMOTE_RUNS_ONLY: { type: 'boolean', default: false, service: 'sidecar', description: 'Disable legacy todo/wakeup self-claiming when true' },
  PAPERCLIP_PC_CLAIMS_CLOUD_AGENTS: { type: 'boolean', default: true, service: 'sidecar', description: 'Rollback switch allowing PC workers to claim cloud seats' },
  PAPERCLIP_PC_GLOBAL_WIP: { type: 'int', default: 2, min: 1, max: 32, service: 'sidecar', liveOverride: 4, description: 'Concurrent PC leases across all PC agents (live VM: 4)' },
  PAPERCLIP_CLOUD_LANE_WIP: { type: 'int', default: 2, min: 1, max: 32, service: 'sidecar', description: 'Concurrent cloud-lane leases on the PC worker' },
  PAPERCLIP_CODER_WIP: { type: 'int', default: 1, min: 1, max: 4, service: 'sidecar', description: 'Concurrent leases on the VM coder worker (codex, claude-cli)' },
  PAPERCLIP_CODER_REPO_JOBS: { type: 'boolean', default: false, service: 'sidecar', description: 'Let the VM coder worker take jobs that use a repository or a PC folder' },
  PAPERCLIP_CODER_FIRST_MS: { type: 'ms', default: 20_000, min: 0, max: 300_000, service: 'sidecar', description: 'Head start a live, free coder worker gets on new runs in ms' },
  PAPERCLIP_OPENCLAW_LOCAL_WIP: { type: 'int', default: 1, min: 1, max: 16, service: 'sidecar', description: 'Concurrent openclaw-local leases' },
  PAPERCLIP_PROJECT_WIP: { type: 'int', default: 2, min: 1, max: 32, service: 'sidecar', liveOverride: 4, description: 'Concurrent leases per Paperclip project (live VM: 4)' },
  PAPERCLIP_QUEUE_TTL_MS: { type: 'ms', default: 300_000, min: 1_000, max: 3_600_000, service: 'sidecar', description: 'Single remote-run registration wait TTL in ms' },
  PAPERCLIP_MAX_QUEUE_WAIT_MS: { type: 'ms', default: 1_800_000, min: 1_000, max: 86_400_000, service: 'sidecar', description: 'Cumulative queue wait budget per task before fail-fast hold' },
  PAPERCLIP_COMPANY_ID: { type: 'string', default: 'default', service: 'shared', description: 'Paperclip company ID' },
  PAPERCLIP_ESTOP_FILE: { type: 'string', default: '/var/lib/paperclip-control/ESTOP', service: 'shared', description: 'Path to cloud ESTOP marker file' },
  PAPERCLIP_WORKER_KEYS_FILE: { type: 'string', default: '/etc/paperclip/worker-keys.json', service: 'sidecar', description: 'Path to hashed per-worker key registry JSON' },
  PAPERCLIP_WORKER_TOKEN_DISABLED: { type: 'boolean', default: false, service: 'sidecar', description: 'Reject legacy shared PAPERCLIP_WORKER_TOKEN when true' },
  PAPERCLIP_WORKER_TOKEN_EXPIRES_AT: { type: 'string', default: '', service: 'sidecar', description: 'Optional ISO expiry for legacy shared worker token' },
  PAPERCLIP_AUTOMATION_KEY: { type: 'secret', default: '', secret: true, service: 'shared', description: 'Automation bearer key (always masked)' },
  PAPERCLIP_WORKER_TOKEN: { type: 'secret', default: '', secret: true, service: 'shared', description: 'Legacy shared worker bearer token (always masked)' },

  // Sweeper
  PAPERCLIP_SWEEPER_STATE: { type: 'string', default: '/var/lib/paperclip-control/sweeper-state.json', service: 'sweeper', description: 'Path to sweeper state JSON' },
  PAPERCLIP_SWEEPER_WRITER_KEY: { type: 'secret', default: '', secret: true, service: 'sweeper', description: 'Board writer key used by sweeper/operator door (always masked)' },
  PAPERCLIP_MAX_CONTINUATIONS_PER_ISSUE: { type: 'int', default: 5, min: 0, max: 100, service: 'sweeper', description: 'Continuation cap per issue inside continuation window' },
  PAPERCLIP_CONTINUATION_WINDOW_MS: { type: 'ms', default: 21_600_000, min: 60_000, max: 7 * 86_400_000, service: 'sweeper', description: 'Window for counting recent continuation runs in ms' },
  PAPERCLIP_STUCK_REASSIGN: { type: 'enum', default: 'dry-run', values: ['allowance-only', 'off', '0', 'false', 'no', 'dry-run', 'on', '1', 'true', 'yes'], service: 'sweeper', description: 'Enable or dry-run stuck-task reassignment' },
  PAPERCLIP_STUCK_REASSIGN_APPLY: { type: 'boolean', default: false, service: 'sweeper', description: 'Apply stuck-task reassignment writes' },
  PAPERCLIP_STALE_LOCK_RELEASE: { type: 'boolean', default: true, service: 'sweeper', description: 'Release stale execution locks older than 30 min' },
  PAPERCLIP_QUEUED_HOLD_RELEASE: { type: 'boolean', default: true, service: 'sweeper', description: 'Cancel never-started queued holds after board takeover' },
  PAPERCLIP_CLOSE_REQUEST: { type: 'boolean', default: true, service: 'sweeper', description: 'Act on authorized CLOSE-REQUEST comments' },
  PAPERCLIP_CLOSE_REQUEST_AGENT_IDS: { type: 'csv', default: [], service: 'sweeper', description: 'Comma-separated agent IDs allowed to post CLOSE-REQUEST' },
  PAPERCLIP_RETRY_CAP: { type: 'enum', default: 'report', values: ['off', 'report', 'apply'], service: 'sweeper', description: 'Retry-cap pass mode' },
  PAPERCLIP_RETRY_CAP_MAX_PER_RUN: { type: 'int', default: 3, min: 0, max: 100, service: 'sweeper', description: 'Maximum retry-cap blocks per sweep' },
  PAPERCLIP_RETRY_CAP_BUDGET_MS: { type: 'ms', default: 45_000, min: 0, max: 600_000, service: 'sweeper', description: 'Time budget for retry-cap pass in ms' },
  PAPERCLIP_PROOF_REOPEN: { type: 'enum', default: 'on', values: ['off', '0', 'false', 'no', 'report', 'dry', 'on', '1', 'true', 'yes'], service: 'sweeper', description: 'Done-without-proof reopen mode' },
  PAPERCLIP_AGENT_OPS_PROJECT_ID: { type: 'string', default: '', service: 'sweeper', description: 'Agent Ops project ID' },
  PAPERCLIP_DAILY_BRIEF_ISSUE_ID: { type: 'string', default: '', service: 'sweeper', description: 'Standing Daily brief issue ID' },
  PAPERCLIP_SPEND_HUB_ISSUE_ID: { type: 'string', default: '', service: 'sweeper', description: 'Standing Spend/Automation Hub issue ID (JOSA-770)' },
  PAPERCLIP_JOSH_USER_ID: { type: 'string', default: '', service: 'sweeper', description: 'Owner board user ID' },
  PAPERCLIP_KEY_WARNING: { type: 'boolean', default: true, service: 'sweeper', description: 'Warn on expiring worker keys' },
  PAPERCLIP_OPENCLAW_GUARD_ALERT: { type: 'boolean', default: true, service: 'sweeper', description: 'Alert on OpenClaw safety guard state' },
  PAPERCLIP_OPENCLAW_GUARDS_FILE: { type: 'string', default: '', service: 'sweeper', description: 'Path to OpenClaw guards JSON file' },
  PAPERCLIP_OPENCLAW_VERSION_NOTICE: { type: 'boolean', default: true, service: 'sweeper', description: 'Notice on OpenClaw version changes' },
  PAPERCLIP_AUTOMATION_CHECK: { type: 'boolean', default: true, service: 'sweeper', description: 'Enable automation register check' },
  PAPERCLIP_AUTOMATION_CHECK_INTERVAL_MS: { type: 'ms', default: 3_600_000, min: 60_000, max: 86_400_000, service: 'sweeper', description: 'Minimum interval between automation register checks in ms' },
  PAPERCLIP_AUTOMATION_REGISTER: { type: 'string', default: '', service: 'sweeper', description: 'Path to installed automation register JSON' },
  PAPERCLIP_AUTOMATION_REGISTER_SOURCE: { type: 'enum', default: 'auto', values: ['auto', 'installed'], service: 'sweeper', description: 'Register source override' },
  PAPERCLIP_AUTOMATION_HUB_ISSUE_ID: { type: 'string', default: '', service: 'sweeper', description: 'Automation hub issue ID override' },
  PAPERCLIP_AUTOMATION_DOC_KEYS: { type: 'csv', default: [], service: 'sweeper', description: 'Comma-separated automation document keys' },
  PAPERCLIP_TASK_HYGIENE_CHECK: { type: 'boolean', default: true, service: 'sweeper', description: 'Enable task hygiene report pass' },
  PAPERCLIP_OWNER_SUGGESTIONS: { type: 'boolean', default: true, service: 'sweeper', description: 'Enable dry-run owner suggestions pass' },
  PAPERCLIP_VM_COST_FILE: { type: 'string', default: '', service: 'sweeper', description: 'Optional VM billing JSON path' },
  PAPERCLIP_NOTIFY_TELEGRAM_TOKEN: { type: 'secret', default: '', secret: true, service: 'sweeper', description: 'Telegram bot token (always masked)' },
  PAPERCLIP_NOTIFY_TELEGRAM_CHAT: { type: 'string', default: '', service: 'sweeper', description: 'Telegram notification chat ID' },
  PAPERCLIP_AGENT_LOUNGE: { type: 'boolean', default: false, service: 'sweeper', description: 'Enable weekly agent lounge task' },
  PAPERCLIP_SELF_ASSIGN: { type: 'boolean', default: false, service: 'sweeper', description: 'Enable idle agent self-assignment' },
  PAPERCLIP_REPAIR_SELFCHECK: { type: 'boolean', default: false, service: 'sweeper', description: 'Enable repair self-check pass' },
  PAPERCLIP_NIGHT_SHIFT: { type: 'boolean', default: false, service: 'sweeper', description: 'Enable night-shift hold pass' },
  PAPERCLIP_HANDOFF_NOTE: { type: 'enum', default: 'off', values: ['off', 'flag', 'require'], service: 'sweeper', description: 'Hand-off note gate mode' },
  PAPERCLIP_GUARD_ALLOW_AGENT_TASK_OPS: { type: 'boolean', default: true, service: 'guard-proxy', description: 'Default-on fast-path task ops for non-clinical/non-private tasks' },
  PAPERCLIP_GUARD_TASK_OPS_AGENT_ALLOWLIST: { type: 'csv', default: [], service: 'guard-proxy', description: 'Optional CSV agent slugs/IDs allowed on fast-path task ops (F18)' },
  PAPERCLIP_GUARD_TASK_OPS_PROJECT_ALLOWLIST: { type: 'csv', default: [], service: 'guard-proxy', description: 'Optional CSV project slugs/IDs allowed on fast-path task ops (F18)' },
  PAPERCLIP_GUARD_TASK_OPS_PROJECT_DENYLIST: { type: 'csv', default: [], service: 'guard-proxy', description: 'Optional CSV project slugs/IDs always denied fast-path task ops (F18)' },
});

// Other legitimate PAPERCLIP_* vars used in /etc/paperclip/paperclip.env or child processes by sibling services.
const SIBLING_PAPERCLIP_KEYS = [
  'PAPERCLIP_AGENT_ID',
  'PAPERCLIP_ALERT_CHOICES_FILE',
  'PAPERCLIP_ALERT_ROUTES_STATE_FILE',
  'PAPERCLIP_API_KEY',
  'PAPERCLIP_API_URL',
  'PAPERCLIP_BLOCKED_SORT',
  'PAPERCLIP_BOARD_KEY',
  'PAPERCLIP_BOARD_USER_ID',
  'PAPERCLIP_BRIDGE_TELEMETRY_LOG',
  'PAPERCLIP_CAP_RUN_RE',
  'PAPERCLIP_CAPS_RUN_RE',
  'PAPERCLIP_CAPS_WORD_RE',
  'PAPERCLIP_CHAT_CLOSE_DOOR',
  'PAPERCLIP_CHAT_WRITE_RATE_LIMIT',
  'PAPERCLIP_CHAT_WRITE_WINDOW_MS',
  'PAPERCLIP_CLOUD_INTAKE',
  'PAPERCLIP_CLOUD_WORKER_ADAPTERS_DIR',
  'PAPERCLIP_CLOUD_WORKER_API_URL',
  'PAPERCLIP_CLOUD_WORKER_KEEP_RUNS',
  'PAPERCLIP_CLOUD_WORKER_RUNS_DIR',
  'PAPERCLIP_CLOUD_WORKER_SLOTS',
  'PAPERCLIP_CLOUD_WORKER_VERSION',
  'PAPERCLIP_CREDIT_AGENTS',
  'PAPERCLIP_CREDIT_DAILY',
  'PAPERCLIP_CREDIT_LIMIT',
  'PAPERCLIP_CREDIT_PAUSE_AT',
  'PAPERCLIP_CREDIT_STATE',
  'PAPERCLIP_DAILY_CHECK_AGENTS',
  'PAPERCLIP_DAILY_CHECK_JOB',
  'PAPERCLIP_DOT_AGENT_ID',
  'PAPERCLIP_DOT_REOFFER_LOOKBACK_MIN',
  'PAPERCLIP_DOT_REOFFER_MAX',
  'PAPERCLIP_DOT_REOFFER_STATE',
  'PAPERCLIP_DOT_STALL_MIN',
  'PAPERCLIP_ERROR_CODES',
  'PAPERCLIP_FAILED_RUN_NOTES',
  'PAPERCLIP_FRESHNESS',
  'PAPERCLIP_GITHUB_WEBHOOK_SECRET',
  'PAPERCLIP_GUARD_AGENT_REOPEN',
  'PAPERCLIP_GUARD_HOST',
  'PAPERCLIP_GUARD_PORT',
  'PAPERCLIP_GUARD_STRICT_RUNLESS_CLOSE',
  'PAPERCLIP_GUARD_UPLOADS',
  'PAPERCLIP_HANDOFF_BY_SKILL',
  'PAPERCLIP_HOST',
  'PAPERCLIP_HUB_CLEARED_ALERTS',
  'PAPERCLIP_HUB_ESTOP_ALLOW_HOST',
  'PAPERCLIP_HUB_ESTOP_FAIL_ALERT_AFTER',
  'PAPERCLIP_HUB_ESTOP_FAIL_CLOSED_AFTER_MIN',
  'PAPERCLIP_HUB_ESTOP_MAX_SKEW_SEC',
  'PAPERCLIP_HUB_ESTOP_SOCKET',
  'PAPERCLIP_HUB_ESTOP_STATE_FILE',
  'PAPERCLIP_HUB_ESTOP_URL',
  'PAPERCLIP_ISSUE_ID',
  'PAPERCLIP_LEASE_SIDECAR_URL',
  'PAPERCLIP_LEASE_STARTED_AT',
  'PAPERCLIP_LOWER_LABEL_RE',
  'PAPERCLIP_NAME_PATTERNS',
  'PAPERCLIP_NAME_STOPLIST',
  'PAPERCLIP_NIGHT_END',
  'PAPERCLIP_NIGHT_SAFE_JOBS',
  'PAPERCLIP_NIGHT_START',
  'PAPERCLIP_OPERATOR_AGENT_IDS',
  'PAPERCLIP_ORPHAN_QUEUE_FILE',
  'PAPERCLIP_OWNER_APPROVAL_LEDGER_PATH',
  'PAPERCLIP_OWNER_APPROVAL_PUBKEYS_PATH',
  'PAPERCLIP_PAID_AGENTS',
  'PAPERCLIP_PAID_PAUSE',
  'PAPERCLIP_PC_HEALTH_FILE',
  'PAPERCLIP_PC_WORKER_CLOUD_SLOTS',
  'PAPERCLIP_PC_WORKER_LOCK',
  'PAPERCLIP_PC_WORKER_SLOTS',
  'PAPERCLIP_PID',
  'PAPERCLIP_PLAN_HOLD',
  'PAPERCLIP_PORT',
  'PAPERCLIP_PROMPT',
  'PAPERCLIP_PROOF_CLOSE',
  'PAPERCLIP_PROOF_REQUEST',
  'PAPERCLIP_PROXIMITY_CHARS',
  'PAPERCLIP_REASON',
  'PAPERCLIP_REMOTE_RUN_BACKOFF_MS',
  'PAPERCLIP_REMOTE_RUN_OUTAGE_MS',
  'PAPERCLIP_REMOTE_RUN_POLL_MS',
  'PAPERCLIP_REMOTE_RUN_REQUEST_TIMEOUT_MS',
  'PAPERCLIP_REMOTE_RUN_SIDECAR',
  'PAPERCLIP_REMOTE_RUN_TIMEOUT_MS',
  'PAPERCLIP_REPAIR_SELFCHECK_GRACE_MIN',
  'PAPERCLIP_REPEAT_BLOCK',
  'PAPERCLIP_REPEAT_BLOCK_MAX_PER_RUN',
  'PAPERCLIP_RULES_BASE_URL',
  'PAPERCLIP_RULES_ISSUE_ID',
  'PAPERCLIP_RULES_WRITER_KEY',
  'PAPERCLIP_RUNAWAY_BASELINE_DAYS',
  'PAPERCLIP_RUNAWAY_BASELINE_SINCE',
  'PAPERCLIP_RUNAWAY_COOLDOWN_HOURS',
  'PAPERCLIP_RUNAWAY_EXEMPT',
  'PAPERCLIP_RUNAWAY_FLOOR_TOKENS',
  'PAPERCLIP_RUNAWAY_FLOOR_USD',
  'PAPERCLIP_RUNAWAY_MAX_PAUSES',
  'PAPERCLIP_RUNAWAY_MULTIPLE',
  'PAPERCLIP_RUNAWAY_STATE',
  'PAPERCLIP_RUNAWAY_STOP',
  'PAPERCLIP_RUNAWAY_WINDOW_MINUTES',
  'PAPERCLIP_RUN_ID',
  'PAPERCLIP_SECOND_CHECK',
  'PAPERCLIP_SEEN_BEFORE',
  'PAPERCLIP_SELF_ASSIGN_MAX',
  'PAPERCLIP_SPEND_CAP_AUD',
  'PAPERCLIP_SPEND_RAILWAY_FILE',
  'PAPERCLIP_START_AGENT',
  'PAPERCLIP_START_PROJECT',
  'PAPERCLIP_START_QUEUE',
  'PAPERCLIP_SWITCHES_PATH',
  'PAPERCLIP_TASK_ID',
  'PAPERCLIP_URL',
  'PAPERCLIP_UUID_TOKEN_RE',
  'PAPERCLIP_WAKE_REASON',
  'PAPERCLIP_WA_TRIM_APPLY_APPROVED',
  'PAPERCLIP_WORD_RE',
  'PAPERCLIP_WORK_ALERTS',
  'PAPERCLIP_WORKER_LEASE_ID',
  'PAPERCLIP_WORKER_TOKEN_FILE',
  'PAPERCLIP_AVAILABILITY',
  'PAPERCLIP_AVAILABILITY_FILE',
  'PAPERCLIP_AVAILABILITY_ISSUE',
  'PAPERCLIP_WORKING_AGENTS',
  'PAPERCLIP_AGENT_ERROR_RECOVER',
  'PAPERCLIP_WORKSPACE_CWD',
  'PAPERCLIP_WRAPPER_TIMEOUT_MS',
  'PAPERCLIP_WRITE_TIER',
  'PAPERCLIP_ZERO_WIDTH_RE',
];

export const KNOWN_PAPERCLIP_KEYS = new Set([
  ...Object.keys(CONFIG_SCHEMA),
  ...SIBLING_PAPERCLIP_KEYS,
]);

function levenshtein(a, b) {
  const m = a.length;
  const n = b.length;
  if (!m) return n;
  if (!n) return m;
  const prev = Array.from({ length: n + 1 }, (_, i) => i);
  for (let i = 1; i <= m; i += 1) {
    let diag = prev[0];
    prev[0] = i;
    for (let j = 1; j <= n; j += 1) {
      const temp = prev[j];
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, diag + cost);
      diag = temp;
    }
  }
  return prev[n];
}

function closestKnownKey(key) {
  let best = null;
  let bestDist = Infinity;
  for (const candidate of KNOWN_PAPERCLIP_KEYS) {
    const dist = levenshtein(key, candidate);
    if (dist < bestDist) {
      bestDist = dist;
      best = candidate;
    }
  }
  const threshold = Math.max(3, Math.floor(key.length * 0.3));
  return best && bestDist <= threshold ? best : null;
}

export function maskSecretValue(value) {
  return typeof value === 'string' && value.trim().length > 0 ? '[set]' : '[unset]';
}

export function isSecretConfigKey(key) {
  const spec = CONFIG_SCHEMA[key];
  if (spec) return Boolean(spec.secret || spec.type === 'secret');
  return SECRET_NAME_RE.test(String(key || ''));
}

export function maskConfigSecrets(input = {}) {
  const out = {};
  for (const [key, value] of Object.entries(input || {})) {
    out[key] = isSecretConfigKey(key) ? maskSecretValue(typeof value === 'string' ? value : value ? 'set' : '') : value;
  }
  return out;
}

function parseField(key, spec, raw, warnings) {
  if (spec.type === 'secret' || spec.secret) {
    return maskSecretValue(raw === undefined || raw === null ? '' : String(raw));
  }
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return Array.isArray(spec.default) ? [...spec.default] : spec.default;
  }
  const str = String(raw).trim();
  if (spec.type === 'string') return str;
  if (spec.type === 'csv') return str.split(',').map((s) => s.trim()).filter(Boolean);
  if (spec.type === 'boolean') {
    const lower = str.toLowerCase();
    if (TRUE_VALUES.has(lower)) return true;
    if (FALSE_VALUES.has(lower)) return false;
    warnings.push({ key, code: 'invalid_boolean', message: `${key} expects a boolean (1/0/true/false/on/off); using default ${spec.default}` });
    return spec.default;
  }
  if (spec.type === 'enum') {
    const lower = str.toLowerCase();
    if (spec.values.includes(lower)) return lower;
    warnings.push({ key, code: 'invalid_enum', message: `${key} must be one of [${spec.values.join(', ')}]; using default ${spec.default}` });
    return spec.default;
  }
  if (spec.type === 'int' || spec.type === 'ms') {
    const n = Number(str);
    const validType = spec.type === 'int' ? Number.isInteger(n) : Number.isFinite(n);
    if (!validType) {
      warnings.push({ key, code: `invalid_${spec.type}`, message: `${key} must be a valid ${spec.type === 'int' ? 'integer' : 'number'}; using default ${spec.default}` });
      return spec.default;
    }
    if ((spec.min !== undefined && n < spec.min) || (spec.max !== undefined && n > spec.max)) {
      warnings.push({
        key,
        code: 'out_of_bounds',
        message: `${key} (${n}) out of bounds [${spec.min ?? '-inf'}, ${spec.max ?? 'inf'}]; using default ${spec.default}`,
      });
      return spec.default;
    }
    return n;
  }
  return str;
}

/**
 * Load, validate, and mask PAPERCLIP_* configuration values.
 * Never returns raw secret values in config, effectivePublic, or warnings.
 */
export function loadPaperclipConfig(env = process.env, { service = null } = {}) {
  const source = env && typeof env === 'object' ? env : {};
  const config = {};
  const effectivePublic = {};
  const warnings = [];

  for (const [key, spec] of Object.entries(CONFIG_SCHEMA)) {
    if (service && spec.service !== 'shared' && spec.service !== service) continue;
    const value = parseField(key, spec, source[key], warnings);
    config[key] = value;
    effectivePublic[key] = isSecretConfigKey(key) ? maskSecretValue(source[key]) : value;
  }

  for (const key of Object.keys(source).sort()) {
    if (!key.startsWith('PAPERCLIP_')) continue;
    if (KNOWN_PAPERCLIP_KEYS.has(key) || key.startsWith('PAPERCLIP_WAKE_')) continue;
    const suggestion = closestKnownKey(key);
    warnings.push({
      key,
      code: 'unknown_key',
      ...(suggestion ? { suggestion } : {}),
      message: suggestion
        ? `Unknown env var ${key} (did you mean ${suggestion}?)`
        : `Unknown env var ${key}`,
    });
  }

  return { config, effectivePublic, warnings };
}
