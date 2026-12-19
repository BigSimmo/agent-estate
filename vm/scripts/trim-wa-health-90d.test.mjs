import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, utimesSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  TRIM_STUB, validateRetentionDays, trimAgedNdjsonRunLogs, trimSnapshotInMemory,
  generateTrimSql, generateLogMetadataSql, isWaHealthContent,
} from "./trim-wa-health-90d.mjs";

const NOW = Date.parse("2026-12-19T00:00:00Z");
const OLD = new Date(NOW - 120 * 86400_000);
const RECENT = new Date(NOW - 5 * 86400_000);

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "trim-wa-"));
  mkdirSync(join(dir, "co"));
  const files = {
    waOld: ["run-wa-old-0001", '{"msg":"synthetic WA Health triage note"}\n', OLD],
    otherOld: ["run-other-old1", '{"msg":"synthetic build log, nothing clinical"}\n', OLD],
    waRecent: ["run-wa-recent1", '{"msg":"synthetic WA Health triage note"}\n', RECENT],
  };
  for (const [name, content, when] of Object.values(files)) {
    const p = join(dir, "co", `${name}.ndjson`);
    writeFileSync(p, content);
    utimesSync(p, when, when);
  }
  return { dir, path: (k) => join(dir, "co", `${files[k][0]}.ndjson`), content: (k) => files[k][1] };
}

test("validateRetentionDays rejects anything under 90, fractions and junk", () => {
  for (const bad of [0, -1, -90, 1, 30, 89, 90.5, "abc", "", NaN, null]) assert.throws(() => validateRetentionDays(bad), RangeError);
  assert.equal(validateRetentionDays("90"), 90);
  assert.equal(validateRetentionDays(120), 120);
});

test("ndjson trimming only touches aged WA Health logs and reports consistent metadata", () => {
  const f = fixture();
  try {
    const dry = trimAgedNdjsonRunLogs({ runLogsDir: f.dir, retentionDays: 90, nowMs: NOW, dryRun: true });
    assert.equal(dry.length, 1);
    assert.equal(readFileSync(f.path("waOld"), "utf8"), f.content("waOld"));
    const real = trimAgedNdjsonRunLogs({ runLogsDir: f.dir, retentionDays: 90, nowMs: NOW, dryRun: false });
    assert.equal(real.length, 1);
    const trimmed = readFileSync(f.path("waOld"));
    assert.ok(trimmed.toString().includes(TRIM_STUB));
    assert.equal(real[0].logBytes, trimmed.byteLength);
    assert.equal(real[0].logSha256, createHash("sha256").update(trimmed).digest("hex"));
    assert.equal(readFileSync(f.path("otherOld"), "utf8"), f.content("otherOld"));
    assert.equal(readFileSync(f.path("waRecent"), "utf8"), f.content("waRecent"));
    assert.equal(trimAgedNdjsonRunLogs({ runLogsDir: f.dir, retentionDays: 90, nowMs: NOW, dryRun: false }).length, 0);
    assert.match(generateLogMetadataSql(real), /UPDATE "heartbeat_runs" SET "log_bytes" = \d+, "log_sha256" = '[a-f0-9]{64}'/);
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test("days 0 or negative never wipes logs and never builds SQL", () => {
  const f = fixture();
  try {
    for (const days of [0, -5, 30, 89]) {
      assert.throws(() => trimAgedNdjsonRunLogs({ runLogsDir: f.dir, retentionDays: days, nowMs: NOW, dryRun: false }), RangeError);
      assert.throws(() => generateTrimSql({ retentionDays: days }), RangeError);
    }
    assert.equal(readFileSync(f.path("otherOld"), "utf8"), f.content("otherOld"));
    assert.equal(readFileSync(f.path("waOld"), "utf8"), f.content("waOld"));
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test("generateLogMetadataSql refuses malformed run ids", () => {
  assert.throws(() => generateLogMetadataSql([{ runId: "x'; DROP TABLE a;--", logBytes: 1, logSha256: "0".repeat(64) }]));
});

test("in-memory trim only touches expired WA Health rows", () => {
  const snap = {
    issues: [
      { id: 1, createdAt: "2026-06-01T00:00:00Z", description: "synthetic WA Health ward 7 admission", monitorNotes: "n" },
      { id: 2, createdAt: "2026-06-01T00:00:00Z", description: "synthetic deploy notes", monitorNotes: "n" },
      { id: 3, createdAt: "2026-12-10T00:00:00Z", description: "synthetic WA Health triage", monitorNotes: "n" },
    ],
  };
  const dry = trimSnapshotInMemory(snap, { retentionDays: 90, nowMs: NOW, dryRun: true });
  assert.equal(dry.counts.issues, 1);
  assert.equal(snap.issues[0].description, "synthetic WA Health ward 7 admission");
  const real = trimSnapshotInMemory(snap, { retentionDays: 90, nowMs: NOW, dryRun: false });
  assert.equal(real.snapshot.issues[0].description, TRIM_STUB);
  assert.equal(real.snapshot.issues[1].description, "synthetic deploy notes");
  assert.equal(real.snapshot.issues[2].description, "synthetic WA Health triage");
  assert.throws(() => trimSnapshotInMemory(snap, { retentionDays: 0, nowMs: NOW }), RangeError);
});

test("CLI: rejects bad --days, defaults to dry-run, --apply needs a metadata SQL path", () => {
  const f = fixture();
  const script = new URL("./trim-wa-health-90d.mjs", import.meta.url).pathname;
  const run = (...a) => spawnSync(process.execPath, [script, ...a], { encoding: "utf8" });
  try {
    assert.notEqual(run("--days", "0").status, 0);
    assert.notEqual(run("--days", "30", "--run-logs-dir", f.dir).status, 0);
    assert.notEqual(run("--days", "89", "--run-logs-dir", f.dir, "--apply", "--run-log-sql-out", join(f.dir, "x.sql")).status, 0);
    assert.equal(run("--days", "90", "--run-logs-dir", f.dir).status, 0);
    assert.notEqual(run("--days", "-3", "--run-logs-dir", f.dir, "--apply").status, 0);
    const dry = run("--run-logs-dir", f.dir);
    assert.equal(dry.status, 0);
    assert.equal(JSON.parse(dry.stdout).dryRun, true);
    assert.equal(readFileSync(f.path("waOld"), "utf8"), f.content("waOld"));
    assert.notEqual(run("--run-logs-dir", f.dir, "--apply").status, 0);
    assert.equal(readFileSync(f.path("waOld"), "utf8"), f.content("waOld"));
    const sqlOut = join(f.dir, "meta.sql");
    assert.equal(run("--run-logs-dir", f.dir, "--apply", "--run-log-sql-out", sqlOut).status, 0);
    assert.ok(readFileSync(sqlOut, "utf8").includes("log_sha256"));
    assert.ok(readFileSync(f.path("waOld"), "utf8").includes(TRIM_STUB));
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test("WA Health matching is specific and whole-word", () => {
  for (const yes of ["WA Health ward", "see Health WA policy", "healthwa portal", "UMRN A0000001", "MRN: 00000002", "wa_health export", "https://health.wa.gov.au/x"])
    assert.equal(isWaHealthContent(yes), true, yes);
  for (const no of ["Triage the open PRs", "task-admission", "patient admission queue", "clozapine", "ward 7", "psychiatric review", "MHA 2014", "discharged", "MRNA vaccine", "forward health was", "Whealth"])
    assert.equal(isWaHealthContent(no), false, no);
  assert.ok(generateTrimSql({ retentionDays: 90 }).includes("(umrn|mrn)"));
});

test("CLI: --apply writes and verifies metadata SQL before touching logs; unwritable SQL path leaves logs intact", () => {
  const f = fixture();
  const script = new URL("./trim-wa-health-90d.mjs", import.meta.url).pathname;
  try {
    // A directory at the SQL path cannot be written as a file.
    const bad = join(f.dir, "sqldir");
    mkdirSync(bad);
    const r = spawnSync(process.execPath, [script, "--run-logs-dir", f.dir, "--apply", "--run-log-sql-out", bad], { encoding: "utf8" });
    assert.notEqual(r.status, 0);
    assert.equal(readFileSync(f.path("waOld"), "utf8"), f.content("waOld"));
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test("MRN/UMRN only count when an ID-shaped value follows", () => {
  for (const text of ["Add MRN detection to guard proxy", "PHI guard: mask UMRN patterns", "umrn", "MRN: pending"]) {
    assert.equal(isWaHealthContent(text), false, text);
  }
  for (const text of ["UMRN: A1234567", "mrn 12345678", "UMRN # Z7654321", "MRN number 1234567"]) {
    assert.equal(isWaHealthContent(text), true, text);
  }
  assert.equal(isWaHealthContent("WA Health roster"), true);
});

test("SQL regex uses ID-shaped MRN/UMRN", () => {
  const sql = generateTrimSql({ retentionDays: 90 });
  assert.ok(!sql.includes("\\yumrn\\y|"));
  assert.ok(sql.includes("(umrn|mrn)"));
});
