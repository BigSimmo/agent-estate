import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, utimesSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { reportRunUsage, readClaudeUsage, readCodexUsage } from "./run-usage.mjs";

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

test("Claude: counts each message id once and sums per model", () => {
  const f = fixture();
  f.put(".claude/projects/p1/s1.jsonl", [
    asst("m1", "model-a", { input_tokens: 10, cache_creation_input_tokens: 5, cache_read_input_tokens: 100, output_tokens: 7 }),
    asst("m1", "model-a", { input_tokens: 10, cache_creation_input_tokens: 5, cache_read_input_tokens: 100, output_tokens: 7 }),
    asst("m2", "model-a", { input_tokens: 1, cache_read_input_tokens: 2, output_tokens: 3 }),
    asst("m3", "model-b", { input_tokens: 4, output_tokens: 5 }),
    { type: "user", message: { content: "hello" } },
  ], after);
  const rows = readClaudeUsage({ sinceMs: START, env: {}, home: f.home });
  const by = Object.fromEntries(rows.map((r) => [r.model, r]));
  assert.deepEqual(by["model-a"], { provider: "anthropic", model: "model-a", inputTokens: 16, cachedInputTokens: 102, outputTokens: 10 });
  assert.deepEqual(by["model-b"], { provider: "anthropic", model: "model-b", inputTokens: 4, cachedInputTokens: 0, outputTokens: 5 });
  f.done();
});

test("Codex: takes the last total in the file and the turn_context model", () => {
  const f = fixture();
  const tc = (n, c, o, r) => ({ type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: n, cached_input_tokens: c, output_tokens: o, reasoning_output_tokens: r } } } });
  f.put(".codex/sessions/2026/12/19/rollout-1.jsonl", [
    { type: "turn_context", payload: { model: "codex-x" } }, tc(100, 40, 10, 0), tc(300, 100, 50, 20),
  ], after);
  const rows = readCodexUsage({ sinceMs: START, env: {}, home: f.home });
  assert.deepEqual(rows, [{ provider: "openai", model: "codex-x", inputTokens: 200, cachedInputTokens: 100, outputTokens: 70 }]);
  f.done();
});

test("files older than the run start are ignored", () => {
  const f = fixture();
  f.put(".claude/projects/p/old.jsonl", [asst("m1", "model-a", { input_tokens: 9, output_tokens: 9 })], START - 60_000);
  assert.deepEqual(readClaudeUsage({ sinceMs: START, env: {}, home: f.home }), []);
  f.done();
});

test("payload has only ids, model, token counts: no text fields; billing type follows the lane", async () => {
  const f = fixture();
  f.put(".claude/projects/p/s.jsonl", [asst("m1", "model-a", { input_tokens: 3, output_tokens: 4 }, "SECRET-PROMPT-TEXT")], after);
  const calls = [];
  const post = async (route, opts) => { calls.push({ route, ...opts }); return { ok: true, status: 201 }; };
  const r = await reportRunUsage({ kind: "claude", startedAtMs: START, post, env: ids, home: f.home, nowMs: after, issueId: "iss1" });
  assert.equal(r.sent, 1);
  assert.equal(calls[0].route, "/companies/co1/cost-events");
  const b = calls[0].body;
  assert.deepEqual(Object.keys(b).sort(), ["agentId", "billingType", "cachedInputTokens", "costCents", "costStatus", "heartbeatRunId",
    "idempotencyKey", "inputTokens", "issueId", "model", "occurredAt", "outputTokens", "provider"].sort());
  assert.equal(b.costCents, "0"); assert.equal(b.costStatus, "unpriced"); assert.equal(b.billingType, "subscription_included");
  assert.equal(b.idempotencyKey, "run1:model-a");
  assert.ok(!JSON.stringify(calls).includes("SECRET-PROMPT-TEXT"));
  f.put(".codex/sessions/2026/12/19/rollout-2.jsonl", [{ type: "turn_context", payload: { model: "c" } },
    { type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 5, cached_input_tokens: 0, output_tokens: 1 } } } }], after);
  calls.length = 0;
  await reportRunUsage({ kind: "codex", startedAtMs: START, post, env: ids, home: f.home, apiLane: true });
  assert.equal(calls[0].body.billingType, "metered_api");
  f.done();
});

test("Paperclip 404 and a thrown fetch are swallowed", async () => {
  const f = fixture();
  f.put(".claude/projects/p/s.jsonl", [asst("m1", "model-a", { input_tokens: 3, output_tokens: 4 })], after);
  assert.equal((await reportRunUsage({ kind: "claude", startedAtMs: START, env: ids, home: f.home,
    post: async () => ({ ok: false, status: 404 }) })).sent, 0);
  const r = await reportRunUsage({ kind: "claude", startedAtMs: START, env: ids, home: f.home,
    post: async () => { throw new Error("boom"); } });
  assert.equal(r.sent, 0);
  f.done();
});

test("a hung post is cut off by the timeout", async () => {
  const f = fixture();
  f.put(".claude/projects/p/s.jsonl", [asst("m1", "model-a", { input_tokens: 3, output_tokens: 4 })], after);
  const r = await reportRunUsage({ kind: "claude", startedAtMs: START, env: ids, home: f.home, timeoutMs: 50, post: () => new Promise(() => {}) });
  assert.equal(r.sent, 0);
  f.done();
});

test("disabled flag, missing ids and agy send nothing", async () => {
  const f = fixture();
  f.put(".claude/projects/p/s.jsonl", [asst("m1", "model-a", { input_tokens: 3, output_tokens: 4 })], after);
  let n = 0;
  const post = async () => { n += 1; return { ok: true, status: 201 }; };
  await reportRunUsage({ kind: "claude", startedAtMs: START, post, env: { ...ids, PAPERCLIP_USAGE_REPORT: "0" }, home: f.home });
  await reportRunUsage({ kind: "claude", startedAtMs: START, post, env: { ...ids, PAPERCLIP_AGENT_ID: "" }, home: f.home });
  await reportRunUsage({ kind: "claude", startedAtMs: START, post, env: { ...ids, PAPERCLIP_API_KEY: "" }, home: f.home });
  await reportRunUsage({ kind: "agy", startedAtMs: START, post, env: ids, home: f.home });
  assert.equal(n, 0);
  f.done();
});
