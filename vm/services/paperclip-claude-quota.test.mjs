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

test("a malformed quota clock cannot turn an ordinary exit into a retry", () => {
  const refusal = clock => claudeQuotaNotice({
    exitCode: 1, stdout: "", stderr: notice.replace("1:20pm", clock)
  });
  for (const clock of ["0:00", "23:59", "12am", "12:01 pm", "01:05AM"]) {
    assert.equal(refusal(clock), clock + " (Australia/Perth)");
  }
  for (const clock of ["1:60pm", "0:20pm", "13:20pm", "24:00", "00am", "23:59pm", "1:20pm\r", "1:20pm\u2028", "12:\n00", "1:20\npm"]) {
    assert.equal(refusal(clock), null, clock);
  }
  assert.equal(claudeQuotaNotice({ exitCode: 1, stderr: notice.replace("resets ", "resets\n") }), null);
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
  for (const clock of ["1:60pm", "0:20pm", "13:20pm", "24:00", "00am", "23:59pm", "1:20pm\r", "1:20pm\u2028"]) {
    const invalid = result(agent, args, { ...proc, stdout: "[claude-cli cooldown] " + clock + " (Australia/Perth)\n" });
    assert.equal(invalid.errorCode, undefined, clock);
    assert.equal(invalid.retryNotBefore, undefined, clock);
    assert.equal(invalid.executionRecovery, undefined, clock);
  }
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

const weekly = "You've hit your weekly limit \u00b7 resets ";
const failed = { exitCode: 1, stderr: weekly + "Dec 17, 8am (Australia/Perth)", stdout: "" };
const instant = Date.parse("2026-12-15T23:04:04Z");

test("dated Perth limits require an unambiguous, standalone future refusal", () => {
  assert.equal(claudeQuotaNotice(failed, instant), "2026-12-17T00:00:00.000Z");
  assert.equal(claudeQuotaNotice({ ...failed, stdout: failed.stderr, stderr: "" }, instant), "2026-12-17T00:00:00.000Z");
  for (const change of [{ timedOut: true }, { exitCode: 0 }, { stdout: "started" },
    { stderr: failed.stderr + "\nmore output" }, { stderr: weekly + "Dec 17, 8am" },
    { stderr: weekly + "Dec 17, 8am (Nowhere/Town)" }, { stderr: weekly + "Dec 17, 13pm (Australia/Perth)" }]) {
    assert.equal(claudeQuotaNotice({ ...failed, ...change }, instant), null);
  }
  assert.equal(claudeQuotaNotice(failed, Date.parse("2026-12-17T00:00Z")), null);
  assert.equal(claudeQuotaNotice(failed, Date.parse("2026-11-17T00:00Z")), null);
});

test("weekly reset handles Perth midnight, noon, year rollover and invalid days", () => {
  const at = (clock, now) => claudeQuotaNotice({ ...failed, stderr: weekly + clock + " (Australia/Perth)" }, Date.parse(now));
  assert.equal(at("Jan 1, 12am", "2026-12-31T12:00Z"), "2026-12-31T16:00:00.000Z");
  assert.equal(at("Jan 1, 12:30pm", "2026-12-31T16:30Z"), "2027-01-01T04:30:00.000Z");
  assert.equal(at("Feb 29, 8am", "2026-02-27T00:00Z"), null);
});

test("exact weekly reset reaches the process adapter and prevents a second sweeper retry", () => {
  const fixture = 'export function result(agent, args, proc) {\n    if ((proc.exitCode ?? 0) !== 0) {\n        return { errorMessage: "Process exited with code" };\n    }\n}';
  const patched = patchProcessAdapter(fixture);
  const Clock = class extends Date {
    constructor(...args) { super(...(args.length ? args : [instant])); }
  };
  const result = new Function("Date", "parseProviderQuotaClockReset",
    patched.slice(patched.indexOf("export function")).replace("export function", "function") +
    "\nreturn result;")(Clock, () => assert.fail("absolute date sent to clock parser"));
  const handle = (marker) => result({ name: "claude-cli" }, ["/opt/paperclip/services/paperclip-remote-run.mjs"],
    { exitCode: 75, signal: null, stdout: "[claude-cli cooldown] " + marker + "\n" });
  const run = handle(claudeQuotaNotice(failed, instant));
  assert.equal(run.retryNotBefore, "2026-12-17T00:00:00.000Z");
  assert.equal(run.errorCode, "provider_quota");
  const record = { ...run, id: "weekly-run", status: "failed", finishedAt: new Date(instant).toISOString() };
  const afterReset = Date.parse(run.retryNotBefore) + 3600_000;
  assert.equal(decideUsageRetry(record, null, instant, "claude-cli"), null);
  assert.equal(decideUsageRetry(record, null, afterReset, "claude-cli"), null);
  assert.equal(decideUsageRetry(record, null, afterReset, "another-agent"), "retry");
  for (const invalid of ["2026-12-15T23:04:00.000Z", "2026-12-32T00:00:00.000Z", "2027-12-17T00:00:00.000Z"]) {
    assert.equal(handle(invalid).retryNotBefore, undefined);
  }
  assert.throws(() => patchProcessAdapter(patched.replace("const dated", "const broken")));
});

test("a weekly limit with a zone other than Perth, with or without the credits note, gives the exact reset", () => {
  const now = "2026-12-22T10:00Z";
  const at = (tail, when = now) => claudeQuotaNotice({ ...failed, stderr: weekly + tail }, Date.parse(when));
  for (const credits of ["", " \u00b7 out of usage credits"]) {
    assert.equal(at("Dec 24, 12am (UTC)" + credits), "2026-12-24T00:00:00.000Z");
    assert.equal(at("Dec 24, 12:30pm (Australia/Perth)" + credits), "2026-12-24T04:30:00.000Z");
    assert.equal(at("Dec 24, 9am (America/New_York)" + credits), "2026-12-24T14:00:00.000Z");
    assert.equal(at("Dec 24, 5:45pm (Asia/Kathmandu)" + credits), "2026-12-24T12:00:00.000Z");
    assert.equal(at("Jan 1, 12am (UTC)" + credits, "2026-12-30T00:00Z"), "2027-01-01T00:00:00.000Z");
    // Still 31 Dec in Los Angeles while it is already 1 Jan in UTC.
    assert.equal(at("Dec 31, 11pm (America/Los_Angeles)" + credits, "2027-01-01T02:00Z"), "2027-01-01T07:00:00.000Z");
  }
  // A repeated wall-clock hour takes the later instant; a skipped one, or an unknown zone, is refused.
  assert.equal(at("Nov 1, 1:30am (America/New_York)", "2026-10-30T00:00Z"), "2026-11-01T06:30:00.000Z");
  assert.equal(at("Mar 8, 2:30am (America/New_York)", "2026-03-06T00:00Z"), null);
  assert.equal(at("Dec 24, 12am (Mars/Olympus)"), null);
});

test("an ordinary sentence that mentions limits is never a quota refusal", () => {
  const sentence = "You've hit your weekly limit \u00b7 resets Dec 24, 12am (UTC)";
  for (const stderr of [
    "The log said: " + sentence, sentence + " so I stopped the task.", sentence + " \u00b7 and more",
    sentence + " \u00b7 out of usage credits, then carried on", sentence + "\n\u00b7 out of usage credits",
    "You've hit your weekly limit of 40 hours, so plan the rest for next week.",
    "If you've hit your weekly limit, it resets Dec 24.",
  ]) assert.equal(claudeQuotaNotice({ ...failed, stderr }, Date.parse("2026-12-22T10:00Z")), null, stderr);
});
