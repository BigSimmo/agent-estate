import { isAbsolute } from 'node:path';
import { deliverStart } from './paperclip-start-bridge.mjs';
import { routes } from './paperclip-starts.mjs';

const uuid = value => typeof value === 'string' && value.length === 36 &&
  /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value);

function fixedOrigin(value) {
  const url = typeof value === 'string' ? URL.parse(value) : null;
  const loopback = url?.hostname === '127.0.0.1' || url?.hostname === '[::1]';
  if (!url || !(url.protocol === 'https:' || (loopback && url.protocol === 'http:')) ||
      (value !== url.origin && value !== `${url.origin}/`)) {
    throw Error('invalid start delivery origin');
  }
  return url.origin;
}

function receiptBody(body, eventId) {
  const { projectId, assigneeAgentId, status, title, kvLabels } = body ?? {};
  if (!uuid(projectId) || !uuid(assigneeAgentId) || status !== 'backlog' ||
      !routes.some(route => title === `Activity receipt: ${route} ${eventId}`) ||
      kvLabels?.['tracking-only'] !== 'true' || kvLabels['start-event'] !== eventId) {
    throw Error('invalid tracking-only receipt');
  }
  return { projectId, assigneeAgentId, status, title,
    kvLabels: { 'tracking-only': 'true', 'start-event': eventId } };
}

/** Bind an operator-approved private endpoint, its company queue, and a trusted single-attempt authenticated request. */
export function createStartDeliveryClient({ origin, companyId, queueFile, request }) {
  const base = fixedOrigin(origin);
  if (!uuid(companyId) || typeof queueFile !== 'string' || !isAbsolute(queueFile) || typeof request !== 'function') {
    throw Error('invalid start delivery client');
  }
  const writePath = `/companies/${companyId}/issues`;
  return function deliverOne({ eventId, candidateIssueId, timeoutMs }) {
    return deliverStart({ queueFile, eventId, companyId, candidateIssueId, timeoutMs,
      async api(method, path, body, { signal }) {
        const write = method === 'POST' && path === writePath;
        const issuePrefix = '/issues/';
        const read = method === 'GET' && body === undefined && (path === '/agents/me' ||
          (path.startsWith(issuePrefix) && uuid(path.slice(issuePrefix.length))));
        if (!write && !read) throw Error('disallowed start delivery request');
        signal.throwIfAborted();
        const req = new Request(`${base}/api${path}`, {
          method, signal, redirect: 'error', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer',
          headers: write ? { accept: 'application/json', 'content-type': 'application/json' } : { accept: 'application/json' },
          body: write ? JSON.stringify(receiptBody(body, eventId)) : undefined,
        });
        const response = await request(req);
        if (!(response instanceof Response)) throw Error('invalid start delivery response');
        if (!response.ok || response.redirected || (response.url && response.url !== req.url)) {
          void response.body?.cancel().catch(() => {});
          throw Error('invalid start delivery response');
        }
        return response.json();
      },
    });
  };
}