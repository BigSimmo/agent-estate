// Auto-filing (plan item F151). Two separate steps, never combined:
//   1. node auto-file.mjs --inbox <folder> --config <lanes.json> [--out plan.json] [--json]       (writes a plan, moves nothing)
//   2. node auto-file.mjs --apply --plan plan.json --inbox <folder> --config <lanes.json> [--journal <file.jsonl>]  (moves, with undo log)
// Each file is published from the exact bytes that were screened, with exclusive create (never a rename of the live
// source, never an overwrite), then a "<name>.tags.json" sidecar ({tags, lane, noIndex}) is created next to it. The
// source is never deleted: it is renamed into <inbox>/.filed/<apply>/. Every step is written to a journal reserved with
// exclusive create (one per apply). Undo (dry run unless --apply) removes only what that apply created (unchanged) and
// renames each source back:
//   node auto-file.mjs --undo <journal.jsonl> --inbox <folder> --config <lanes.json> [--apply]
// Exit codes: 0 ok, 1 refused, 2 usage or config error.
import { appendFileSync, closeSync, constants as fsConstants, existsSync, fstatSync, openSync, renameSync, writeSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { SaveRefusal, planSave } from './save-lib.mjs';
import { defaultConfigPath, inspectFile, loadLanesConfig, sidecarContent, sidecarOf } from './save-this.mjs';
import { hashFile, inoOf, inside as within, ownedBy, publishExclusive, removeOwned, sha, snapshot } from './safe-write.mjs';

// Same item for plan and apply. Only files whose contents can be read and checked (source and patient markers) are
// ever filed. Anything else (PDF, Office, images, unreadable or too-large text) is skipped and never decided by name:
// `check` is 'ok' | 'too-large' | 'unreadable-text' | 'opaque'.
function itemFor(from, f) {
  const ext = path.extname(f);
  const item = { title: path.basename(f, ext), kind: ext.slice(1).toLowerCase(), ext, file: f };
  let check = 'ok';
  const insp = inspectFile(from);
  if (insp.kind === 'text') { item.text = insp.text; item.sha256 = insp.sha256; Object.defineProperty(item, 'bytes', { value: insp.bytes, enumerable: false }); } else if (insp.kind === 'too-large' || insp.kind === 'unreadable-text' || insp.kind === 'opaque') check = insp.kind;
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
export function applyPlan(plan, lanesConfig, { inbox, journal, now } = {}) {
  if (!plan || plan.version !== 1 || !Array.isArray(plan.entries) || typeof plan.inbox !== 'string') throw new Error('plan-invalid');
  if (typeof inbox !== 'string' || !inbox) throw new Error('inbox-required');
  if (typeof journal !== 'string' || !journal) throw new Error('journal-required');
  if (existsSync(journal)) throw new Error('journal-exists: use a fresh journal for each apply');
  // Compare real paths (symlinks resolved) so a linked inbox or lane root cannot bypass the checks.
  const real = p => { const abs = path.resolve(p); try { return realpathSync(abs); } catch { return abs; } };
  // Real path of the nearest existing ancestor, with the missing tail re-attached (for targets not yet created).
  const realTarget = p => { let cur = path.resolve(p); const tail = []; while (!existsSync(cur)) { const up = path.dirname(cur); if (up === cur) break; tail.unshift(path.basename(cur)); cur = up; } return path.join(real(cur), ...tail); };
  if (path.resolve(plan.inbox) !== path.resolve(inbox)) throw new Error('inbox-mismatch');
  const resolvedInbox = real(inbox);
  const roots = Object.values(lanesConfig.lanes).filter(r => typeof r === 'string' && r).map(r => real(r));
  const inside = (root, p) => within(root, p);
  if (roots.some(r => inside(r, resolvedInbox))) throw new Error('inbox-inside-lane-root');
  const moves = plan.entries.filter(e => e.action === 'move');
  if (!moves.length) throw new Error('nothing-to-move');
  if (moves.length > 50) throw new Error('too-many-moves: at most 50 per apply');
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
    sidecars.push({ to: got, sidecar: sidecarOf(got), content, sha256: sha(content), bytes: sc.item.bytes, root: lanesConfig.lanes[e.lane] });
  }
  // Publish from the screened snapshot only. Nothing else is read from the source before it lands in a lane.
  // The journal is reserved atomically (exclusive create) before anything is published, so two applies never share it.
  let fd;
  try { fd = openSync(journal, 'wx', 0o600); } catch (err) { throw new Error(err.code === 'EEXIST' ? 'journal-exists: use a fresh journal for each apply' : `journal-unwritable:${err.code ?? 'error'}`); }
  const log = rec => writeSync(fd, JSON.stringify(rec) + '\n');
  // Sources are never deleted: each is renamed (atomic, whatever revision is at the path) into a fresh per-apply
  // folder under <inbox>/.filed/, so a newer revision saved meanwhile is kept, not lost.
  // Reserve the archive folder before anything is published: <real inbox>/.filed must be a real folder (no link or
  // junction), and the per-apply folder is created fresh (non-recursive mkdir fails if it exists).
  let archiveDir;
  try {
    const filed = path.join(resolvedInbox, '.filed');
    try { mkdirSync(filed); } catch (err) { if (err.code !== 'EEXIST') throw err; }
    if (!lstatSync(filed).isDirectory() || realpathSync(filed) !== filed) throw new Error('archive-folder-is-a-link');
    archiveDir = path.join(filed, `${path.basename(journal).replace(/[^\w.-]/g, '_')}-${Date.now()}`);
    mkdirSync(archiveDir);
    if (!lstatSync(archiveDir).isDirectory() || realpathSync(archiveDir) !== archiveDir) throw new Error('archive-folder-is-a-link');
  } catch (err) { closeSync(fd); throw new Error(`archive-unavailable:${err.code ?? err.message}`); }
  try {
    return moves.map((e, i) => {
      const sc = sidecars[i];
      const r = { seq: i, status: 'refused' };
      log({ seq: i, status: 'intent', from: path.resolve(e.from), to: sc.to, sha256: e.sha256, sidecar: sc.sidecar, sidecarSha256: sc.sha256 });
      // Sidecar first, then the copy: a copy never exists without its tags (noIndex for work). Each artifact is staged
      // and linked to its name (no partial file, no overwrite), inside its lane root by real path, and its inode is
      // taken from the create handle and journalled, so undo can only ever remove what this apply created.
      let side;
      try {
        mkdirSync(path.dirname(sc.to), { recursive: true });
        side = publishExclusive(sc.sidecar, sc.content, { root: sc.root });
        log({ seq: i, status: 'sidecar-written', ino: side.ino });
      } catch (err) { r.reason = `sidecar-write-failed:${err.code ?? 'error'}`; log({ seq: i, status: 'refused', reason: r.reason }); return r; }
      try {
        const pub = publishExclusive(sc.to, sc.bytes, { root: sc.root });
        log({ seq: i, status: 'published', ino: pub.ino });
      } catch (err) {
        r.reason = `publish-failed:${err.code ?? 'error'}`;
        let res = 'error';
        try { res = removeOwned(sc.sidecar, ownedBy(side.ino, sc.sha256)); } catch { /* kept */ }
        if (res === 'removed' || res === 'gone') log({ seq: i, status: 'sidecar-removed' });
        else r.reason += `; tags sidecar kept (${res}), check it by hand`;
        log({ seq: i, status: 'refused', reason: r.reason }); return r;
      }
      try {
        const archived = path.join(archiveDir, path.basename(e.from));
        if (existsSync(archived)) throw Object.assign(new Error('archive-name-taken'), { code: 'EEXIST' });
        renameSync(e.from, archived);
        // The archive folder is fresh and private to this apply, so the file there is the one just renamed.
        const snap = snapshot(archived);
        const same = snap.sha256 === e.sha256;
        log({ seq: i, status: 'archived', archived, archivedIno: snap.ino, archivedSha256: snap.sha256, sameAsPublished: same });
        r.archived = archived;
        r.status = 'done';
        if (!same) r.note = 'inbox held a newer revision: it is archived as well, the lane holds the screened one';
      } catch (err) { r.status = 'partial'; r.reason = `published but source kept in inbox:${err.code ?? 'error'}`; }
      log({ seq: i, status: r.status, ...(r.reason ? { reason: r.reason } : {}) });
      return r;
    });
  } finally { closeSync(fd); }
}

// Undoes one apply from its journal, newest first. Each recovery step is journalled when it completes
// (undo-restored, undo-copy-removed, undo-archive-removed, undo-sidecar-removed) and skipped on a later run; 'undone'
// is written only when nothing is left to do, so an entry blocked by an occupied inbox path stays retryable.
// Restore publishes one verified snapshot (bytes, digest and inode read through one handle) with exclusive create.
// Removal goes through removeOwned: the file is first moved to a name only this call knows, then removed only if it
// is still the artifact this apply created (journalled inode and digest); anything else is put back.
export function undoApply(journal, lanesConfig, { apply = false, inbox } = {}) {
  if (typeof inbox !== 'string' || !inbox) throw new Error('inbox-required');
  const real = p => { const abs = path.resolve(p); try { return realpathSync(abs); } catch { return abs; } };
  const roots = Object.values(lanesConfig.lanes).filter(r => typeof r === 'string' && r).map(real);
  const inside = (root, p) => within(root, p, { allowSame: false });
  let lines;
  try { lines = readFileSync(journal, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)); } catch { throw new Error('journal-unreadable'); }
  const bySeq = new Map();
  for (const l of lines) {
    if (!l || !Number.isInteger(l.seq)) continue;
    if (l.status === 'intent') { if (bySeq.has(l.seq)) throw new Error('journal-duplicate-seq'); bySeq.set(l.seq, { rec: l }); continue; }
    const st = bySeq.get(l.seq); if (!st) continue;
    if (l.status === 'published') st.copyIno = l.ino;
    if (l.status === 'sidecar-written') st.sidecarIno = l.ino;
    if (l.status === 'sidecar-removed') st.sidecarIno = undefined;
    if (l.status === 'archived' && typeof l.archived === 'string') { st.archived = l.archived; st.archivedIno = l.archivedIno; st.archivedSha = l.archivedSha256; }
    if (l.status === 'undo-restored') { st.restoredSha = l.sha256 ?? null; st.restoredFrom = l.from; }
    if (l.status === 'undo-copy-removed') st.copyDone = true;
    if (l.status === 'undo-archive-removed') st.archiveDone = true;
    if (l.status === 'undo-sidecar-removed') st.sidecarDone = true;
    if (l.status === 'undo-quarantined' && typeof l.at === 'string') (st.quarantined ??= []).push({ kind: l.kind, at: l.at });
    if (l.status === 'undo-unverified' && typeof l.at === 'string') (st.unverified ??= []).push({ kind: l.kind, at: l.at, sha256: l.sha256 });
    if (l.status === 'undone') st.undone = true;
  }
  const resolvedInbox = real(inbox);
  const filedRoot = path.join(resolvedInbox, '.filed');
  const owned = (file, ino) => { try { const x = lstatSync(file, { bigint: true }); return x.isFile() && typeof ino === 'string' && x.ino.toString() === ino; } catch { return false; } };
  const out = [];
  for (const [seq, st] of [...bySeq.entries()].sort((x, y) => y[0] - x[0])) {
    const rec = st.rec;
    const r = { seq, status: 'planned' };
    const note = (k, v) => { r[k] = v; };
    const step = rec2 => appendFileSync(journal, JSON.stringify({ seq, ...rec2 }) + '\n');
    try {
      if (typeof rec.from !== 'string' || typeof rec.to !== 'string' || typeof rec.sha256 !== 'string') throw new Error('bad-entry');
      if (st.undone) { r.status = 'skipped'; r.reason = 'already-undone'; out.push(r); continue; }
      if (!st.copyIno && !st.sidecarIno) { r.status = 'skipped'; r.reason = 'not-created-by-this-apply'; out.push(r); continue; }
      if (real(path.dirname(rec.from)) !== resolvedInbox) throw new Error('source-not-in-inbox');
      if (!roots.some(root => inside(root, real(rec.to)))) throw new Error('target-outside-lane-roots');
      if (rec.sidecar !== sidecarOf(rec.to)) throw new Error('bad-sidecar-path');
      if (st.archived && !inside(filedRoot, real(st.archived))) throw new Error('archive-outside-inbox');
      const copyOwned = !st.copyDone && owned(rec.to, st.copyIno);
      if (copyOwned && hashFile(rec.to) !== rec.sha256) throw new Error('target-changed');
      if (!st.copyDone && existsSync(rec.to) && st.copyIno && !copyOwned) note('copy', 'kept: not the file this apply created');
      const archiveOwned = !st.archiveDone && Boolean(st.archived) && owned(st.archived, st.archivedIno);
      const pending = [];
      // A file this undo set aside under a random name (it could not be verified and could not be put back without
      // overwriting) is journalled, and keeps the entry pending on every run until a person moves or removes it.
      const setAside = kind => (st.quarantined ?? []).filter(x => x.kind === kind && existsSync(x.at));
      // Same for a file put back because its bytes matched but its identity could not be proved (or it could not be
      // read): journalled, and pending on every run while that path still holds those bytes or cannot be read.
      const unproven = () => (st.unverified ?? []).filter(x => { if (!existsSync(x.at)) return false; const h = hashFile(x.at); return h === null || h === x.sha256; });
      const settle = (kind, file, res, seen, doneStatus, done, sum) => {
        if (res === 'removed' || res === 'gone') { step({ status: doneStatus }); done(); note(kind, 'removed'); return; }
        if (res.startsWith('kept-at:')) {
          const at = path.join(path.dirname(file), res.slice('kept-at:'.length));
          step({ status: 'undo-quarantined', kind, at }); (st.quarantined ??= []).push({ kind, at });
          note(kind, `kept: set aside at ${at}`); return;
        }
        if (seen.sameContent || seen.unreadable) {
          step({ status: 'undo-unverified', kind, at: file, sha256: sum }); (st.unverified ??= []).push({ kind, at: file, sha256: sum });
          note(kind, `kept: could not be verified as this apply's file (${res})`); return;
        }
        note(kind, `kept: changed or replaced (${res})`);
      };
      // A file at the copy path that is not provably this apply's copy (different id) but holds its bytes, or cannot be
      // read, may still be the filed copy: journal it and stay pending (never 'undone' while it is there).
      if (!st.copyDone && st.copyIno && !copyOwned && existsSync(rec.to)) {
        const h = hashFile(rec.to);
        if (h === null || h === rec.sha256) {
          note('copy', 'kept: same bytes (or unreadable) but not provably this apply\'s file');
          if (apply && !(st.unverified ?? []).some(x => x.at === rec.to)) { step({ status: 'undo-unverified', kind: 'copy', at: rec.to, sha256: rec.sha256 }); (st.unverified ??= []).push({ kind: 'copy', at: rec.to, sha256: rec.sha256 }); }
        }
      }
      // A restore journalled by an earlier, interrupted run counts only if the inbox still holds those exact bytes;
      // otherwise restore again (or stay pending) before anything is removed.
      // Only a regular file directly at the inbox path counts (a link is never followed: O_NOFOLLOW where available,
      // plus lstat), read through one handle.
      const inboxHolds = sum => {
        if (typeof sum !== 'string') return false;
        try { if (!lstatSync(rec.from).isFile()) return false; } catch { return false; }
        let fd;
        try {
          fd = openSync(rec.from, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
          if (!fstatSync(fd).isFile()) return false;
          return sha(readFileSync(fd)) === sum;
        } catch { return false; } finally { if (fd !== undefined) closeSync(fd); }
      };
      if (typeof st.restoredSha === 'string' && !inboxHolds(st.restoredSha)) { st.restoredSha = undefined; st.restoredFrom = undefined; r.note = 'earlier restore no longer in the inbox: restoring again'; }
      // 1. Restore the source from one verified snapshot (archive first, else the lane copy).
      if (st.restoredSha === undefined) {
        let snap = null; let from = null;
        if (archiveOwned) { const s = snapshot(st.archived); if (s.ino === st.archivedIno && (!st.archivedSha || s.sha256 === st.archivedSha)) { snap = s; from = 'archive'; } }
        if (!snap && copyOwned) { const s = snapshot(rec.to); if (s.ino === st.copyIno && s.sha256 === rec.sha256) { snap = s; from = 'copy'; } }
        r.action = snap ? `restore from ${from}` : 'nothing to restore';
        if (apply && snap) {
          try { publishExclusive(rec.from, snap.bytes, { root: resolvedInbox }); step({ status: 'undo-restored', sha256: snap.sha256, from }); st.restoredSha = snap.sha256; st.restoredFrom = from; }
          catch (err) {
            if (err.code !== 'EEXIST') throw err;
            // An earlier run may have restored these exact bytes and stopped before journalling it: record the step.
            if (inboxHolds(snap.sha256)) { step({ status: 'undo-restored', sha256: snap.sha256, from }); st.restoredSha = snap.sha256; st.restoredFrom = from; }
            else pending.push('inbox path occupied: clear it and run undo again');
          }
        } else if (apply && !snap) { step({ status: 'undo-restored', sha256: null, from: 'none' }); st.restoredSha = null; }
      } else r.action = 'already restored';
      r.restored = typeof st.restoredSha === 'string';
      // Checked again right before any removal: the inbox must hold the restored bytes now.
      const restoredScreened = st.restoredSha === rec.sha256 && inboxHolds(rec.sha256);
      if (apply) {
        // 2. The lane copy goes only once its exact screened revision is back in the inbox.
        if (copyOwned) {
          if (restoredScreened) {
            const seen = {};
            const res = removeOwned(rec.to, ownedBy(st.copyIno, rec.sha256, seen));
            settle('copy', rec.to, res, seen, 'undo-copy-removed', () => { st.copyDone = true; }, rec.sha256);
          } else if (r.restored) note('copy', 'kept: only copy of the screened revision (inbox now holds a newer one)');
          else if (!pending.length) note('copy', 'kept: nothing could be restored to the inbox');
          else note('copy', 'kept until the source is restored');
        }
        // 3. The archive goes once its bytes are back in the inbox.
        if (archiveOwned && typeof st.restoredSha === 'string' && (st.restoredFrom ?? 'archive') === 'archive' && inboxHolds(st.restoredSha)) {
          const seen = {};
          const res = removeOwned(st.archived, ownedBy(st.archivedIno, st.restoredSha, seen));
          settle('archive', st.archived, res, seen, 'undo-archive-removed', () => { st.archiveDone = true; }, st.restoredSha);
        }
        // 4. The sidecar goes with its copy.
        if (st.sidecarIno && !st.sidecarDone) {
          // Gone = removed by this undo, never published, or already deleted. A different file at the copy's path keeps
          // the sidecar (it may need noIndex).
          // A copy set aside under a random name still exists, so its sidecar stays too.
          const copyGone = st.copyDone || !st.copyIno || (!existsSync(rec.to) && !setAside('copy').length);
          if (copyGone) {
            const seen = {};
            const res = removeOwned(rec.sidecar, ownedBy(st.sidecarIno, rec.sidecarSha256, seen));
            settle('sidecar', rec.sidecar, res, seen, 'undo-sidecar-removed', () => { st.sidecarDone = true; }, rec.sidecarSha256);
          } else note('sidecar', 'kept: the copy is still there');
        }
        for (const x of [...setAside('copy'), ...setAside('archive'), ...setAside('sidecar')]) {
          pending.push(`${x.kind} set aside at ${x.at}: move it back or remove it by hand, then run undo again`);
        }
        for (const x of unproven()) pending.push(`${x.kind} at ${x.at} could not be verified as this apply's file: kept; check it, remove it if it is the filed copy, then run undo again`);
        r.status = pending.length ? 'pending' : 'undone';
        if (pending.length) r.reason = pending.join('; ');
        else step({ status: 'undone' });
      } else if (st.sidecarIno && !st.sidecarDone && existsSync(rec.sidecar)) {
        r.sidecar = owned(rec.sidecar, st.sidecarIno) ? 'would remove with its copy' : 'kept: not created by this apply';
      }
    } catch (e) { r.status = 'refused'; r.reason = e.message; }
    out.push(r);
  }
  return out;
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
      out(JSON.stringify({ mode: v.apply ? 'undo' : 'undo-dry-run', results: res }));
      return res.some(r => r.status === 'refused' || r.status === 'pending') ? 1 : 0;
    } catch (e) { err(`refused: ${e.message}`); return 1; }
  }
  if (v.apply) {
    if (!v.plan || !v.inbox) { err('error: --apply takes --plan <file> and --inbox <folder> (the same inbox the plan was made from; a plan is written first, never planned and moved together)'); return 2; }
    let plan;
    try { plan = JSON.parse(readFileSync(v.plan, 'utf8')); } catch { err('error: plan file unreadable'); return 2; }
    const journal = v.journal ?? `${v.plan}.undo.jsonl`;
    try {
      const res = applyPlan(plan, lanes, { inbox: v.inbox, journal });
      out(JSON.stringify({ mode: 'apply', journal, results: res.map(r => ({ seq: r.seq, status: r.status, reason: r.reason, sourceRemoved: r.sourceRemoved })) }));
      out(`Undo: node auto-file.mjs --undo ${journal} --inbox <same inbox> --config <lanes.json> --apply`);
      return res.some(r => r.status === 'refused' || r.status === 'partial') ? 1 : 0;
    } catch (e) { err(`refused: ${e.message}`); return 1; }
  }
  if (!v.inbox || !existsSync(v.inbox) || !statSync(v.inbox).isDirectory()) { err('error: --inbox must be an existing folder'); return 2; }
  const plan = buildPlan(path.resolve(v.inbox), lanes);
  if (v.out) {
    // Create-only: an existing file (a document, or a plan already reviewed) is never replaced.
    mkdirSync(path.dirname(path.resolve(v.out)), { recursive: true });
    try { writeFileSync(v.out, JSON.stringify(plan, null, 2) + '\n', { mode: 0o600, flag: 'wx' }); }
    catch (e) { err(e.code === 'EEXIST' ? `error: ${v.out} already exists; choose a new plan file` : `error: plan not written (${e.code ?? e.message})`); return 2; }
  }
  const count = a => plan.entries.filter(e => e.action === a).length;
  if (v.json || !v.out) out(JSON.stringify(plan, null, 2));
  else out(`plan written: ${count('move')} to move, ${count('leave')} left in place, ${count('skip')} skipped. Nothing was moved.`);
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) process.exitCode = run(process.argv.slice(2));
