#!/usr/bin/env node
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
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

export const WA_HEALTH_SQL_REGEX =
  "(wa[[:space:]_-]*health|health\\.wa\\.gov\\.au|umrn|mrn|mha[[:space:]]*2014|clozapine|ward[[:space:]]*[0-9]+|admission|discharged|triage|psychiatri)";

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

/**
 * Trim aged `.ndjson` run-log files under `runLogsDir` (> retentionDays) in-place,
 * returning metadata updates for `heartbeat_runs`.
 */
export function trimAgedNdjsonRunLogs({
  runLogsDir,
  retentionDays = DEFAULT_RETENTION_DAYS,
  nowMs = Date.now(),
  dryRun = false,
} = {}) {
  const updates = [];
  if (!runLogsDir || !existsSync(runLogsDir)) return updates;

  const cutoffMs = nowMs - retentionDays * 24 * 60 * 60 * 1000;

  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile() && entry.name.endsWith(".ndjson")) {
        const st = statSync(fullPath);
        if (st.mtimeMs < cutoffMs) {
          const runId = path.basename(entry.name, ".ndjson");
          const stub = buildNdjsonPointerStub({ runId, trimmedAt: new Date(nowMs).toISOString() });
          if (!dryRun) {
            writeFileSync(fullPath, stub.content, "utf8");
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
    }
  };
  walk(runLogsDir);
  return updates;
}

/**
 * Generate schema-safe Postgres SQL statements for >90d WA Health in-place trimming.
 * - Uses true Postgres snake_case column names
 * - Uses valid jsonb_build_object(...) on jsonb columns
 * - Applies strict WA Health scope filter so non-WA-Health history is untouched
 * - Covers heartbeat_runs, heartbeat_run_events, issue_thread_interactions, and completion_contracts
 */
export function generateTrimSql({ retentionDays = DEFAULT_RETENTION_DAYS } = {}) {
  const interval = `${Math.max(1, Number(retentionDays) || DEFAULT_RETENTION_DAYS)} days`;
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
  { retentionDays = DEFAULT_RETENTION_DAYS, nowMs = Date.now(), dryRun = false } = {},
) {
  const target = dryRun ? structuredClone(snapshot) : snapshot;
  const cutoffMs = nowMs - retentionDays * 24 * 60 * 60 * 1000;
  const counts = {};

  const isExpired = (row) => {
    const ts = row.createdAt || row.created_at || row.updatedAt || row.updated_at;
    const ms = ts ? Date.parse(String(ts)) : NaN;
    return Number.isFinite(ms) && ms < cutoffMs;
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

function parseCliArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--dry-run") {
      args.dryRun = true;
    } else if (a.startsWith("--") && i + 1 < argv.length) {
      args[a.slice(2)] = argv[i + 1];
      i += 1;
    }
  }
  return args;
}

function main() {
  const args = parseCliArgs(process.argv.slice(2));
  const retentionDays = Number(args.days || DEFAULT_RETENTION_DAYS);
  const dryRun = Boolean(args.dryRun);
  const sql = generateTrimSql({ retentionDays });

  if (args["sql-out"] && !dryRun) {
    mkdirSync(path.dirname(path.resolve(args["sql-out"])), { recursive: true });
    writeFileSync(args["sql-out"], sql, "utf8");
  }

  const ndjsonUpdates = args["run-logs-dir"]
    ? trimAgedNdjsonRunLogs({ runLogsDir: args["run-logs-dir"], retentionDays, dryRun })
    : [];

  process.stdout.write(
    `${JSON.stringify({ ok: true, dryRun, retentionDays, ndjsonTrimmed: ndjsonUpdates.length })}\n`,
  );
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main();
}
