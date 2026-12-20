// "Save this" (B16 L3). Default is a DRY RUN: prints the plan and writes nothing.
//   node save-this.mjs --title "Clinic roster idea" --text "..." [--lane x] [--tags a,b] [--config <lanes.json>] [--json]
//   node save-this.mjs --title "Trip PDF" --file <path> --apply
// --apply only CREATES: copies the file, or writes a .md note, under the lane root from config. If the target exists a
// " (2)", " (3)" ... suffix is added. Nothing is ever deleted, moved or overwritten.
// Exit codes: 0 ok / dry run, 1 refused (work lane rule or patient marker), 2 usage or config error.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { LANES, SaveRefusal, planSave } from './save-lib.mjs';
import { ownedBy, publishExclusive, removeOwned, sha } from './safe-write.mjs';

export function defaultConfigPath(env = process.env, platform = process.platform) {
  if (env.SAVE_THIS_CONFIG) return env.SAVE_THIS_CONFIG;
  if (platform === 'win32') return path.win32.join(env.LOCALAPPDATA || path.win32.join(os.homedir(), 'AppData', 'Local'), 'save-this', 'lanes.json');
  return path.join(os.homedir(), '.config', 'save-this', 'lanes.json');
}

export function loadLanesConfig(file) {
  let c;
  try { c = JSON.parse(readFileSync(file, 'utf8')); } catch { throw new Error(`config-unreadable: ${file}`); }
  if (!c || typeof c.lanes !== 'object') throw new Error('config-invalid: needs a "lanes" object');
  for (const [k, v] of Object.entries(c.lanes)) {
    if (!LANES.includes(k)) throw new Error(`config-invalid: unknown lane ${k}`);
    if (typeof v !== 'string' || !v) throw new Error(`config-invalid: lane ${k} needs a folder path`);
  }
  return c;
}

const withSuffix = (name, n) => { const e = path.extname(name); return n === 1 ? name : `${name.slice(0, name.length - e.length)} (${n})${e}`; };
export const sidecarOf = file => `${file}.tags.json`;
export const sidecarContent = ({ tags, lane, noIndex }) => JSON.stringify({ tags, lane, noIndex }, null, 2) + '\n';

// Patient-detail checking needs the file's words. Text-like files up to 5 MB are read as UTF-8; larger text files cannot
// be checked; every other type (pdf, docx, images, UTF-16 text with NUL bytes...) is opaque. Never log the content.
// Plain formats only, where the visible text is the file's text. Formats that render differently from their source
// (rtf, html, xml, office) are not screened and are refused.
export const TEXT_EXTS = new Set(['.txt', '.md', '.markdown', '.csv', '.tsv', '.json', '.yaml', '.yml', '.log']);
// Markdown emphasis or inline tags can split a marker (M**R**N renders as MRN): the screen also checks the text with
// those characters removed.
const visibleText = text => text.replace(/<[^>]*>/g, '').replace(/[*_`~\\]/g, '');
// What a reader or parser would see, per format. Markdown renders character references (&#77; is M), JSON strings can
// hold escapes (\u004d is M), YAML double-quoted strings have escapes and escaped line joins. Markdown references and
// JSON strings are decoded and screened too. YAML with any backslash, Markdown with an unknown named reference, and
// JSON that does not parse cannot be screened reliably, so they are refused (null).
const NAMED_REFS = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '\u2013', mdash: '\u2014', hellip: '\u2026',
  lsquo: '\u2018', rsquo: '\u2019', ldquo: '\u201c', rdquo: '\u201d', copy: '\u00a9', reg: '\u00ae', trade: '\u2122', middot: '\u00b7', bull: '\u2022' };
export function decodeCharRefs(text) {
  let ok = true;
  const out = text.replace(/&(#[xX][0-9a-fA-F]+|#[0-9]+|[A-Za-z][A-Za-z0-9]*);/g, (m, g) => {
    if (g[0] === '#') {
      const cp = g[1] === 'x' || g[1] === 'X' ? parseInt(g.slice(2), 16) : parseInt(g.slice(1), 10);
      if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff) { ok = false; return m; }
      return String.fromCodePoint(cp);
    }
    if (Object.hasOwn(NAMED_REFS, g)) return NAMED_REFS[g];
    ok = false; return m;
  });
  return ok ? out : null;
}
const jsonStrings = (v, acc = []) => {
  if (typeof v === 'string') acc.push(v);
  else if (Array.isArray(v)) v.forEach(x => jsonStrings(x, acc));
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { acc.push(k); jsonStrings(x, acc); }
  return acc;
};
export function screenText(ext, text) {
  const e = ext.toLowerCase();
  const base = [text, visibleText(text)];
  if (e === '.md' || e === '.markdown') { const d = decodeCharRefs(text); return d === null ? null : [...base, d, visibleText(d)].join('\n'); }
  if (e === '.json') { let v; try { v = JSON.parse(text.replace(/^\uFEFF/, '')); } catch { return null; } return [...base, ...jsonStrings(v)].join('\n'); }
  if (e === '.yaml' || e === '.yml') return text.includes('\\') ? null : base.join('\n');
  return base.join('\n');
}
export const MAX_CHECK_BYTES = 5 * 1024 * 1024;
// Decoding is strict: malformed UTF-8 or UTF-16 is 'unreadable-text', never checked with replacement characters.
// A text result carries the exact screened bytes and their sha256, so callers publish those bytes, not a re-read.
const strict = (enc, bytes) => { try { return new TextDecoder(enc, { fatal: true, ignoreBOM: true }).decode(bytes); } catch { return null; } };
export function inspectFile(file) {
  if (!TEXT_EXTS.has(path.extname(file).toLowerCase())) return { kind: 'opaque' };
  if (statSync(file).size > MAX_CHECK_BYTES) return { kind: 'too-large' };
  const buf = readFileSync(file);
  if (buf.length > MAX_CHECK_BYTES) return { kind: 'too-large' };
  const sha256 = createHash('sha256').update(buf).digest('hex');
  const ext = path.extname(file);
  const decoded = text => {
    if (text === null || text.includes('\0')) return { kind: 'unreadable-text' };
    const screened = screenText(ext, text);
    return screened === null ? { kind: 'unreadable-text' } : { kind: 'text', text: screened, bytes: buf, sha256 };
  };
  // UTF-16 with a byte-order mark (common from Notepad and PowerShell) is decoded so markers are still seen.
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return decoded(strict('utf-16le', buf.subarray(2)));
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) return decoded(strict('utf-16be', buf.subarray(2)));
  if (buf.includes(0)) return { kind: 'unreadable-text' };
  const start = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf ? 3 : 0;
  return decoded(strict('utf-8', buf.subarray(start)));
}

export function frontMatter(plan, title, date) {
  const lines = ['---', `title: ${JSON.stringify(title)}`, `saved: ${date}`, `lane: ${plan.lane}`, `tags: [${plan.tags.join(', ')}]`];
  if (plan.noIndex) lines.push('no_index: true');
  return `${lines.join('\n')}\n---\n`;
}

// Create-only write. Returns the final path. Every artifact is published through publishExclusive: staged, flushed, then
// linked to its final name, so no partial file and no overwrite. `root` is the lane root; the resolved destination
// must stay inside it (a linked or junctioned Inbox pointing elsewhere is refused). A file save writes the exact bytes
// that were screened (`bytes`), never a fresh copy of the source path.
export function applySave(plan, { title, file, text, bytes, root }) {
  if (typeof root !== 'string' || !root) throw new Error('lane-root-required');
  const dir = path.dirname(plan.targetPath);
  mkdirSync(dir, { recursive: true });
  for (let n = 1; n < 1000; n++) {
    const target = path.join(dir, withSuffix(plan.name, n));
    if (existsSync(target) || existsSync(sidecarOf(target))) continue;
    try {
      if (file) {
        if (!Buffer.isBuffer(bytes)) throw new Error('screened-bytes-required');
        // Tags first, then the file: a saved file never exists without its sidecar (noIndex for work). If the file
        // cannot be published, the sidecar this call made (same inode) is taken back; anything else is kept.
        const side = publishExclusive(sidecarOf(target), sidecarContent(plan), { root });
        try { publishExclusive(target, bytes, { root }); } catch (e) { removeOwned(side.path, ownedBy(side.ino, sha(sidecarContent(plan)))); throw e; }
      } else {
        publishExclusive(target, `${frontMatter(plan, title, plan.name.slice(0, 10))}\n${text}\n`, { root });
      }
      return target;
    } catch (e) { if (e.code === 'EEXIST') continue; throw e; }
  }
  throw new Error('too-many-name-clashes');
}

export function run(argv, env = process.env, out = console.log, err = console.error) {
  let v;
  try {
    ({ values: v } = parseArgs({ args: argv, options: {
      title: { type: 'string' }, file: { type: 'string' }, text: { type: 'string' }, lane: { type: 'string' }, tags: { type: 'string' },
      config: { type: 'string' }, apply: { type: 'boolean' }, json: { type: 'boolean' }, kind: { type: 'string' }, source: { type: 'string' },
    } }));
  } catch (e) { err(`error: ${e.message}`); return 2; }
  if (!v.title) { err('error: --title is required'); return 2; }
  if (v.file && v.text !== undefined) { err('error: use --file or --text, not both'); return 2; }
  if (v.apply && !v.file && v.text === undefined) { err('error: --apply needs --file or --text'); return 2; }
  if (v.file && !(existsSync(v.file) && statSync(v.file).isFile())) { err('error: --file is not a readable file'); return 2; }
  let config = null;
  const cfgPath = v.config ?? defaultConfigPath(env);
  if (existsSync(cfgPath) || v.apply) {
    try { config = loadLanesConfig(cfgPath); } catch (e) { if (v.apply || v.config) { err(`error: ${e.message}. Copy lanes.example.json to ${cfgPath} and edit it.`); return 2; } }
  }
  let fileText;
  let fileKind = null; let fileBytes = null;
  if (v.file) {
    let insp;
    try { insp = inspectFile(v.file); } catch { err('error: --file is not a readable file'); return 2; }
    fileKind = insp.kind; fileText = insp.text; fileBytes = insp.bytes;
    if (fileKind === 'opaque' || fileKind === 'unreadable-text') {
      const reason = 'contents cannot be checked for patient detail; save it by hand';
      err(`refused: ${reason}`); out(JSON.stringify({ mode: 'refused', reason })); return 1;
    }
    if (fileKind === 'too-large') { err('refused: too large to check for patient detail'); out(JSON.stringify({ mode: 'refused', reason: 'too large to check for patient detail' })); return 1; }
  }
  // Inline text is published as a Markdown note, so it is screened as rendered Markdown too (emphasis, inline tags,
  // character references); the original text is what gets written.
  let inlineText;
  if (!v.file && v.text !== undefined) {
    inlineText = screenText('.md', v.text);
    if (inlineText === null) { const reason = 'contents cannot be checked for patient detail; save it by hand'; err(`refused: ${reason}`); out(JSON.stringify({ mode: 'refused', reason })); return 1; }
  }
  const item = {
    title: v.title, text: v.file ? fileText : inlineText, kind: v.kind, source: v.source, laneHint: v.lane?.trim(), file: v.file ? path.basename(v.file) : undefined,
    tags: v.tags ? v.tags.split(',') : [], ext: v.file ? path.extname(v.file) : '.md',
  };
  let plan;
  try { plan = planSave(item, config, () => new Date()); } catch (e) {
    if (e instanceof SaveRefusal) { err(`refused: ${e.code}`); out(JSON.stringify({ mode: 'refused', code: e.code })); return 1; }
    err(`error: ${e.message}`); return 2;
  }
  if (plan.refused) { err(`refused: ${plan.reason}`); out(JSON.stringify({ mode: 'refused', reason: plan.reason })); return 1; }
  const result = { mode: v.apply ? 'apply' : 'dry-run', ...plan };
  if (v.apply) {
    if (!plan.targetPath) { err(`error: no folder for lane "${plan.lane}" in ${cfgPath}`); return 2; }
    try { result.created = applySave(plan, { title: v.title, file: v.file, text: v.text, bytes: fileBytes, root: config.lanes[plan.lane] }); } catch (e) {
      if (e.code === 'NO_HARDLINKS') { err(`refused: ${e.message}`); out(JSON.stringify({ mode: 'refused', reason: 'no-hardlinks' })); return 1; }
      if (e.code === 'OUTSIDE_LANE_ROOT') { err('refused: the lane folder resolves outside its lane root (a link or junction?)'); out(JSON.stringify({ mode: 'refused', reason: 'outside-lane-root' })); return 1; }
      err(`error: ${e.code ?? e.message}`); return 2;
    }
  }
  out(v.json ? JSON.stringify(result) : [
    `${result.mode}: lane=${plan.lane} folder=${plan.folder} reason=${plan.reason}`, `name: ${plan.name}`, `tags: ${plan.tags.join(', ')}`,
    `target: ${result.created ?? plan.targetPath ?? '(no config: folder root unknown)'}`, plan.noIndex ? 'noIndex: true (work: never to search, library or memory)' : '',
  ].filter(Boolean).join('\n'));
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) process.exitCode = run(process.argv.slice(2));
