// F173: safe local file actions (move, rename, sort-into-folder) with an undo journal.
// Default is --dry-run. Never deletes, never overwrites, refuses protected roots and anything
// outside the allow-list. The journal intent line is written BEFORE each step.
//
//   node safe-file-action.mjs plan.json --config safe-file-action.config.json            (dry run)
//   node safe-file-action.mjs plan.json --config <cfg> --apply --journal <file.jsonl>
//   node safe-file-action.mjs undo <journal.jsonl> [--apply] [--config <cfg>]
//
// plan.json: {"actions":[{"op":"move","from":"C:\\a\\x.pdf","to":"C:\\b\\x.pdf"},
//                        {"op":"rename","from":"C:\\a\\x.pdf","to":"y.pdf"},
//                        {"op":"sort","from":"C:\\a\\x.pdf","folder":"C:\\a\\Sorted"}]}
// config: {"allowRoots":["C:\\Users\\me\\Downloads"],"protectedRoots":[...extra],"maxActions":50}
import { createHash } from 'node:crypto';
import { appendFileSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, writeFileSync, fsyncSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const MAX_ACTIONS = 50; // same blast-radius number as the other estate guards
export const DEFAULT_PROTECTED = [
  'G:\\My Drive\\RAG', 'G:\\My Drive\\Clinical Library', 'G:\\My Drive\\Clinical',
  'C:\\Windows', 'C:\\Program Files', 'C:\\Program Files (x86)', 'C:\\ProgramData', 'C:\\$Recycle.Bin', 'C:\\System Volume Information',
  '/etc', '/usr', '/bin', '/sbin', '/boot', '/proc', '/sys',
];

const isWin = p => /^[a-zA-Z]:([\\/]|$)/.test(p) || p.startsWith('\\\\');
const flavour = p => (isWin(p) ? path.win32 : path.posix);

// Normalised comparison key: absolute, no trailing separator, case-folded on Windows.
export function norm(p) {
  if (typeof p !== 'string' || !p || p.includes('\0')) throw new Error('bad-path');
  const f = flavour(p);
  if (!f.isAbsolute(p)) throw new Error('not-absolute');
  let r = f.resolve(p);
  if (f === path.win32) r = r.replace(/\//g, '\\').toLowerCase();
  return r.length > 3 ? r.replace(/[\\/]+$/, '') : r;
}
export function isInside(child, root) {
  const c = norm(child), r = norm(root);
  if (isWin(c) !== isWin(r)) return false;
  const sep = isWin(c) ? '\\' : '/';
  return c === r || c.startsWith(r.endsWith(sep) ? r : r + sep);
}

export function loadConfig(file) {
  if (!file) throw new Error('config-required');
  const c = JSON.parse(readFileSync(file, 'utf8'));
  if (!Array.isArray(c.allowRoots) || c.allowRoots.length === 0) throw new Error('allow-list-empty');
  const maxActions = Math.min(Number.isInteger(c.maxActions) && c.maxActions > 0 ? c.maxActions : MAX_ACTIONS, MAX_ACTIONS);
  return { allowRoots: c.allowRoots, protectedRoots: [...DEFAULT_PROTECTED, ...(c.protectedRoots ?? [])], maxActions };
}

export function resolveAction(a) {
  if (!a || typeof a.from !== 'string') throw new Error('bad-action');
  const f = flavour(a.from);
  let to;
  if (a.op === 'move') to = a.to;
  else if (a.op === 'sort') to = typeof a.folder === 'string' ? f.join(a.folder, f.basename(a.from)) : undefined;
  else if (a.op === 'rename') {
    if (typeof a.to !== 'string' || a.to !== f.basename(a.to) || /[\\/]/.test(a.to)) throw new Error('rename-needs-bare-name');
    to = f.join(f.dirname(a.from), a.to);
  } else throw new Error('unknown-op');
  if (typeof to !== 'string') throw new Error('missing-target');
  return { op: a.op, from: f.resolve(a.from), to: f.resolve(to) };
}

// Resolve symlinks/junctions in the deepest existing ancestor; a not-yet-existing tail is appended lexically.
// Only meaningful when the path style matches the host OS; otherwise returns the lexical path.
export function realResolve(p) {
  const f = flavour(p);
  if ((f === path.win32) !== (process.platform === 'win32')) return f.resolve(p);
  let cur = f.resolve(p);
  const tail = [];
  for (;;) {
    try { lstatSync(cur); break; } catch { /* missing: walk up */ }
    const up = f.dirname(cur);
    if (up === cur) return f.resolve(p);
    tail.unshift(f.basename(cur)); cur = up;
  }
  try { cur = realpathSync(cur); } catch { throw new Error('unresolvable-path'); }
  return tail.length ? f.join(cur, ...tail) : cur;
}
const realRoot = r => { try { return realResolve(r); } catch { return r; } };

export function checkAction(act, cfg) {
  for (const p of [act.from, act.to]) {
    let real;
    try { real = realResolve(p); } catch { return 'unresolvable-path'; }
    for (const q of new Set([p, real])) {
      if (cfg.protectedRoots.some(r => isInside(q, r) || isInside(q, realRoot(r)))) return 'protected-root';
    }
    if (!cfg.allowRoots.some(r => isInside(p, r))) return 'outside-allow-list';
    if (!cfg.allowRoots.some(r => isInside(real, realRoot(r)))) return 'outside-allow-list';
  }
  if (norm(act.from) === norm(act.to)) return 'same-path';
  return null;
}

export const sha256 = file => createHash('sha256').update(readFileSync(file)).digest('hex');

function journalWrite(fd, obj) { appendFileSync(fd, JSON.stringify(obj) + '\n'); fsyncSync(fd); }

export function runPlan(plan, cfg, { apply = false, journal = null, configPath = null, now = () => new Date().toISOString() } = {}) {
  const actions = plan?.actions;
  if (!Array.isArray(actions) || actions.length === 0) throw new Error('empty-plan');
  if (actions.length > cfg.maxActions) throw new Error(`too-many-actions:${actions.length}>${cfg.maxActions}`);
  if (apply && !journal) throw new Error('journal-required');
  // Validate the whole plan first so a bad line refuses everything before any step.
  const resolved = actions.map((a, i) => {
    let act;
    try { act = resolveAction(a); } catch (e) { throw new Error(`action-${i}:${e.message}`); }
    const bad = checkAction(act, cfg);
    if (bad) throw new Error(`action-${i}:${bad}`);
    return act;
  });
  const targets = new Set();
  for (const [i, act] of resolved.entries()) {
    const k = norm(act.to);
    if (targets.has(k)) throw new Error(`action-${i}:duplicate-target`);
    targets.add(k);
  }
  const results = [];
  let fd = null;
  // A reused journal keeps its earlier entries: continue numbering after the highest existing seq.
  let seqBase = 0;
  if (apply) {
    mkdirSync(path.dirname(journal), { recursive: true });
    if (existsSync(journal)) { const prior = readJournal(journal); if (prior.length) seqBase = prior[prior.length - 1].seq + 1; }
    fd = openSync(journal, 'a', 0o600);
    // Record which config governed this run so undo can re-apply the same allow-list and protected roots.
    if (configPath) journalWrite(fd, { header: true, config: path.resolve(configPath), configHash: sha256(configPath), at: now() });
  }
  try {
  for (const [i, act] of resolved.entries()) {
    const seq = seqBase + i;
    const r = { seq, op: act.op, from: act.from, to: act.to, status: 'planned' };
    try {
      const bad = checkAction(act, cfg); // re-check right before acting: links may have changed since validation
      if (bad) throw new Error(bad);
      if (!existsSync(act.from)) throw new Error('source-missing');
      const st = lstatSync(act.from);
      if (!st.isFile() || st.isSymbolicLink()) throw new Error('source-not-regular-file');
      if (existsSync(act.to)) throw new Error('target-exists');
      r.hash = sha256(act.from);
      if (apply) {
        journalWrite(fd, { seq, status: 'intent', op: act.op, from: act.from, to: act.to, hash: r.hash, at: now() });
        mkdirSync(flavour(act.to).dirname(act.to), { recursive: true });
        renameSync(act.from, act.to); // same-volume rename only: never copy-then-delete
        const afterHash = sha256(act.to);
        if (afterHash !== r.hash) {
          // The file has moved: journal it as done (with the mismatch and the hash it now has) so undo still reverses it, then stop.
          journalWrite(fd, { seq, status: 'done', verify: 'mismatch', afterHash, at: now() });
          r.status = 'done'; r.verify = 'mismatch'; r.reason = 'hash-mismatch-after';
          results.push(r);
          break;
        }
        journalWrite(fd, { seq, status: 'done', at: now() });
        r.status = 'done';
      }
    } catch (e) {
      r.status = 'refused'; r.reason = e.code === 'EXDEV' ? 'cross-volume-not-supported' : e.message;
      if (apply) journalWrite(fd, { seq, status: 'failed', reason: r.reason, at: now() });
      results.push(r);
      break; // stop at the first problem; earlier steps stay undoable
    }
    results.push(r);
  }
  } finally { if (fd !== null) closeSync(fd); }
  return results;
}

export function readJournal(file) {
  const bySeq = new Map();
  for (const line of readFileSync(file, 'utf8').split('\n').filter(Boolean)) {
    const o = JSON.parse(line);
    if (o.header) continue;
    const cur = bySeq.get(o.seq) ?? {};
    bySeq.set(o.seq, { ...cur, ...o });
  }
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}

// Reverses in reverse order. Handles a step whose "done" line was lost (intent only) if the move really happened.
// The journal header records the config path and hash for information only; undo never trusts it to choose the config.
export function journalConfigPath(file) {
  let found = null;
  for (const line of readFileSync(file, 'utf8').split('\n').filter(Boolean)) {
    const o = JSON.parse(line);
    if (o.header && typeof o.config === 'string') found = o.config;
  }
  return found;
}
function journalConfigHash(file) {
  let found = null;
  for (const line of readFileSync(file, 'utf8').split('\n').filter(Boolean)) {
    const o = JSON.parse(line);
    if (o.header && typeof o.configHash === 'string') found = o.configHash;
  }
  return found;
}

// The allow-list and protected-root checks always run on undo, and the caller must supply the config explicitly (--config).
// A journal is editable text, so it is never allowed to name the config that polices it. When configPath is given and the
// journal recorded a config hash, a config that changed since the journal was written is refused.
export function undoJournal(file, { apply = false, cfg = null, configPath = null } = {}) {
  if (!cfg) throw new Error('config-required-for-undo');
  if (configPath) {
    const recorded = journalConfigHash(file);
    if (recorded && recorded !== sha256(configPath)) throw new Error('config-changed-since-journal');
  }
  const out = [];
  for (const e of readJournal(file).reverse()) {
    if (e.status === 'failed') { out.push({ seq: e.seq, status: 'skipped', reason: 'step-failed' }); continue; }
    const r = { seq: e.seq, from: e.to, to: e.from, status: 'planned' };
    try {
      { const bad = checkAction({ from: e.to, to: e.from }, cfg); if (bad) throw new Error(bad); }
      if (!existsSync(e.to)) {
        if (e.status === 'intent' && existsSync(e.from)) { r.status = 'skipped'; r.reason = 'never-moved'; out.push(r); continue; }
        // Resumable: an earlier (partial) undo already restored this step if the original path holds the same content.
        if (e.status === 'done' && existsSync(e.from) && sha256(e.from) === (e.verify === 'mismatch' && typeof e.afterHash === 'string' ? e.afterHash : e.hash)) { r.status = 'skipped'; r.reason = 'already-restored'; out.push(r); continue; }
        throw new Error('moved-file-missing');
      }
      if (existsSync(e.from)) throw new Error('original-path-occupied');
      // A step journaled with a post-move mismatch is checked against the hash it had right after the move,
      // so it can still be undone; a file that changed again since then is still refused.
      const expected = e.verify === 'mismatch' && typeof e.afterHash === 'string' ? e.afterHash : e.hash;
      if (sha256(e.to) !== expected) throw new Error('hash-changed-since-move');
      if (apply) {
        mkdirSync(flavour(e.from).dirname(e.from), { recursive: true });
        renameSync(e.to, e.from);
        if (sha256(e.from) !== expected) throw new Error('hash-mismatch-after');
        r.status = 'undone';
      }
    } catch (err) { r.status = 'refused'; r.reason = err.message; out.push(r); break; }
    out.push(r);
  }
  return out;
}

function main(argv) {
  const args = argv.slice(2);
  const flag = n => { const i = args.indexOf(n); return i < 0 ? null : args[i + 1]; };
  const apply = args.includes('--apply');
  const pos = args.filter((a, i) => !a.startsWith('--') && !['--config', '--journal'].includes(args[i - 1]));
  try {
    if (pos[0] === 'undo') {
      if (!flag('--config')) throw new Error('config-required-for-undo');
      const res = undoJournal(pos[1], { apply, cfg: loadConfig(flag('--config')), configPath: flag('--config') });
      console.log(JSON.stringify({ mode: apply ? 'apply' : 'dry-run', results: res.map(r => ({ seq: r.seq, status: r.status, reason: r.reason })) }));
      return res.some(r => r.status === 'refused' || r.verify === 'mismatch') ? 1 : 0;
    }
    const cfg = loadConfig(flag('--config'));
    const plan = JSON.parse(readFileSync(pos[0], 'utf8'));
    const journal = flag('--journal') ?? (apply ? `safe-file-action-${Date.now()}.jsonl` : null);
    const res = runPlan(plan, cfg, { apply, journal, configPath: flag('--config') });
    console.log(JSON.stringify({ mode: apply ? 'apply' : 'dry-run', journal: apply ? journal : undefined, results: res.map(r => ({ seq: r.seq, op: r.op, status: r.status, reason: r.reason })) }));
    if (apply) console.log(`Undo: node safe-file-action.mjs undo ${journal} --config <same config> --apply`);
    return res.some(r => r.status === 'refused' || r.verify === 'mismatch') ? 1 : 0;
  } catch (e) { console.error(`error: ${e.message}`); return 2; }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) process.exitCode = main(process.argv);
