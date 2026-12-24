// Runs the hub's own request handler in memory (made-up store, no network) and prints its stop replies for
// paperclip-hub-estop-contract.test.mjs. Make them again when the hub's src/index.ts or src/estop.ts changes:
//   cd <edge-platform source> && node --import ./test/mock-cf-workers.mjs <this file> "$PWD" > <this folder>/hub-estop-replies.json
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const src = process.argv[2];
const load = (file) => import(pathToFileURL(`${src}/src/${file}`).href);
const { default: worker } = await load('index.ts');
const { setGlobalEstop, stopAgent, ESTOP_KV_KEY } = await load('estop.ts');
const token = 'fixture-main-token';

const env = (over = {}) => {
  const store = new Map();
  return { EDGE_HUB_TOKEN: token, OAUTH_KV: {
    get: async (k) => store.get(k) ?? null,
    put: async (k, v) => { store.set(k, String(v)); },
    delete: async (k) => { store.delete(k); },
    list: async ({ prefix }) => ({ keys: [...store.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true }),
    ...over,
  } };
};
const read = async (e) => {
  const one = async (path, headers = {}) => (await worker.fetch(new Request(`https://edge.joshsimpson.me${path}`, { headers }), e, { waitUntil() {}, passThroughOnException() {} })).json();
  return { public: await one('/api/estop/state'), keyed: await one('/api/estop', { authorization: `Bearer ${token}` }) };
};
const after = async (work) => { const e = env(); await work(e); return read(e); };
const stop = (extra) => (e) => setGlobalEstop(e, { reason: 'made-up', setBy: 'fixture', source: 'edge-api', ...extra });

const replies = {
  clear: await read(env()),
  stopped: await after(stop({})),
  stopped_timed: await after(stop({ durationMs: 3_600_000 })),
  timed_ended: await after(stop({ durationMs: 1000, nowMs: Date.now() - 60_000 })),
  agent_stopped: await after(async (e) => {
    const r = await stopAgent(e, { agent: 'alpha', reason: 'made-up', setBy: 'fixture' });
    if (!r.ok) throw new Error(r.error);
  }),
  damaged: await after((e) => e.OAUTH_KV.put(ESTOP_KV_KEY, '{broken')),
  store_unavailable: await read(env({ get: async () => { throw new Error('made-up outage'); }, list: async () => { throw new Error('made-up outage'); } })),
};
const sha = (file) => createHash('sha256').update(readFileSync(`${src}/src/${file}`)).digest('hex');
console.log(JSON.stringify({ description: 'Synthetic. Printed by make-hub-estop-replies.mjs. public = GET /api/estop/state, keyed = GET /api/estop.',
  hub_source: { 'src/index.ts': sha('index.ts'), 'src/estop.ts': sha('estop.ts') }, replies }, null, 2));
