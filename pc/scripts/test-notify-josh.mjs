// Static check (no PowerShell needed): a Start-Process -PassThru process whose ExitCode is read must have its
// Handle cached first. Without it ExitCode stays null on Windows (PowerShell issue #5421), so a delivered
// RED/ESTOP alert looks failed and is sent a second time.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const source = readFileSync(new URL('./notify-josh.ps1', import.meta.url), 'utf8');

test('direct Telegram sender caches the process handle before reading ExitCode', () => {
  const start = source.indexOf('$p = Start-Process');
  const handle = source.indexOf('$null = $p.Handle', start);
  const wait = source.indexOf('$p.WaitForExit(', start);
  assert.ok(start >= 0 && wait > start, 'sender launch not found');
  assert.ok(handle > start && handle < wait, 'cache $p.Handle before waiting on the process');
});

test('every alert is written first, then sent straight from the PC', () => {
  const written = source.indexOf('Move-Item -LiteralPath $tmp -Destination $final');
  const sent = source.indexOf('Send-TelegramDirectLocal $text', written);
  const filed = source.indexOf("Join-Path $alerts 'failed-local-sent'", sent);
  assert.ok(written > 0 && sent > written && filed > sent, 'write, then send, then file');
  assert.doesNotMatch(source, /cloudStale/, 'no alert waits for Hermes Cloud');
});
