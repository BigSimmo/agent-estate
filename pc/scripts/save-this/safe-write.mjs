// Create-only publishing and owner-checked removal for save-this and auto-file (B16 L3, F151).
// Threat model: one person's PC with sync clients and editors that may change files at any moment. These helpers
// never overwrite a file, never leave partly written bytes under a final name, and never delete a file they cannot
// prove they made (same inode and, where given, same content). A failure keeps files rather than risk losing one.
import { createHash, randomBytes } from 'node:crypto';
import { closeSync, existsSync, fstatSync, fsyncSync, linkSync, lstatSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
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
const LINK_UNSUPPORTED = new Set(['ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EPERM', 'EXDEV', 'EINVAL']);
const outside = () => Object.assign(new Error('outside-lane-root'), { code: 'OUTSIDE_LANE_ROOT' });

// Reads a file once through one handle: the bytes, their sha256 and the inode they came from belong together.
export function snapshot(file) {
  const fd = openSync(file, 'r');
  try { const ino = fstatSync(fd, { bigint: true }).ino.toString(); const bytes = readFileSync(fd); return { bytes, sha256: sha(bytes), ino }; }
  finally { closeSync(fd); }
}

// Moves `file` to a random name only this call knows, then decides. `verify(path)` must return true for a file this
// caller owns; anything else is put back (no-clobber link) or left under the random name, never deleted.
// Returns 'removed' | 'gone' | 'kept' | 'kept-at:<name>'.
export function removeOwned(file, verify) {
  const q = tmpName(path.dirname(file), 'remove');
  try { renameSync(file, q); } catch (e) { if (e.code === 'ENOENT') return 'gone'; throw e; }
  let ok = false;
  try { ok = verify(q) === true; } catch { ok = false; }
  if (ok) { unlinkSync(q); return 'removed'; }
  try { linkSync(q, file); unlinkSync(q); return 'kept'; } catch { /* fall through */ }
  if (!existsSync(file)) { try { renameSync(q, file); return 'kept'; } catch { /* fall through */ } }
  return `kept-at:${path.basename(q)}`;
}

// Publishes `data` at `target` with exclusive create, inside `root` (both checked by real path, before and after).
// The bytes are written and flushed to a hidden staging file first, then hard-linked to the final name (atomic,
// no-clobber), so a failed write never leaves a partial file under the final name. On a folder without hard links
// (some cloud drives) it writes the target itself with exclusive create and, on failure, removes only the file this
// call created. Ownership (inode) comes from the create handle. Throws EEXIST if the name is taken.
export function publishExclusive(target, data, { root }) {
  if (typeof root !== 'string' || !root) throw new Error('lane-root-required');
  const dir = path.dirname(target);
  let rootReal; try { rootReal = realpathSync(root); } catch { throw outside(); }
  if (!inside(rootReal, realOf(dir))) throw outside();
  const stage = tmpName(dir, 'partial');
  let fd = openSync(stage, 'wx');
  let ino;
  try { writeFileSync(fd, data); fsyncSync(fd); ino = fstatSync(fd, { bigint: true }).ino.toString(); }
  catch (e) { closeSync(fd); try { unlinkSync(stage); } catch { /* random name, nothing else uses it */ } throw e; }
  closeSync(fd);
  let viaLink = true;
  try { linkSync(stage, target); }
  catch (e) {
    try { unlinkSync(stage); } catch { /* random name */ }
    if (!LINK_UNSUPPORTED.has(e.code)) throw e;
    viaLink = false;
  }
  if (viaLink) { try { unlinkSync(stage); } catch { /* the published name holds the data */ } }
  else {
    fd = openSync(target, 'wx');
    ino = fstatSync(fd, { bigint: true }).ino.toString();
    try { writeFileSync(fd, data); fsyncSync(fd); closeSync(fd); }
    catch (e) { closeSync(fd); removeOwned(target, q => inoOf(q) === ino); throw e; }
  }
  // A folder swapped for a link or junction while writing: take back what this call made and refuse.
  let finalReal; try { finalReal = realpathSync(target); } catch { finalReal = null; }
  if (!finalReal || !inside(rootReal, finalReal)) { try { removeOwned(target, q => inoOf(q) === ino); } catch { /* reported by caller */ } throw outside(); }
  return { path: target, ino };
}
