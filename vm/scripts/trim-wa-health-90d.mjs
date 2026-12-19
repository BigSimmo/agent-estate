#!/usr/bin/env node
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const TRIM_STUB = "[WA Health content trimmed after 90 days — pointer stub]";
export const DEFAULT_RETENTION_DAYS = 90;

/**
 * In-place table trim specifications (`3c7c8a76` schema-safe audit):
 * Uses Postgres snake_case columns and distinguishes text vs jsonb columns.
 * Preserves all PKs, FKs, and optimistic revision UUIDs.
 */
export const POSTGRES_TRIM_TABLES = [
  {
    table: "issues",
    textCols: ["description", "monitor_notes"],
    jsonbCols: [],
    waScopeCol: "COALESCE(title, '') || ' ' || COALESCE(description, '')",
  },
  {
    table: "issue_comments",
    textCols: ["body"],
    jsonbCols: ["presentation", "metadata"],
    waScopeCol: "COALESCE(body, '')",
  },
  {
    table: "documents",
    textCols: ["title", "body", "content"],
    jsonbCols: [],
    waScopeCol: "COALESCE(title, '') || ' ' || COALESCE(body, '') || ' ' || COALESCE(content, '')",
  },
  {
    table: "document_revisions",
    textCols: ["body", "content", "diff"],
    jsonbCols: [],
    waScopeCol: "COALESCE(body, '') || ' ' || COALESCE(content, '')",
  },
  {
    table: "document_annotations",
    textCols: ["selected_text", "prefix_text", "suffix_text", "body"],
    jsonbCols: [],
    waScopeCol: "COALESCE(selected_text, '') || ' ' || COALESCE(body, '')",
  },
  {
    table: "document_annotation_replies",
    textCols: ["body"],
    jsonbCols: [],
    waScopeCol: "COALESCE(body, '')",
  },
  {
    table: "activity_log",
    textCols: [],
    jsonbCols: ["details"],
    waScopeCol: "COALESCE(details::text, '')",
  },
  {
    table: "approvals",
    textCols: ["decision_note"],
    jsonbCols: ["payload"],
    waScopeCol: "COALESCE(decision_note, '') || ' ' || COALESCE(payload::text, '')",
  },
  {
    table: "decisions",
    textCols: ["summary"],
    jsonbCols: ["rationale", "details"],
    waScopeCol: "COALESCE(summary, '') || ' ' || COALESCE(rationale::text, '') || ' ' || COALESCE(details::text, '')",
  },
  {
    table: "email_messages",
    textCols: ["subject", "body_text", "body_html", "snippet"],
    jsonbCols: [],
    waScopeCol: "COALESCE(subject, '') || ' ' || COALESCE(body_text, '')",
  },
  {
    table: "cases",
    textCols: ["title", "summary", "clinical_notes"],
    jsonbCols: [],
    waScopeCol: "COALESCE(title, '') || ' ' || COALESCE(summary, '') || ' ' || COALESCE(clinical_notes, '')",
  },
];

// Keep IN_PLACE_TEXT_TABLES for in-memory camelCase snapshot trimming
export const IN_PLACE_TEXT_TABLES = [
  { table: "issues", columns: ["description", "monitorNotes"] },
  { table: "issue_comments", columns: ["body", "presentation", "metadata"] },
  { table: "documents", columns: ["title", "body", "content"] },
  { table: "document_revisions", columns: ["body", "content", "diff"] },
  { table: "document_annotations", columns: ["selectedText", "prefixText", "suffixText", "body"] },
  { table: "document_annotation_replies", columns: ["body"] },
  { table: "activity_log", columns: ["details"] },
  { table: "approvals", columns: ["payload", "decisionNote"] },
  { table: "decisions", columns: ["summary", "rationale", "details"] },
  { table: "email_messages", columns: ["subject", "bodyText", "bodyHtml", "snippet"] },
  { table: "cases", columns: ["title", "summary", "clinicalNotes"] },
];

/** Reject anything but a whole number of days >= 90 (josh's 90-day retention; shorter would trim data still inside retention). */
export function validateRetentionDays(value) {
  const n = typeof value === "number" ? value : Number(String(value ?? "").trim());
  if (!Number.isInteger(n) || n < DEFAULT_RETENTION_DAYS) {
    throw new RangeError(`--days must be a whole number >= ${DEFAULT_RETENTION_DAYS} (got ${JSON.stringify(value)})`);
  }
  return n;
}

// Specific WA Health markers only, matched as whole words. Generic clinical/ops words (triage, admission, ...) are
// deliberately excluded: they appear in ordinary task text such as "Triage the open PRs".
export const WA_HEALTH_JS_REGEX =
  /(?:\bwa[\s_-]*health\b|\bhealth[\s_-]*wa\b|\bhealthwa\b|\bhealth\.wa\.gov\.au\b|\b(?:umrn|mrn)\b[\s:#-]*(?:(?:no\.?|number)[\s:#-]*)?[a-z]?\d{6,}\b)/i;

export function isWaHealthContent(text) {
  return WA_HEALTH_JS_REGEX.test(String(text ?? ""));
}

// Postgres ARE: \y is a word boundary.
export const WA_HEALTH_SQL_REGEX =
  "(\\ywa[[:space:]_-]*health\\y|\\yhealth[[:space:]_-]*wa\\y|\\yhealthwa\\y|\\yhealth\\.wa\\.gov\\.au\\y|\\y(umrn|mrn)\\y[[:space:]:#-]*((no\\.?|number)[[:space:]:#-]*)?[a-zA-Z]?[0-9]{6,}\\y)";

// Partial-index keys that MUST be preserved on heartbeat_runs & heartbeat_run_events
export const PRESERVED_HEARTBEAT_KEYS = new Set(["issueId", "taskId", "status", "prpEvent"]);

/**
 * Scrub only text keys inside heartbeat_runs / heartbeat_run_events JSON objects,
 * preserving partial-index keys (`issueId`, `taskId`, `status`, `prpEvent`).
 */
export function scrubHeartbeatJsonKeepingKeys(obj) {
  if (!obj || typeof obj !== "object") return obj;
  if (Array.isArray(obj)) {
    return obj.map((item) => (typeof item === "string" ? TRIM_STUB : scrubHeartbeatJsonKeepingKeys(item)));
  }
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (PRESERVED_HEARTBEAT_KEYS.has(k)) {
      out[k] = v;
    } else if (typeof v === "string") {
      out[k] = TRIM_STUB;
    } else if (v && typeof v === "object") {
      out[k] = scrubHeartbeatJsonKeepingKeys(v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

const ZOD_STRUCTURAL_KEYS = new Set([
  "type", "kind", "role", "version", "schemaVersion", "id", "issueId", "threadId",
  "messageId", "createdAt", "updatedAt", "status", "action",
]);

/**
 * Scrub string values inside `issue_thread_interactions.payload` while keeping
 * structural/enum keys valid for Zod `.parse()`.
 */
export function scrubInteractionPayloadKeepingZodSchema(payload) {
  if (!payload || typeof payload !== "object") return payload;
  if (Array.isArray(payload)) {
    return payload.map((item) =>
      typeof item === "string" ? TRIM_STUB : scrubInteractionPayloadKeepingZodSchema(item),
    );
  }
  const out = {};
  for (const [k, v] of Object.entries(payload)) {
    if (ZOD_STRUCTURAL_KEYS.has(k)) {
      out[k] = v;
    } else if (typeof v === "string") {
      out[k] = TRIM_STUB;
    } else if (v && typeof v === "object") {
      out[k] = scrubInteractionPayloadKeepingZodSchema(v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

/**
 * Trim `completion_contracts` safely WITHOUT writing identical stubs into
 * hash-pinned unique index `(issueId, canonicalSha256)`.
 * Redacts text fields and leaves `canonicalSha256` unique per row.
 */
export function trimCompletionContractRow(row) {
  const out = { ...row };
  if (typeof out.summary === "string") out.summary = TRIM_STUB;
  if (typeof out.body === "string") out.body = TRIM_STUB;
  if (typeof out.contractText === "string") out.contractText = TRIM_STUB;
  // Never overwrite canonicalSha256 with a shared constant stub hash (prevents unique index collision).
  return out;
}

/**
 * Build deterministic 1-line NDJSON pointer stub and compute exact `logBytes`,
 * `logSha256`, and `logCompressed=false` so UI never hits 404 Run log not found.
 */
export function buildNdjsonPointerStub({ runId, trimmedAt = new Date().toISOString() }) {
  const line = `${JSON.stringify({
    ts: trimmedAt,
    type: "trimmed_pointer",
    runId: String(runId || "unknown"),
    message: TRIM_STUB,
  })}\n`;
  const buf = Buffer.from(line, "utf8");
  const logSha256 = createHash("sha256").update(buf).digest("hex");
  return {
    content: line,
    logBytes: buf.byteLength,
    logSha256,
    logCompressed: false,
  };
}

const RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9-]{7,63}$/;

/**
 * Trim aged `.ndjson` run-log files under `runLogsDir` (> retentionDays) whose CONTENT is WA Health scoped.
 * Non-WA-Health logs, already-trimmed stubs and files whose name is not a plain run id are never touched.
 * Returns metadata updates for `heartbeat_runs` (log_bytes, log_sha256, log_compressed) for the caller to apply.
 */
export function trimAgedNdjsonRunLogs({
  runLogsDir,
  retentionDays = DEFAULT_RETENTION_DAYS,
  nowMs = Date.now(),
  dryRun = true,
  onlyPaths = null,
} = {}) {
  const days = validateRetentionDays(retentionDays);
  const updates = [];
  const allowed = onlyPaths ? new Set(onlyPaths) : null;
  if (!runLogsDir || !existsSync(runLogsDir)) return updates;

  const cutoffMs = nowMs - days * 24 * 60 * 60 * 1000;

  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile() && entry.name.endsWith(".ndjson")) {
        const runId = path.basename(entry.name, ".ndjson");
        if (!RUN_ID_RE.test(runId)) continue;
        if (allowed && !allowed.has(fullPath)) continue;
        const st = statSync(fullPath);
        if (!(st.mtimeMs < cutoffMs)) continue;
        const content = readFileSync(fullPath, "utf8");
        if (content.includes(TRIM_STUB) || !isWaHealthContent(content)) continue;
        const stub = buildNdjsonPointerStub({ runId, trimmedAt: new Date(nowMs).toISOString() });
        if (!dryRun) {
          // Atomic: write a temp file then rename over the original.
          const tmp = `${fullPath}.${process.pid}.tmp`;
          writeFileSync(tmp, stub.content, "utf8");
          renameSync(tmp, fullPath);
        }
        updates.push({
          filePath: fullPath,
          runId,
          logBytes: stub.logBytes,
          logSha256: stub.logSha256,
          logCompressed: false,
          dryRun,
        });
      }
    }
  };
  walk(runLogsDir);
  return updates;
}

/** SQL that keeps heartbeat_runs.log_bytes / log_sha256 consistent with trimmed log files. */
export function generateLogMetadataSql(updates) {
  const stmts = ["-- heartbeat_runs log metadata for trimmed WA Health run logs", "BEGIN;"];
  for (const u of updates) {
    if (!RUN_ID_RE.test(u.runId) || !/^[a-f0-9]{64}$/.test(u.logSha256) || !Number.isInteger(u.logBytes)) {
      throw new Error(`refusing to emit SQL for malformed update ${JSON.stringify(u.runId)}`);
    }
    stmts.push(
      `UPDATE "heartbeat_runs" SET "log_bytes" = ${u.logBytes}, "log_sha256" = '${u.logSha256}', "log_compressed" = false WHERE "id" = '${u.runId}';`,
    );
  }
  stmts.push("COMMIT;");
  return stmts.join("\n");
}

/**
 * Generate schema-safe Postgres SQL statements for >90d WA Health in-place trimming.
 * - Uses true Postgres snake_case column names
 * - Uses valid jsonb_build_object(...) on jsonb columns
 * - Applies strict WA Health scope filter so non-WA-Health history is untouched
 * - Covers heartbeat_runs, heartbeat_run_events, issue_thread_interactions, and completion_contracts
 */
export function generateTrimSql({ retentionDays = DEFAULT_RETENTION_DAYS } = {}) {
  const interval = `${validateRetentionDays(retentionDays)} days`;
  const stmts = [
    `-- Schema-safe 90-day WA Health text-to-pointer trimmer (3c7c8a76)`,
    `BEGIN;`,
  ];

  for (const spec of POSTGRES_TRIM_TABLES) {
    const assignments = [];
    for (const col of spec.textCols) {
      assignments.push(
        `  "${col}" = CASE WHEN "${col}" IS NOT NULL THEN '${TRIM_STUB}' ELSE NULL END`,
      );
    }
    for (const col of spec.jsonbCols) {
      assignments.push(
        `  "${col}" = CASE WHEN "${col}" IS NOT NULL THEN jsonb_build_object('trimmed', true, 'message', '${TRIM_STUB}') ELSE NULL END`,
      );
    }
    stmts.push(
      `UPDATE "${spec.table}"\nSET\n${assignments.join(",\n")}\nWHERE "created_at" < NOW() - INTERVAL '${interval}'\n  AND (${spec.waScopeCol}) ~* '${WA_HEALTH_SQL_REGEX}';`,
    );
  }

  // heartbeat_runs: preserve partial-index keys (issueId, taskId, status) in context_snapshot/result_json
  stmts.push(
    `UPDATE "heartbeat_runs"\nSET\n  "context_snapshot" = CASE WHEN "context_snapshot" IS NOT NULL THEN jsonb_strip_nulls(jsonb_build_object('issueId', "context_snapshot"->'issueId', 'taskId', "context_snapshot"->'taskId', 'status', "context_snapshot"->'status', 'trimmed', true, 'message', '${TRIM_STUB}')) ELSE NULL END,\n  "result_json" = CASE WHEN "result_json" IS NOT NULL THEN jsonb_build_object('trimmed', true, 'message', '${TRIM_STUB}') ELSE NULL END\nWHERE "created_at" < NOW() - INTERVAL '${interval}'\n  AND (COALESCE("context_snapshot"::text, '') || ' ' || COALESCE("result_json"::text, '')) ~* '${WA_HEALTH_SQL_REGEX}';`,
  );

  // heartbeat_run_events: preserve partial-index key prpEvent in payload
  stmts.push(
    `UPDATE "heartbeat_run_events"\nSET\n  "payload" = CASE WHEN "payload" IS NOT NULL THEN jsonb_strip_nulls(jsonb_build_object('prpEvent', "payload"->'prpEvent', 'trimmed', true, 'message', '${TRIM_STUB}')) ELSE NULL END\nWHERE "created_at" < NOW() - INTERVAL '${interval}'\n  AND COALESCE("payload"::text, '') ~* '${WA_HEALTH_SQL_REGEX}';`,
  );

  // issue_thread_interactions: preserve Zod structural keys in payload
  stmts.push(
    `UPDATE "issue_thread_interactions"\nSET\n  "payload" = CASE WHEN "payload" IS NOT NULL THEN jsonb_strip_nulls(jsonb_build_object('type', "payload"->'type', 'kind', "payload"->'kind', 'role', "payload"->'role', 'version', "payload"->'version', 'schemaVersion', "payload"->'schemaVersion', 'id', "payload"->'id', 'issueId', "payload"->'issueId', 'threadId', "payload"->'threadId', 'messageId', "payload"->'messageId', 'createdAt', "payload"->'createdAt', 'updatedAt', "payload"->'updatedAt', 'status', "payload"->'status', 'action', "payload"->'action', 'body', '${TRIM_STUB}', 'trimmed', true)) ELSE NULL END\nWHERE "created_at" < NOW() - INTERVAL '${interval}'\n  AND COALESCE("payload"::text, '') ~* '${WA_HEALTH_SQL_REGEX}';`,
  );

  // completion_contracts: redact text columns ONLY, never overwrite canonical_sha256 unique index
  stmts.push(
    `UPDATE "completion_contracts"\nSET\n  "summary" = CASE WHEN "summary" IS NOT NULL THEN '${TRIM_STUB}' ELSE NULL END,\n  "contract_text" = CASE WHEN "contract_text" IS NOT NULL THEN '${TRIM_STUB}' ELSE NULL END\nWHERE "created_at" < NOW() - INTERVAL '${interval}'\n  AND (COALESCE("summary", '') || ' ' || COALESCE("contract_text", '')) ~* '${WA_HEALTH_SQL_REGEX}';`,
  );

  stmts.push(`COMMIT;`);
  return stmts.join("\n\n");
}

/**
 * Run in-memory / mock DB trim pass for deterministic verification & dry-run reporting.
 */
export function trimSnapshotInMemory(
  snapshot,
  { retentionDays = DEFAULT_RETENTION_DAYS, nowMs = Date.now(), dryRun = true } = {},
) {
  const days = validateRetentionDays(retentionDays);
  const target = dryRun ? structuredClone(snapshot) : snapshot;
  const cutoffMs = nowMs - days * 24 * 60 * 60 * 1000;
  const counts = {};

  const isExpired = (row) => {
    const ts = row.createdAt || row.created_at || row.updatedAt || row.updated_at;
    const ms = ts ? Date.parse(String(ts)) : NaN;
    // Expired AND WA Health scoped; everything else is left untouched (matches the SQL path).
    return Number.isFinite(ms) && ms < cutoffMs && isWaHealthContent(JSON.stringify(row));
  };

  for (const spec of IN_PLACE_TEXT_TABLES) {
    const rows = target[spec.table];
    if (!Array.isArray(rows)) continue;
    let touched = 0;
    for (const row of rows) {
      if (!isExpired(row)) continue;
      for (const col of spec.columns) {
        if (row[col] !== undefined && row[col] !== null) {
          row[col] = typeof row[col] === "object" ? { trimmed: TRIM_STUB } : TRIM_STUB;
        }
      }
      touched += 1;
    }
    counts[spec.table] = touched;
  }

  for (const hbTable of ["heartbeat_runs", "heartbeat_run_events"]) {
    const rows = target[hbTable];
    if (!Array.isArray(rows)) continue;
    let touched = 0;
    for (let i = 0; i < rows.length; i += 1) {
      if (!isExpired(rows[i])) continue;
      rows[i] = scrubHeartbeatJsonKeepingKeys(rows[i]);
      touched += 1;
    }
    counts[hbTable] = touched;
  }

  if (Array.isArray(target.issue_thread_interactions)) {
    let touched = 0;
    for (const row of target.issue_thread_interactions) {
      if (!isExpired(row)) continue;
      if (row.payload && typeof row.payload === "object") {
        row.payload = scrubInteractionPayloadKeepingZodSchema(row.payload);
      }
      touched += 1;
    }
    counts.issue_thread_interactions = touched;
  }

  if (Array.isArray(target.completion_contracts)) {
    let touched = 0;
    for (let i = 0; i < target.completion_contracts.length; i += 1) {
      if (!isExpired(target.completion_contracts[i])) continue;
      target.completion_contracts[i] = trimCompletionContractRow(target.completion_contracts[i]);
      touched += 1;
    }
    counts.completion_contracts = touched;
  }

  return { snapshot: target, counts, dryRun };
}

export function parseCliArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--dry-run") {
      args.dryRun = true;
    } else if (a === "--apply") {
      args.apply = true;
    } else if (a.startsWith("--") && i + 1 < argv.length) {
      args[a.slice(2)] = argv[i + 1];
      i += 1;
    }
  }
  return args;
}

/** Dry-run is the default; files are only rewritten with --apply (and --run-log-sql-out so DB metadata can follow). */
export function main(argv = process.argv.slice(2)) {
  const args = parseCliArgs(argv);
  let retentionDays;
  try {
    retentionDays = validateRetentionDays(args.days ?? DEFAULT_RETENTION_DAYS);
  } catch (err) {
    process.stderr.write(`${err.message}\n`);
    return 2;
  }
  if (args.apply && args.dryRun) {
    process.stderr.write("--apply and --dry-run are mutually exclusive\n");
    return 2;
  }
  const dryRun = !args.apply;
  if (!dryRun && args["run-logs-dir"] && !args["run-log-sql-out"]) {
    process.stderr.write("--apply with --run-logs-dir requires --run-log-sql-out so heartbeat_runs metadata stays consistent\n");
    return 2;
  }
  const sql = generateTrimSql({ retentionDays });

  if (args["sql-out"] && !dryRun) {
    mkdirSync(path.dirname(path.resolve(args["sql-out"])), { recursive: true });
    writeFileSync(args["sql-out"], sql, "utf8");
  }

  // One fixed clock so the preview and the real pass produce identical stubs (and so identical hashes).
  const nowMs = Date.now();
  const runOpts = { runLogsDir: args["run-logs-dir"], retentionDays, nowMs };
  const preview = args["run-logs-dir"] ? trimAgedNdjsonRunLogs({ ...runOpts, dryRun: true }) : [];

  // Write and verify the metadata SQL BEFORE rewriting any log file, so a failure leaves the logs untouched.
  if (!dryRun && args["run-log-sql-out"] && preview.length) {
    const metaSql = generateLogMetadataSql(preview);
    try {
      mkdirSync(path.dirname(path.resolve(args["run-log-sql-out"])), { recursive: true });
      writeFileSync(args["run-log-sql-out"], metaSql, "utf8");
      if (readFileSync(args["run-log-sql-out"], "utf8") !== metaSql) throw new Error("read-back mismatch");
    } catch (err) {
      process.stderr.write(`could not write metadata SQL to ${args["run-log-sql-out"]}: ${err.message}; no log files were changed\n`);
      return 1;
    }
  }

  const ndjsonUpdates = args["run-logs-dir"] && !dryRun
    ? trimAgedNdjsonRunLogs({ ...runOpts, dryRun: false, onlyPaths: preview.map((u) => u.filePath) })
    : preview;

  process.stdout.write(
    `${JSON.stringify({ ok: true, dryRun, retentionDays, ndjsonTrimmed: ndjsonUpdates.length })}\n`,
  );
  return 0;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  process.exitCode = main();
}
