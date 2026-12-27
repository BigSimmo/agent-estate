import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

const source = process.env.PAPERCLIP_NATIVE_SOURCE;
assert.ok(source, 'Set PAPERCLIP_NATIVE_SOURCE to the patched Paperclip source checkout');
const helper = path.join(source, 'server/src/services/issue-content-version.ts');
const { matchesIssueContentVersion } = await import(pathToFileURL(helper).href);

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
