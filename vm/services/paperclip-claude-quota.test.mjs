import assert from "node:assert/strict";
import test from "node:test";
import { claudeQuotaNotice } from "../../pc/adapters/claude-quota.mjs";
import { patchProcessAdapter } from "./patch-claude-process-quota.mjs";
import { decideUsageRetry } from "./paperclip-sweeper.mjs";

const notice = "You've hit your 5-hour limit · resets 1:20pm (Australia/Perth)";

test("only a standalone authentication-window refusal is safe to replay", () => {
  const failed = { exitCode: 1, stderr: notice, stdout: "" };
  assert.equal(claudeQuotaNotice(failed), "1:20pm (Australia/Perth)");
  assert.equal(claudeQuotaNotice({ ...failed, stderr: "", stdout: notice }), "1:20pm (Australia/Perth)");
  assert.equal(claudeQuotaNotice({ ...failed, stderr: "You've hit your weekly limit" }), "");
  for (const overrides of [
    { exitCode: 0 }, { timedOut: true }, { stdout: "I already updated the issue" },
    { stderr: "HTTP 429 from another tool" }, { stderr: notice + "\nAnother error" },
  ]) assert.equal(claudeQuotaNotice({ ...failed, ...overrides }), null);
});

test("the process adapter emits Paperclip's retry contract only for the Claude bridge", () => {
  const fixture = 'export function result(agent, args, proc) {\n    if ((proc.exitCode ?? 0) !== 0) {\n        return { errorMessage: `Process exited with code ${proc.exitCode ?? -1}` };\n    }\n}';
  const patched = patchProcessAdapter(fixture);
  assert.equal(patchProcessAdapter(patched), patched);
  const windowsSource = patchProcessAdapter(fixture.replaceAll("\n", "\r\n"));
  assert.equal(patchProcessAdapter(windowsSource), windowsSource);
  assert.throws(() => patchProcessAdapter("a different adapter version"));
  const parseReset = (clock) => clock === "resets 1:20pm (Australia/Perth)"
    ? new Date("2026-12-12T05:20:00Z")
    : null;
  const result = new Function("parseProviderQuotaClockReset", "PROVIDER_LIMIT_DEFAULT_COOLDOWN_MS",
    patched.slice(patched.indexOf("export function")).replace("export function", "function") + "\nreturn result;")(parseReset, 3_600_000);
  const agent = { name: "claude-cli" };
  const args = ["/opt/paperclip/services/paperclip-remote-run.mjs"];
  const proc = { exitCode: 75, signal: null, stdout: "[claude-cli cooldown] 1:20pm (Australia/Perth)\n" };
  const classified = result(agent, args, proc);
  assert.equal(classified.errorCode, "provider_quota");
  assert.equal(classified.errorFamily, "provider_quota");
  assert.equal(classified.retryNotBefore, "2026-12-12T05:20:00.000Z");
  assert.deepEqual(classified.executionRecovery, { kind: "bootstrap", providerWorkStarted: false });
  assert.equal(result({ name: "codex" }, args, proc).errorCode, undefined);
  assert.equal(result(agent, ["some-other-script.mjs"], proc).errorCode, undefined);
  assert.equal(result(agent, args, { ...proc, exitCode: 1 }).errorCode, undefined);
  assert.equal(result(agent, args, { ...proc, stdout: "" }).errorCode, undefined);
  const fallback = result(agent, args, { ...proc, stdout: "[claude-cli cooldown] unknown\n" });
  assert.ok(Math.abs(Date.parse(fallback.retryNotBefore) - Date.now() - 3_600_000) < 1000);
});

test("the JOSA-370 sweeper leaves typed Claude quota retries with Paperclip", () => {
  const run = { id: "run", status: "failed", errorCode: "provider_quota", error: "usage limit",
    finishedAt: "2026-12-12T03:53:00Z" };
  const now = Date.parse("2026-12-12T06:30:00Z");
  assert.equal(decideUsageRetry(run, null, now, "claude-cli"), null);
  assert.equal(decideUsageRetry(run, null, now, "another-agent"), "retry");
});
