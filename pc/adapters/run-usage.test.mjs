import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, utimesSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { claudeSessionFromArgs, codexSessionId, reportRunUsage, readClaudeUsage, readCodexUsage, readLines } from "./run-usage.mjs";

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
const asst = (id, model, u, text = "SECRET-PROMPT-TEXT") => ({ type: "assistant", message: { id, model, content: [{ type: "text", text }], usage: u } });
const after = START + 60_000;
const SESSION = "019bc0e0-0000-7000-8000-000000000001";
const PEER_SESSION = "019bc0e0-0000-7000-8000-000000000002";
const CWD = "/work/p";
const CLAUDE = ".claude/projects/-work-p";
const CODEX = ".codex/sessions/2026/12/19/rollout-2026-12-19T10-00-00";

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

test("disabled flag, missing ids and agy send nothing", async () => {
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
