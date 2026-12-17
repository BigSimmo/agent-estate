import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';

test('a lost run is not automatically submitted a second time', async () => {
  let registrations = 0;
  const server = createServer((req, res) => {
    req.resume();
    if (req.method === 'POST') {
      res.writeHead(++registrations === 1 ? 202 : 409).end('{}');
    } else res.writeHead(404).end('{}');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const child = spawn(process.execPath, [fileURLToPath(new URL('./paperclip-remote-run.mjs', import.meta.url))], {
      timeout: 5000, killSignal: 'SIGKILL', env: {
        PAPERCLIP_REMOTE_RUN_SIDECAR: `http://127.0.0.1:${server.address().port}`,
        PAPERCLIP_REMOTE_RUN_POLL_MS: '5', PAPERCLIP_RUN_ID: 'synthetic', PAPERCLIP_API_KEY: 'fixture',
      },
    });
    const [code] = await once(child, 'close');
    assert.equal(registrations, 1);
    assert.equal(code, 4);
  } finally { server.close(); }
});
