import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, utimesSync, rmSync, truncateSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  agySessionFromArgs, agySessionFromRun, claudeSessionFromArgs, codexSessionId, readAgyLogText, readAgyUsage,
  MAX_FILE_BYTES, readClaudeUsage, readCodexUsage, readLines, reportRunUsage, snapshotAgyLog,
} from "./run-usage.mjs";

const START = Date.parse("2026-12-19T10:00:00Z");
const ids = { PAPERCLIP_API_URL: "http://paperclip.test", PAPERCLIP_API_KEY: "synthetic-key", PAPERCLIP_COMPANY_ID: "co1",
  PAPERCLIP_AGENT_ID: "ag1", PAPERCLIP_RUN_ID: "run1" };

function fixture() {
  const home = mkdtempSync(path.join(tmpdir(), "usage-"));
  const put = (rel, lines, mtimeMs) => {
    const file = path.join(home, rel);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    utimesSync(file, mtimeMs / 1000, mtimeMs / 1000);
    return file;
  };
  return { home, put, done: () => rmSync(home, { recursive: true, force: true }) };
}
const after = START + 60_000;
const asst = (id, model, u, text = "SECRET-PROMPT-TEXT", timestamp = new Date(after).toISOString()) => ({
  type: "assistant", timestamp, message: { id, model, content: [{ type: "text", text }], usage: u },
});
const SESSION = "019bc0e0-0000-7000-8000-000000000001";
const PEER_SESSION = "019bc0e0-0000-7000-8000-000000000002";
const SUBAGENT_SESSION = "019bc0e0-0000-7000-8000-000000000003";
const CWD = "/work/p";
const CLAUDE = ".claude/projects/-work-p";
const CODEX = ".codex/sessions/2026/12/19/rollout-2026-12-19T10-00-00";
const agyPath = (id) => `.gemini/antigravity-cli/brain/${id}/.system_generated/logs/transcript.jsonl`;
const agyStep = (step, model, { i = 0, c = 0, o = 0 } = {}, createdAt = new Date(after).toISOString()) => ({
  step_index: step,
  type: "PLANNER_RESPONSE",
  status: "DONE",
  created_at: createdAt,
  model,
  input_tokens: i,
  cache_read_tokens: c,
  output_tokens: o,
  content: "SECRET-AGY-PROMPT-OR-REPLY",
  thinking: "SECRET-AGY-THINKING",
});

const scoped = (f, cwd = CWD) => ({ home: f.home, cwd, sessionId: SESSION });

test("no workspace means no usage and no cost event, even with an active session", async (t) => {
  const f = fixture();
  t.after(f.done);
  f.put(`.claude/projects/-work-shared/${SESSION}.jsonl`, [asst("m1", "c", { output_tokens: 5 })], after);
  f.put(`.codex/sessions/2026/12/19/rollout-2026-12-19T10-00-00-${SESSION}.jsonl`, [
    { type: "turn_context", payload: { cwd: "/work/shared", model: "c" } }, tcount(0, 0, 5),
  ], after);
  const calls = [];
  for (const kind of ["claude", "codex"]) {
    const options = { kind, startedAtMs: START, env: ids, home: f.home,
      post: async (...args) => { calls.push(args); return { ok: true, status: 201 }; } };
    assert.deepEqual(await reportRunUsage({ ...options, sessionId: SESSION }), { sent: 0, skipped: "missing_cwd" });
    assert.deepEqual(await reportRunUsage({ ...options, cwd: "/work/shared" }), { sent: 0, skipped: "missing_session" });
  }
  assert.equal(calls.length, 0);
});

test("Claude: a Windows workspace matches across case, and only the selected session and its subagents count", (t) => {
  const f = fixture();
  t.after(f.done);
  const project = ".claude/projects/C--Work-Shared";
  const line = (id, n) => asst(id, "c", { output_tokens: n });
  f.put(`${project}/${SESSION}.jsonl`, [line("ours", 5)], after);
  f.put(`${project}/${SESSION}/subagents/agent-1.jsonl`, [line("ours-subagent", 2)], after);
  f.put(`${project}/${PEER_SESSION}.jsonl`, [line("peer", 99)], after);
  f.put(`${project}/${PEER_SESSION}/subagents/agent-1.jsonl`, [line("peer-subagent", 8)], after);
  const options = { sinceMs: START, home: f.home, env: {}, cwd: "c:\\work\\SHARED", platform: "win32" };
  assert.deepEqual(readClaudeUsage({ ...options, sessionId: SESSION }),
    [{ provider: "anthropic", model: "c", inputTokens: 0, cachedInputTokens: 0, outputTokens: 7 }]);
  assert.deepEqual(readClaudeUsage({ ...options, cwd: "C:\\Work\\Shared" }), []);
});

test("Codex: two concurrent rollouts in the same folder are attributed by session ID", (t) => {
  const f = fixture();
  t.after(f.done);
  const options = { sinceMs: START, home: f.home, env: {}, cwd: "/work/shared" };
  for (const [sessionId, n] of [[SESSION, 5], [PEER_SESSION, 99]]) {
    f.put(`.codex/sessions/2026/12/19/rollout-2026-12-19T10-00-00-${sessionId}.jsonl`, [
      { type: "turn_context", payload: { cwd: options.cwd, model: "c" } }, tcount(0, 0, n),
    ], after);
  }
  assert.deepEqual(readCodexUsage({ ...options, sessionId: SESSION }),
    [{ provider: "openai", model: "c", inputTokens: 0, cachedInputTokens: 0, outputTokens: 5 }]);
  assert.deepEqual(readCodexUsage(options), []);
});

test("Codex: identify the launched session from its startup metadata, not from prompt or answer text", () => {
  const header = `OpenAI Codex v0.172.0\r\n--------\r\nworkdir: C:\\Work\r\n\u001b[1msession id:\u001b[0m ${SESSION}\r\n--------\r\n`;
  const spoof = `user\r\nsession id: ${PEER_SESSION}\r\n`;
  assert.equal(codexSessionId({ stderr: header + spoof }), SESSION);
  assert.equal(codexSessionId({ stderr: "warning: fixture startup warning\r\n" + header + spoof }), SESSION);
  assert.equal(codexSessionId({ stderr: spoof }), undefined);
  const started = JSON.stringify({ type: "thread.started", thread_id: SESSION });
  const laterEvent = JSON.stringify({ type: "thread.started", thread_id: PEER_SESSION });
  assert.equal(codexSessionId({ stdout: `${started}\n${laterEvent}` }, { json: true }), SESSION);
  assert.equal(codexSessionId({ stdout: `{}\n${started}` }, { json: true }), undefined);
});

test("Claude: counts each message id once and sums per model", () => {
  const f = fixture();
  f.put(CLAUDE + "/" + SESSION + ".jsonl", [
    asst("m1", "model-a", { input_tokens: 10, cache_creation_input_tokens: 5, cache_read_input_tokens: 100, output_tokens: 7 }),
    asst("m1", "model-a", { input_tokens: 10, cache_creation_input_tokens: 5, cache_read_input_tokens: 100, output_tokens: 7 }),
    asst("m2", "model-a", { input_tokens: 1, cache_read_input_tokens: 2, output_tokens: 3 }),
    asst("m3", "model-b", { input_tokens: 4, output_tokens: 5 }),
    { type: "user", message: { content: "hello" } },
  ], after);
  const rows = readClaudeUsage({ sinceMs: START, env: {}, ...scoped(f) });
  const by = Object.fromEntries(rows.map((r) => [r.model, r]));
  assert.deepEqual(by["model-a"], { provider: "anthropic", model: "model-a", inputTokens: 16, cachedInputTokens: 102, outputTokens: 10 });
  assert.deepEqual(by["model-b"], { provider: "anthropic", model: "model-b", inputTokens: 4, cachedInputTokens: 0, outputTokens: 5 });
  f.done();
});

test("Codex: takes the last total (reasoning tokens are already inside output) and the turn_context model", () => {
  const f = fixture();
  const tc = (n, c, o, r) => ({ type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: n, cached_input_tokens: c, output_tokens: o, reasoning_output_tokens: r } } } });
  f.put(CODEX + "-" + SESSION + ".jsonl", [
    { type: "turn_context", payload: { model: "codex-x", cwd: CWD } }, tc(100, 40, 10, 0), tc(300, 100, 50, 20),
  ], after);
  const rows = readCodexUsage({ sinceMs: START, env: {}, ...scoped(f) });
  assert.deepEqual(rows, [{ provider: "openai", model: "codex-x", inputTokens: 200, cachedInputTokens: 100, outputTokens: 50 }]);
  f.done();
});

test("files older than the run start are ignored", () => {
  const f = fixture();
  f.put(CLAUDE + "/" + SESSION + ".jsonl", [asst("m1", "model-a", { input_tokens: 9, output_tokens: 9 })], START - 60_000);
  assert.deepEqual(readClaudeUsage({ sinceMs: START, env: {}, ...scoped(f) }), []);
  f.done();
});

test("payload has only ids, model, token counts: no text fields; billing type follows the lane", async () => {
  const f = fixture();
  f.put(CLAUDE + "/" + SESSION + ".jsonl", [asst("m1", "model-a", { input_tokens: 3, output_tokens: 4 }, "SECRET-PROMPT-TEXT")], after);
  const calls = [];
  const post = async (route, opts) => { calls.push({ route, ...opts }); return { ok: true, status: 201 }; };
  const r = await reportRunUsage({ kind: "claude", startedAtMs: START, post, env: ids, ...scoped(f), nowMs: after, issueId: "iss1" });
  assert.equal(r.sent, 1);
  assert.equal(calls[0].route, "/companies/co1/cost-events");
  const b = calls[0].body;
  assert.deepEqual(Object.keys(b).sort(), ["agentId", "billingType", "cachedInputTokens", "costCents", "costStatus", "heartbeatRunId",
    "idempotencyKey", "inputTokens", "issueId", "model", "occurredAt", "outputTokens", "provider"].sort());
  assert.equal(b.costCents, "0"); assert.equal(b.costStatus, "unpriced"); assert.equal(b.billingType, "subscription_included");
  assert.equal(b.idempotencyKey, "run1:model-a");
  assert.ok(!JSON.stringify(calls).includes("SECRET-PROMPT-TEXT"));
  f.put(CODEX + "-" + SESSION + ".jsonl", [{ type: "turn_context", payload: { model: "c", cwd: CWD } },
    { type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 5, cached_input_tokens: 0, output_tokens: 1 } } } }], after);
  calls.length = 0;
  await reportRunUsage({ kind: "codex", startedAtMs: START, post, env: ids, ...scoped(f), apiLane: true });
  assert.equal(calls[0].body.billingType, "metered_api");
  f.done();
});

test("Paperclip 404 and a thrown fetch are swallowed", async () => {
  const f = fixture();
  f.put(CLAUDE + "/" + SESSION + ".jsonl", [asst("m1", "model-a", { input_tokens: 3, output_tokens: 4 })], after);
  assert.equal((await reportRunUsage({ kind: "claude", startedAtMs: START, env: ids, ...scoped(f),
    post: async () => ({ ok: false, status: 404 }) })).sent, 0);
  const r = await reportRunUsage({ kind: "claude", startedAtMs: START, env: ids, ...scoped(f),
    post: async () => { throw new Error("boom"); } });
  assert.equal(r.sent, 0);
  f.done();
});

test("a hung post is cut off by the timeout", async () => {
  const f = fixture();
  f.put(CLAUDE + "/" + SESSION + ".jsonl", [asst("m1", "model-a", { input_tokens: 3, output_tokens: 4 })], after);
  const r = await reportRunUsage({ kind: "claude", startedAtMs: START, env: ids, ...scoped(f), timeoutMs: 50, post: () => new Promise(() => {}) });
  assert.equal(r.sent, 0);
  f.done();
});

test("disabled flag, missing ids and agy missing file send nothing", async () => {
  const f = fixture();
  f.put(CLAUDE + "/" + SESSION + ".jsonl", [asst("m1", "model-a", { input_tokens: 3, output_tokens: 4 })], after);
  let n = 0;
  const post = async () => { n += 1; return { ok: true, status: 201 }; };
  await reportRunUsage({ kind: "claude", startedAtMs: START, post, env: { ...ids, PAPERCLIP_USAGE_REPORT: "0" }, ...scoped(f) });
  await reportRunUsage({ kind: "claude", startedAtMs: START, post, env: { ...ids, PAPERCLIP_AGENT_ID: "" }, ...scoped(f) });
  await reportRunUsage({ kind: "claude", startedAtMs: START, post, env: { ...ids, PAPERCLIP_API_KEY: "" }, ...scoped(f) });
  await reportRunUsage({ kind: "agy", startedAtMs: START, post, env: ids, ...scoped(f) });
  assert.equal(n, 0);
  f.done();
});

const stamp = (obj, iso) => ({ ...obj, timestamp: iso });
const before = new Date(START - 60_000).toISOString();
const later = new Date(START + 30_000).toISOString();
const tcount = (n, c, o) => ({ type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: n, cached_input_tokens: c, output_tokens: o, reasoning_output_tokens: 5 } } } });

test("Codex: reasoning tokens are not added on top of output tokens", () => {
  const f = fixture();
  f.put(CODEX + "-" + SESSION + ".jsonl", [{ type: "turn_context", payload: { model: "c", cwd: CWD } }, tcount(10, 0, 8)], after);
  assert.equal(readCodexUsage({ sinceMs: START, env: {}, ...scoped(f) })[0].outputTokens, 8);
  f.done();
});

test("Codex: a resumed session only counts usage after the run start", () => {
  const f = fixture();
  f.put(CODEX + "-" + SESSION + ".jsonl", [
    { type: "turn_context", payload: { model: "c", cwd: CWD } },
    stamp(tcount(1000, 400, 100), before),
    stamp(tcount(1300, 500, 150), later),
  ], after);
  assert.deepEqual(readCodexUsage({ sinceMs: START, env: {}, ...scoped(f) }),
    [{ provider: "openai", model: "c", inputTokens: 200, cachedInputTokens: 100, outputTokens: 50 }]);
  f.done();
});

test("Codex: with a known cwd, rollouts from other directories are ignored", () => {
  const f = fixture();
  const rollout = (cwd, n) => [{ type: "turn_context", payload: { model: "c", cwd } }, tcount(n, 0, n)];
  f.put(CODEX + "-" + SESSION + ".jsonl", rollout("/work/mine", 10), after);
  f.put(CODEX + "-" + PEER_SESSION + ".jsonl", rollout("/work/other", 99), after);
  const mine = readCodexUsage({ sinceMs: START, env: {}, ...scoped(f), cwd: "/work/mine" });
  assert.deepEqual(mine, [{ provider: "openai", model: "c", inputTokens: 10, cachedInputTokens: 0, outputTokens: 10 }]);
  assert.deepEqual(readCodexUsage({ sinceMs: START, env: {}, ...scoped(f, "/work/other") }), []);
  f.done();
});

test("Claude: pre-start lines are skipped and a known cwd limits the project folder", () => {
  const f = fixture();
  const slug = "-work-my-proj-1";
  f.put(`.claude/projects/${slug}/${SESSION}.jsonl`, [
    stamp(asst("old", "model-a", { input_tokens: 50, output_tokens: 50 }), before),
    stamp(asst("new", "model-a", { input_tokens: 3, output_tokens: 4 }), later),
  ], after);
  f.put(".claude/projects/-work-other/" + SESSION + ".jsonl", [stamp(asst("x", "model-a", { input_tokens: 700, output_tokens: 700 }), later)], after);
  const rows = readClaudeUsage({ sinceMs: START, env: {}, ...scoped(f), cwd: "/work/my.proj_1" });
  assert.deepEqual(rows, [{ provider: "anthropic", model: "model-a", inputTokens: 3, cachedInputTokens: 0, outputTokens: 4 }]);
  const other = readClaudeUsage({ sinceMs: START, env: {}, ...scoped(f, "/work/other") });
  assert.equal(other[0].inputTokens, 700);
  f.done();
});

test("Claude: a repeated message id keeps the per-field maximum, not the first partial line", () => {
  const f = fixture();
  f.put(CLAUDE + "/" + SESSION + ".jsonl", [
    asst("m1", "model-a", { input_tokens: 10, output_tokens: 1 }),
    asst("m1", "model-a", { input_tokens: 10, cache_read_input_tokens: 40, output_tokens: 25 }),
  ], after);
  assert.deepEqual(readClaudeUsage({ sinceMs: START, env: {}, ...scoped(f) }),
    [{ provider: "anthropic", model: "model-a", inputTokens: 10, cachedInputTokens: 40, outputTokens: 25 }]);
  f.done();
});

test("Claude: subagent transcripts under projects/<p>/<id>/subagents are counted", () => {
  const f = fixture();
  f.put(CLAUDE + "/" + SESSION + ".jsonl", [asst("m1", "model-a", { input_tokens: 1, output_tokens: 1 })], after);
  f.put(CLAUDE + "/" + SESSION + "/subagents/agent-1.jsonl", [asst("m2", "model-a", { input_tokens: 5, output_tokens: 6 })], after);
  const r = readClaudeUsage({ sinceMs: START, env: {}, ...scoped(f) });
  assert.deepEqual(r, [{ provider: "anthropic", model: "model-a", inputTokens: 6, cachedInputTokens: 0, outputTokens: 7 }]);
  f.done();
});

test("Codex: on win32 the cwd match is case-insensitive, elsewhere it is exact", () => {
  const f = fixture();
  f.put(CODEX + "-" + SESSION + ".jsonl", [{ type: "turn_context", payload: { model: "c", cwd: "C:\\Work\\Demo" } }, tcount(5, 0, 5)], after);
  const win = readCodexUsage({ sinceMs: START, env: {}, ...scoped(f), cwd: "c:\\work\\DEMO", platform: "win32" });
  assert.equal(win.length, 1);
  assert.equal(win[0].outputTokens, 5);
  assert.equal(readCodexUsage({ sinceMs: START, env: {}, ...scoped(f), cwd: "c:\\work\\DEMO", platform: "linux" }).length, 0);
  f.done();
});

test("readLines: a file over the cap is read from its tail and the partial first line is dropped", () => {
  const f = fixture();
  const lines = Array.from({ length: 50 }, (_, i) => `{"n":${i}}`);
  const file = f.put("big.jsonl", lines.map((l) => JSON.parse(l)), after);
  const all = readLines(file, 1_000_000);
  assert.equal(all.filter(Boolean).length, 50);
  const tail = readLines(file, 100).filter(Boolean);
  assert.ok(tail.length > 0 && tail.length < 50);
  assert.deepEqual(tail.at(-1), '{"n":49}');
  for (const l of tail) assert.doesNotThrow(() => JSON.parse(l));
  f.done();
});

test("Claude: forwarded args that pick a session name the session to report only when they give its id", () => {
  assert.equal(claudeSessionFromArgs(["--resume", SESSION]), SESSION);
  assert.equal(claudeSessionFromArgs(["-r", SESSION, "--model", "x"]), SESSION);
  assert.equal(claudeSessionFromArgs([`--resume=${SESSION}`]), SESSION);
  assert.equal(claudeSessionFromArgs(["--session-id", PEER_SESSION]), PEER_SESSION);
  // A fork with its own --session-id writes to the new id, not the resumed one.
  assert.equal(claudeSessionFromArgs(["--resume", SESSION, "--fork-session", "--session-id", PEER_SESSION]), PEER_SESSION);
  for (const args of [
    ["--continue"], ["-c"], ["--resume", SESSION, "--fork-session"], ["--from-pr", "12"], ["--teleport", "x"],
    ["--resume"], ["--resume", "my-named-session"], ["--session-id", "not-a-uuid"], [],
  ]) assert.equal(claudeSessionFromArgs(args), undefined, JSON.stringify(args));
});

test("Claude: a resumed session reports only this run's lines and posts one event", async () => {
  const f = fixture();
  f.put(CLAUDE + "/" + SESSION + ".jsonl", [
    stamp(asst("earlier", "model-a", { input_tokens: 900, output_tokens: 900 }), before),
    stamp(asst("this-run", "model-a", { input_tokens: 7, cache_read_input_tokens: 20, output_tokens: 3 }), later),
  ], after);
  const posts = [];
  const r = await reportRunUsage({
    kind: "claude", startedAtMs: START, env: ids, home: f.home, cwd: CWD, nowMs: after,
    sessionId: claudeSessionFromArgs(["--resume", SESSION]),
    post: async (route, opts) => { posts.push(opts.body); return { ok: true, status: 201 }; },
  });
  assert.deepEqual(r, { sent: 1 });
  assert.equal(posts[0].inputTokens, 7);
  assert.equal(posts[0].cachedInputTokens, 20);
  assert.equal(posts[0].outputTokens, 3);
  f.done();
});

test("Antigravity: counts only the launched session across models and ignores concurrent peer sessions", (t) => {
  const f = fixture();
  t.after(f.done);
  f.put(agyPath(SESSION), [
    { step_index: 0, type: "USER_INPUT", status: "DONE", created_at: later, content: "SECRET-USER-TEXT" },
    agyStep(2, "gemini-4-neon-high", { i: 120, c: 0, o: 30 }, later),
    agyStep(5, "gemini-4-neon-high", { i: 40, c: 150, o: 20 }, later),
    agyStep(8, "gemini-4-carbon-low", { i: 10, c: 5, o: 7 }, later),
    { step_index: 9, type: "TOOL_RESULT", status: "DONE", created_at: later, content: "SECRET-TOOL-TEXT" },
  ], after);
  f.put(agyPath(PEER_SESSION), [
    agyStep(2, "gemini-4-neon-high", { i: 9000, c: 5000, o: 999 }, later),
  ], after);
  const rows = readAgyUsage({ sinceMs: START, home: f.home, sessionId: SESSION });
  const by = Object.fromEntries(rows.map((r) => [r.model, r]));
  assert.deepEqual(by["gemini-4-neon-high"], {
    provider: "google", model: "gemini-4-neon-high", inputTokens: 160, cachedInputTokens: 150, outputTokens: 50,
  });
  assert.deepEqual(by["gemini-4-carbon-low"], {
    provider: "google", model: "gemini-4-carbon-low", inputTokens: 10, cachedInputTokens: 5, outputTokens: 7,
  });
  assert.equal(rows.length, 2);
});

test("Antigravity: missing transcript file, missing sessionId, and stale files return empty and post nothing", async (t) => {
  const f = fixture();
  t.after(f.done);
  const posts = [];
  const post = async (...args) => { posts.push(args); return { ok: true, status: 201 }; };
  // Missing transcript file for valid session
  assert.deepEqual(readAgyUsage({ sinceMs: START, home: f.home, sessionId: SESSION }), []);
  assert.deepEqual(await reportRunUsage({ kind: "agy", startedAtMs: START, post, env: ids, home: f.home, sessionId: SESSION }), { sent: 0 });
  // Transcript exists on disk, but sessionId is missing or invalid
  f.put(agyPath(SESSION), [agyStep(2, "gemini-4-carbon-low", { i: 10, o: 5 }, later)], after);
  assert.deepEqual(readAgyUsage({ sinceMs: START, home: f.home }), []);
  assert.deepEqual(readAgyUsage({ sinceMs: START, home: f.home, sessionId: "../escape" }), []);
  assert.deepEqual(await reportRunUsage({ kind: "agy", startedAtMs: START, post, env: ids, home: f.home }), { sent: 0, skipped: "missing_session" });
  // Stale transcript older than run start is ignored
  f.put(agyPath(PEER_SESSION), [agyStep(2, "gemini-4-carbon-low", { i: 50, o: 5 }, before)], START - 60_000);
  assert.deepEqual(readAgyUsage({ sinceMs: START, home: f.home, sessionId: PEER_SESSION }), []);
  assert.equal(posts.length, 0);
});

test("Antigravity: resumed sessions skip pre-start rows, handle whole-second timestamps, and dedupe step_index", (t) => {
  const f = fixture();
  t.after(f.done);
  const startWithMs = START + 750;
  const sameSecond = new Date(START).toISOString();
  f.put(agyPath(SESSION), [
    agyStep(2, "gemini-4-neon-high", { i: 800, c: 200, o: 90 }, before),
    agyStep(4, "gemini-4-neon-high", { i: 10, c: 20, o: 1 }, sameSecond),
    agyStep(4, "gemini-4-neon-high", { i: 10, c: 20, o: 15 }, sameSecond),
    agyStep(7, "gemini-4-neon-high", { i: 5, c: 30, o: 4 }, later),
  ], after);
  assert.deepEqual(readAgyUsage({ sinceMs: startWithMs, home: f.home, sessionId: SESSION }), [{
    provider: "google", model: "gemini-4-neon-high", inputTokens: 15, cachedInputTokens: 50, outputTokens: 19,
  }]);
});

test("Antigravity: counts verified subagents with independent step indexes while ignoring peers", (t) => {
  const f = fixture();
  t.after(f.done);
  f.put(agyPath(SESSION), [agyStep(4, "gemini-4-neon-high", { i: 20, c: 10, o: 5 }, later)], after);
  f.put(agyPath(SUBAGENT_SESSION), [agyStep(4, "gemini-4-carbon-low", { i: 8, c: 2, o: 3 }, later)], after);
  f.put(agyPath(PEER_SESSION), [agyStep(4, "gemini-4-neon-high", { i: 999, c: 999, o: 999 }, later)], after);
  const rows = readAgyUsage({ sinceMs: START, home: f.home, sessionId: SESSION, subagentSessionIds: [SUBAGENT_SESSION] });
  const by = Object.fromEntries(rows.map((r) => [r.model, r]));
  assert.deepEqual(by["gemini-4-neon-high"], {
    provider: "google", model: "gemini-4-neon-high", inputTokens: 20, cachedInputTokens: 10, outputTokens: 5,
  });
  assert.deepEqual(by["gemini-4-carbon-low"], {
    provider: "google", model: "gemini-4-carbon-low", inputTokens: 8, cachedInputTokens: 2, outputTokens: 3,
  });
});

test("Antigravity: reportRunUsage posts counts-only events with runId:model idempotencyKey and fails open on timeout/error", async (t) => {
  const f = fixture();
  t.after(f.done);
  f.put(agyPath(SESSION), [
    agyStep(2, "gemini-4-neon-high", { i: 25, c: 40, o: 12 }, later),
    agyStep(4, "gemini-4-carbon-low", { i: 7, c: 0, o: 3 }, later),
  ], after);
  const calls = [];
  const post = async (route, opts) => { calls.push({ route, ...opts }); return { ok: true, status: 201 }; };
  const r = await reportRunUsage({
    kind: "agy", startedAtMs: START, post, env: ids, home: f.home, nowMs: after, issueId: "iss9", sessionId: SESSION,
  });
  assert.equal(r.sent, 2);
  assert.equal(calls[0].route, "/companies/co1/cost-events");
  for (const call of calls) {
    assert.deepEqual(Object.keys(call.body).sort(), [
      "agentId", "billingType", "cachedInputTokens", "costCents", "costStatus", "heartbeatRunId",
      "idempotencyKey", "inputTokens", "issueId", "model", "occurredAt", "outputTokens", "provider",
    ].sort());
    assert.equal(call.body.provider, "google");
    assert.equal(call.body.billingType, "subscription_included");
    assert.equal(call.body.costCents, "0");
    assert.equal(call.body.costStatus, "unpriced");
    assert.equal(call.body.idempotencyKey, `run1:${call.body.model}`);
  }
  assert.ok(!JSON.stringify(calls).includes("SECRET-AGY"));
  // Fail open on hung post (timeout) and thrown error
  const timedOut = await reportRunUsage({
    kind: "agy", startedAtMs: START, env: ids, home: f.home, sessionId: SESSION, timeoutMs: 40, post: () => new Promise(() => {}),
  });
  assert.equal(timedOut.sent, 0);
  const failed = await reportRunUsage({
    kind: "agy", startedAtMs: START, env: ids, home: f.home, sessionId: SESSION, post: async () => { throw new Error("net"); },
  });
  assert.equal(failed.sent, 0);
});

test("Antigravity: agySessionFromRun parses glog metadata, guards against spoofing/ambiguity, and scopes subagents to own log", (t) => {
  const f = fixture();
  t.after(f.done);
  const log = [
    `I1220 16:23:27.309028       1 server.go:1579] Created conversation ${SESSION} (backend=BACKEND_TYPE_UNSPECIFIED)`,
    `I1220 16:23:27.332786       1 server.go:1609] Starting conversation update stream for ${SESSION}`,
    `I1220 16:23:27.332786       1 session.go:221] Print mode: conversation=${SESSION}, sending message`,
    `I1220 16:24:10.000000      42 server.go:1609] Starting conversation update stream for ${SUBAGENT_SESSION}`,
  ].join("\n");
  assert.deepEqual(agySessionFromRun({ logText: log, ownLogFile: true }), {
    sessionId: SESSION, subagentSessionIds: [SUBAGENT_SESSION],
  });
  // Caller-supplied (potentially reused) log does not harvest subagent stream IDs
  assert.deepEqual(agySessionFromRun({ logText: log, ownLogFile: false }), {
    sessionId: SESSION, subagentSessionIds: [],
  });
  // Reused log with two distinct primary sessions fails closed
  const ambiguous = [
    `I1220 16:20:00.000000 1 session.go:221] Print mode: conversation=${SESSION}, sending message`,
    `I1220 16:21:00.000000 1 session.go:221] Print mode: conversation=${PEER_SESSION}, sending message`,
  ].join("\n");
  assert.deepEqual(agySessionFromRun({ logText: ambiguous, ownLogFile: false }), {
    sessionId: undefined, subagentSessionIds: [],
  });
  // Spoofed plain text in stdout or non-glog lines cannot select a session
  const spoofStdout = JSON.stringify({ conversation_id: PEER_SESSION, response: "hi" });
  assert.deepEqual(agySessionFromRun({
    logText: `Print mode: conversation=${PEER_SESSION}, sending message`,
    stdout: spoofStdout,
    args: ["-p", "hi", "--output-format", "text"],
  }), { sessionId: undefined, subagentSessionIds: [] });
  // JSON output-format fallback only applies when --output-format json was requested
  assert.deepEqual(agySessionFromRun({
    logText: "", stdout: spoofStdout, args: ["-p", "hi", "--output-format", "json"],
  }), { sessionId: PEER_SESSION, subagentSessionIds: [] });
  // Explicit arg fallback
  assert.equal(agySessionFromArgs(["--conversation", SESSION]), SESSION);
  assert.equal(agySessionFromArgs(["-r", SESSION]), SESSION);
  assert.equal(agySessionFromArgs([`--resume=${SESSION}`]), SESSION);
  assert.equal(agySessionFromArgs(["--continue"]), undefined);
  assert.equal(agySessionFromArgs(["--", "--conversation", SESSION]), undefined);
  // readAgyLogText reads existing file and fails open on missing file
  const logFile = path.join(f.home, "run.log");
  writeFileSync(logFile, log);
  assert.equal(readAgyLogText(logFile), log);
  assert.equal(readAgyLogText(path.join(f.home, "missing.log")), "");
});

test("Antigravity: CRLF files, case-insensitive session dedupe, missing step_index, and zero-token skips", async (t) => {
  const f = fixture();
  t.after(f.done);
  // Write CRLF transcript directly
  const mainFile = path.join(f.home, agyPath(SESSION));
  mkdirSync(path.dirname(mainFile), { recursive: true });
  writeFileSync(mainFile, [
    JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", created_at: later, model: "gemini-4-neon-high", input_tokens: 10, output_tokens: 2 }),
    JSON.stringify({ step_index: -1, type: "PLANNER_RESPONSE", status: "DONE", created_at: later, model: "gemini-4-neon-high", input_tokens: 5, output_tokens: 3 }),
    JSON.stringify(agyStep(9, "gemini-zero", { i: 0, c: 0, o: 0 }, later)),
  ].join("\r\n") + "\r\n");
  utimesSync(mainFile, after / 1000, after / 1000);
  f.put(agyPath(SUBAGENT_SESSION), [agyStep(2, "gemini-4-neon-high", { i: 4, c: 1, o: 2 }, later)], after);
  // CRLF glog with duplicate subagent stream lines in mixed case
  const crlfLog = [
    `I1220 16:23:27.332786 1 session.go:221] Print mode: conversation=${SESSION}, sending message`,
    `I1220 16:24:00.000000 2 server.go:1609] Starting conversation update stream for ${SUBAGENT_SESSION}`,
    `I1220 16:24:05.000000 3 server.go:1609] Starting conversation update stream for ${SUBAGENT_SESSION.toUpperCase()}`,
  ].join("\r\n") + "\r\n";
  const parsed = agySessionFromRun({ logText: crlfLog, ownLogFile: true });
  assert.deepEqual(parsed, { sessionId: SESSION, subagentSessionIds: [SUBAGENT_SESSION] });
  const rows = readAgyUsage({
    sinceMs: START, home: f.home, sessionId: SESSION,
    subagentSessionIds: [SESSION.toUpperCase(), SUBAGENT_SESSION, SUBAGENT_SESSION.toUpperCase()],
  });
  const by = Object.fromEntries(rows.map((r) => [r.model, r]));
  assert.deepEqual(by["gemini-4-neon-high"], {
    provider: "google", model: "gemini-4-neon-high", inputTokens: 19, cachedInputTokens: 1, outputTokens: 7,
  });
  // Zero-token model is skipped when posting
  const posted = [];
  const res = await reportRunUsage({
    kind: "agy", startedAtMs: START, env: ids, home: f.home, sessionId: SESSION,
    subagentSessionIds: [SUBAGENT_SESSION],
    post: async (route, opts) => { posted.push(opts.body.model); return { ok: true, status: 201 }; },
  });
  assert.deepEqual(res, { sent: 1 });
  assert.deepEqual(posted, ["gemini-4-neon-high"]);
});

test("Antigravity: a rewritten caller log still identifies the launched session", (t) => {
  const f = fixture();
  t.after(f.done);
  const logFile = path.join(f.home, "caller.log");
  const prior = `I1220 15:00:00.000000 1 session.go:221] Print mode: conversation=${PEER_SESSION}\n`;
  const current = `I1220 16:00:00.000000 1 session.go:221] Print mode: conversation=${SESSION}\n`;
  writeFileSync(logFile, prior);
  const before = snapshotAgyLog(logFile);

  writeFileSync(logFile, current + "longer replacement\n");

  assert.equal(agySessionFromRun({ logText: readAgyLogText(logFile, { before }) }).sessionId, SESSION);

  writeFileSync(logFile, "new header\n" + prior + "current diagnostics only\n");
  assert.equal(agySessionFromRun({ logText: readAgyLogText(logFile, { before }) }).sessionId, undefined);

  const created = `I1220 16:00:00.000000 1 session.go:221] Created conversation ${SESSION}\n`;
  writeFileSync(logFile, "new header\n" + prior + created);
  assert.equal(agySessionFromRun({ logText: readAgyLogText(logFile, { before }) }).sessionId, SESSION);
  assert.equal(agySessionFromRun({ logText: readAgyLogText(logFile, { before, maxBytes: 100 }) }).sessionId, SESSION);

  writeFileSync(logFile, "new header\n" + prior + prior.replace("15:00:00", "16:00:00"));
  assert.equal(agySessionFromRun({ logText: readAgyLogText(logFile, { before }) }).sessionId, PEER_SESSION);
});

test("Antigravity: caller log snapshots isolate appended metadata and recover after truncation", (t) => {
  const f = fixture();
  t.after(f.done);
  const logFile = path.join(f.home, "caller.log");
  const missing = snapshotAgyLog(logFile);
  const prior = `I1220 15:00:00.000000 1 session.go:221] Print mode: conversation=${PEER_SESSION}, sending message\n`;
  writeFileSync(logFile, prior);
  assert.equal(readAgyLogText(logFile, { before: missing }), prior);
  const before = snapshotAgyLog(logFile);
  assert.equal(readAgyLogText(logFile, { before }), "");
  const current = `I1220 16:00:00.000000 1 session.go:221] Print mode: conversation=${SESSION}, sending message\n`;
  writeFileSync(logFile, prior + current);
  assert.equal(readAgyLogText(logFile, { before }), current);
  writeFileSync(logFile, `I1220 16:01:00.000000 1 session.go:221] Print mode: conversation=${SESSION}\n`);
  assert.equal(agySessionFromRun({ logText: readAgyLogText(logFile, { before }) }).sessionId, SESSION);

  truncateSync(logFile, MAX_FILE_BYTES + 1);
  const oversized = snapshotAgyLog(logFile);
  assert.equal(oversized, null);
  assert.equal(readAgyLogText(logFile, { before: oversized }), "");
});

test("Antigravity: oversized fresh logs retain primary and late subagent metadata", (t) => {
  const f = fixture();
  t.after(f.done);
  const logFile = path.join(f.home, "fresh.log");
  const filler = "I1220 16:02:00.000000 1 noise.go:1] " + "x".repeat(200) + "\n";
  const big = [
    `I1220 16:01:00.000000 1 session.go:221] Print mode: conversation=${SESSION}, sending message\n`,
    filler.repeat(20),
    `I1220 16:05:00.000000 9 server.go:1609] Starting conversation update stream for ${SUBAGENT_SESSION}\n`,
  ].join("");
  writeFileSync(logFile, big);
  const scanned = readAgyLogText(logFile, { maxBytes: 1024 });
  assert.deepEqual(agySessionFromRun({ logText: scanned, ownLogFile: true }), {
    sessionId: SESSION, subagentSessionIds: [SUBAGENT_SESSION],
  });
});

test("reportRunUsage stops posting remaining models after the timeout aborts", async (t) => {
  const f = fixture();
  t.after(f.done);
  f.put(agyPath(SESSION), [
    agyStep(2, "gemini-4-neon-high", { i: 10, o: 5 }, later),
    agyStep(4, "gemini-4-carbon-low", { i: 10, o: 5 }, later),
  ], after);
  let calls = 0;
  const r = await reportRunUsage({
    kind: "agy", startedAtMs: START, env: ids, home: f.home, sessionId: SESSION, timeoutMs: 40,
    post: () => { calls += 1; return new Promise(() => {}); },
  });
  assert.equal(r.sent, 0);
  assert.equal(calls, 1);
});

test("Claude: resumed session excludes pre-start rows and rows with a missing or invalid timestamp", (t) => {
  const f = fixture();
  t.after(f.done);
  const u = (n) => ({ input_tokens: n, output_tokens: n });
  const noTs = asst("old-none", "model-a", u(1000));
  delete noTs.timestamp;
  f.put(CLAUDE + "/" + SESSION + ".jsonl", [
    asst("old-before", "model-a", u(500), "x", before),
    noTs,
    asst("old-bad", "model-a", u(2000), "x", "not-a-date"),
    asst("old-num", "model-a", u(4000), "x", 12345),
    asst("new-1", "model-a", u(7)),
  ], after);
  assert.deepEqual(readClaudeUsage({ sinceMs: START, env: {}, ...scoped(f) }), [
    { provider: "anthropic", model: "model-a", inputTokens: 7, cachedInputTokens: 0, outputTokens: 7 },
  ]);
});

test("Antigravity: rows with a missing or invalid created_at are excluded", (t) => {
  const f = fixture();
  t.after(f.done);
  const missing = agyStep(1, "gemini-4-neon-high", { i: 900, c: 0, o: 900 });
  delete missing.created_at;
  f.put(agyPath(SESSION), [
    missing,
    agyStep(2, "gemini-4-neon-high", { i: 800, c: 0, o: 800 }, "garbage"),
    agyStep(3, "gemini-4-neon-high", { i: 5, c: 1, o: 2 }, later),
  ], after);
  assert.deepEqual(readAgyUsage({ sinceMs: START, home: f.home, sessionId: SESSION }), [
    { provider: "google", model: "gemini-4-neon-high", inputTokens: 5, cachedInputTokens: 1, outputTokens: 2 },
  ]);
});
