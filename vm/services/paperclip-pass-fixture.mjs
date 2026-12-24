// Test helper only: a made-up Paperclip board in memory, and the ctx a sweeper pass is given. No real data, no network.
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(tmpdir(), 'pass-fixture-'));
export const NO_ESTOP = path.join(dir, 'none');
export const ESTOP = path.join(dir, 'ESTOP');
writeFileSync(ESTOP, 'test stop');

/** Perth wall-clock time as epoch ms. */
export const perth = (text) => Date.parse(`${text}:00+08:00`);
export const seat = (name, nowMs, extra = {}) => ({ id: `id-${name}`, name, status: 'idle', lastHeartbeatAt: new Date(nowMs - 60_000).toISOString(), ...extra });

/** Paperclip's own rule for a kvLabels patch: merged into what is there, and null removes. */
export const mergeKv = (now, patch) => Object.fromEntries(Object.entries({ ...now, ...patch }).filter(([, value]) => value !== null));

/** board.fail(method, route) may return a response to send instead; board.onPatch(issue) runs after each saved change. */
export function fakeBoard(rows) {
  const db = new Map(rows.map((r) => [r.id, structuredClone(r)]));
  const board = { db, calls: [], runs: {}, activity: {}, comments: {}, fail: () => null, onPatch: () => {} };
  let made = 0;
  board.writes = () => board.calls.filter((c) => c.method !== 'GET');
  board.call = async (method, route, body) => {
    board.calls.push({ method, route, body });
    const forced = board.fail(method, route);
    if (forced) return forced;
    if (/^\/api\/companies\/c1\/issues/.test(route)) {
      if (method === 'GET') return { statusCode: 200, json: [...db.values()].filter((i) => i.title === new URL(route, 'http://x').searchParams.get('q')) };
      const issue = { id: `new${++made}`, identifier: `T-${made}`, updatedAt: 'v0', ...structuredClone(body) };
      db.set(issue.id, issue);
      return { statusCode: 201, json: structuredClone(issue) };
    }
    const [, id, sub] = /^\/api\/issues\/([\w-]+)(?:\/(\w+))?$/.exec(route);
    if (sub) return { statusCode: 200, json: structuredClone(board[sub][id] ?? []) };
    const issue = db.get(id);
    if (!issue) return { statusCode: 404, json: {} };
    if (method === 'PATCH') { Object.assign(issue, structuredClone(body), body.kvLabels ? { kvLabels: mergeKv(issue.kvLabels, body.kvLabels) } : {}, { updatedAt: `${issue.updatedAt}+` }); board.onPatch(issue); }
    return { statusCode: 200, json: structuredClone(issue) };
  };
  return board;
}

/** Run one pass the way the sweeper would: a fresh snapshot of the open tasks each time. */
export async function sweep(pass, board, { nowMs, state = {}, agents = [], leases = [], ...over }) {
  const report = over.report ?? {};
  const open = (i) => !['done', 'cancelled'].includes(i.status);
  await pass({ report, issues: structuredClone([...board.db.values()].filter(open)), call: board.call, dryRun: false, writerKey: 'k', estopFile: NO_ESTOP,
    nowMs, state, agentsById: new Map(agents.map((a) => [a.id, a])), readIssues: async (s) => [...board.db.values()].filter((i) => i.status === s),
    readLeases: async () => leases, companyPath: '/api/companies/c1', pcState: 'healthy', runHistoryByIssue: new Map(), ...over, report });
  return report;
}
