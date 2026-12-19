import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

test('B10 service uses the sweeper environment and runs the read-only gate', () => {
  const service = readFileSync(new URL('./paperclip-b10-gate.service', import.meta.url), 'utf8');
  assert.match(service, /^EnvironmentFile=\/etc\/paperclip\/paperclip\.env\r?$/m);
  assert.match(service, /^ExecStart=\/usr\/bin\/node \/opt\/paperclip\/services\/paperclip-b10-gate\.mjs\r?$/m);
  assert.match(service, /^SuccessExitStatus=1\r?$/m);
});

test('B10 timer targets the same-named service daily at 06:50 AWST', () => {
  const timer = readFileSync(new URL('./paperclip-b10-gate.timer', import.meta.url), 'utf8');
  assert.match(timer, /^OnCalendar=\*-\*-\* 06:50:00 Australia\/Perth\r?$/m);
  assert.doesNotMatch(timer, /^\s*Unit=/m);
});
