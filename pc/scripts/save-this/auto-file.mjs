// Auto-filing (plan item F151). Two separate steps, never combined:
//   1. node auto-file.mjs --inbox <folder> --config <lanes.json> [--out plan.json] [--json]       (writes a plan, moves nothing)
//   2. node auto-file.mjs --apply --plan plan.json --inbox <folder> --config <lanes.json> [--journal <file.jsonl>]  (moves, with undo log)
// Moves go through ../file-tidy/safe-file-action.mjs (journal, hash check, never overwrites). Undo:
//   node ../file-tidy/safe-file-action.mjs undo <journal.jsonl> --apply
// Exit codes: 0 ok, 1 refused, 2 usage or config error.
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { loadConfig as loadSafeConfig, runPlan } from '../file-tidy/safe-file-action.mjs';
import { SaveRefusal, planSave } from './save-lib.mjs';
import { defaultConfigPath, loadLanesConfig } from './save-this.mjs';

export function buildPlan(inbox, lanesConfig, now = () => new Date()) {
  const entries = [];
  const taken = new Set();
  for (const f of readdirSync(inbox).sort()) {
    const from = path.join(inbox, f);
    const st = lstatSync(from);
    if (!st.isFile() || f.startsWith('.')) continue;
    const ext = path.extname(f);
    const item = { title: path.basename(f, ext), kind: ext.slice(1).toLowerCase(), ext, file: f };
    const base = { from, size: st.size, mtimeMs: st.mtimeMs };
    let p;
    try { p = planSave(item, lanesConfig, now); } catch (e) {
      if (e instanceof SaveRefusal) { entries.push({ ...base, action: 'skip', reason: e.code }); continue; }
      throw e;
    }
    if (p.refused) { entries.push({ ...base, action: 'skip', reason: p.reason }); continue; }
    if (p.reason === 'unclear') { entries.push({ ...base, action: 'leave', lane: p.lane, reason: 'unclear: left in place' }); continue; }
    if (!p.targetPath) { entries.push({ ...base, action: 'skip', lane: p.lane, reason: `no folder for lane ${p.lane} in config` }); continue; }
    let to = p.targetPath; let n = 1; const e = path.extname(to);
    while (existsSync(to) || taken.has(to)) to = `${p.targetPath.slice(0, p.targetPath.length - e.length)} (${++n})${e}`;
    taken.add(to);
    entries.push({ ...base, action: 'move', to, lane: p.lane, name: path.basename(to), tags: p.tags, noIndex: p.noIndex, reason: p.reason });
  }
  return { version: 1, createdAt: now().toISOString(), inbox, entries };
}

// Re-checks everything about a stored plan before any move. One bad entry refuses the whole plan.
// `inbox` must be passed again by the caller and equal the plan's inbox: the plan file alone is not trusted.
export function applyPlan(plan, lanesConfig, { inbox, journal, cfgFile, now } = {}) {
  if (!plan || plan.version !== 1 || !Array.isArray(plan.entries) || typeof plan.inbox !== 'string') throw new Error('plan-invalid');
  if (typeof inbox !== 'string' || !inbox) throw new Error('inbox-required');
  // Compare real paths (symlinks resolved) so a linked inbox or lane root cannot bypass the checks.
  const real = p => { const abs = path.resolve(p); try { return realpathSync(abs); } catch { return abs; } };
  // Real path of the nearest existing ancestor, with the missing tail re-attached (for targets not yet created).
  const realTarget = p => { let cur = path.resolve(p); const tail = []; while (!existsSync(cur)) { const up = path.dirname(cur); if (up === cur) break; tail.unshift(path.basename(cur)); cur = up; } return path.join(real(cur), ...tail); };
  if (path.resolve(plan.inbox) !== path.resolve(inbox)) throw new Error('inbox-mismatch');
  const resolvedInbox = real(inbox);
  const roots = Object.values(lanesConfig.lanes).filter(r => typeof r === 'string' && r).map(r => real(r));
  const inside = (root, p) => { const rel = path.relative(root, p); return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel)); };
  if (roots.some(r => inside(r, resolvedInbox))) throw new Error('inbox-inside-lane-root');
  const moves = plan.entries.filter(e => e.action === 'move');
  if (!moves.length) throw new Error('nothing-to-move');
  for (const [i, e] of moves.entries()) {
    const bad = r => new Error(`entry-${i}:${r}`);
    if (typeof e.from !== 'string' || typeof e.to !== 'string') throw bad('bad-entry');
    if (real(path.dirname(e.from)) !== resolvedInbox) throw bad('source-not-in-inbox');
    let st;
    try { st = lstatSync(e.from); } catch { throw bad('source-missing'); }
    if (!st.isFile()) throw bad('source-not-regular-file');
    if (st.size !== e.size || st.mtimeMs !== e.mtimeMs) throw bad('source-changed');
    if (existsSync(e.to)) throw bad('target-exists');
    // Re-decide from the file name: a hand-edited plan cannot move a work or patient file somewhere else.
    const f = path.basename(e.from);
    const ext = path.extname(f);
    let p;
    try { p = planSave({ title: path.basename(f, ext), kind: ext.slice(1).toLowerCase(), ext, file: f }, lanesConfig, now ?? (() => new Date(plan.createdAt))); } catch { throw bad('refused-on-recheck'); }
    if (p.refused || p.lane !== e.lane || p.reason === 'unclear' || !p.targetPath) throw bad('lane-changed-on-recheck');
    // `to` must be the recomputed target, allowing only the " (n)" collision suffix.
    const want = path.resolve(p.targetPath); const got = path.resolve(e.to);
    const ex = path.extname(want); const stem = want.slice(0, want.length - ex.length);
    const escaped = stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (got !== want && !new RegExp(`^${escaped} \\(\\d+\\)${ex.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`).test(got)) throw bad('target-mismatch');
    if (!inside(path.resolve(lanesConfig.lanes[e.lane]), got) || !inside(real(lanesConfig.lanes[e.lane]), realTarget(got))) throw bad('target-outside-lane-root');
  }
  const allowRoots = [plan.inbox, ...Object.values(lanesConfig.lanes)];
  writeFileSync(cfgFile, JSON.stringify({ allowRoots, maxActions: 50 }, null, 2) + '\n');
  const safeCfg = loadSafeConfig(cfgFile);
  return runPlan({ actions: moves.map(e => ({ op: 'move', from: e.from, to: e.to })) }, safeCfg, { apply: true, journal, configPath: cfgFile, ...(now ? { now } : {}) });
}

export function run(argv, env = process.env, out = console.log, err = console.error) {
  let v;
  try { ({ values: v } = parseArgs({ args: argv, options: {
    inbox: { type: 'string' }, config: { type: 'string' }, json: { type: 'boolean' }, out: { type: 'string' },
    apply: { type: 'boolean' }, plan: { type: 'string' }, journal: { type: 'string' },
  } })); } catch (e) { err(`error: ${e.message}`); return 2; }
  const cfgPath = v.config ?? defaultConfigPath(env);
  let lanes;
  try { lanes = loadLanesConfig(cfgPath); } catch (e) { err(`error: ${e.message}`); return 2; }
  if (v.apply) {
    if (!v.plan || !v.inbox) { err('error: --apply takes --plan <file> and --inbox <folder> (the same inbox the plan was made from; a plan is written first, never planned and moved together)'); return 2; }
    let plan;
    try { plan = JSON.parse(readFileSync(v.plan, 'utf8')); } catch { err('error: plan file unreadable'); return 2; }
    const journal = v.journal ?? `${v.plan}.undo.jsonl`;
    try {
      const res = applyPlan(plan, lanes, { inbox: v.inbox, journal, cfgFile: `${v.plan}.sfa-config.json` });
      out(JSON.stringify({ mode: 'apply', journal, results: res.map(r => ({ seq: r.seq, status: r.status, reason: r.reason })) }));
      out(`Undo: node ../file-tidy/safe-file-action.mjs undo ${journal} --apply`);
      return res.some(r => r.status === 'refused') ? 1 : 0;
    } catch (e) { err(`refused: ${e.message}`); return 1; }
  }
  if (!v.inbox || !existsSync(v.inbox) || !statSync(v.inbox).isDirectory()) { err('error: --inbox must be an existing folder'); return 2; }
  const plan = buildPlan(path.resolve(v.inbox), lanes);
  if (v.out) { mkdirSync(path.dirname(path.resolve(v.out)), { recursive: true }); writeFileSync(v.out, JSON.stringify(plan, null, 2) + '\n', { mode: 0o600 }); }
  const count = a => plan.entries.filter(e => e.action === a).length;
  if (v.json || !v.out) out(JSON.stringify(plan, null, 2));
  else out(`plan written: ${count('move')} to move, ${count('leave')} left in place, ${count('skip')} skipped. Nothing was moved.`);
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) process.exitCode = run(process.argv.slice(2));
