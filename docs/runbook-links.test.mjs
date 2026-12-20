// Recovery docs must be readable from a review-base checkout alone (B5 S28, JOSA-1287).
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const docs = dirname(fileURLToPath(import.meta.url));
const markdown = readdirSync(docs).filter(name => name.endsWith('.md'));
const links = text => [...text.matchAll(/\]\(([^)\s]+)\)/g)].map(match => match[1]);

test('relative links in docs/*.md point at files that exist on this branch', () => {
  const missing = [];
  for (const name of markdown) {
    for (const target of links(readFileSync(join(docs, name), 'utf8'))) {
      if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith('#')) continue;
      const file = resolve(docs, decodeURIComponent(target.split('#')[0]));
      if (!existsSync(file)) missing.push(`${name} -> ${target}`);
    }
  }
  assert.deepEqual(missing, []);
});

test('docs never link this repository\'s own files at a pinned commit, which can sit off review-base', () => {
  const pinned = [];
  for (const name of markdown) {
    for (const target of links(readFileSync(join(docs, name), 'utf8'))) {
      if (/github\.com\/BigSimmo\/agent-estate\/blob\/[0-9a-f]{7,40}\//i.test(target)) pinned.push(`${name} -> ${target}`);
    }
  }
  assert.deepEqual(pinned, []);
});

test('the recovery runbook links the timed Paperclip rebuild notes in this repository', () => {
  const runbook = readFileSync(join(docs, 'recovery-runbook.md'), 'utf8');
  assert.ok(links(runbook).includes('paperclip-rebuild-runbook.md'));
  assert.match(readFileSync(join(docs, 'paperclip-rebuild-runbook.md'), 'utf8'), /^# Rebuild Paperclip from R2/);
});
