// Run the reply adapter only inside the trusted chat ingress, never as an agent tool.
// The guard gets a public key only. An agent can transport a receipt but cannot mint one.
import { createHash, createPublicKey, sign, verify } from 'node:crypto';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const id = /^[a-zA-Z0-9_.:-]{1,128}$/;
const valid = (re, value) => typeof value === 'string' && re.test(value);
const hash = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const ttl = 10 * 60_000;
const domain = 'paperclip.chat.accept.v1';
const bytes = data => Buffer.from(JSON.stringify([domain, data]));

// Host binding for a private agent chat. Wire receive only to the host's authenticated
// inbound user-message callback. The agent can ask for an ID, never supply prompt text.
export function privateChat({ owner, chat, companyId, privateKey, deliver, read, transport = fetch }) {
  const host = chatHost({
    owner, privateKey, deliver,
    async submit(receipt) {
      const response = await transport('http://127.0.0.1:3101/api/chat-accept', {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(45_000),
        headers: { 'content-type': 'application/json' }, body: JSON.stringify(receipt),
      });
      if (response.status === 502) throw Error('Unknown decision outcome. Check Paperclip before retrying.');
      return response.status === 200 && (await response.json()).accepted === true;
    },
  });
  return {
    async ask(approvalId) {
      if (!valid(uuid, approvalId) || !valid(uuid, companyId)) return false;
      const path = '/api/approvals/' + approvalId;
      const approval = await read(path);
      if (approval?.id !== approvalId || approval.companyId !== companyId) return false;
      return host.ask(chat, approval, await read(path + '/issues'));
    },
    receive: host.receive,
  };
}

export function question(approval, issues) {
  const issue = issues?.[0];
  if (!Array.isArray(issues) || issues.length !== 1 || !issue ||
      approval?.type !== 'request_board_approval' || approval.status !== 'pending' ||
      ![approval.id, approval.companyId, issue.id].every(x => valid(uuid, x)) ||
      issue.companyId !== approval.companyId || !valid(/^JOSA-[1-9]\d*$/, issue.identifier) ||
      !['todo','backlog','in_progress','in_review','blocked'].includes(issue.status) ||
      ![approval.updatedAt, issue.updatedAt].every(t => Number.isFinite(Date.parse(t)))) return null;
  const p = approval.payload;
  if (!p || Object.keys(p).some(k => !['title','summary','recommendation'].includes(k)) ||
      typeof p.title !== 'string' || typeof p.summary !== 'string' || !p.title.trim() || !p.summary.trim() ||
      Object.values(p).some(v => typeof v !== 'string' || /[\x00-\x08\x0b-\x1f\u202a-\u202e\u2066-\u2069]/u.test(v))) return null;
  const revision = hash([approval.companyId, approval.id, approval.updatedAt, p.title, p.summary,
    p.recommendation ?? null, issue.id, issue.identifier, issue.updatedAt]);
  const text = [p.title, p.summary, p.recommendation,
    'Accept ' + issue.identifier + ' in Paperclip? Board request ' + approval.id + ' (' + revision.slice(0,12) + ')'].filter(Boolean).join('\n');
  return { revision, text };
}

// Install once per authenticated private chat host. The host controls both delivery
// and the incoming event stream. Restarting discards unanswered prompts.
export function chatHost({ owner, privateKey, deliver, submit }) {
  const pending = new Map();
  return {
    async ask(chat, approval, issues) {
      const q = question(approval, issues);
      if (!q || !valid(id, chat)) return false;
      const at = Date.now();
      const { id: approvalId } = approval;
      const issue = issues[0].identifier;
      const delivery = await deliver(chat, q.text, issue);
      const messageId = typeof delivery === 'string' ? delivery : delivery?.messageId;
      const expected = delivery?.expected;
      if (expected !== undefined && !new RegExp('^Accept ' + issue + ' [0-9a-f]{24}$').test(expected)) return false;
      if (!valid(id, messageId)) return false;
      const key = JSON.stringify([chat, messageId]);
      pending.set(key, { chat, at, messageId, approvalId, issue, revision: q.revision, expected });
      setTimeout(() => pending.delete(key), ttl).unref();
      return true;
    },
    async receive(event) {
      const key = JSON.stringify([event.chat, event.replyTo]);
      const prompt = pending.get(key);
      if (!prompt || event.userId !== owner || event.kind !== 'human') return false;
      pending.delete(key);
      const receipt = recordReply({ prompt, event, owner, privateKey });
      return receipt ? await submit(receipt) : false;
    },
  };
}

// prompt is the immutable delivery record saved by the host when it sent question().text.
// event comes directly from authenticated human input, never from tool arguments or history.
function recordReply({ prompt, event, owner, privateKey }) {
  const now = Date.now();
  if (!valid(id, owner) || event?.userId !== owner || event.kind !== 'human' ||
      event.chat !== prompt?.chat || event.replyTo !== prompt.messageId ||
      ![event.chat, event.messageId, prompt.messageId].every(v => valid(id, v)) ||
      ![prompt.at, event.at].every(Number.isSafeInteger) || prompt.at > event.at ||
      event.at > now || now - prompt.at > ttl || !valid(uuid, prompt.approvalId) ||
      !valid(/^[a-f0-9]{64}$/, prompt.revision) || !valid(/^JOSA-[1-9]\d*$/, prompt.issue) ||
      typeof event.text !== 'string' || (prompt.expected ? event.text !== prompt.expected :
        !['yes','accept','approve','accept ' + prompt.issue.toLowerCase(),
          'approve ' + prompt.issue.toLowerCase()].includes(event.text.toLowerCase()))) return null;
  const data = { approvalId: prompt.approvalId, revision: prompt.revision, issue: prompt.issue,
    chat: event.chat, message: event.messageId, replyTo: event.replyTo, words: event.text, at: event.at, expires: prompt.at + ttl };
  return { data, signature: sign(null, bytes(data), privateKey).toString('base64') };
}

export function chatAcceptance({ publicKey, companyId, request, stopped }) {
  const busy = new Set();
  const attempted = new Set();
  return async receipt => {
    const d = receipt?.data;
    if (!publicKey || !valid(uuid, companyId)) return 503;
    try {
      const key = createPublicKey(publicKey);
      if (key.asymmetricKeyType !== 'ed25519' || !valid(uuid, d?.approvalId) ||
          !verify(null, bytes(d), key, Buffer.from(receipt.signature, 'base64')) ||
          !Number.isSafeInteger(d.at) || !Number.isSafeInteger(d.expires) ||
          d.at > Date.now() || d.expires - d.at > ttl || d.expires <= Date.now()) return 403;
    } catch { return 403; }
    const path = '/api/approvals/' + d.approvalId;
    if (busy.has(path)) return 409;
    busy.add(path);
    try {
      const current = await request(path);
      if (current?.id !== d.approvalId || current.companyId !== companyId) return 409;
      const note = 'Chat decision ' + JSON.stringify(d);
      if (current.status === 'approved') return current.decisionNote === note ? 200 : 409;
      if (attempted.has(d.revision)) return 409;
      const issues = await request(path + '/issues');
      if (question(current, issues)?.revision !== d.revision || issues[0].identifier !== d.issue) return 409;
      // Reject stale reads early. Only the transaction-aware server route can commit.
      if (question(await request(path), issues)?.revision !== d.revision) return 409;
      if (stopped()) return 423;
      if (Date.now() >= d.expires) return 403;
      attempted.add(d.revision);
      setTimeout(() => attempted.delete(d.revision), ttl).unref();
      // A lost response can mean the write succeeded. Read once, never retry the POST.
      try { await request(path + '/chat-approve', { decisionNote: note }, receipt.signature); } catch { /* reconcile below */ }
      const after = await request(path);
      return after?.id === current.id && after.companyId === companyId && after.status === 'approved' &&
        after.type === current.type && after.decisionNote === note && hash(after.payload) === hash(current.payload) ? 200 : 502;
    } catch { return 502; }
    finally { busy.delete(path); }
  };
}
