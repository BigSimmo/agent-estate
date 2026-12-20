// B12 (JOSA-1188, JOSA-1286): the README must say where the money and token files are installed and name every
// environment setting they read, so a deploy or an off switch does not depend on reading the source.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (rel) => readFileSync(new URL(`./${rel}`, import.meta.url), 'utf8');
const readme = read('README.md');
const deployRow = (rel) => new RegExp(`^\\| \`${rel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\` \\| `, 'm');

test('README deployment table lists the usage reporter that the Claude, Codex and Antigravity adapters import', () => {
  for (const adapter of ['run-claude.mjs', 'run-codex.mjs', 'run-agy.mjs']) {
    assert.match(read(`pc/adapters/${adapter}`), /from "\.\/run-usage\.mjs"/, `${adapter} imports run-usage.mjs`);
  }
  assert.match(readme, deployRow('pc/adapters/run-usage.mjs'));
});

test('README deployment table lists every spend module the sweeper imports', () => {
  const imports = [...read('vm/services/paperclip-sweeper.mjs').matchAll(/from '\.\/(paperclip-spend-[\w-]+\.mjs)'/g)].map((m) => m[1]);
  assert.ok(imports.length >= 2, 'sweeper imports the spend meter and its readers');
  for (const name of imports) assert.match(readme, deployRow(`vm/services/${name}`), `${name} has a deploy row`);
});

test('README names every environment setting the usage reporter and the spend meter read', () => {
  for (const rel of ['pc/adapters/run-usage.mjs', 'vm/services/paperclip-spend-meter.mjs']) {
    const names = new Set([...read(rel).matchAll(/\benv\??\.([A-Z][A-Z0-9_]+)/g)].map((m) => m[1]));
    assert.ok(names.size > 0, `${rel} reads at least one setting`);
    for (const name of names) assert.ok(readme.includes(`\`${name}`), `${name} (read by ${rel}) is documented in README.md`);
  }
});
