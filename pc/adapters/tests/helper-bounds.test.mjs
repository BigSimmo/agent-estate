import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createBoundedOutput, rotateTelemetryIfNeeded, retryDelayMs, execChecked } from "../paperclip-run-helper.mjs";

test("bounded output keeps head, tail marker and bounds size", () => {
  const out = createBoundedOutput({ headBytes: 100, tailBytes: 1000 });
  out.append("H".repeat(100));
  for (let i = 0; i < 50; i += 1) out.append("m".repeat(1000));
  out.append("VERIFIED-RESULT-MARKER");
  const text = out.toString();
  assert.match(text, /\[truncated \d+ bytes\]/);
  assert.ok(text.startsWith("H".repeat(100)));
  assert.ok(text.endsWith("VERIFIED-RESULT-MARKER"));
  assert.ok(text.length < 1300);
});

test("bounded output is unchanged when small", () => {
  const out = createBoundedOutput();
  out.append("hello ");
  out.append("world");
  assert.equal(out.toString(), "hello world");
});

test("execChecked bounds large child output and keeps the tail", async () => {
  const res = await execChecked({
    executable: process.execPath,
    args: ["-e", "process.stdout.write('x'.repeat(2*1024*1024)+'TAIL-OK')"],
    timeoutMs: 30_000,
    streamOutput: false,
  });
  assert.ok(res.stdout.endsWith("TAIL-OK"));
  assert.ok(res.stdout.length < 600 * 1024);
  assert.match(res.stdout, /\[truncated \d+ bytes\]/);
});

test("telemetry rotates to .1 above threshold, keeping one copy", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "telemetry-rot-"));
  try {
    const f = path.join(dir, "t.jsonl");
    writeFileSync(f, "a".repeat(50));
    rotateTelemetryIfNeeded(f, 100);
    assert.ok(existsSync(f));
    assert.ok(!existsSync(`${f}.1`));
    writeFileSync(f, "b".repeat(200));
    rotateTelemetryIfNeeded(f, 100);
    assert.ok(!existsSync(f));
    assert.equal(readFileSync(`${f}.1`, "utf8"), "b".repeat(200));
    writeFileSync(f, "c".repeat(200));
    rotateTelemetryIfNeeded(f, 100);
    assert.equal(readFileSync(`${f}.1`, "utf8"), "c".repeat(200));
    rotateTelemetryIfNeeded(path.join(dir, "missing"), 1); // must not throw
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("retry backoff doubles with 0-200 ms jitter", () => {
  assert.equal(retryDelayMs(1, () => 0), 400);
  assert.equal(retryDelayMs(2, () => 0), 800);
  assert.equal(retryDelayMs(3, () => 0), 1600);
  assert.equal(retryDelayMs(1, () => 0.999), 599);
  assert.ok(retryDelayMs(3) >= 1600 && retryDelayMs(3) < 1800);
});

// Friction item 10 (Josh, 21 Dec 2026): only a real-looking Bearer token blocks, not the bare word or a variable name.
import { hasExternalSensitiveContent as hasSensitiveBearer } from "../paperclip-run-helper.mjs";
test("bearer_literal blocks a real-looking token, not the bare word or a variable", () => {
  const word = "Bear" + "er";
  assert.equal(hasSensitiveBearer(`Authorization: ${word} abcd1234efgh5678ijkl9012`).blocked, true);
  for (const ok of [`the ${word} header`, `${word} $TOKEN`, `${word} \${API_TOKEN}`, `use ${word} authentication-middleware`, word]) {
    assert.equal(hasSensitiveBearer(ok).blocked, false, ok);
  }
});
