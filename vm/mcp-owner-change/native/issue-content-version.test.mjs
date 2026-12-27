import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const tempRoot = realpathSync(tmpdir());
const fixture = mkdtempSync(path.join(tempRoot, 'paperclip-issue-content-'));
assert.equal(path.dirname(realpathSync(fixture)), tempRoot);
const helper = 'server/src/services/issue-content-version.ts';
const patchFile = fileURLToPath(new URL('./issue-content-version.patch', import.meta.url));
let matchesIssueContentVersion;
try {
  execFileSync('git', ['apply', `--include=${helper}`, patchFile], { cwd: fixture });
  ({ matchesIssueContentVersion } = await import(pathToFileURL(path.join(fixture, helper)).href));
} finally {
  rmSync(fixture, { recursive: true, force: true });
}

const expected = {
  updatedAt: '2026-12-27T18:00:00.000Z',
  statusVersion: 9,
  title: 'Synthetic approval request',
  description: null,
};
const original = { ...expected, updatedAt: new Date(expected.updatedAt) };

test('accepts the exact issue content, including a null description', () => {
  assert.equal(matchesIssueContentVersion(original, expected), true);
});

test('rejects a newer revision seen after the initial check', () => {
  assert.equal(matchesIssueContentVersion(original, expected), true);
  const locked = { ...original, updatedAt: new Date('2026-12-27T18:00:00.001Z') };
  assert.equal(matchesIssueContentVersion(locked, expected), false);
});

test('rejects a title edit with an unchanged timestamp', () => {
  assert.equal(matchesIssueContentVersion({ ...original, title: 'Concurrent edit' }, expected), false);
});

test('rejects a description edit with an unchanged timestamp', () => {
  assert.equal(matchesIssueContentVersion({ ...original, description: '' }, expected), false);
});

test('rejects an advanced native status version', () => {
  assert.equal(matchesIssueContentVersion({ ...original, statusVersion: 10 }, expected), false);
});
