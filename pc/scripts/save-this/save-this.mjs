// "Save this" (B16 L3). Default is a DRY RUN: prints the plan and writes nothing.
//   node save-this.mjs --title "Clinic roster idea" --text "..." [--lane x] [--tags a,b] [--config <lanes.json>] [--json]
//   node save-this.mjs --title "Trip PDF" --file <path> --apply
// --apply only CREATES: copies the file, or writes a .md note, under the lane root from config. If the target exists a
// " (2)", " (3)" ... suffix is added. Nothing is ever deleted, moved or overwritten.
// Exit codes: 0 ok / dry run, 1 refused (work lane rule or patient marker), 2 usage or config error.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { LANES, SaveRefusal, planSave } from './save-lib.mjs';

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
  const decoded = text => (text === null || text.includes('\0') ? { kind: 'unreadable-text' } : { kind: 'text', text: `${text}\n${visibleText(text)}`, bytes: buf, sha256 });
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

// Create-only write. Returns the final path. Uses exclusive-create flags so an existing file can never be overwritten.
// A file save writes the exact bytes that were screened (`bytes`), never a fresh copy of the source path.
export function applySave(plan, { title, file, text, bytes }) {
  const dir = path.dirname(plan.targetPath);
  mkdirSync(dir, { recursive: true });
  for (let n = 1; n < 1000; n++) {
    const target = path.join(dir, withSuffix(plan.name, n));
    if (existsSync(target) || existsSync(sidecarOf(target))) continue;
    try {
      if (file) {
        if (!Buffer.isBuffer(bytes)) throw new Error('screened-bytes-required');
        // Tags first, then the file: a saved file never exists without its sidecar (noIndex for work). If the file
        // cannot be created, the sidecar just made is removed again, so nothing is left behind.
        writeFileSync(sidecarOf(target), sidecarContent(plan), { flag: 'wx' });
        try { writeFileSync(target, bytes, { flag: 'wx' }); } catch (e) { try { unlinkSync(sidecarOf(target)); } catch { /* best effort */ } throw e; }
      } else {
        writeFileSync(target, `${frontMatter(plan, title, plan.name.slice(0, 10))}\n${text}\n`, { flag: 'wx' });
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
  const item = {
    title: v.title, text: v.file ? fileText : v.text, kind: v.kind, source: v.source, laneHint: v.lane?.trim(), file: v.file ? path.basename(v.file) : undefined,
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
    try { result.created = applySave(plan, { title: v.title, file: v.file, text: v.text, bytes: fileBytes }); } catch (e) { err(`error: ${e.code ?? e.message}`); return 2; }
  }
  out(v.json ? JSON.stringify(result) : [
    `${result.mode}: lane=${plan.lane} folder=${plan.folder} reason=${plan.reason}`, `name: ${plan.name}`, `tags: ${plan.tags.join(', ')}`,
    `target: ${result.created ?? plan.targetPath ?? '(no config: folder root unknown)'}`, plan.noIndex ? 'noIndex: true (work: never to search, library or memory)' : '',
  ].filter(Boolean).join('\n'));
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) process.exitCode = run(process.argv.slice(2));
