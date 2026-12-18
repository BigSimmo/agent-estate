import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { chatAcceptance, chatHost, privateChat } from './paperclip-chat-accept.mjs';

const keys = generateKeyPairSync('ed25519');
const publicKey = keys.publicKey.export({ format: 'pem', type: 'spki' });
const companyId = randomUUID();
const approval = { companyId, id: randomUUID(), type: 'request_board_approval',
  status: 'pending', updatedAt: new Date().toISOString(), payload: { title: 'Demo', summary: 'Accept the mock report' } };
const issue = { companyId, id: randomUUID(), identifier: 'JOSA-123', status: 'in_review', updatedAt: approval.updatedAt };
const reply = () => ({ userId: 'owner', kind: 'human', chat: 'private', replyTo: 'q1',
  messageId: 'm1', at: Date.now(), text: 'Yes' });
async function setup() {
  const host = chatHost({ owner: 'owner', privateKey: keys.privateKey,
    deliver: async (_, text) => { assert.ok(text.includes(approval.payload.summary)); return 'q1'; },
    submit: r => r });
  assert.ok(await host.ask('private', approval, [issue]));
  return host;
}
const receipt = async () => (await setup()).receive(reply());

test('only a direct, unqualified owner reply to a delivered prompt works once', async () => {
  for (const bad of [{ kind: 'agent' }, { userId: 'other' }, { chat: 'other' }, { replyTo: 'other' },
    { at: 0 }, { text: 'Yes if green' }, { text: 'Approve JOSA-124' }, { text: 'yes to all' }]) {
    assert.equal(await (await setup()).receive({ ...reply(), ...bad }), false);
  }
  const host = await setup();
  assert.ok(await host.receive({ ...reply(), text: 'Accept JOSA-123' }));
  assert.equal(await host.receive(reply()), false);
  assert.equal(await host.ask('private', approval, [issue, issue]), false);
  assert.equal(await host.ask('private', { ...approval, type: 'hire_agent' }, [issue]), false);
});

test('forgery, scope drift, ESTOP, wrong company and missing configuration fail closed', async () => {
  const r = await receipt();
  const run = (patch = {}, links = [issue], options = {}, input = r) =>
    chatAcceptance({ publicKey, companyId, stopped: () => false, ...options,
      request: async (path, data) => {
        if (data) throw Error('unexpected write');
        return path.endsWith('/issues') ? links : { ...approval, ...patch };
      } })(input);
  assert.equal(await run({}, [issue], {}, { ...r, data: { ...r.data, approvalId: randomUUID() } }), 403);
  assert.equal(await run({}, [issue], {}, { authorUserId: 'owner', body: 'Yes' }), 403);
  assert.equal(await run({}, [issue], { publicKey: null }), 503);
  assert.equal(await run({}, [issue], { stopped: () => true }), 423);
  for (const patch of [{ status: 'rejected' }, { status: 'approved' }, { companyId: randomUUID() },
    { payload: { ...approval.payload, summary: 'Changed' } }, { type: 'hire_agent' }]) assert.equal(await run(patch), 409);
  for (const links of [[], [issue, issue], [{ ...issue, id: randomUUID() }]]) assert.equal(await run({}, links), 409);
});

test('a change while reading issue links prevents the write', async () => {
  let reads = 0, writes = 0;
  const accept = chatAcceptance({ publicKey, companyId, stopped: () => false, request: async (path, data) => {
    if (data) writes++;
    if (path.endsWith('/issues')) return [issue];
    return ++reads === 1 ? approval : { ...approval, status: 'revision_requested' };
  } });
  assert.equal(await accept(await receipt()), 409);
  assert.equal(writes, 0);
});

test('a timeout never causes an automatic second POST', async () => {
  let writes = 0;
  const accept = chatAcceptance({ publicKey, companyId, stopped: () => false, request: async (path, data) => {
    if (data) { writes++; throw Error('lost'); }
    return path.endsWith('/issues') ? [issue] : approval;
  } });
  const r = await receipt();
  assert.equal(await accept(r), 502);
  assert.equal(await accept(r), 409);
  assert.equal(writes, 1);
});

const staged = existsSync(new URL('./vendor/patient-filter.mjs', import.meta.url));
test('HTTP guard reconciles a dropped response and blocks ordinary agent approval', { skip: !staged }, async t => {
  const { createGuardProxyServer } = await import('./paperclip-guard-proxy.mjs');
  let current = approval, writes = 0;
  const upstream = createServer(async (req, res) => {
    const path = '/api/approvals/' + approval.id;
    res.setHeader('content-type', 'application/json');
    if (req.url === path) return res.end(JSON.stringify(current));
    if (req.url === path + '/issues') return res.end(JSON.stringify([issue]));
    if (req.url === path + '/chat-approve' && req.headers.authorization === 'Bearer mock-board') {
      let body = '';
      for await (const chunk of req) body += chunk;
      current = { ...approval, decisionNote: JSON.parse(body).decisionNote, status: 'approved' };
      writes++;
      return res.destroy();
    }
    res.writeHead(401).end('{}');
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => upstream.close());
  const proxy = createGuardProxyServer({ upstreamHost: '127.0.0.1', upstreamPort: upstream.address().port,
    boardKey: 'mock-board', chatCredential: 'mock-board', chatCompanyId: companyId, chatPublicKey: publicKey, estopFile: randomUUID() });
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
  t.after(() => proxy.close());
  const post = async (data, path = '/api/chat-accept') => {
    const res = await fetch('http://127.0.0.1:' + proxy.address().port + path, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) });
    return res.status;
  };
  assert.equal(await post({}, '/api/approvals/' + approval.id + '/approve'), 403);
  assert.equal(await post({ body: 'approve' }), 403);
  let delivered;
  const chat = privateChat({ companyId, owner: 'owner', chat: 'private', privateKey: keys.privateKey,
    read: async path => path.endsWith('/issues') ? [issue] : approval,
    deliver: async () => 'q1',
    transport: (url, init) => {
      delivered = JSON.parse(init.body);
      return fetch('http://127.0.0.1:' + proxy.address().port + new URL(url).pathname, init);
    },
  });
  assert.equal(await chat.ask(approval.id), true);
  assert.equal(await chat.receive(reply()), true);
  assert.equal(await post(delivered), 200);
  assert.equal(writes, 1);
});
