import { openStarts } from './paperclip-starts.mjs';

const START_FIELDS = ['eventId', 'runId', 'issueId', 'agentId', 'projectId', 'startedAt', 'route'];
const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value);

/** Record at actual start using stable launcher metadata, without a Paperclip client. */
export function recordStart(queueFile, start) {
  if (start === null || typeof start !== 'object' || Array.isArray(start) ||
      Reflect.ownKeys(start).length !== START_FIELDS.length) throw Error('invalid start metadata');
  const event = Object.fromEntries(START_FIELDS.map(key => {
    const field = Object.getOwnPropertyDescriptor(start, key);
    if (!field?.enumerable || !Object.hasOwn(field, 'value')) throw Error('invalid start metadata');
    return [key, field.value];
  }));
  const queue = openStarts(queueFile);
  try {
    queue.record(event);
    return { eventId: event.eventId, recorded: true };
  } finally { queue.close(); }
}

/**
 * Deliver one recorded event on a private, company-scoped queue. `api` is a
 * non-retrying JSON client (method, path, body, { signal }); honor its abort
 * signal and do not retry writes or follow write redirects. The shared API
 * budget excludes local SQLite work. A recovery candidate is readback only.
 * Returns the durable queue state, not a separately observed coverage receipt.
 */
export async function deliverStart({ queueFile, eventId, companyId, api, candidateIssueId = null, timeoutMs = 5_000 }) {
  if (!uuid(eventId) || !uuid(companyId) || (candidateIssueId !== null && !uuid(candidateIssueId)) ||
      typeof api !== 'function' || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 15_000) {
    throw Error('invalid start delivery options');
  }
  const queue = openStarts(queueFile);
  const controller = new AbortController();
  const { signal } = controller;
  const deadline = performance.now() + timeoutMs;
  let timer;
  const expired = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(Error('start delivery timed out'));
    }, timeoutMs);
  });
  const remaining = () => {
    if (signal.aborted || performance.now() >= deadline) throw Error('start delivery timed out');
  };
  try {
    return await queue.deliver(eventId, async (method, path, body) => {
      remaining();
      const result = await Promise.race([api(method, path, body, { signal }), expired]);
      remaining();
      // A remembered POST target is not the event marker: require the actual
      // board read to carry it, even if creation returned that issue ID.
      if (method === 'GET' && path.startsWith('/issues/') &&
          result?.kvLabels?.['tracking-only'] === 'true' && result.clientRequestId !== eventId) return null;
      return result;
    }, companyId, candidateIssueId);
  } finally {
    clearTimeout(timer);
    queue.close();
  }
}
