import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const coreInPatch = 'server/src/services/public-mcp/management-core.ts';

function addedFile(patchText, repoPath) {
  const header = `diff --git a/${repoPath} b/${repoPath}\n`;
  const start = patchText.indexOf(header);
  assert.notEqual(start, -1, `patch is missing ${repoPath}`);
  const body = patchText.slice(start + header.length);
  const next = body.search(/\ndiff --git /);
  const section = next < 0 ? body : body.slice(0, next);
  const lines = [];
  for (const line of section.split('\n')) {
    if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('@@') || line.startsWith('\\')) continue;
    if (line.startsWith('+')) lines.push(line.slice(1));
  }
  assert.ok(lines.length > 0, `patch added no lines for ${repoPath}`);
  return `${lines.join('\n').replace(/\n$/, '')}\n`;
}

test('the overlay core runs from the patch without an upstream checkout', () => {
  const patch = readFileSync(join(here, 'management.patch'), 'utf8');
  const core = addedFile(patch, coreInPatch);
  assert.match(core, /export async function health/);
  assert.match(core, /export async function resetFailedSession/);
  assert.match(core, /Never replay writes/);
  const dir = mkdtempSync(join(tmpdir(), 'josa-640-'));
  try {
    writeFileSync(join(dir, 'management-core.ts'), core);
    writeFileSync(join(dir, 'management.test.mjs'), readFileSync(join(here, 'management.test.mjs')));
    const env = { ...process.env };
    for (const key of Object.keys(env)) {
      if (key.startsWith('NODE_TEST') || key === 'NODE_CHANNEL_FD') delete env[key];
    }
    const run = spawnSync(process.execPath, ['--test', '--test-reporter=tap', 'management.test.mjs'], {
      cwd: dir,
      encoding: 'utf8',
      env,
      timeout: 20_000,
    });
    const output = `${run.stdout ?? ''}\n${run.stderr ?? ''}`;
    assert.equal(run.status, 0, output);
    assert.match(output, /not proof of work/);
    assert.match(output, /uncertain write never replayed/);
    assert.match(output, /# pass 10/);
    assert.match(output, /# fail 0/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
