#!/usr/bin/env node
// Propose-only: lists stale finished tasks and merged branches. Makes read-only (GET) calls and
// prints JSON. It never changes anything; a human or a separate approved step acts on the output.
import { pathToFileURL } from 'node:url';

const AGE_MS = 14 * 864e5;
const PROTECTED = new Set(['review-base', 'main']);
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

export function selectArchiveProposals({ tasks = [], prs = [], now = new Date() }) {
  const nowMs = new Date(now).getTime();
  const old = (iso) => {
    const t = Date.parse(iso);
    return Number.isFinite(t) && nowMs - t > AGE_MS;
  };

  const outTasks = tasks
    .filter((t) => (t.status === 'done' || t.status === 'cancelled') && t.completedAt && old(t.completedAt))
    .map((t) => ({ id: t.id, identifier: t.identifier, completedAt: t.completedAt }))
    .sort((a, b) => cmp(a.completedAt, b.completedAt) || cmp(String(a.id), String(b.id)));

  const byBranch = new Map();
  for (const p of prs) {
    const key = `${p.repo}\u0000${p.branch}`;
    if (!byBranch.has(key)) byBranch.set(key, []);
    byBranch.get(key).push(p);
  }
  const outBranches = [];
  for (const group of byBranch.values()) {
    const { repo, branch } = group[0];
    if (PROTECTED.has(branch)) continue;
    if (group.some((p) => p.state === 'open')) continue; // branch still in use
    const merged = group.filter((p) => p.mergedAt);
    if (!merged.length) continue;
    const latest = merged.reduce((a, b) => (Date.parse(b.mergedAt) > Date.parse(a.mergedAt) ? b : a));
    if (!old(latest.mergedAt)) continue;
    outBranches.push({ repo, branch, mergedAt: latest.mergedAt, pr: latest.number });
  }
  outBranches.sort((a, b) => cmp(a.repo, b.repo) || cmp(a.branch, b.branch));

  return { generatedAt: new Date(nowMs).toISOString(), tasks: outTasks, branches: outBranches };
}

// Clients are async functions taking {method, path}; this script only ever passes method 'GET'.
async function listAll(client, path, pick) {
  const out = [];
  for (let page = 1; page <= 50; page++) {
    const sep = path.includes('?') ? '&' : '?';
    const body = await client({ method: 'GET', path: `${path}${sep}per_page=100&page=${page}` });
    const items = pick(body);
    out.push(...items);
    if (items.length < 100) break;
  }
  return out;
}

export async function collectProposals({ paperclip, github, repos = [], now = new Date(), tasksPath = '/api/issues' }) {
  const tasks = await listAll(paperclip, tasksPath, (b) => (Array.isArray(b) ? b : b?.items ?? b?.issues ?? b?.data ?? []));
  const prs = [];
  for (const repo of repos) {
    const list = await listAll(github, `/repos/${repo}/pulls?state=all`, (b) => (Array.isArray(b) ? b : []));
    for (const p of list) {
      if (p.head?.repo?.full_name !== repo) continue; // fork branches are not ours to propose
      prs.push({ repo, branch: p.head.ref, state: p.state, mergedAt: p.merged_at ?? null, number: p.number });
    }
  }
  return selectArchiveProposals({ tasks, prs, now });
}

export function parseArgs(argv) {
  const args = { repos: [], tasksPath: undefined };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = (name) => (a === name ? argv[++i] : a.startsWith(`${name}=`) ? a.slice(name.length + 1) : undefined);
    const r = val('--repos');
    if (r !== undefined) args.repos = r.split(',').map((s) => s.trim()).filter(Boolean);
    const t = val('--tasks-path');
    if (t !== undefined) {
      if (!/^\/[^/\\]/.test(t)) throw new Error('--tasks-path must be a path starting with /');
      args.tasksPath = t;
    }
  }
  return args;
}

function makeClient(baseUrl, token, extraHeaders = {}) {
  return async ({ method, path }) => {
    if (method !== 'GET') throw new Error('read-only client');
    const url = new URL(path, baseUrl);
    if (url.origin !== new URL(baseUrl).origin) throw new Error('refusing to send credentials to another host');
    const res = await fetch(url, {
      method: 'GET',
      headers: { accept: 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...extraHeaders },
    });
    if (!res.ok) throw new Error(`GET ${path.split('?')[0]} failed: HTTP ${res.status}`);
    return res.json();
  };
}

async function main() {
  const { repos, tasksPath } = parseArgs(process.argv.slice(2));
  const { PAPERCLIP_API_URL, PAPERCLIP_API_KEY, GITHUB_TOKEN } = process.env;
  if (!PAPERCLIP_API_URL) throw new Error('PAPERCLIP_API_URL is required');
  const paperclip = makeClient(PAPERCLIP_API_URL, PAPERCLIP_API_KEY);
  const github = makeClient('https://api.github.com', GITHUB_TOKEN, { 'x-github-api-version': '2022-11-28' });
  const result = await collectProposals({ paperclip, github, repos, tasksPath });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((e) => {
    console.error(String(e.message || e));
    process.exit(1);
  });
}
