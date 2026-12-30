import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';

import {
  COMPOSIO_DEFAULT_URL,
  HUB_AGENT_ID,
  buildHubNote,
  redactText,
  reportHub,
  runConnectorProbes,
} from './connector-probes.mjs';

const CK_CANARY = 'ck_canary_super_secret_consumer_987654';
const AK_CANARY = 'ak_canary_super_secret_apikey_123456';
const SK_CANARY = 'sk-canary-openai-style-secret-112233';
const PS_CANARY = 'ps_canary_parallel_search_key_556677';
const OPAQUE_CANARY = 'Zz9Yy8Xx7Ww6Vv5Uu4Tt3Ss2Rr1Qq0Pp9Oo8Nn7Mm6';
const HUB_CANARY = 'hub_canary_secret_token_4455667788';

function assertNoCanary(value, label) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  for (const secret of [CK_CANARY, AK_CANARY, SK_CANARY, PS_CANARY, OPAQUE_CANARY, HUB_CANARY, 'ck_canary', 'ak_canary', 'ps_canary']) {
    assert.ok(!text.includes(secret), `${label} leaked ${secret}: ${text}`);
  }
}

test('redactText scrubs Bearer headers, prefixed tokens, long opaque strings, and explicit secrets', () => {
  const sample = `err Authorization: Bearer ${CK_CANARY} and Bearer ${SK_CANARY} token=${AK_CANARY} ps=${PS_CANARY} raw=${OPAQUE_CANARY}`;
  const out = redactText(sample, [CK_CANARY, AK_CANARY, SK_CANARY, PS_CANARY, OPAQUE_CANARY]);
  assertNoCanary(out, 'redactText');
  assert.ok(!out.includes('ck_'));
  assert.ok(!out.includes('ak_'));
  assert.ok(!out.includes('sk-'));
  assert.ok(!out.includes('ps_'));
});

test('missing keys return unconfigured and never fake-ok', async () => {
  const report = await runConnectorProbes({ env: {} });
  assert.equal(report.ok, false);
  assert.equal(report.status, 'unconfigured');
  assert.equal(report.probes[0].status, 'unconfigured');
  assert.equal(report.probes[0].keyType, 'missing');
  assert.equal(report.probes[1].status, 'unconfigured');
  assertNoCanary(report, 'unconfigured report');
});

test('Composio consumer ck_ key probe uses initialize -> tools/list and forwards mcp-session-id', async () => {
  const calls = [];
  const fetchFn = async (url, init) => {
    calls.push({ url, method: init.method, headers: init.headers, body: init.body ? JSON.parse(init.body) : null, redirect: init.redirect });
    if (url === COMPOSIO_DEFAULT_URL && init.body.includes('"initialize"')) {
      return new Response('event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2024-11-05"}}\n\n', {
        status: 200,
        headers: { 'content-type': 'text/event-stream', 'mcp-session-id': 'sess-123' },
      });
    }
    if (url === COMPOSIO_DEFAULT_URL && init.body.includes('"tools/list"')) {
      assert.equal(init.headers['mcp-session-id'], 'sess-123');
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 2, result: { tools: [{ name: 't1' }, { name: 't2' }] } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } });
  };

  const report = await runConnectorProbes({
    env: {
      COMPOSIO_API_KEY: CK_CANARY,
      PARALLEL_SEARCH_PROBE_URL: 'https://parallel.example.test/health',
      PARALLEL_SEARCH_API_KEY: PS_CANARY,
    },
    fetchFn,
  });
  assert.equal(report.ok, true);
  assert.equal(report.status, 'ok');
  assert.equal(report.probes[0].keyType, 'consumer');
  assert.equal(report.probes[0].toolCount, 2);
  assert.equal(report.probes[1].status, 'ok');
  assert.ok(calls.every((c) => c.redirect === 'error'));
  assertNoCanary(report, 'healthy report');
  assertNoCanary(buildHubNote(report), 'healthy note');
});

test('Composio ak_ key errors and parallel-search errors scrub canary secrets from JSON and hub note', async () => {
  const fetchFn = async (url) => {
    if (url === COMPOSIO_DEFAULT_URL) {
      return new Response(`bad auth Bearer ${AK_CANARY} ${OPAQUE_CANARY}`, { status: 401 });
    }
    throw new Error(`request failed with ${PS_CANARY} and ${SK_CANARY} and ${OPAQUE_CANARY}`);
  };
  const report = await runConnectorProbes({
    env: {
      COMPOSIO_API_KEY: AK_CANARY,
      PARALLEL_SEARCH_PROBE_URL: 'https://parallel.example.test/health',
      PARALLEL_SEARCH_API_KEY: PS_CANARY,
    },
    fetchFn,
  });
  assert.equal(report.ok, false);
  assert.equal(report.status, 'fail');
  assert.equal(report.probes[0].keyType, 'api_key');
  assert.equal(report.probes[0].status, 'fail');
  assert.equal(report.probes[1].status, 'fail');
  assertNoCanary(report, 'error report');
  assertNoCanary(report.probes[0].error, 'composio error');
  assertNoCanary(report.probes[1].error, 'parallel error');

  const received = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      received.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = server.address().port;
    const hubRes = await reportHub(report, {
      env: {
        COMPOSIO_API_KEY: AK_CANARY,
        PARALLEL_SEARCH_API_KEY: PS_CANARY,
        EDGE_HUB_CHECKIN_URL: `http://127.0.0.1:${port}/api/checkin`,
        EDGE_HUB_CHECKIN_KEY: HUB_CANARY,
      },
    });
    assert.equal(hubRes.sent, true);
    assert.equal(received[0].url, '/api/checkin');
    assert.equal(received[0].auth, `Bearer ${HUB_CANARY}`);
    assert.equal(received[0].body.agent, HUB_AGENT_ID);
    assert.equal(received[0].body.kind, 'service');
    assert.equal(received[0].body.status, 'fail');
    assert.ok(received[0].body.note.length <= 200);
    assertNoCanary(received[0].body.note, 'hub checkin note');
    assertNoCanary(hubRes, 'hub result');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
