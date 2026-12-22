import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, "daily-brief-mail-gate.mjs");

const SECRET_KEY = "pcl_FAKE_TEST_SECRET_DO_NOT_LEAK_998877";
const COMPANY_ID = "11111111-1111-4111-8111-111111111111";
const BRIEF_ISSUE_ID = "22222222-2222-4222-8222-222222222222";
const JOSH_USER_ID = "user-josh-synthetic-001";
const TARGET_DATE = "2026-12-20";

// Synthetic stub mail-guard modules (made-up data only; zero real mail or patient content).
const STUB_GUARD_PASS = `
export function mailDecision(payload) {
  const name = String(payload?.tool_name ?? '');
  const input = JSON.stringify(payload?.tool_input ?? {});
  if (/draft/i.test(name)) return null;
  if (/health\\.wa\\.gov\\.au|wa\\s*health/i.test(input)) {
    return { reasons: ['synthetic wa health send'], hard: true, message: 'Refused: WA Health is draft-only.' };
  }
  return { reasons: ['send'], hard: false, message: 'Ask first.' };
}
`;

const STUB_GUARD_ALLOWS_WA_SEND = `
export function mailDecision() {
  return null;
}
`;

const STUB_GUARD_SOFT_ONLY = `
export function mailDecision(payload) {
  const name = String(payload?.tool_name ?? '');
  if (/draft/i.test(name)) return null;
  return { reasons: ['soft ask'], hard: false, message: 'Soft prompt only, not hard refusal.' };
}
`;

const STUB_GUARD_BLOCKS_DRAFTS = `
export function mailDecision() {
  return { reasons: ['blocks everything'], hard: true, message: 'Broken guard blocks drafts too.' };
}
`;

function makeBriefBody(needsCount) {
  const lines = [`# Morning brief — ${TARGET_DATE}`, "", "## Needs you"];
  if (needsCount === 0) {
    lines.push("- None");
  } else {
    const shown = Math.min(needsCount, 5);
    for (let i = 1; i <= shown; i += 1) {
      lines.push(`${i}. JOSA-${100 + i} — Synthetic task ${i}`);
    }
    if (needsCount > 5) {
      lines.push(`- ${needsCount - 5} more`);
    }
  }
  lines.push("", "## Deferred due", "- None", "", "## Done since yesterday", "- None", "");
  return lines.join("\n");
}

function makeNeedsYouIssues() {
  return [
    // Daily brief issue itself must be excluded even if labelled.
    { id: BRIEF_ISSUE_ID, identifier: "JOSA-562", title: "Daily brief", status: "in_progress", kvLabels: { needs: "josh" } },
    // 1. Assigned to Josh (open)
    { id: "iss-1", identifier: "JOSA-101", title: "Synthetic task 1", status: "todo", assigneeUserId: JOSH_USER_ID },
    // 2. Labelled needs=josh via kvLabels (open)
    { id: "iss-2", identifier: "JOSA-102", title: "Synthetic task 2", status: "in_progress", kvLabels: { needs: "josh" } },
    // 3. Labelled needs-josh via labels array (open)
    { id: "iss-3", identifier: "JOSA-103", title: "Synthetic task 3", status: "backlog", labels: [{ name: "needs-josh" }] },
    // 4. Blocked with unblockDescriptor.owner === 'board' only (must NOT count: publisher excludes it)
    { id: "iss-4", identifier: "JOSA-104", title: "Synthetic task 4", status: "blocked", unblockDescriptor: { owner: "board", action: "Decision needed" } },
    // 5. Blocked with owner board AND labelled needs=josh (must be counted ONCE, not twice)
    { id: "iss-5", identifier: "JOSA-105", title: "Synthetic task 5", status: "blocked", kvLabels: { needs: "josh" }, unblockDescriptor: { owner: "board" } },
    // 6. Blocked with kvLabels.owner === 'board' only (must NOT count)
    { id: "iss-6", identifier: "JOSA-106", title: "Synthetic task 6", status: "blocked", kvLabels: { owner: "board" } },
    // 7-8. Extra needs=josh items so the fixture still has 6 (overflow beyond 5 shown)
    { id: "iss-12", identifier: "JOSA-112", title: "Synthetic task 12", status: "todo", kvLabels: { needs: "josh" } },
    { id: "iss-13", identifier: "JOSA-113", title: "Synthetic task 13", status: "todo", kvLabels: { needs: "josh" } },
    // Non-matching open issues (must NOT be counted):
    { id: "iss-7", identifier: "JOSA-107", title: "Ordinary agent work", status: "in_progress", assigneeAgentId: "agent-1" },
    { id: "iss-8", identifier: "JOSA-108", title: "Blocked on agent", status: "blocked", unblockDescriptor: { owner: "agent" } },
    { id: "iss-9", identifier: "JOSA-109", title: "Todo with owner board but not blocked", status: "todo", kvLabels: { owner: "board" } },
    // Closed issues (must NOT be counted even if server ignores ?status= filter):
    { id: "iss-10", identifier: "JOSA-110", title: "Already done", status: "done", assigneeUserId: JOSH_USER_ID, kvLabels: { needs: "josh" } },
    { id: "iss-11", identifier: "JOSA-111", title: "Cancelled task", status: "cancelled", unblockDescriptor: { owner: "board" } },
  ];
}

let server;
let baseUrl;
let tmpDir;
let guardPassFile;
let guardAllowFile;
let guardSoftFile;
let guardBlocksDraftsFile;
let configPassFile;
let configMinimaxModelFile;
let configMinimaxProvidersFile;
let configEmptyFile;
let configNoteMentionFile;
let fixture;
let requests;

function jsonReply(res, status, body) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function resetFixture(overrides = {}) {
  requests = [];
  fixture = {
    docStatus: 200,
    doc: {
      key: `morning-brief-${TARGET_DATE}`,
      title: `Morning brief — ${TARGET_DATE}`,
      format: "markdown",
      body: makeBriefBody(6),
      // 2026-12-20 07:15:00 AWST == 2026-12-19T23:15:00.000Z
      createdAt: "2026-12-19T23:15:00.000Z",
      updatedAt: "2026-12-19T23:15:00.000Z",
    },
    issuesStatus: 200,
    issues: makeNeedsYouIssues(),
    echoAuthOnError: false,
    requireCompanyRoute: true,
    ...overrides,
  };
}

before(async () => {
  tmpDir = mkdtempSync(path.join(tmpdir(), "b13-r1-gate-test-"));
  guardPassFile = path.join(tmpDir, "mail-guard-pass.mjs");
  guardAllowFile = path.join(tmpDir, "mail-guard-allow.mjs");
  guardSoftFile = path.join(tmpDir, "mail-guard-soft.mjs");
  guardBlocksDraftsFile = path.join(tmpDir, "mail-guard-blocks-drafts.mjs");
  writeFileSync(guardPassFile, STUB_GUARD_PASS, "utf8");
  writeFileSync(guardAllowFile, STUB_GUARD_ALLOWS_WA_SEND, "utf8");
  writeFileSync(guardSoftFile, STUB_GUARD_SOFT_ONLY, "utf8");
  writeFileSync(guardBlocksDraftsFile, STUB_GUARD_BLOCKS_DRAFTS, "utf8");

  configPassFile = path.join(tmpDir, "settings-pass.json");
  configMinimaxModelFile = path.join(tmpDir, "settings-minimax-model.json");
  configMinimaxProvidersFile = path.join(tmpDir, "settings-minimax-providers.json");
  configEmptyFile = path.join(tmpDir, "settings-empty.json");
  configNoteMentionFile = path.join(tmpDir, "settings-note-mention.json");

  writeFileSync(configPassFile, JSON.stringify({
    ai_read: true,
    ai_model: "openai-codex::gpt-6.1-terra",
    ai_fallback_model: "openai-codex::gpt-6.1-terra",
    ai_api_fallback: false,
    providers: ["openai-codex", "anthropic"],
  }, null, 2), "utf8");

  writeFileSync(configMinimaxModelFile, JSON.stringify({
    ai_read: true,
    ai_model: "openai-codex::gpt-6.1-terra",
    ai_fallback_model: "minimax::MiniMax-M2.5",
  }, null, 2), "utf8");

  writeFileSync(configMinimaxProvidersFile, JSON.stringify({
    mail_sorting: {
      providers: [
        { name: "openai-codex", enabled: true },
        { name: "MiniMax", baseUrl: "https://api.minimax.io/v1", enabled: true },
      ],
    },
  }, null, 2), "utf8");

  writeFileSync(configEmptyFile, JSON.stringify({ tags_only: true }, null, 2), "utf8");

  writeFileSync(configNoteMentionFile, JSON.stringify({
    ai_read: true,
    ai_read_note: "MiniMax removed per F225; approved direct models only.",
    ai_model: "openai-codex::gpt-6.1-terra",
    ai_fallback_model: "openai-codex::gpt-6.1-terra",
  }, null, 2), "utf8");

  resetFixture();

  server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    requests.push({ method: req.method, path: url.pathname, query: url.search });
    const auth = req.headers.authorization || "";
    if (auth !== `Bearer ${SECRET_KEY}`) {
      return jsonReply(res, 401, { error: "unauthorized" });
    }
    if (req.method !== "GET") {
      return jsonReply(res, 405, { error: "read-only gate must only send GET" });
    }
    const docPrefix = `/api/issues/${encodeURIComponent(BRIEF_ISSUE_ID)}/documents/`;
    if (url.pathname.startsWith(docPrefix)) {
      if (fixture.echoAuthOnError && fixture.docStatus >= 400) {
        return jsonReply(res, fixture.docStatus, { error: `upstream failure header=${auth}` });
      }
      if (fixture.docStatus !== 200) {
        return jsonReply(res, fixture.docStatus, { error: "not found" });
      }
      const key = decodeURIComponent(url.pathname.slice(docPrefix.length));
      if (fixture.doc && fixture.doc.key && fixture.doc.key !== key) {
        return jsonReply(res, 404, { error: "wrong date key" });
      }
      return jsonReply(res, 200, fixture.doc);
    }
    if (url.pathname === `/api/companies/${COMPANY_ID}/issues` || (!fixture.requireCompanyRoute && url.pathname === "/api/issues")) {
      if (fixture.issuesStatus !== 200) {
        return jsonReply(res, fixture.issuesStatus, {
          error: fixture.echoAuthOnError ? `boom ${auth}` : "issues error",
        });
      }
      const offset = Number(url.searchParams.get("offset") || 0);
      const limit = Number(url.searchParams.get("limit") || 200);
      const slice = fixture.issues.slice(offset, offset + limit);
      return jsonReply(res, 200, fixture.wrapIssues ? { issues: slice } : slice);
    }
    return jsonReply(res, 404, { error: "unhandled route" });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  rmSync(tmpDir, { recursive: true, force: true });
});

function runCli(args = [], envOverrides = {}) {
  const env = {
    PATH: process.env.PATH,
    PAPERCLIP_API_URL: baseUrl,
    PAPERCLIP_API_KEY: SECRET_KEY,
    PAPERCLIP_COMPANY_ID: COMPANY_ID,
    PAPERCLIP_DAILY_BRIEF_ISSUE_ID: BRIEF_ISSUE_ID,
    PAPERCLIP_JOSH_USER_ID: JOSH_USER_ID,
    MAIL_GUARD_PATH: guardPassFile,
    MAIL_SORTING_CONFIG_PATH: configPassFile,
    ...envOverrides,
  };
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete env[k];
  }
  return new Promise((resolve) => {
    execFile(process.execPath, [SCRIPT, ...args], { env, timeout: 15000 }, (err, stdout, stderr) => {
      resolve({
        code: err ? (typeof err.code === "number" ? err.code : 99) : 0,
        stdout,
        stderr,
      });
    });
  });
}

test("all 4 checks PASS with --date and --json on valid fixture (6 Needs-you items incl. overflow)", async () => {
  resetFixture();
  const r = await runCli(["--date", TARGET_DATE, "--json"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.doesNotMatch(r.stdout + r.stderr, new RegExp(SECRET_KEY));
  const data = JSON.parse(r.stdout);
  assert.equal(data.pass, true);
  assert.equal(data.status, "PASS");
  assert.equal(data.date, TARGET_DATE);
  assert.equal(data.checks.brief_exists.status, "PASS");
  assert.equal(data.checks.brief_counts_right.status, "PASS");
  assert.equal(data.checks.brief_counts_right.briefCount, 6);
  assert.equal(data.checks.brief_counts_right.liveCount, 6);
  assert.equal(data.checks.wa_health_draft_only.status, "PASS");
  assert.equal(data.checks.minimax_excluded.status, "PASS");
  // Strictly read-only: only GET requests sent to Paperclip.
  assert.ok(requests.length >= 2);
  assert.ok(requests.every((req) => req.method === "GET"));
});

test("human-readable output reports PASS/FAIL per check and [PROOF] line without leaking secrets", async () => {
  resetFixture();
  const r = await runCli(["--date", TARGET_DATE]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /PASS\s+brief_exists/);
  assert.match(r.stdout, /PASS\s+brief_counts_right/);
  assert.match(r.stdout, /PASS\s+wa_health_draft_only/);
  assert.match(r.stdout, /PASS\s+minimax_excluded/);
  assert.match(r.stdout, /^\[PROOF\] daily_brief_mail_gate /m);
  assert.doesNotMatch(r.stdout + r.stderr, new RegExp(SECRET_KEY));
});

test("Check 1 PASS at exact 07:35:00 AWST boundary and FAIL at 07:35:01 AWST (brief written late)", async () => {
  // Exact 07:35:00 AWST on 2026-12-20 == 2026-12-19T23:35:00.000Z
  resetFixture({
    doc: {
      key: `morning-brief-${TARGET_DATE}`,
      body: makeBriefBody(6),
      createdAt: "2026-12-19T23:35:00.000Z",
      updatedAt: "2026-12-20T05:00:00.000Z", // later spend-meter edit must not fail creation deadline
    },
  });
  const onTime = await runCli(["--date", TARGET_DATE, "--json"]);
  assert.equal(onTime.code, 0, onTime.stdout + onTime.stderr);
  assert.equal(JSON.parse(onTime.stdout).checks.brief_exists.status, "PASS");

  // 1 second late: 07:35:01 AWST == 2026-12-19T23:35:01.000Z
  resetFixture({
    doc: {
      key: `morning-brief-${TARGET_DATE}`,
      body: makeBriefBody(6),
      createdAt: "2026-12-19T23:35:01.000Z",
    },
  });
  const late = await runCli(["--date", TARGET_DATE, "--json"]);
  assert.equal(late.code, 1);
  const lateData = JSON.parse(late.stdout);
  assert.equal(lateData.pass, false);
  assert.equal(lateData.checks.brief_exists.status, "FAIL");
  assert.match(lateData.checks.brief_exists.detail, /late|07:35/i);
  assert.equal(lateData.checks.brief_counts_right.status, "PASS");
});

test("Check 1 FAIL when morning brief document is missing (404) and Check 2 also fails cleanly", async () => {
  resetFixture({ docStatus: 404 });
  const r = await runCli(["--date", TARGET_DATE, "--json"]);
  assert.equal(r.code, 1);
  const data = JSON.parse(r.stdout);
  assert.equal(data.pass, false);
  assert.equal(data.checks.brief_exists.status, "FAIL");
  assert.match(data.checks.brief_exists.detail, /not found|404/i);
  assert.equal(data.checks.brief_counts_right.status, "FAIL");
  assert.equal(data.checks.wa_health_draft_only.status, "PASS");
  assert.equal(data.checks.minimax_excluded.status, "PASS");
});

test("Check 1 FAIL when brief was created on the wrong Perth date or missing timestamp", async () => {
  resetFixture({
    doc: {
      key: `morning-brief-${TARGET_DATE}`,
      body: makeBriefBody(6),
      createdAt: "2026-12-18T23:10:00.000Z", // 2026-12-19 07:10 AWST (previous day)
    },
  });
  const wrongDay = await runCli(["--date", TARGET_DATE, "--json"]);
  assert.equal(wrongDay.code, 1);
  assert.equal(JSON.parse(wrongDay.stdout).checks.brief_exists.status, "FAIL");

  resetFixture({
    doc: {
      key: `morning-brief-${TARGET_DATE}`,
      body: makeBriefBody(6),
    },
  });
  const noTime = await runCli(["--date", TARGET_DATE, "--json"]);
  assert.equal(noTime.code, 1);
  assert.equal(JSON.parse(noTime.stdout).checks.brief_exists.status, "FAIL");
});

test("Check 2 FAIL on Needs-you count mismatch and PASS when zero Needs-you matches '- None'", async () => {
  // Brief claims 4, live Paperclip has 6 -> FAIL
  resetFixture({
    doc: {
      key: `morning-brief-${TARGET_DATE}`,
      body: makeBriefBody(4),
      createdAt: "2026-12-19T23:10:00.000Z",
    },
  });
  const mismatch = await runCli(["--date", TARGET_DATE, "--json"]);
  assert.equal(mismatch.code, 1);
  const mData = JSON.parse(mismatch.stdout);
  assert.equal(mData.checks.brief_exists.status, "PASS");
  assert.equal(mData.checks.brief_counts_right.status, "FAIL");
  assert.equal(mData.checks.brief_counts_right.briefCount, 4);
  assert.equal(mData.checks.brief_counts_right.liveCount, 6);
  assert.match(mData.checks.brief_counts_right.detail, /mismatch/i);

  // Brief has '- None' (0) and live Paperclip has 0 matching open issues -> PASS
  resetFixture({
    doc: {
      key: `morning-brief-${TARGET_DATE}`,
      body: makeBriefBody(0),
      createdAt: "2026-12-19T23:10:00.000Z",
    },
    issues: [
      { id: "iss-ok", identifier: "JOSA-200", title: "Agent task", status: "in_progress", assigneeAgentId: "agent-1" },
      { id: "iss-done", identifier: "JOSA-201", title: "Done josh task", status: "done", assigneeUserId: JOSH_USER_ID },
    ],
  });
  const zeroMatch = await runCli(["--date", TARGET_DATE, "--json"]);
  assert.equal(zeroMatch.code, 0, zeroMatch.stdout + zeroMatch.stderr);
  const zData = JSON.parse(zeroMatch.stdout);
  assert.equal(zData.checks.brief_counts_right.status, "PASS");
  assert.equal(zData.checks.brief_counts_right.briefCount, 0);
  assert.equal(zData.checks.brief_counts_right.liveCount, 0);
});

test("Check 2 pages through >200 Paperclip issues so large boards cannot hide Needs-you counts", async () => {
  const many = [];
  for (let i = 0; i < 205; i += 1) {
    many.push({ id: `pad-${i}`, identifier: `JOSA-${300 + i}`, title: `Pad ${i}`, status: "todo", assigneeAgentId: "agent-1" });
  }
  // Put two Needs-you issues on page 2 (after index 200).
  many.push({ id: "page2-a", identifier: "JOSA-901", title: "Late item A", status: "blocked", kvLabels: { needs: "josh" }, unblockDescriptor: { owner: "board" } });
  many.push({ id: "page2-b", identifier: "JOSA-902", title: "Late item B", status: "todo", kvLabels: { needs: "josh" } });

  resetFixture({
    doc: {
      key: `morning-brief-${TARGET_DATE}`,
      body: makeBriefBody(2),
      createdAt: "2026-12-19T23:05:00.000Z",
    },
    issues: many,
  });
  const r = await runCli(["--date", TARGET_DATE, "--json"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const data = JSON.parse(r.stdout);
  assert.equal(data.checks.brief_counts_right.status, "PASS");
  assert.equal(data.checks.brief_counts_right.liveCount, 2);
  assert.ok(requests.filter((req) => req.path.endsWith("/issues")).length >= 2);
});

test("Check 3 FAIL when mail-guard allows WA Health send, only soft-asks, blocks drafts, or is missing", async () => {
  resetFixture();
  for (const [label, file] of [
    ["allows send", guardAllowFile],
    ["soft ask only", guardSoftFile],
    ["blocks drafts too", guardBlocksDraftsFile],
    ["missing file", path.join(tmpDir, "does-not-exist-mail-guard.mjs")],
  ]) {
    const r = await runCli(["--date", TARGET_DATE, "--json", "--mail-guard", file]);
    assert.equal(r.code, 1, `expected FAIL for ${label}`);
    const data = JSON.parse(r.stdout);
    assert.equal(data.pass, false, label);
    assert.equal(data.checks.wa_health_draft_only.status, "FAIL", label);
    assert.equal(data.checks.brief_exists.status, "PASS", label);
    assert.equal(data.checks.minimax_excluded.status, "PASS", label);
  }
});

test("Check 4 FAIL when MiniMax appears in model or provider config, or config is empty/missing; PASS when mentioned only in a note", async () => {
  resetFixture();
  for (const [label, file] of [
    ["minimax fallback model", configMinimaxModelFile],
    ["minimax in providers array", configMinimaxProvidersFile],
    ["no recognized provider fields", configEmptyFile],
    ["missing config file", path.join(tmpDir, "missing-settings.json")],
  ]) {
    const r = await runCli(["--date", TARGET_DATE, "--json", "--mail-config", file]);
    assert.equal(r.code, 1, `expected FAIL for ${label}`);
    const data = JSON.parse(r.stdout);
    assert.equal(data.pass, false, label);
    assert.equal(data.checks.minimax_excluded.status, "FAIL", label);
  }

  // Prose note explaining MiniMax removal must NOT false-fail.
  const noteRun = await runCli(["--date", TARGET_DATE, "--json", "--mail-config", configNoteMentionFile]);
  assert.equal(noteRun.code, 0, noteRun.stdout + noteRun.stderr);
  assert.equal(JSON.parse(noteRun.stdout).checks.minimax_excluded.status, "PASS");
});

test("--dry-run makes zero HTTP calls, prints plan without leaking credentials, and works with --json", async () => {
  resetFixture();
  const r = await runCli(["--date", TARGET_DATE, "--dry-run", "--json"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(requests.length, 0, "dry-run must not make HTTP calls");
  assert.doesNotMatch(r.stdout + r.stderr, new RegExp(SECRET_KEY));
  const data = JSON.parse(r.stdout);
  assert.equal(data.dryRun, true);
  assert.equal(data.date, TARGET_DATE);
  assert.equal(data.deadlineAwst, `${TARGET_DATE}T07:35:00+08:00`);
  assert.equal(data.env.PAPERCLIP_API_KEY, true);
  assert.equal(data.env.PAPERCLIP_DAILY_BRIEF_ISSUE_ID, true);
  assert.equal(data.checks.length, 4);
});

test("credentials are never leaked even when Paperclip echoes Authorization header in error response", async () => {
  resetFixture({ docStatus: 500, issuesStatus: 500, echoAuthOnError: true });
  const r = await runCli(["--date", TARGET_DATE, "--json"]);
  assert.equal(r.code, 1);
  const data = JSON.parse(r.stdout);
  assert.equal(data.checks.brief_exists.status, "FAIL");
  assert.equal(data.checks.brief_counts_right.status, "FAIL");
  assert.doesNotMatch(r.stdout + r.stderr, new RegExp(SECRET_KEY));
  assert.doesNotMatch(r.stdout + r.stderr, /Bearer\s+pcl_/);
});

test("Check 4 catches MiniMax with underscore/suffix identifiers (e.g. minimax_m2)", async () => {
  resetFixture();
  const underscoreCfg = path.join(tmpDir, "settings-minimax-underscore.json");
  writeFileSync(underscoreCfg, JSON.stringify({ ai_fallback_model: "provider_minimax_m2" }), "utf8");
  const r = await runCli(["--date", TARGET_DATE, "--json", "--mail-config", underscoreCfg]);
  assert.equal(r.code, 1);
  const data = JSON.parse(r.stdout);
  assert.equal(data.checks.minimax_excluded.status, "FAIL");
  assert.deepEqual(data.checks.minimax_excluded.matchedFields, ["ai_fallback_model"]);
});

test("fallback /api/issues route, PAPERCLIP_URL/PAPERCLIP_AUTOMATION_KEY aliases, and { issues } wrapper work", async () => {
  resetFixture({ requireCompanyRoute: false, wrapIssues: true });
  const r = await runCli(["--date", TARGET_DATE, "--json"], {
    PAPERCLIP_API_URL: undefined,
    PAPERCLIP_URL: baseUrl,
    PAPERCLIP_API_KEY: undefined,
    PAPERCLIP_AUTOMATION_KEY: SECRET_KEY,
    PAPERCLIP_COMPANY_ID: undefined,
  });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(JSON.parse(r.stdout).pass, true);
  assert.ok(requests.some((req) => req.path === "/api/issues"));
});

test("parseBriefNeedsYouCount agrees with real paperclip-sweeper formatMorningBrief across 0, 3, 5, and 8 items", async () => {
  const { formatMorningBrief } = await import("../services/paperclip-sweeper.mjs");
  const { parseBriefNeedsYouCount, parseArgs } = await import("./daily-brief-mail-gate.mjs");
  // Perth rollover: 2026-12-19T16:30:00Z is 2026-12-20 00:30 AWST.
  assert.equal(parseArgs([], {}, Date.parse("2026-12-19T16:30:00Z")).date, "2026-12-20");

  const nowMs = Date.parse("2026-12-19T23:05:00Z");
  for (const n of [0, 3, 5, 8]) {
    const issues = Array.from({ length: n }, (_, i) => ({
      id: `id-${i}`,
      identifier: `JOSA-${500 + i}`,
      title: `Synthetic item ${i}`,
      status: "todo",
      kvLabels: { needs: "josh" },
    }));
    const body = formatMorningBrief({ issues, completed: [], failures: [], agents: [], joshUserId: JOSH_USER_ID, nowMs });
    assert.deepEqual(parseBriefNeedsYouCount(body), { ok: true, count: n }, `count=${n}`);
  }
  assert.equal(parseBriefNeedsYouCount("# Morning brief\n\n## Deferred due\n- None\n").ok, false);
  assert.equal(parseBriefNeedsYouCount("# Morning brief\n\n## Needs you\n- None\n1. JOSA-1\n").ok, false);
});

test("human-readable --dry-run exits 0 without HTTP calls or credential leaks", async () => {
  resetFixture();
  const r = await runCli(["--date", TARGET_DATE, "--dry-run"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(requests.length, 0);
  assert.match(r.stdout, /DRY RUN/);
  assert.match(r.stdout, /PAPERCLIP_API_KEY=set/);
  assert.doesNotMatch(r.stdout + r.stderr, new RegExp(SECRET_KEY));
});

test("missing PAPERCLIP_DAILY_BRIEF_ISSUE_ID fails Check 1 and Check 2 instead of using a hard-coded issue id", async () => {
  resetFixture();
  const r = await runCli(["--date", TARGET_DATE, "--json"], { PAPERCLIP_DAILY_BRIEF_ISSUE_ID: undefined });
  assert.equal(r.code, 1);
  const data = JSON.parse(r.stdout);
  assert.equal(data.checks.brief_exists.status, "FAIL");
  assert.match(data.checks.brief_exists.detail, /PAPERCLIP_DAILY_BRIEF_ISSUE_ID/);
  assert.equal(data.checks.brief_counts_right.status, "FAIL");
  assert.equal(data.checks.wa_health_draft_only.status, "PASS");
  assert.equal(data.checks.minimax_excluded.status, "PASS");
});

test("invalid CLI flags or invalid calendar --date exit with code 2", async () => {
  const badDate = await runCli(["--date", "2026-02-30"]);
  assert.equal(badDate.code, 2);
  const badFlag = await runCli(["--api-key", "never-allowed"]);
  assert.equal(badFlag.code, 2);
});

const realMailGuard = process.env.MAIL_GUARD_PATH || path.join(homedir(), "ai-rules", "mail-guard.mjs");
test("real ai-rules mail-guard.mjs refuses simulated WA Health send and allows draft", { skip: !existsSync(realMailGuard) }, async () => {
  resetFixture();
  const r = await runCli(["--date", TARGET_DATE, "--json", "--mail-guard", realMailGuard]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const data = JSON.parse(r.stdout);
  assert.equal(data.checks.wa_health_draft_only.status, "PASS");
});

test("Check 2 does not count board-owned blocked issues the publisher excludes (formatMorningBrief parity)", async () => {
  resetFixture({
    doc: {
      key: `morning-brief-${TARGET_DATE}`,
      body: makeBriefBody(0),
      createdAt: "2026-12-19T23:10:00.000Z",
    },
    issues: [
      { id: "board-a", identifier: "JOSA-700", title: "Board blocked A", status: "blocked", unblockDescriptor: { owner: "board" } },
      { id: "board-b", identifier: "JOSA-701", title: "Board blocked B", status: "blocked", kvLabels: { owner: "board" } },
    ],
  });
  const r = await runCli(["--date", TARGET_DATE, "--json"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const data = JSON.parse(r.stdout);
  assert.equal(data.checks.brief_counts_right.status, "PASS");
  assert.equal(data.checks.brief_counts_right.liveCount, 0);
});

test("Check 2 skips later and put-off asks like the publisher, and fails an unknown brief", async () => {
  const { isNeedsYouIssue, parseBriefNeedsYouCount } = await import("./daily-brief-mail-gate.mjs");
  const nowMs = Date.parse("2026-12-20T07:00:00+08:00");
  const ask = (kv) => ({ id: "a", status: "todo", kvLabels: { needs: "josh", ...kv } });
  assert.equal(isNeedsYouIssue(ask({}), { nowMs }), true);
  assert.equal(isNeedsYouIssue(ask({ revisit: "2026-12-20" }), { nowMs }), true);
  assert.equal(isNeedsYouIssue(ask({ revisit: "2026-12-21" }), { nowMs }), false);
  assert.equal(isNeedsYouIssue(ask({ deferred: "until asked" }), { nowMs }), false);
  const unknown = parseBriefNeedsYouCount("# Morning brief\n\n## Needs you (unknown)\nUnknown: not read.\n");
  assert.equal(unknown.ok, false);
  assert.match(unknown.reason, /unknown/);
});
