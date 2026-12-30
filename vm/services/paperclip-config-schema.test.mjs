import assert from 'node:assert/strict';
import test from 'node:test';
import { loadPaperclipConfig, maskConfigSecrets } from './paperclip-config-schema.mjs';

test('loadPaperclipConfig parses typed values, enforces bounds, and falls back safely', () => {
  const { config, effectivePublic, warnings } = loadPaperclipConfig({
    PAPERCLIP_PC_GLOBAL_WIP: '4',
    PAPERCLIP_PROJECT_WIP: '999', // out of bounds
    PAPERCLIP_OPENCLAW_LOCAL_WIP: 'abc', // invalid int
    PAPERCLIP_PC_CLAIMS_CLOUD_AGENTS: '0',
    PAPERCLIP_SIDECAR_REMOTE_RUNS_ONLY: 'maybe', // invalid boolean
    PAPERCLIP_RETRY_CAP: 'APPLY',
    PAPERCLIP_CLOSE_REQUEST_AGENT_IDS: ' a1 , a2 , ',
    PAPERCLIP_QUEUE_TTL_MS: '10', // below min 1000
    PAPERCLIP_AUTOMATION_KEY: 'super-secret-value-123456',
    PAPERCLIP_WORKER_TOKEN: '',
  });

  assert.equal(config.PAPERCLIP_PC_GLOBAL_WIP, 4);
  assert.equal(config.PAPERCLIP_PROJECT_WIP, 2);
  assert.equal(config.PAPERCLIP_OPENCLAW_LOCAL_WIP, 1);
  assert.equal(config.PAPERCLIP_PC_CLAIMS_CLOUD_AGENTS, false);
  assert.equal(config.PAPERCLIP_SIDECAR_REMOTE_RUNS_ONLY, false);
  assert.equal(config.PAPERCLIP_RETRY_CAP, 'apply');
  assert.deepEqual(config.PAPERCLIP_CLOSE_REQUEST_AGENT_IDS, ['a1', 'a2']);
  assert.equal(config.PAPERCLIP_QUEUE_TTL_MS, 300_000);

  // Strict secret masking
  assert.equal(effectivePublic.PAPERCLIP_AUTOMATION_KEY, '[set]');
  assert.equal(effectivePublic.PAPERCLIP_WORKER_TOKEN, '[unset]');
  assert.equal(config.PAPERCLIP_AUTOMATION_KEY, '[set]');
  assert.doesNotMatch(JSON.stringify({ config, effectivePublic, warnings }), /super-secret-value/);

  const codes = Object.fromEntries(warnings.map((w) => [w.key, w.code]));
  assert.equal(codes.PAPERCLIP_PROJECT_WIP, 'out_of_bounds');
  assert.equal(codes.PAPERCLIP_OPENCLAW_LOCAL_WIP, 'invalid_int');
  assert.equal(codes.PAPERCLIP_SIDECAR_REMOTE_RUNS_ONLY, 'invalid_boolean');
  assert.equal(codes.PAPERCLIP_QUEUE_TTL_MS, 'out_of_bounds');
});

test('loadPaperclipConfig detects unknown PAPERCLIP_* typos without leaking values', () => {
  const { warnings } = loadPaperclipConfig({
    PAPERCLIP_PC_GLOABL_WIP: '4',
    PAPERCLIP_COMPLETELY_UNKNOWN_TOKEN: 'leaked-token-value',
    PAPERCLIP_GUARD_PORT: '3101', // known sibling var -> no warning
  }, { service: 'sidecar' });

  const typo = warnings.find((w) => w.key === 'PAPERCLIP_PC_GLOABL_WIP');
  assert.ok(typo);
  assert.equal(typo.code, 'unknown_key');
  assert.equal(typo.suggestion, 'PAPERCLIP_PC_GLOBAL_WIP');
  assert.match(typo.message, /did you mean PAPERCLIP_PC_GLOBAL_WIP\?/);

  const unknown = warnings.find((w) => w.key === 'PAPERCLIP_COMPLETELY_UNKNOWN_TOKEN');
  assert.ok(unknown);
  assert.equal(unknown.code, 'unknown_key');
  assert.doesNotMatch(JSON.stringify(warnings), /leaked-token-value/);

  assert.equal(warnings.some((w) => w.key === 'PAPERCLIP_GUARD_PORT'), false);
});

test('maskConfigSecrets masks known and suffix-matched secret keys', () => {
  const masked = maskConfigSecrets({
    PAPERCLIP_AUTOMATION_KEY: 'abc',
    PAPERCLIP_CUSTOM_SECRET: 'xyz',
    PAPERCLIP_PC_GLOBAL_WIP: 4,
    PAPERCLIP_WORKER_TOKEN: '',
  });
  assert.deepEqual(masked, {
    PAPERCLIP_AUTOMATION_KEY: '[set]',
    PAPERCLIP_CUSTOM_SECRET: '[set]',
    PAPERCLIP_PC_GLOBAL_WIP: 4,
    PAPERCLIP_WORKER_TOKEN: '[unset]',
  });
});

test('sidecar GET /ops/config requires worker auth and returns masked effective config + warnings', async () => {
  const { createLeaseSidecarServer } = await import('./paperclip-lease-sidecar.mjs');
  const workerToken = 'test-worker-token-' + 'a'.repeat(16);
  const automationKey = 'test-automation-key-' + 'b'.repeat(16);
  const server = createLeaseSidecarServer({
    port: 0,
    workerToken,
    automationKey,
    remoteRunsOnly: true,
    estopFile: '/nonexistent/test-estop',
    env: {
      PAPERCLIP_AUTOMATION_KEY: automationKey,
      PAPERCLIP_WORKER_TOKEN: workerToken,
      PAPERCLIP_PC_GLOBAL_WIP: '4',
      PAPERCLIP_PC_GLOABL_WIP: '9',
    },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const unauth = await fetch(`${base}/ops/config`);
    assert.equal(unauth.status, 401);

    const res = await fetch(`${base}/ops/config`, {
      headers: { authorization: `Bearer ${workerToken}` },
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.config.PAPERCLIP_PC_GLOBAL_WIP, 4);
    assert.equal(body.config.PAPERCLIP_AUTOMATION_KEY, '[set]');
    assert.equal(body.config.PAPERCLIP_WORKER_TOKEN, '[set]');
    assert.doesNotMatch(JSON.stringify(body), new RegExp(`${workerToken}|${automationKey}`));
    assert.ok(body.warnings.some((w) => w.key === 'PAPERCLIP_PC_GLOABL_WIP' && w.suggestion === 'PAPERCLIP_PC_GLOBAL_WIP'));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
