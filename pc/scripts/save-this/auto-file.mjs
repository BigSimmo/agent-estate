// Auto-filing (plan item F151). Two separate steps, never combined:
//   1. node auto-file.mjs --inbox <folder> --config <lanes.json> [--out plan.json] [--json]       (writes a plan, moves nothing)
//   2. node auto-file.mjs --apply --plan plan.json --inbox <folder> --config <lanes.json> [--journal <file.jsonl>]  (moves, with undo log)
// Moves go through ../file-tidy/safe-file-action.mjs (journal, hash check, never overwrites). After the moves a
// "<name>.tags.json" sidecar ({tags, lane, noIndex}) is created next to each moved file (create-only) and recorded in
// "<journal>.sidecars.json". Undo (dry run unless --apply) removes only those unchanged sidecars, then reverses the moves:
//   node auto-file.mjs --undo <journal.jsonl> --inbox <folder> --config <lanes.json> [--apply]
// Exit codes: 0 ok, 1 refused, 2 usage or config error.
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { loadConfig as loadSafeConfig, runPlan, undoJournal } from '../file-tidy/safe-file-action.mjs';
import { SaveRefusal, planSave } from './save-lib.mjs';
import { defaultConfigPath, inspectFile, loadLanesConfig, sidecarContent, sidecarOf } from './save-this.mjs';

const sha = text => createHash('sha256').update(text).digest('hex');
const hashFile = file => { try { return sha(readFileSync(file)); } catch { return null; } };
const sidecarsFile = journal => `${journal}.sidecars.json`;

// Same item for plan and apply. Only files whose contents can be read and checked (source and patient markers) are
// ever filed. Anything else (PDF, Office, images, unreadable or too-large text) is skipped and never decided by name:
// `check` is 'ok' | 'too-large' | 'unreadable-text' | 'opaque'.
function itemFor(from, f) {
  const ext = path.extname(f);
  const item = { title: path.basename(f, ext), kind: ext.slice(1).toLowerCase(), ext, file: f };
  let check = 'ok';
  const insp = inspectFile(from);
  if (insp.kind === 'text') { item.text = insp.text; item.sha256 = insp.sha256; } else if (insp.kind === 'too-large' || insp.kind === 'unreadable-text' || insp.kind === 'opaque') check = insp.kind;
  return { item, check };
}

export function buildPlan(inbox, lanesConfig, now = () => new Date()) {
  const entries = [];
  const taken = new Set();
  for (const f of readdirSync(inbox).sort()) {
    const from = path.join(inbox, f);
    const st = lstatSync(from);
    if (!st.isFile() || f.startsWith('.')) continue;
    const base = { from, size: st.size, mtimeMs: st.mtimeMs };
    const { item, check } = itemFor(from, f);
    if (check === 'too-large') { entries.push({ ...base, action: 'skip', reason: 'too large to check for patient detail' }); continue; }
    if (check === 'unreadable-text') { entries.push({ ...base, action: 'skip', reason: 'text could not be read to check for patient detail' }); continue; }
    if (check === 'opaque') { entries.push({ ...base, action: 'skip', reason: 'contents cannot be checked for patient detail; file it by hand' }); continue; }
    let p;
    try { p = planSave(item, lanesConfig, now); } catch (e) {
      if (e instanceof SaveRefusal) { entries.push({ ...base, action: 'skip', reason: e.code }); continue; }
      throw e;
    }
    if (p.refused) { entries.push({ ...base, action: 'skip', reason: p.reason }); continue; }
    if (p.reason === 'unclear') { entries.push({ ...base, action: 'leave', lane: p.lane, reason: 'unclear: left in place' }); continue; }
    if (!p.targetPath) { entries.push({ ...base, action: 'skip', lane: p.lane, reason: `no folder for lane ${p.lane} in config` }); continue; }
    let to = p.targetPath; let n = 1; const e = path.extname(to);
    while (existsSync(to) || existsSync(sidecarOf(to)) || taken.has(to)) to = `${p.targetPath.slice(0, p.targetPath.length - e.length)} (${++n})${e}`;
    taken.add(to);
    entries.push({ ...base, action: 'move', to, lane: p.lane, name: path.basename(to), tags: p.tags, noIndex: p.noIndex, reason: p.reason, sha256: item.sha256 });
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
  const sidecars = [];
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
    // Content is checked again here, the same way as at plan time.
    let sc;
    try { sc = itemFor(e.from, f); } catch { throw bad('source-unreadable'); }
    if (sc.check === 'too-large') throw bad('too-large-to-check');
    if (sc.check === 'unreadable-text') throw bad('unreadable-text');
    if (sc.check === 'opaque') throw bad('contents-not-checkable');
    // The bytes must be the ones screened at plan time (size and mtime alone can be kept by a same-size rewrite).
    if (typeof e.sha256 !== 'string' || sc.item.sha256 !== e.sha256) throw bad('source-content-changed');
    let p;
    try { p = planSave(sc.item, lanesConfig, now ?? (() => new Date(plan.createdAt))); } catch { throw bad('refused-on-recheck'); }
    if (p.refused) throw bad('patient-detail-on-recheck');
    if (p.lane !== e.lane || p.reason === 'unclear' || !p.targetPath) throw bad('lane-changed-on-recheck');
    // `to` must be the recomputed target, allowing only the " (n)" collision suffix.
    const want = path.resolve(p.targetPath); const got = path.resolve(e.to);
    const ex = path.extname(want); const stem = want.slice(0, want.length - ex.length);
    const escaped = stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (got !== want && !new RegExp(`^${escaped} \\(\\d+\\)${ex.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`).test(got)) throw bad('target-mismatch');
    if (!inside(path.resolve(lanesConfig.lanes[e.lane]), got) || !inside(real(lanesConfig.lanes[e.lane]), realTarget(got))) throw bad('target-outside-lane-root');
    // The tags sidecar is create-only: an existing one blocks the whole plan before any move.
    try { lstatSync(sidecarOf(got)); throw bad('sidecar-exists'); } catch (x) { if (x.message.endsWith('sidecar-exists')) throw x; }
    const content = sidecarContent(p);
    sidecars.push({ to: got, sidecar: sidecarOf(got), content, sha256: sha(content) });
  }
  writeFileSync(cfgFile, safeConfigText(plan.inbox, lanesConfig));
  const safeCfg = loadSafeConfig(cfgFile);
  // Companion record written BEFORE the moves, so undo can find the sidecars even after a crash.
  const companion = sidecarsFile(journal);
  let prior = [];
  if (existsSync(companion)) { try { prior = JSON.parse(readFileSync(companion, 'utf8')).sidecars ?? []; } catch { throw new Error('sidecars-record-unreadable'); } }
  const record = s => ({ path: s.sidecar, sha256: s.sha256 });
  writeFileSync(companion, JSON.stringify({ version: 1, sidecars: [...prior, ...sidecars.map(record)] }, null, 2) + '\n', { mode: 0o600 });
  const results = runPlan({ actions: moves.map(e => ({ op: 'move', from: e.from, to: e.to })) }, safeCfg, { apply: true, journal, configPath: cfgFile, ...(now ? { now } : {}) });
  // Bind what was published to what was screened: a source changed between the check and the move is caught here,
  // and the whole batch is undone before any sidecar is written.
  const changed = results.some((r, i) => r.status === 'done' && hashFile(moves[i].to) !== moves[i].sha256);
  if (changed) {
    const undo = undoJournal(journal, { apply: true, cfg: safeCfg, configPath: cfgFile });
    const err = new Error(undo.some(u => u.status === 'refused') ? 'source-changed-during-move:undo-incomplete' : 'source-changed-during-move:undone');
    err.results = results; throw err;
  }
  results.forEach((r, i) => {
    if (r.status !== 'done') return;
    try { writeFileSync(sidecars[i].sidecar, sidecars[i].content, { flag: 'wx' }); } catch (err) { r.status = 'refused'; r.reason = `sidecar-write-failed:${err.code ?? 'error'}`; }
  });
  return results;
}

// The move helper's allow-list is derived only from the inbox and the lanes config the caller passes, never from the
// journal. Apply and undo build it the same way, so undo's config hash matches the one recorded at apply time.
export function safeConfigText(inbox, lanesConfig) {
  const allowRoots = [path.resolve(inbox), ...Object.values(lanesConfig.lanes)];
  return JSON.stringify({ allowRoots, maxActions: 50 }, null, 2) + '\n';
}

// Deletes only the sidecars recorded by apply, and only if they still hold exactly what was written, then undoes the moves.
export function undoApply(journal, lanesConfig, { apply = false, inbox } = {}) {
  if (typeof inbox !== 'string' || !inbox) throw new Error('inbox-required');
  const cfgFile = `${journal}.sfa-config.json`;
  writeFileSync(cfgFile, safeConfigText(inbox, lanesConfig));
  const roots = Object.values(lanesConfig.lanes).filter(r => typeof r === 'string' && r).map(r => { const a = path.resolve(r); try { return realpathSync(a); } catch { return a; } });
  const out = [];
  // Undo the moves first; sidecars are removed only if every move undo went through, so a refused undo keeps them.
  const moves = undoJournal(journal, { apply, cfg: loadSafeConfig(cfgFile), configPath: cfgFile });
  const movesOk = !moves.some(m => m.status === 'refused');
  const companion = sidecarsFile(journal);
  if (existsSync(companion)) {
    let list;
    try { list = JSON.parse(readFileSync(companion, 'utf8')).sidecars; if (!Array.isArray(list)) throw new Error(); } catch { throw new Error('sidecars-record-unreadable'); }
    for (const s of list) {
      const r = { sidecar: typeof s?.path === 'string' ? s.path : null, status: 'planned' };
      if (!movesOk) { r.status = 'skipped'; r.reason = 'move-undo-incomplete'; out.push(r); continue; }
      try {
        if (!s || typeof s.path !== 'string' || !s.path.endsWith('.tags.json')) throw new Error('not-a-sidecar');
        let st; try { st = lstatSync(s.path); } catch { r.status = 'skipped'; r.reason = 'already-gone'; out.push(r); continue; }
        if (!st.isFile()) throw new Error('not-a-regular-file');
        const real = realpathSync(s.path);
        if (!roots.some(root => { const rel = path.relative(root, real); return rel && !rel.startsWith('..') && !path.isAbsolute(rel); })) throw new Error('outside-lane-roots');
        if (sha(readFileSync(s.path, 'utf8')) !== s.sha256) { r.status = 'skipped'; r.reason = 'sidecar-changed'; out.push(r); continue; }
        if (apply) { unlinkSync(s.path); r.status = 'removed'; }
      } catch (e) { r.status = 'refused'; r.reason = e.message; }
      out.push(r);
    }
  }
  return { sidecars: out, moves };
}

export function run(argv, env = process.env, out = console.log, err = console.error) {
  let v;
  try { ({ values: v } = parseArgs({ args: argv, options: {
    inbox: { type: 'string' }, config: { type: 'string' }, json: { type: 'boolean' }, out: { type: 'string' },
    apply: { type: 'boolean' }, plan: { type: 'string' }, journal: { type: 'string' }, undo: { type: 'string' },
  } })); } catch (e) { err(`error: ${e.message}`); return 2; }
  const cfgPath = v.config ?? defaultConfigPath(env);
  let lanes;
  try { lanes = loadLanesConfig(cfgPath); } catch (e) { err(`error: ${e.message}`); return 2; }
  if (v.undo) {
    if (!v.inbox || !v.config) { err('error: --undo takes --inbox <folder> (the same inbox the plan was made from) and --config <lanes.json>'); return 2; }
    try {
      const res = undoApply(v.undo, lanes, { apply: !!v.apply, inbox: v.inbox });
      out(JSON.stringify({ mode: v.apply ? 'undo' : 'undo-dry-run', sidecars: res.sidecars, moves: res.moves.map(r => ({ seq: r.seq, status: r.status, reason: r.reason })) }));
      return [...res.sidecars, ...res.moves].some(r => r.status === 'refused') ? 1 : 0;
    } catch (e) { err(`refused: ${e.message}`); return 1; }
  }
  if (v.apply) {
    if (!v.plan || !v.inbox) { err('error: --apply takes --plan <file> and --inbox <folder> (the same inbox the plan was made from; a plan is written first, never planned and moved together)'); return 2; }
    let plan;
    try { plan = JSON.parse(readFileSync(v.plan, 'utf8')); } catch { err('error: plan file unreadable'); return 2; }
    const journal = v.journal ?? `${v.plan}.undo.jsonl`;
    try {
      const res = applyPlan(plan, lanes, { inbox: v.inbox, journal, cfgFile: `${v.plan}.sfa-config.json` });
      out(JSON.stringify({ mode: 'apply', journal, results: res.map(r => ({ seq: r.seq, status: r.status, reason: r.reason })) }));
      out(`Undo: node auto-file.mjs --undo ${journal} --inbox <same inbox> --config <lanes.json> --apply`);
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
