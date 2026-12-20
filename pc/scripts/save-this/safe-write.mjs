// Create-only publishing and owner-checked removal for save-this and auto-file (B16 L3, F151).
// Threat model: one person's PC with sync clients and editors that may change files at any moment. These helpers
// never overwrite a file, never leave partly written bytes under a final name, and never delete a file they cannot
// prove they made (same inode and, where given, same content). A failure keeps files rather than risk losing one.
import { createHash, randomBytes } from 'node:crypto';
import { closeSync, existsSync, fstatSync, fsyncSync, linkSync, lstatSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';

export const sha = data => createHash('sha256').update(data).digest('hex');
export const inoOf = file => lstatSync(file, { bigint: true }).ino.toString();
export const hashFile = file => { try { return sha(readFileSync(file)); } catch { return null; } };

// Path-component containment: "..x" is an ordinary child, "../x" is outside. Case-insensitive on Windows.
export function inside(root, p, { allowSame = true } = {}) {
  const norm = s => (process.platform === 'win32' ? s.toLowerCase() : s);
  const rel = path.relative(norm(root), norm(p));
  if (rel === '') return allowSame;
  return !path.isAbsolute(rel) && rel.split(/[\\/]/)[0] !== '..';
}

// Real path of the nearest existing ancestor with the missing tail re-attached (links and junctions resolved).
export function realOf(p) {
  let cur = path.resolve(p); const tail = [];
  while (!existsSync(cur)) { const up = path.dirname(cur); if (up === cur) break; tail.unshift(path.basename(cur)); cur = up; }
  let base = cur; try { base = realpathSync(cur); } catch { /* keep resolved */ }
  return path.join(base, ...tail);
}

const tmpName = (dir, kind) => path.join(dir, `.save-this-${randomBytes(8).toString('hex')}.${kind}`);
// EISDIR: what Windows reports for a hard link on the Google Drive G: drive (seen on the PC, 20 Dec 2026).
const LINK_UNSUPPORTED = new Set(['ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EPERM', 'EXDEV', 'EINVAL', 'EISDIR']);
const outside = () => Object.assign(new Error('outside-lane-root'), { code: 'OUTSIDE_LANE_ROOT' });

// Reads a file once through one handle: the bytes, their sha256 and the inode they came from belong together.
export function snapshot(file) {
  const fd = openSync(file, 'r');
  try { const ino = fstatSync(fd, { bigint: true }).ino.toString(); const bytes = readFileSync(fd); return { bytes, sha256: sha(bytes), ino }; }
  finally { closeSync(fd); }
}

// Moves `file` to a random name only this call knows, then decides. `verify(path, ctx)` must return true for a file
// this caller owns; ctx = { before, after, idChanged } holds the file id just before and just after the move (after
// is read from the random name, so it is the moved file's own id). Anything not verified is put back with a no-overwrite step (hard
// link, or the Windows no-overwrite move) or left under the random name; it is never deleted or overwritten.
// Returns 'removed' | 'gone' | 'kept' | 'kept-at:<name>'.
export function removeOwned(file, verify, { link = linkSync, move = process.platform === 'win32' ? noReplaceMove : null } = {}) {
  const q = tmpName(path.dirname(file), 'remove');
  let before = null; try { before = inoOf(file); } catch { /* gone or unreadable */ }
  try { renameSync(file, q); } catch (e) { if (e.code === 'ENOENT') return 'gone'; throw e; }
  let after = null; try { after = inoOf(q); } catch { /* reported below */ }
  const ctx = { before, after, idChanged: before !== null && after !== null && before !== after };
  let ok = false;
  try { ok = verify(q, ctx) === true; } catch { ok = false; }
  if (ok) { unlinkSync(q); return 'removed'; }
  try { link(q, file); unlinkSync(q); return 'kept'; }
  catch (e) { if (!LINK_UNSUPPORTED.has(e.code)) return `kept-at:${path.basename(q)}`; }
  if (typeof move === 'function') { try { move(q, file); return 'kept'; } catch { /* name taken or move failed */ } }
  return `kept-at:${path.basename(q)}`;
}

// Verifier for removeOwned: the file set aside must carry the recorded id (read from the set-aside file itself, so
// a sync client cannot swap it) AND hold exactly the recorded bytes. A changed id is never taken as ours: the id read
// before the move may belong to a different file than the one moved, so such a file is kept. `seen` (optional) gets
// sameContent and unreadable so callers can tell "changed by someone" (final) from "same bytes or unreadable,
// identity not provable" (keep, retry later).
export const ownedBy = (ino, sum, seen) => (q, ctx) => {
  const got = typeof sum === 'string' ? hashFile(q) : null;
  const same = got !== null && got === sum;
  if (seen) { seen.sameContent = same; seen.unreadable = typeof sum === 'string' && got === null; }
  return same && typeof ino === 'string' && ctx.after === ino;
};

// Windows no-overwrite move: .NET File.Move(src, dst) calls MoveFile without MOVEFILE_REPLACE_EXISTING, so it is an
// atomic rename on the same volume that fails if the destination exists (Node's fs.rename always replaces). Paths go
// in through environment variables, never through the command text. Throws EEXIST when the name is taken.
const MOVE_PS = "$ErrorActionPreference='Stop'; try { [System.IO.File]::Move($env:SAVE_THIS_SRC, $env:SAVE_THIS_DST); exit 0 } " +
  "catch { if ([System.IO.File]::Exists($env:SAVE_THIS_DST) -or [System.IO.Directory]::Exists($env:SAVE_THIS_DST)) { exit 17 } else { exit 1 } }";
export function noReplaceMove(src, dst) {
  if (process.platform !== 'win32') throw Object.assign(new Error('no-replace-move needs Windows'), { code: 'ENOSYS' });
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', MOVE_PS],
    { env: { ...process.env, SAVE_THIS_SRC: src, SAVE_THIS_DST: dst }, windowsHide: true, timeout: 60000, stdio: 'ignore' });
  if (r.status === 0) return;
  if (r.status === 17) throw Object.assign(new Error('destination exists'), { code: 'EEXIST' });
  throw Object.assign(new Error('no-replace move failed'), { code: 'EMOVEFAILED' });
}

// Publishes `data` at `target` with exclusive create, inside `root` (both checked by real path, before and after).
// The bytes are written and flushed to a hidden staging file first, then published under the final name in one
// atomic, no-clobber step, so a failed or interrupted write never leaves a partial file under the final name:
//   - a hard link (local disks), or
//   - on Windows folders without hard links (Google Drive's G: drive), a no-overwrite move of the staged file.
// Anywhere else without hard links, publishing is refused ('no-hardlinks'). Ownership (inode) comes from the create
// handle; if the folder does not keep file ids across a move, the published file must hold exactly the staged bytes
// and its new id is used. Throws EEXIST if the name is taken. `link` and `move` are injectable for tests.
export function publishExclusive(target, data, { root, link = linkSync, move = process.platform === 'win32' ? noReplaceMove : null }) {
  if (typeof root !== 'string' || !root) throw new Error('lane-root-required');
  const dir = path.dirname(target);
  let rootReal; try { rootReal = realpathSync(root); } catch { throw outside(); }
  if (!inside(rootReal, realOf(dir))) throw outside();
  const dataSha = sha(data); // also rejects anything that is not bytes or text, before any file exists
  const stage = tmpName(dir, 'partial');
  const fd = openSync(stage, 'wx');
  let ino;
  try { writeFileSync(fd, data); fsyncSync(fd); ino = fstatSync(fd, { bigint: true }).ino.toString(); }
  catch (e) { closeSync(fd); try { unlinkSync(stage); } catch { /* random name, nothing else uses it */ } throw e; }
  closeSync(fd);
  const dropStage = () => { try { unlinkSync(stage); } catch { /* random name, or already moved */ } };
  let moved = false;
  try { link(stage, target); }
  catch (e) {
    if (!LINK_UNSUPPORTED.has(e.code)) { dropStage(); throw e; }
    if (typeof move !== 'function') { dropStage(); throw Object.assign(new Error('no-hardlinks: this folder cannot publish files safely (no hard links); save by hand'), { code: 'NO_HARDLINKS' }); }
    try { move(stage, target); moved = true; }
    catch (m) {
      // A move that landed but reported failure (process killed after the rename) still counts if the staged file is
      // gone and the target holds exactly the staged bytes.
      let landed = false;
      if (m.code !== 'EEXIST' && !existsSync(stage)) { try { landed = snapshot(target).sha256 === dataSha; } catch { landed = false; } }
      if (!landed) { dropStage(); if (m.code === 'EEXIST') throw m; throw Object.assign(new Error(`publish-failed: ${m.code ?? m.message}`), { code: m.code ?? 'EMOVEFAILED' }); }
      moved = true;
    }
  }
  if (!moved) dropStage();
  else {
    let now; try { now = inoOf(target); } catch { now = null; }
    if (now !== ino) {
      let snap = null; try { snap = snapshot(target); } catch { snap = null; }
      if (!snap || snap.sha256 !== dataSha) throw Object.assign(new Error('publish-unverified: the published file does not hold the staged bytes; left in place'), { code: 'EUNVERIFIED' });
      ino = snap.ino;
    }
  }
  // A folder swapped for a link or junction while writing: take back what this call made and refuse.
  let finalReal; try { finalReal = realpathSync(target); } catch { finalReal = null; }
  if (!finalReal || !inside(rootReal, finalReal)) { try { removeOwned(target, ownedBy(ino, dataSha)); } catch { /* reported by caller */ } throw outside(); }
  return { path: target, ino };
}
