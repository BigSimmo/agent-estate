// F118: agent self-update with a canary. Default is --dry-run (reads versions only, changes nothing).
// Updates ONE canary agent first, health-checks it, and only if healthy continues with the rest, serially
// (PC CPU ceiling: never in parallel). Records before/after versions and a rollback command per agent.
//
//   node agent-self-update.mjs --config agent-self-update.config.json                      (dry run)
//   node agent-self-update.mjs --config <cfg> --apply [--max-agents 2] [--report <file.json>]
//
// config: {"canary":"codex","maxAgents":3,"agents":[{"name":"claude",
//   "versionCmd":["claude","--version"], "latestCmd":["npm","view","@anthropic-ai/claude-code","version"],
//   "updateCmd":["npm","i","-g","@anthropic-ai/claude-code@latest"],
//   "rollbackCmd":["npm","i","-g","@anthropic-ai/claude-code@{prev}"], "healthCmd":["claude","--version"]}]}
// Commands are argv arrays (no shell). Agents: claude, codex, gemini/antigravity, grok, openclaw, hermes.
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const MAX_AGENTS = 6;
export const KNOWN_AGENTS = ['claude', 'codex', 'gemini', 'antigravity', 'grok', 'openclaw', 'hermes'];

export function realRunner(argv, { timeoutMs = 120000 } = {}) {
  const r = spawnSync(argv[0], argv.slice(1), { encoding: 'utf8', timeout: timeoutMs, shell: false });
  return { code: r.status ?? (r.error ? 127 : 1), stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

export const parseVersion = s => (String(s).match(/\d+(?:\.\d+){1,3}(?:-[\w.]+)?/) ?? [null])[0];

export function cmpVersion(a, b) {
  const pa = a.split(/[.-]/).map(n => parseInt(n, 10) || 0), pb = b.split(/[.-]/).map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) { const d = (pa[i] ?? 0) - (pb[i] ?? 0); if (d) return Math.sign(d); }
  return 0;
}

export function validateConfig(c) {
  if (!c || !Array.isArray(c.agents) || c.agents.length === 0) throw new Error('no-agents');
  const names = new Set();
  for (const a of c.agents) {
    if (!a.name || names.has(a.name)) throw new Error('bad-or-duplicate-agent-name');
    names.add(a.name);
    for (const k of ['versionCmd', 'latestCmd', 'updateCmd', 'healthCmd'])
      if (!Array.isArray(a[k]) || a[k].length === 0 || a[k].some(x => typeof x !== 'string')) throw new Error(`${a.name}:${k}-must-be-argv-array`);
  }
  const canary = c.canary ?? c.agents[0].name;
  if (!names.has(canary)) throw new Error('canary-not-in-agents');
  const maxAgents = Math.min(Number.isInteger(c.maxAgents) && c.maxAgents > 0 ? c.maxAgents : MAX_AGENTS, MAX_AGENTS);
  return { agents: c.agents, canary, maxAgents };
}

export const rollbackFor = (a, prev) => (a.rollbackCmd ? a.rollbackCmd.map(x => x.replaceAll('{prev}', prev)) : null);

export function checkVersions(cfg, run) {
  return cfg.agents.map(a => {
    const cur = run(a.versionCmd), lat = run(a.latestCmd);
    const current = cur.code === 0 ? parseVersion(cur.stdout) : null, latest = lat.code === 0 ? parseVersion(lat.stdout) : null;
    const state = !current ? 'not-installed-or-unreadable' : !latest ? 'latest-unknown' : cmpVersion(current, latest) < 0 ? 'outdated' : 'current';
    return { agent: a, name: a.name, current, latest, state };
  });
}

export function healthy(a, expected, run) {
  const v = run(a.versionCmd);
  if (v.code !== 0) return { ok: false, why: 'version-command-failed' };
  const now = parseVersion(v.stdout);
  if (expected && now !== expected) return { ok: false, why: `version-is-${now}-expected-${expected}` };
  const h = run(a.healthCmd);
  return h.code === 0 ? { ok: true, version: now } : { ok: false, why: 'health-command-failed' };
}

export function selfUpdate(rawCfg, { apply = false, run = realRunner, maxAgents } = {}) {
  const cfg = validateConfig(rawCfg);
  const cap = Math.min(maxAgents ?? cfg.maxAgents, cfg.maxAgents);
  const checked = checkVersions(cfg, run);
  const todo = checked.filter(c => c.state === 'outdated');
  todo.sort((x, y) => (y.name === cfg.canary) - (x.name === cfg.canary)); // canary first
  const selected = todo.slice(0, cap);
  const report = { mode: apply ? 'apply' : 'dry-run', canary: cfg.canary, agents: [], haltedAt: null };
  for (const c of checked) {
    if (c.state !== 'outdated') report.agents.push({ name: c.name, before: c.current, latest: c.latest, status: c.state });
  }
  // A canary that is not outdated cannot vouch for the others: if the canary is current, proceed using its health check only.
  const canaryRow = checked.find(x => x.name === cfg.canary);
  let canaryProven = canaryRow.state !== 'outdated' && canaryRow.state !== 'not-installed-or-unreadable' && healthy(canaryRow.agent, null, run).ok;
  for (const c of selected) {
    const row = { name: c.name, before: c.current, latest: c.latest, rollback: rollbackFor(c.agent, c.current), status: 'would-update', after: null };
    report.agents.push(row);
    if (!apply) continue;
    if (c.name !== cfg.canary && !canaryProven) { row.status = 'held-canary-not-proven'; continue; }
    const u = run(c.agent.updateCmd);
    const h = u.code === 0 ? healthy(c.agent, c.latest, run) : { ok: false, why: 'update-command-failed' };
    row.after = parseVersion(run(c.agent.versionCmd).stdout);
    if (h.ok) { row.status = 'updated'; if (c.name === cfg.canary) canaryProven = true; continue; }
    row.status = 'unhealthy'; row.why = h.why;
    if (row.rollback) { const rb = run(row.rollback); row.rolledBack = rb.code === 0; }
    if (c.name === cfg.canary) { report.haltedAt = c.name; for (const rest of selected.slice(1)) report.agents.push({ name: rest.name, before: rest.current, latest: rest.latest, status: 'held-canary-failed', rollback: rollbackFor(rest.agent, rest.current) }); break; }
  }
  report.skippedByCap = todo.length - selected.length;
  return report;
}

function main(argv) {
  const args = argv.slice(2);
  const flag = n => { const i = args.indexOf(n); return i < 0 ? null : args[i + 1]; };
  try {
    const cfg = JSON.parse(readFileSync(flag('--config') ?? (() => { throw new Error('config-required'); })(), 'utf8'));
    const max = flag('--max-agents') ? parseInt(flag('--max-agents'), 10) : undefined;
    if (max !== undefined && !(max > 0)) throw new Error('bad-max-agents');
    const report = selfUpdate(cfg, { apply: args.includes('--apply'), maxAgents: max });
    const out = (flag('--report')); if (out) writeFileSync(out, JSON.stringify(report, null, 2), { mode: 0o600 });
    console.log(JSON.stringify(report));
    return report.agents.some(a => ['unhealthy', 'held-canary-failed'].includes(a.status)) ? 1 : 0;
  } catch (e) { console.error(`error: ${e.message}`); return 2; }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) process.exitCode = main(process.argv);
