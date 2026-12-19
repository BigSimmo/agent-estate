import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';

const wrapper = new URL('./spawn-wrapper.mjs', import.meta.url);
const childCode = `
  const { spawn } = require('node:child_process');
  spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); console.log('ready'); setTimeout(() => console.log('escaped'), 3000)"],
    { stdio: 'inherit' });
  setTimeout(() => process.exit(2), 5000);
`;
const command = `
  import { runCliWrapper } from ${JSON.stringify(wrapper.href)};
  runCliWrapper({ executable: process.execPath, prefixArgs: ['-e', ${JSON.stringify(childCode)}], graceMs: 50 });
`;

for (const interrupt of [false, true]) {
  if (interrupt && process.platform === 'win32') continue; // Windows kill cannot be caught.
  test(interrupt ? 'signal cleans the process group' : 'timeout cleans the child tree', { timeout: 10000 }, async () => {
    const proc = spawn(process.execPath, ['--input-type=module', '-e', command], {
      env: { ...process.env, PAPERCLIP_WRAPPER_TIMEOUT_MS: interrupt ? '6000' : '1800' },
    });
    let output = '';
    proc.stdout.on('data', chunk => {
      output += chunk;
      if (interrupt && output.includes('ready')) proc.kill('SIGTERM');
    });
    const [code] = await once(proc, 'close');
    assert.equal(code, interrupt ? 143 : 124);
    assert.equal(output.trim(), 'ready');
  });
}
