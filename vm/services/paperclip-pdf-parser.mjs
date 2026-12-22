// Strict zero-dependency PDF 1.0-2.0 structural parser for paperclip-upload-scan.mjs (Item 17c).
// Allows a PDF ONLY when all of its text could be read and handed to the filters: no unread images, attachments, forms,
// active content, encryption, custom font encodings, unsupported stream filters (only Flate, ASCII85, or ASCII85 then
// Flate, are read) or limit violations. It reads text; it does not prove what a reader sees on the page.

import { inflateSync } from 'node:zlib';

export const DEFAULT_PDF_LIMITS = Object.freeze({
  maxBytes: 5 * 1024 * 1024,
  maxPages: 50,
  maxObjects: 2000,
  maxDepth: 16,
  maxInflateBytes: 8 * 1024 * 1024,
  maxTotalInflateBytes: 8 * 1024 * 1024,
  maxParseMs: 2000,
});

const ALLOWED_SIMPLE_FONT_SUBTYPES = new Set(['Type1', 'TrueType']);
const ALLOWED_FONT_ENCODINGS = new Set(['WinAnsiEncoding', 'MacRomanEncoding', 'StandardEncoding']);
const DISALLOWED_BASE_FONTS = new Set(['Symbol', 'ZapfDingbats']);
// Exact PDF Annex D / Python cp1252 and mac_roman (excluding undefined 0x81,0x8D,0x8F,0x90,0x9D and MacRoman 0xF0) maps.
const WINANSI_HIGH_MAP = {"128":"\u20ac","130":"\u201a","131":"\u0192","132":"\u201e","133":"\u2026","134":"\u2020","135":"\u2021","136":"\u02c6","137":"\u2030","138":"\u0160","139":"\u2039","140":"\u0152","142":"\u017d","145":"\u2018","146":"\u2019","147":"\u201c","148":"\u201d","149":"\u2022","150":"\u2013","151":"\u2014","152":"\u02dc","153":"\u2122","154":"\u0161","155":"\u203a","156":"\u0153","158":"\u017e","159":"\u0178","160":"\u00a0","161":"\u00a1","162":"\u00a2","163":"\u00a3","164":"\u00a4","165":"\u00a5","166":"\u00a6","167":"\u00a7","168":"\u00a8","169":"\u00a9","170":"\u00aa","171":"\u00ab","172":"\u00ac","173":"\u00ad","174":"\u00ae","175":"\u00af","176":"\u00b0","177":"\u00b1","178":"\u00b2","179":"\u00b3","180":"\u00b4","181":"\u00b5","182":"\u00b6","183":"\u00b7","184":"\u00b8","185":"\u00b9","186":"\u00ba","187":"\u00bb","188":"\u00bc","189":"\u00bd","190":"\u00be","191":"\u00bf","192":"\u00c0","193":"\u00c1","194":"\u00c2","195":"\u00c3","196":"\u00c4","197":"\u00c5","198":"\u00c6","199":"\u00c7","200":"\u00c8","201":"\u00c9","202":"\u00ca","203":"\u00cb","204":"\u00cc","205":"\u00cd","206":"\u00ce","207":"\u00cf","208":"\u00d0","209":"\u00d1","210":"\u00d2","211":"\u00d3","212":"\u00d4","213":"\u00d5","214":"\u00d6","215":"\u00d7","216":"\u00d8","217":"\u00d9","218":"\u00da","219":"\u00db","220":"\u00dc","221":"\u00dd","222":"\u00de","223":"\u00df","224":"\u00e0","225":"\u00e1","226":"\u00e2","227":"\u00e3","228":"\u00e4","229":"\u00e5","230":"\u00e6","231":"\u00e7","232":"\u00e8","233":"\u00e9","234":"\u00ea","235":"\u00eb","236":"\u00ec","237":"\u00ed","238":"\u00ee","239":"\u00ef","240":"\u00f0","241":"\u00f1","242":"\u00f2","243":"\u00f3","244":"\u00f4","245":"\u00f5","246":"\u00f6","247":"\u00f7","248":"\u00f8","249":"\u00f9","250":"\u00fa","251":"\u00fb","252":"\u00fc","253":"\u00fd","254":"\u00fe","255":"\u00ff"};
const MACROMAN_HIGH_MAP = {"128":"\u00c4","129":"\u00c5","130":"\u00c7","131":"\u00c9","132":"\u00d1","133":"\u00d6","134":"\u00dc","135":"\u00e1","136":"\u00e0","137":"\u00e2","138":"\u00e4","139":"\u00e3","140":"\u00e5","141":"\u00e7","142":"\u00e9","143":"\u00e8","144":"\u00ea","145":"\u00eb","146":"\u00ed","147":"\u00ec","148":"\u00ee","149":"\u00ef","150":"\u00f1","151":"\u00f3","152":"\u00f2","153":"\u00f4","154":"\u00f6","155":"\u00f5","156":"\u00fa","157":"\u00f9","158":"\u00fb","159":"\u00fc","160":"\u2020","161":"\u00b0","162":"\u00a2","163":"\u00a3","164":"\u00a7","165":"\u2022","166":"\u00b6","167":"\u00df","168":"\u00ae","169":"\u00a9","170":"\u2122","171":"\u00b4","172":"\u00a8","173":"\u2260","174":"\u00c6","175":"\u00d8","176":"\u221e","177":"\u00b1","178":"\u2264","179":"\u2265","180":"\u00a5","181":"\u00b5","182":"\u2202","183":"\u2211","184":"\u220f","185":"\u03c0","186":"\u222b","187":"\u00aa","188":"\u00ba","189":"\u03a9","190":"\u00e6","191":"\u00f8","192":"\u00bf","193":"\u00a1","194":"\u00ac","195":"\u221a","196":"\u0192","197":"\u2248","198":"\u2206","199":"\u00ab","200":"\u00bb","201":"\u2026","202":"\u00a0","203":"\u00c0","204":"\u00c3","205":"\u00d5","206":"\u0152","207":"\u0153","208":"\u2013","209":"\u2014","210":"\u201c","211":"\u201d","212":"\u2018","213":"\u2019","214":"\u00f7","215":"\u25ca","216":"\u00ff","217":"\u0178","218":"\u2044","219":"\u20ac","220":"\u2039","221":"\u203a","222":"\ufb01","223":"\ufb02","224":"\u2021","225":"\u00b7","226":"\u201a","227":"\u201e","228":"\u2030","229":"\u00c2","230":"\u00ca","231":"\u00c1","232":"\u00cb","233":"\u00c8","234":"\u00cd","235":"\u00ce","236":"\u00cf","237":"\u00cc","238":"\u00d3","239":"\u00d4","241":"\u00d2","242":"\u00da","243":"\u00db","244":"\u00d9","245":"\u0131","246":"\u02c6","247":"\u02dc","248":"\u00af","249":"\u02d8","250":"\u02d9","251":"\u02da","252":"\u00b8","253":"\u02dd","254":"\u02db","255":"\u02c7"};

function decodePageString(bytes, encodingName) {
  if (!encodingName || !ALLOWED_FONT_ENCODINGS.has(encodingName)) return { ok: false, text: '' };
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    const b = bytes[i];
    if (b === 0x09 || b === 0x0a || b === 0x0d || (b >= 0x20 && b <= 0x7e)) {
      if (encodingName === 'StandardEncoding' && b === 0x27) out += '\u2019';
      else if (encodingName === 'StandardEncoding' && b === 0x60) out += '\u2018';
      else out += String.fromCharCode(b);
      continue;
    }
    if (b >= 0x80) {
      if (encodingName === 'WinAnsiEncoding' && WINANSI_HIGH_MAP[b]) { out += WINANSI_HIGH_MAP[b]; continue; }
      if (encodingName === 'MacRomanEncoding' && MACROMAN_HIGH_MAP[b]) { out += MACROMAN_HIGH_MAP[b]; continue; }
    }
    return { ok: false, text: '' };
  }
  return { ok: true, text: out };
}
// Advance widths (1/1000 em) of the standard PDF fonts, WinAnsi codes 32-255, from the public Adobe font metrics.
const STANDARD_WIDTHS = {
  helvetica: '278,278,355,556,556,889,667,191,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,278,278,584,584,584,556,1015,667,667,722,722,667,611,778,722,278,500,667,556,833,722,778,667,778,722,667,611,722,667,944,667,667,611,278,278,278,469,556,333,556,556,500,556,556,278,556,556,222,222,500,222,833,556,556,556,556,333,500,278,556,500,722,500,500,500,334,260,334,584,350,556,350,222,556,333,1000,556,556,333,1000,667,333,1000,350,611,350,350,222,222,333,333,350,556,1000,333,1000,500,333,944,350,500,667,278,333,556,556,556,556,260,556,333,737,370,556,584,333,737,333,400,584,333,333,333,556,537,278,333,333,365,556,834,834,834,611,667,667,667,667,667,667,1000,722,667,667,667,667,278,278,278,278,722,722,778,778,778,778,778,584,778,722,722,722,722,667,667,611,556,556,556,556,556,556,889,500,556,556,556,556,278,278,278,278,556,556,556,556,556,556,556,584,611,556,556,556,556,500,556,500',
  helveticabold: '278,333,474,556,556,889,722,238,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,333,333,584,584,584,611,975,722,722,722,722,667,611,778,722,278,556,722,611,833,722,778,667,778,722,667,611,722,667,944,667,667,611,333,278,333,584,556,333,556,611,556,611,556,333,611,611,278,278,556,278,889,611,611,611,611,389,556,333,611,556,778,556,556,500,389,280,389,584,350,556,350,278,556,500,1000,556,556,333,1000,667,333,1000,350,611,350,350,278,278,500,500,350,556,1000,333,1000,556,333,944,350,500,667,278,333,556,556,556,556,280,556,333,737,370,556,584,333,737,333,400,584,333,333,333,611,556,278,333,333,365,556,834,834,834,611,722,722,722,722,722,722,1000,722,667,667,667,667,278,278,278,278,722,722,778,778,778,778,778,584,778,722,722,722,722,667,667,611,556,556,556,556,556,556,889,556,556,556,556,556,278,278,278,278,611,611,611,611,611,611,611,584,611,611,611,611,611,556,611,556',
  times: '250,333,408,500,500,833,778,180,333,333,500,564,250,333,250,278,500,500,500,500,500,500,500,500,500,500,278,278,564,564,564,444,921,722,667,667,722,611,556,722,722,333,389,722,611,889,722,722,556,722,667,556,611,722,722,944,722,722,611,333,278,333,469,500,333,444,500,444,500,444,333,500,500,278,278,500,278,778,500,500,500,500,333,389,278,500,500,722,500,500,444,480,200,480,541,350,500,350,333,500,444,1000,500,500,333,1000,556,333,889,350,611,350,350,333,333,444,444,350,500,1000,333,980,389,333,722,350,444,722,250,333,500,500,500,500,200,500,333,760,276,500,564,333,760,333,400,564,300,300,333,500,453,250,333,300,310,500,750,750,750,444,722,722,722,722,722,722,889,667,611,611,611,611,333,333,333,333,722,722,722,722,722,722,722,564,722,722,722,722,722,722,556,500,444,444,444,444,444,444,667,444,444,444,444,444,278,278,278,278,500,500,500,500,500,500,500,564,500,500,500,500,500,500,500,500',
  timesbold: '250,333,555,500,500,1000,833,278,333,333,500,570,250,333,250,278,500,500,500,500,500,500,500,500,500,500,333,333,570,570,570,500,930,722,667,722,722,667,611,778,778,389,500,778,667,944,722,778,611,778,722,556,667,722,722,1000,722,722,667,333,278,333,581,500,333,500,556,444,556,444,333,500,556,278,333,556,278,833,556,500,556,556,444,389,333,556,500,722,500,500,444,394,220,394,520,350,500,350,333,500,500,1000,500,500,333,1000,556,333,1000,350,667,350,350,333,333,500,500,350,500,1000,333,1000,389,333,722,350,444,722,250,333,500,500,500,500,220,500,333,747,300,500,570,333,747,333,400,570,300,300,333,556,540,250,333,300,330,500,750,750,750,500,722,722,722,722,722,722,1000,722,667,667,667,667,389,389,389,389,722,722,778,778,778,778,778,570,778,722,722,722,722,722,611,556,500,500,500,500,500,500,722,444,444,444,444,444,278,278,278,278,500,556,500,500,500,500,500,570,500,556,556,556,556,500,556,500',
  timesitalic: '250,333,420,500,500,833,778,214,333,333,500,675,250,333,250,278,500,500,500,500,500,500,500,500,500,500,333,333,675,675,675,500,920,611,611,667,722,611,611,722,722,333,444,667,556,833,667,722,611,722,611,500,556,722,611,833,611,556,556,389,278,389,422,500,333,500,500,444,500,444,278,500,500,278,278,444,278,722,500,500,500,500,389,389,278,500,444,667,444,444,389,400,275,400,541,350,500,350,333,500,556,889,500,500,333,1000,500,333,944,350,556,350,350,333,333,556,556,350,500,889,333,980,389,333,667,350,389,556,250,389,500,500,500,500,275,500,333,760,276,500,675,333,760,333,400,675,300,300,333,500,523,250,333,300,310,500,750,750,750,500,611,611,611,611,611,611,889,667,611,611,611,611,333,333,333,333,722,667,722,722,722,722,722,675,722,722,722,722,722,556,611,500,500,500,500,500,500,500,667,444,444,444,444,444,278,278,278,278,500,500,500,500,500,500,500,675,500,500,500,500,500,444,500,444',
  timesbolditalic: '250,389,555,500,500,833,778,278,333,333,500,570,250,333,250,278,500,500,500,500,500,500,500,500,500,500,333,333,570,570,570,500,832,667,667,667,722,667,667,722,778,389,500,667,611,889,722,722,611,722,667,556,611,722,667,889,667,611,611,333,278,333,570,500,333,500,500,444,500,444,333,500,556,278,278,500,278,778,556,500,500,500,389,389,278,556,444,667,500,444,389,348,220,348,570,350,500,350,333,500,500,1000,500,500,333,1000,556,333,944,350,611,350,350,333,333,500,500,350,500,1000,333,1000,389,333,722,350,389,611,250,389,500,500,500,500,220,500,333,747,266,500,606,333,747,333,400,570,300,300,333,576,500,250,333,300,300,500,750,750,750,500,667,667,667,667,667,667,944,667,667,667,667,667,389,389,389,389,722,722,722,722,722,722,722,570,722,722,722,722,722,611,611,500,500,500,500,500,500,500,722,444,444,444,444,444,278,278,278,278,500,556,500,500,500,500,500,570,500,556,556,556,556,444,500,444',
};
const STANDARD_FONT_ALIASES = {
  helvetica: 'helvetica', arial: 'helvetica', helveticaoblique: 'helvetica', arialitalic: 'helvetica',
  helveticabold: 'helveticabold', arialbold: 'helveticabold', helveticaboldoblique: 'helveticabold', arialbolditalic: 'helveticabold',
  timesroman: 'times', timesnewroman: 'times', timesbold: 'timesbold', timesnewromanbold: 'timesbold',
  timesitalic: 'timesitalic', timesnewromanitalic: 'timesitalic', timesbolditalic: 'timesbolditalic', timesnewromanbolditalic: 'timesbolditalic',
  courier: 'courier', courierbold: 'courier', courieroblique: 'courier', courierboldoblique: 'courier',
  couriernew: 'courier', couriernewbold: 'courier', couriernewitalic: 'courier', couriernewbolditalic: 'courier',
};
const STANDARD_WIDTH_MAPS = Object.fromEntries(Object.entries(STANDARD_WIDTHS).map(([name, list]) => [
  name, new Map(list.split(',').map((width, i) => [WINANSI_HIGH_MAP[i + 32] ?? String.fromCharCode(i + 32), Number(width)])),
]));

/** Advance width lookup for a standard font name, or null when the font is not one of the standard ones. */
function standardWidthOf(baseFont) {
  const key = String(baseFont || '').replace(/^[A-Z]{6}\+/, '').replace(/[ ,_-]/g, '').toLowerCase()
    .replace(/^(timesnewroman|couriernew)ps/, '$1').replace(/mt$/, '');
  if (!Object.hasOwn(STANDARD_FONT_ALIASES, key)) return null;
  const name = STANDARD_FONT_ALIASES[key];
  if (name === 'courier') return () => 600;
  return (ch) => STANDARD_WIDTH_MAPS[name].get(ch) ?? 556;
}

// --- Page layout: the page text rebuilt from glyph positions ---
// Drawing order and string boundaries say nothing reliable about words, so each glyph is placed on the page, sorted
// along its baseline, and the gaps between glyphs decide where words break. This is not a renderer: it does not work
// out what a reader can see. Glyphs that may not be visible (see `marks` below) are still read, and the text is
// screened again without them, so a hidden decoy cannot split an identifier. Overprinting by strokes, shadings or
// blend modes is not tracked.
const IDENTITY = [1, 0, 0, 1, 0, 0];
const matMul = (m, n) => [
  m[0] * n[0] + m[1] * n[2], m[0] * n[1] + m[1] * n[3],
  m[2] * n[0] + m[3] * n[2], m[2] * n[1] + m[3] * n[3],
  m[4] * n[0] + m[5] * n[2] + n[4], m[4] * n[1] + m[5] * n[3] + n[5],
];
const mapPoint = (m, x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
const boxOf = (points) => {
  const box = [Infinity, Infinity, -Infinity, -Infinity];
  for (const [x, y] of points) {
    box[0] = Math.min(box[0], x); box[1] = Math.min(box[1], y); box[2] = Math.max(box[2], x); box[3] = Math.max(box[3], y);
  }
  return box;
};
const overlapBox = (a, b) => [Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.min(a[2], b[2]), Math.min(a[3], b[3])];
const inBox = (box, [x, y]) => x >= box[0] && x <= box[2] && y >= box[1] && y <= box[3];
const MIN_TEXT_POINTS = 2; // smaller drawn text is not legible, only a way to break up what the filter reads
const WIDE_GAPS = [0.3, 0.45, 0.7, 1]; // gaps (em) at which short fragments are also tried as one word
const isAlnum = (ch) => /[\p{L}\p{N}]/u.test(ch);

/** Group glyphs into lines (same direction, same baseline) in reading order, top line first. */
function groupLines(glyphs, checkTime) {
  const byAngle = new Map();
  for (const g of glyphs) {
    let key = Math.round(g.angle * 1000);
    if (key === -3142) key = 3142;
    if (!byAngle.has(key)) byAngle.set(key, []);
    byAngle.get(key).push(g);
  }
  const lines = [];
  for (const [key, group] of byAngle) {
    checkTime();
    const cos = Math.cos(key / 1000); const sin = Math.sin(key / 1000);
    for (const g of group) { g.along = g.x * cos + g.y * sin; g.across = g.y * cos - g.x * sin; }
    group.sort((a, b) => b.across - a.across);
    let line = null; let last = null;
    for (const g of group) {
      if (!line || last.across - g.across > 0.35 * Math.max(last.height, g.height)) { line = []; lines.push(line); }
      line.push(g);
      last = g;
    }
  }
  for (const line of lines) { checkTime(); line.sort((a, b) => a.along - b.along); }
  return lines;
}

// --- Letters and digits standing alone ---
// They are either labels (answer boxes, option lists, weekday headers) or text written one character at a time.
const WEEKDAY_LETTERS = 'MTWTFSSMTWTFSS';
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const MONTH_LETTERS = 'JFMAMJJASONDJFMAMJJASOND';
const FIELD_LABEL_RE = /(?:^|[^\p{L}])(?:name|surname|patient|pt|client|dear|attn|mr|mrs|ms|miss|mx|dr|prof)[^\p{L}\p{N}]*$/iu;

/** True when the letters split fully into label sequences: A B C D..., weekdays, all twelve months, one letter repeated. */
function isLabelSequence(upper) {
  const reach = [true];
  for (let end = 1; end <= upper.length; end += 1) {
    reach[end] = false;
    for (let start = Math.max(0, end - 26); start <= end - 3 && !reach[end]; start += 1) {
      const part = reach[start] ? upper.slice(start, end) : null;
      reach[end] = part !== null && (ALPHABET.includes(part) || WEEKDAY_LETTERS.includes(part)
        || (part.length === 12 && MONTH_LETTERS.includes(part)) || part === part[0].repeat(part.length));
    }
  }
  return reach[upper.length];
}

/** Could this run of lone characters be a name or number written one character at a time? */
function looksLetterSpaced({ text, before, sameLine }) {
  const chars = [...text].filter(isAlnum);
  const letters = chars.filter((ch) => !/\p{N}/u.test(ch)).join('');
  if (chars.length - letters.length >= 6) return true;
  if (sameLine && /\p{L}{1,3}\p{N}{5}/u.test(chars.join(''))) return true;
  const labelled = FIELD_LABEL_RE.test(before);
  if (letters.length < (labelled ? 3 : 4)) return false;
  const upper = letters.normalize('NFD').replace(/\p{M}/gu, '').toUpperCase();
  if (/^[B-DF-HJ-NP-TV-XZ]+$/.test(upper)) return false; // no vowel: not a word
  if (/^[AI]+$/.test(upper)) return false; // the words "a" and "I" at the start of several lines
  const oneCase = letters === letters.toUpperCase() || letters === letters.toLowerCase();
  if (oneCase && (isLabelSequence(upper) || (!labelled && /^(?:[A-E]+|[YNX]+)$/.test(upper)))) return false; // also answer keys
  return true;
}

const isLone = (chunk) => [...chunk.text].length === 1;
const isShort = (chunk) => [...chunk.text].filter(isAlnum).length <= 1;

/** Runs of lone characters in a list of chunks. Lone punctuation does not end a run. */
function loneRuns(chunks, sameLine) {
  const runs = [];
  let run = null; let before = '';
  for (const chunk of chunks) {
    if (isLone(chunk)) {
      if (!run) { run = { text: '', before, sameLine }; runs.push(run); }
      run.text += chunk.text;
    } else run = null;
    before = `${before} ${chunk.text}`.slice(-40);
  }
  return runs;
}

/** Joins short chunks that follow each other. `size(chunk)` is the distance before it; 1.5 times the least breaks a word. */
function rejoin(chunks, size) {
  let out = '';
  for (let i = 0; i < chunks.length;) {
    let end = i + 1;
    while (end < chunks.length && isShort(chunks[end]) && isShort(chunks[end - 1])) end += 1;
    const sizes = size ? chunks.slice(i + 1, end).map(size) : [];
    const least = sizes.reduce((a, b) => Math.min(a, b), Infinity);
    out += (out ? ' ' : '') + chunks.slice(i, end).map((c, k) => (k && size && sizes[k - 1] >= 1.5 * least ? ' ' : '') + c.text).join('');
    i = end;
  }
  return out;
}

/** Lone characters stacked in a column, top to bottom, each column with the text right above it. */
function readColumns(chunkLines, checkTime) {
  const lone = [];
  chunkLines.forEach((chunks, row) => {
    for (const chunk of chunks) if (isLone(chunk)) lone.push({ ...chunk, row, mid: (chunk.from + chunk.to) / 2, angle: chunks.angle });
  });
  lone.sort((a, b) => a.angle - b.angle || a.mid - b.mid);
  const columns = [];
  for (const chunk of lone) {
    checkTime();
    const column = columns.at(-1);
    if (column && column[0].angle === chunk.angle && chunk.mid - column.at(-1).mid <= 0.3 * chunk.em) column.push(chunk);
    else columns.push([chunk]);
  }
  return columns.filter((column) => column.length > 1).map((column) => {
    checkTime();
    column.sort((a, b) => a.row - b.row);
    const head = column[0];
    const above = chunkLines[head.row - 1];
    const label = above?.angle === head.angle ? above.filter((c) => c.from <= head.mid && c.to >= head.mid).map((c) => c.text).join(' ') : '';
    const adjacent = [];
    column.forEach((c, i) => {
      if (!i || c.row - column[i - 1].row > 1) adjacent.push({ text: '', before: i ? '' : label, sameLine: true });
      adjacent.at(-1).text += c.text;
    });
    const stacked = column.map((c, i) => ({ text: c.text, step: i ? column[i - 1].across - c.across : 0 }));
    return { adjacent, texts: [rejoin(stacked), rejoin(stacked, (c) => c.step)].map((text) => `${label} ${text}`.trim()) };
  });
}

/**
 * Returns { texts, reasons }: these glyphs as text at several word-gap sizes, and why it cannot be relied on (if so).
 * Glyphs marked with a kind in `hidden` are left out; with `close`, the room they took up is not counted as a gap.
 */
function layoutText(glyphs, checkTime, hidden = new Set(), close = false) {
  const reasons = new Set();
  const lines = [];
  for (const line of groupLines(glyphs, checkTime)) {
    const out = [];
    let prev = null; let space = false; let room = 0;
    for (const g of line) {
      checkTime();
      if (g.marks.some((mark) => hidden.has(mark))) { if (close) room += g.advance; continue; }
      if (g.ch === ' ') { space = true; continue; }
      if (prev) {
        const step = g.along - prev.along - room;
        if (step <= 0.3 * prev.advance) {
          if (g.ch === prev.ch) continue; // the same letter drawn twice in place (simulated bold)
          reasons.add('pdf_overlapping_text');
        }
        const gap = (step - prev.advance) / Math.max(prev.em, g.em);
        if (space && gap < 0.1) reasons.add('pdf_cancelled_space'); // a space is written here but none is seen
        out.push({ g, ch: g.ch, gap, space });
      } else out.push({ g, ch: g.ch, gap: Infinity, space: false });
      prev = g; space = false; room = 0;
    }
    if (out.length) lines.push(out);
  }

  const atGap = (size) => lines.map((line) => line.map((g, i) => (i && g.gap >= size ? ` ${g.ch}` : g.ch)).join('')).join('\n');
  const texts = [atGap(0.1), atGap(0.2)];

  const chunkLines = lines.map((line) => {
    const chunks = [];
    for (const { g, ch, gap, space } of line) {
      const last = chunks.at(-1);
      if (last && gap < 0.2) { last.text += ch; last.to = g.along + g.advance; }
      else chunks.push({ text: ch, gap, space, from: g.along, to: g.along + g.advance, step: last ? g.along - last.from : 0, across: g.across, em: g.em });
    }
    chunks.angle = Math.round(line[0].g.angle * 1000);
    return chunks;
  });

  // Lone characters, rejoined along lines, from line to line, and down columns. The joins are screened like any other
  // text; a join that could itself be a name or number is refused, because its word breaks cannot be told.
  const flat = chunkLines.flat();
  const columns = readColumns(chunkLines, checkTime);
  const runs = [...chunkLines.flatMap((chunks) => loneRuns(chunks, true)), ...loneRuns(flat, false), ...columns.flatMap((c) => c.adjacent)];
  if (runs.some(looksLetterSpaced)) reasons.add('pdf_letter_spaced_text');
  const hasPairs = flat.some((c, i) => i && isShort(c) && isShort(flat[i - 1]));
  for (const size of hasPairs ? [null, (c) => c.gap, (c) => c.step] : []) texts.push(chunkLines.map((chunks) => rejoin(chunks, size)).join('\n'));
  for (const { text } of loneRuns(flat, false)) if (text.length > 1) texts.push(text);
  for (const column of columns) texts.push(...column.texts);

  // Words cut into short fragments with wider gaps: try each gap size that could separate words from fragments.
  for (const size of WIDE_GAPS) {
    checkTime();
    texts.push(chunkLines.map((chunks) => chunks.map((c, i) => {
      if (!i) return c.text;
      const whole = c.space || c.gap >= size || (c.text.length > 4 && chunks[i - 1].text.length > 4);
      return whole ? ` ${c.text}` : c.text;
    }).join('')).join('\n'));
  }
  return { texts: [...new Set(texts)], reasons };
}

/** Which kinds of possibly hidden glyph to leave out: every combination of a few kinds, else each one, all but one, all. */
function hiddenCombinations(kinds) {
  if (kinds.length <= 4) return Array.from({ length: 2 ** kinds.length - 1 }, (_, i) => new Set(kinds.filter((__, k) => ((i + 1) >> k) & 1)));
  return [new Set(kinds), ...kinds.flatMap((kind) => [new Set([kind]), new Set(kinds.filter((k) => k !== kind))])];
}

/** The page text, plus the lines that read differently once possibly hidden glyphs are left out. */
function readPageLayout(glyphs, checkTime) {
  const { texts, reasons } = layoutText(glyphs, checkTime);
  const kinds = [...new Set(glyphs.flatMap((g) => g.marks))];
  if (!kinds.length) return { texts, reasons };
  const seen = new Set(texts.flatMap((text) => text.split('\n')));
  for (const hidden of hiddenCombinations(kinds)) {
    const visible = layoutText(glyphs, checkTime, hidden);
    for (const reason of visible.reasons) reasons.add(reason);
    for (const text of [...visible.texts, ...layoutText(glyphs, checkTime, hidden, true).texts]) {
      const lines = text.split('\n');
      const changed = lines.map((line) => !seen.has(line));
      if (changed.includes(true)) texts.push(lines.filter((_, i) => changed[i - 1] || changed[i] || changed[i + 1]).join('\n'));
      for (const line of lines) seen.add(line);
    }
  }
  return { texts, reasons };
}

const ATTACHMENT_NAMES = new Set(['EmbeddedFiles', 'Filespec', 'AF', 'EF']);
const FORM_NAMES = new Set(['AcroForm', 'XFA']);
const ACTIVE_NAMES = new Set([
  'JS', 'JavaScript', 'Launch', 'OpenAction', 'AA', 'RichMedia', 'Movie', 'Sound', '3D',
  'GoToR', 'GoToE', 'URI', 'SubmitForm', 'ImportData',
]);

/**
 * Inflate a stream that must be one zlib stream and nothing else. zlib stops quietly at the end of the compressed data,
 * so any bytes after it would never be read; only one end-of-line marker (counted by some writers) is allowed there.
 */
export function inflateWhole(data, maxOutputLength) {
  const { buffer, engine } = inflateSync(data, { maxOutputLength, info: true });
  const rest = data.subarray(engine.bytesWritten).toString('latin1');
  if (!['', '\n', '\r', '\r\n'].includes(rest)) {
    throw Object.assign(new Error('bytes after the end of the compressed stream'), { code: 'PDF_TRAILING_STREAM_DATA' });
  }
  return buffer;
}

/** Strict ASCII85 (PDF form): groups of five, `z` only between groups, one `~>` at the very end. Throws on anything else. */
export function decodeAscii85(data) {
  const text = data.toString('latin1').replace(/[\0\t\n\f\r ]+/g, (gap, at, all) => (all[at - 1] === '~' ? '?' : ''));
  if (!/^[!-uz]*~>$/.test(text)) throw new Error('not ASCII85');
  const out = Buffer.alloc(text.length * 4);
  let size = 0;
  for (let i = 0; i < text.length - 2;) {
    if (text[i] === 'z') { size += 4; i += 1; continue; } // four zero bytes
    const group = text.slice(i, Math.min(i + 5, text.length - 2));
    if (group.length === 1 || group.includes('z')) throw new Error('broken ASCII85 group');
    let value = 0;
    for (const ch of group.padEnd(5, 'u')) value = value * 85 + ch.charCodeAt(0) - 33;
    if (value > 0xffffffff) throw new Error('ASCII85 group too large');
    out.writeUInt32BE(value, size);
    size += group.length - 1;
    i += 5;
  }
  return out.subarray(0, size);
}

class PdfLimitError extends Error {
  constructor(code) { super(code); this.code = code; }
}

const isPdfWs = (ch) => ch === 0x00 || ch === 0x09 || ch === 0x0a || ch === 0x0c || ch === 0x0d || ch === 0x20;
const isPdfDelim = (ch) => ch === 0x28 || ch === 0x29 || ch === 0x3c || ch === 0x3e || ch === 0x5b || ch === 0x5d || ch === 0x7b || ch === 0x7d || ch === 0x2f || ch === 0x25;

// One pass, so an escaped backslash is never re-read as the start of another escape, and all three
// end-of-line forms (CRLF, lone CR, LF) are removed as line continuations.
function unescapePdfLiteral(raw) {
  return raw.replace(/\\(?:([0-7]{1,3})|(\r\n|\r|\n)|([\s\S]))/g, (_, octal, eol, ch) => {
    if (octal !== undefined) return String.fromCharCode(parseInt(octal, 8) & 255);
    if (eol !== undefined) return '';
    return ({ n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' })[ch] ?? ch;
  });
}

function decodePdfTextBytes(bytes) {
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    const body = Buffer.from(bytes.subarray(2, bytes.length - (bytes.length % 2)));
    body.swap16();
    return body.toString('utf16le');
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return bytes.subarray(2, bytes.length - (bytes.length % 2)).toString('utf16le');
  }
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return bytes.subarray(3).toString('utf8');
  }
  return bytes.toString('latin1').replace(/\u0000/g, '');
}

function decodePdfNameToken(rawName) {
  return rawName.replace(/#([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
}

class PdfReader {
  constructor(raw, pos, checkTime, maxDepth, { rawBytes = false, comments = null } = {}) {
    this.raw = raw;
    this.pos = pos;
    this.checkTime = checkTime;
    this.maxDepth = maxDepth;
    this.rawBytes = rawBytes;
    this.comments = comments;
  }

  skipWs() {
    const raw = this.raw;
    const len = raw.length;
    while (this.pos < len) {
      this.checkTime();
      const ch = raw.charCodeAt(this.pos);
      if (isPdfWs(ch)) { this.pos += 1; continue; }
      if (ch === 0x25) {
        const from = this.pos;
        while (this.pos < len && raw.charCodeAt(this.pos) !== 0x0a && raw.charCodeAt(this.pos) !== 0x0d) this.pos += 1;
        this.comments?.push(raw.slice(from, this.pos));
        continue;
      }
      break;
    }
  }

  readWord() {
    this.skipWs();
    const start = this.pos;
    while (this.pos < this.raw.length) {
      const ch = this.raw.charCodeAt(this.pos);
      if (isPdfWs(ch) || isPdfDelim(ch)) break;
      this.pos += 1;
    }
    return this.raw.slice(start, this.pos);
  }

  readLiteralString() {
    this.pos += 1;
    const start = this.pos;
    let depth = 1;
    while (this.pos < this.raw.length && depth > 0) {
      this.checkTime();
      const ch = this.raw.charCodeAt(this.pos);
      if (ch === 0x5c) { this.pos += 2; continue; }
      if (ch === 0x28) depth += 1;
      else if (ch === 0x29) depth -= 1;
      this.pos += 1;
    }
    if (depth !== 0) throw new PdfLimitError('pdf_malformed');
    const inner = this.raw.slice(start, this.pos - 1);
    const buf = Buffer.from(unescapePdfLiteral(inner), 'latin1');
    return this.rawBytes
      ? { type: 'string', value: buf.toString('latin1'), rawBytes: buf }
      : { type: 'string', value: decodePdfTextBytes(buf) };
  }

  readHexString() {
    this.pos += 1;
    const close = this.raw.indexOf('>', this.pos);
    if (close === -1) throw new PdfLimitError('pdf_malformed');
    const hex = this.raw.slice(this.pos, close).replace(/\s+/g, '');
    if (!/^[0-9a-fA-F]*$/.test(hex)) throw new PdfLimitError('pdf_malformed');
    this.pos = close + 1;
    const even = hex.length % 2 ? `${hex}0` : hex;
    const buf = Buffer.from(even, 'hex');
    return this.rawBytes
      ? { type: 'string', value: buf.toString('latin1'), rawBytes: buf }
      : { type: 'string', value: decodePdfTextBytes(buf) };
  }

  readName() {
    this.pos += 1;
    const start = this.pos;
    while (this.pos < this.raw.length) {
      const ch = this.raw.charCodeAt(this.pos);
      if (isPdfWs(ch) || isPdfDelim(ch)) break;
      this.pos += 1;
    }
    return { type: 'name', value: decodePdfNameToken(this.raw.slice(start, this.pos)) };
  }

  readValue(depth = 0) {
    if (depth > this.maxDepth) throw new PdfLimitError('pdf_malformed');
    this.checkTime();
    this.skipWs();
    if (this.pos >= this.raw.length) throw new PdfLimitError('pdf_malformed');
    const ch = this.raw.charCodeAt(this.pos);
    if (ch === 0x3c && this.raw.charCodeAt(this.pos + 1) === 0x3c) {
      this.pos += 2;
      const entries = new Map();
      while (true) {
        this.skipWs();
        if (this.pos >= this.raw.length) throw new PdfLimitError('pdf_malformed');
        if (this.raw.charCodeAt(this.pos) === 0x3e && this.raw.charCodeAt(this.pos + 1) === 0x3e) {
          this.pos += 2;
          return { type: 'dict', entries };
        }
        if (this.raw.charCodeAt(this.pos) !== 0x2f) throw new PdfLimitError('pdf_malformed');
        const entryName = this.readName().value;
        if (entries.has(entryName)) throw new PdfLimitError('pdf_duplicate_dict_entry');
        entries.set(entryName, this.readValue(depth + 1));
      }
    }
    if (ch === 0x5b) {
      this.pos += 1;
      const items = [];
      while (true) {
        this.skipWs();
        if (this.pos >= this.raw.length) throw new PdfLimitError('pdf_malformed');
        if (this.raw.charCodeAt(this.pos) === 0x5d) {
          this.pos += 1;
          return { type: 'array', items };
        }
        items.push(this.readValue(depth + 1));
      }
    }
    if (ch === 0x28) return this.readLiteralString();
    if (ch === 0x3c) return this.readHexString();
    if (ch === 0x2f) return this.readName();
    const word = this.readWord();
    if (!word) throw new PdfLimitError('pdf_malformed');
    if (word === 'true') return { type: 'bool', value: true };
    if (word === 'false') return { type: 'bool', value: false };
    if (word === 'null') return { type: 'null', value: null };
    if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(word)) {
      const n = Number(word);
      if (/^\d+$/.test(word)) {
        const saved = this.pos;
        const genWord = this.readWord();
        if (/^\d+$/.test(genWord)) {
          const rWord = this.readWord();
          if (rWord === 'R') return { type: 'ref', num: Number(word), gen: Number(genWord) };
        }
        this.pos = saved;
      }
      return { type: 'number', value: n };
    }
    return { type: 'keyword', value: word };
  }
}

const joinBroken = (text) => text.replace(/[\t\n\f\r]+/g, '');

function collectNodeStrings(node, out, checkTime) {
  if (!node) return;
  checkTime();
  if (node.type === 'string' || node.type === 'name' || node.type === 'keyword') { out.push(node.value); return; }
  if (node.type === 'array') { for (const item of node.items) collectNodeStrings(item, out, checkTime); return; }
  if (node.type === 'dict') {
    for (const [name, val] of node.entries) {
      out.push(name);
      collectNodeStrings(val, out, checkTime);
    }
  }
}

// Content-stream strings that are not drawn (for example /ActualText) still travel with the file.
function collectContentStrings(node, out) {
  if (node.type === 'string') out.push(decodePdfTextBytes(node.rawBytes));
  else if (node.type === 'name') out.push(node.value);
  else if (node.type === 'array') for (const item of node.items) collectContentStrings(item, out);
  else if (node.type === 'dict') for (const val of node.entries.values()) collectContentStrings(val, out);
}

function collectNodeFlags(node, flags, checkTime) {
  if (!node) return;
  checkTime();
  if (node.type === 'array') { for (const item of node.items) collectNodeFlags(item, flags, checkTime); return; }
  if (node.type !== 'dict') return;
  const e = node.entries;
  if (e.has('Encrypt')) flags.add('pdf_encrypted');
  for (const name of e.keys()) {
    if (ATTACHMENT_NAMES.has(name)) flags.add('pdf_contains_attachments');
    if (FORM_NAMES.has(name)) flags.add('pdf_contains_forms');
    if (ACTIVE_NAMES.has(name)) flags.add('pdf_active_or_embedded_content');
    if (name === 'ImageMask') flags.add('pdf_contains_images');
  }
  const typeVal = e.get('Type');
  if (typeVal?.type === 'name') {
    if (typeVal.value === 'EmbeddedFile' || typeVal.value === 'Filespec') flags.add('pdf_contains_attachments');
    if (typeVal.value === 'ObjStm') flags.add('pdf_unsupported_object_stream');
    if (typeVal.value === 'XRef') flags.add('pdf_unsupported_xref_stream');
  }
  const subVal = e.get('Subtype');
  if (subVal?.type === 'name') {
    if (subVal.value === 'Image') flags.add('pdf_contains_images');
    if (subVal.value === 'Form') flags.add('pdf_contains_form_xobject');
    if (subVal.value === 'Widget') flags.add('pdf_contains_forms');
    if (subVal.value === 'FileAttachment') flags.add('pdf_contains_attachments');
  }
  for (const v of e.values()) collectNodeFlags(v, flags, checkTime);
}

const FULL_PLANE = [-Infinity, -Infinity, Infinity, Infinity];
const SPACE_SIZES = { DeviceGray: 1, CalGray: 1, DeviceRGB: 3, CalRGB: 3, DeviceCMYK: 4 };
const BLACK = { rgb: [0, 0, 0], kind: '' };
const isNear = (a, b) => a.every((v, i) => Math.abs(v - b[i]) <= 0.1);

/** A plain colour as { rgb }, or one of a space not read here (spot, indexed, pattern) as its own `kind` of doubt. */
function readColour(size, values, spaceName = '') {
  if (size === values.length && values.every((v) => typeof v === 'number')) {
    if (size === 1) return { rgb: [values[0], values[0], values[0]], kind: '' };
    if (size === 3) return { rgb: values, kind: '' };
    if (size === 4) return { rgb: values.slice(0, 3).map((v) => 1 - Math.min(1, v + values[3])), kind: '' };
  }
  return { rgb: null, kind: `colour:${spaceName}:${values.join(',')}` };
}
const COLOUR_OPS = { g: ['fill', 1], rg: ['fill', 3], k: ['fill', 4], G: ['stroke', 1], RG: ['stroke', 3], K: ['stroke', 4] };
const PATH_POINTS = { m: 1, l: 1, v: 2, y: 2, c: 3 };
const FILL_OPS = new Set(['f', 'F', 'f*', 'B', 'B*', 'b', 'b*']);
const PAINT_OPS = new Set([...FILL_OPS, 'S', 's', 'n']);

const TEXT_STATE_OPS = { Tc: 'charSpace', Tw: 'wordSpace', Tz: 'scale', TL: 'leading', Ts: 'rise', Tr: 'mode' };

function extractPageContentText(streamText, { fonts: pageFonts, extGStates: pageExtGStates, colourSpaces, box: pageBox }, checkTime, hidden) {
  const reader = new PdfReader(streamText, 0, checkTime, 8, { rawBytes: true, comments: hidden });
  const stack = [];
  const stateStack = [];
  const pieces = [];
  const glyphs = [];
  const reasons = new Set();
  let state = { font: null, size: 0, charSpace: 0, wordSpace: 0, scale: 100, leading: 0, rise: 0, mode: 0, ctm: IDENTITY,
    fill: BLACK, stroke: BLACK, fillSpace: 'DeviceGray', strokeSpace: 'DeviceGray', fillAlpha: 1, strokeAlpha: 1, masked: false,
    clip: FULL_PLANE, clipKind: '' };
  const fills = []; // painted areas so far: [bounding box, colour]
  let path = { points: [], curved: false, clip: false };
  let clipCount = 0;
  let textClip = false;
  let inText = false;
  let tm = IDENTITY;
  let lineMatrix = IDENTITY;
  let positionUnsure = false; // Q inside a text object: readers disagree on whether it also restores the text position

  const place = (matrix) => { tm = matrix; lineMatrix = matrix; };
  const nextLine = (tx, ty) => {
    if (positionUnsure) reasons.add('pdf_ambiguous_text_position');
    place(matMul([1, 0, 0, 1, tx, ty], lineMatrix));
  };
  const advance = (tx) => { tm = matMul([1, 0, 0, 1, tx, 0], tm); };
  const numbers = (count) => {
    if (stack.length !== count || stack.some((n) => n.type !== 'number')) { reasons.add('pdf_malformed'); return null; }
    return stack.map((n) => n.value);
  };

  // Is the path one upright rectangle on the page?
  const isPlainRect = () => {
    let { points } = path;
    if (points.length === 5 && points[4][0] === points[0][0] && points[4][1] === points[0][1]) points = points.slice(0, 4);
    if (path.curved || points.length !== 4) return false;
    const flat = points.map((p, i) => {
      const next = points[(i + 1) % 4];
      return (Math.abs(p[0] - next[0]) < 0.01 ? 'v' : '') + (Math.abs(p[1] - next[1]) < 0.01 ? 'h' : '');
    }).join('');
    return flat === 'vhvh' || flat === 'hvhv';
  };
  const endPath = (filled) => {
    const box = path.points.length ? boxOf(path.points) : null;
    if (box && filled) {
      for (const g of glyphs) if (!g.marks.includes('covered') && inBox(box, g.middle)) g.marks.push('covered');
      fills.push([box, state.fill.rgb]);
    }
    if (path.clip) {
      state = { ...state, clip: overlapBox(state.clip, box ?? [0, 0, 0, 0]) };
      if (!isPlainRect()) { clipCount += 1; state.clipKind = `clip:${clipCount}`; }
    }
    path = { points: [], curved: false, clip: false };
  };

  // Reasons to doubt that a glyph can be seen. None refuses the file: the text is also screened without these glyphs.
  const doubts = (corners, middle) => {
    const marks = new Set();
    if (corners.some((p) => !inBox(pageBox, p))) marks.add('off_page');
    if (corners.some((p) => !inBox(state.clip, p))) marks.add('clipped');
    if (state.clipKind) marks.add(state.clipKind);
    const inks = [];
    if (![1, 5].includes(state.mode)) inks.push([state.fill, state.fillAlpha]);
    if ([1, 2, 5, 6].includes(state.mode)) inks.push([state.stroke, state.strokeAlpha]);
    for (const [{ rgb, kind }, alpha] of inks) {
      if (kind) marks.add(kind);
      if (alpha < 0.2 || state.masked) marks.add('transparent');
      if (rgb && Math.min(...rgb) >= 0.85) marks.add('white');
      if (rgb && fills.some(([box, colour]) => colour && isNear(colour, rgb) && inBox(box, middle))) marks.add('same_as_fill');
    }
    return [...marks];
  };

  const showString = (node) => {
    const bytes = node.rawBytes ?? Buffer.from(node.value || '', 'latin1');
    const decoded = decodePageString(bytes, state.font?.encoding);
    if (!decoded.ok) { reasons.add('pdf_custom_font_encoding'); return ''; }
    if (!inText) reasons.add('pdf_invalid_text_op');
    if (positionUnsure) reasons.add('pdf_ambiguous_text_position');
    const hScale = state.scale / 100;
    for (let i = 0; i < bytes.length; i += 1) {
      checkTime();
      const raw = decoded.text[i];
      if (raw === '\t' || raw === '\n' || raw === '\r') { advance(state.charSpace * hScale); continue; } // draws nothing
      const ch = raw === '\u00a0' ? ' ' : raw;
      const width = state.font.widthOf(bytes[i], raw);
      if (width === null) { reasons.add('pdf_unknown_font_metrics'); continue; }
      const m = matMul([state.size * hScale, 0, 0, state.size, 0, state.rise], matMul(tm, state.ctm));
      const em = Math.hypot(m[0], m[1]);
      const height = Math.hypot(m[2], m[3]);
      if (ch !== ' ') {
        if (!(em >= MIN_TEXT_POINTS && height >= MIN_TEXT_POINTS)) reasons.add('pdf_illegible_text');
        if (state.mode === 3 || state.mode === 7) reasons.add('pdf_invisible_text');
      }
      const w = width / 1000;
      const middle = mapPoint(m, w / 2, 0.25);
      const corners = [mapPoint(m, w * 0.1, 0.05), mapPoint(m, w * 0.9, 0.05), mapPoint(m, w * 0.1, 0.45), mapPoint(m, w * 0.9, 0.45)];
      if (state.mode >= 4) textClip = true;
      glyphs.push({ ch, x: m[4], y: m[5], angle: Math.atan2(m[1], m[0]), em, height, advance: w * em, middle, marks: doubts(corners, middle) });
      advance(((width / 1000) * state.size + state.charSpace + (bytes[i] === 0x20 ? state.wordSpace : 0)) * hScale);
    }
    return decoded.text;
  };

  const runOperator = (op) => {
    if (op === 'Do') { reasons.add('pdf_unread_xobject'); return; }
    if (op === 'q') { stateStack.push({ ...state, tm }); return; }
    if (op === 'Q') {
      if (stateStack.length === 0) { reasons.add('pdf_malformed'); state = { ...state, font: null }; return; }
      const { tm: savedTm, ...saved } = stateStack.pop();
      if (inText && savedTm !== tm) positionUnsure = true;
      state = saved;
      return;
    }
    if (op === 'BT' || op === 'ET') {
      if (inText === (op === 'BT')) reasons.add('pdf_malformed');
      inText = op === 'BT';
      if (inText) { place(IDENTITY); positionUnsure = false; }
      else if (textClip) { clipCount += 1; state = { ...state, clipKind: `clip:${clipCount}` }; textClip = false; }
      return;
    }
    if (Object.hasOwn(PATH_POINTS, op)) {
      const n = numbers(PATH_POINTS[op] * 2);
      if (!n) return;
      for (let i = 0; i < n.length; i += 2) path.points.push(mapPoint(state.ctm, n[i], n[i + 1]));
      if (n.length > 2) path.curved = true;
      return;
    }
    if (op === 're') {
      const n = numbers(4);
      if (!n) return;
      const [x, y, w, h] = n;
      for (const [px, py] of [[x, y], [x + w, y], [x + w, y + h], [x, y + h]]) path.points.push(mapPoint(state.ctm, px, py));
      return;
    }
    if (op === 'W' || op === 'W*') { path.clip = true; return; }
    if (PAINT_OPS.has(op)) { endPath(FILL_OPS.has(op)); return; }
    if (op === 'sh') { // paints the whole clip area
      for (const g of glyphs) if (!g.marks.includes('covered') && inBox(state.clip, g.middle)) g.marks.push('covered');
      return;
    }
    if (Object.hasOwn(COLOUR_OPS, op)) {
      const [use, size] = COLOUR_OPS[op];
      const n = numbers(size);
      if (n) state = { ...state, [use]: readColour(size, n), [`${use}Space`]: ['', 'DeviceGray', '', 'DeviceRGB', 'DeviceCMYK'][size] };
      return;
    }
    if (op === 'cs' || op === 'CS') {
      const use = op === 'cs' ? 'fill' : 'stroke';
      const name = stack.at(-1)?.type === 'name' ? stack.at(-1).value : '';
      const plain = SPACE_SIZES[name] ?? colourSpaces.get(name);
      state = { ...state, [`${use}Space`]: name, [use]: plain ? BLACK : readColour(0, ['initial'], name) };
      return;
    }
    if (['sc', 'scn', 'SC', 'SCN'].includes(op)) {
      const use = op[0] === 's' ? 'fill' : 'stroke';
      const name = state[`${use}Space`];
      state = { ...state, [use]: readColour(SPACE_SIZES[name] ?? colourSpaces.get(name) ?? 0, stack.map((n) => n.value), name) };
      return;
    }
    if (op === 'cm' || op === 'Tm') {
      const m = numbers(6);
      if (!m) return;
      if (op === 'cm') state = { ...state, ctm: matMul(m, state.ctm) };
      else { place(m); positionUnsure = false; }
      return;
    }
    if (Object.hasOwn(TEXT_STATE_OPS, op)) {
      const n = numbers(1);
      if (n) state = { ...state, [TEXT_STATE_OPS[op]]: n[0] };
      return;
    }
    if (op === 'Td' || op === 'TD') {
      const n = numbers(2);
      if (!n) return;
      if (op === 'TD') state = { ...state, leading: -n[1] };
      nextLine(n[0], n[1]);
      return;
    }
    if (op === 'T*') { nextLine(0, -state.leading); return; }
    if (op === 'Tf') {
      const [fontNode, sizeNode] = stack.slice(-2);
      const font = fontNode?.type === 'name' ? (pageFonts.get(fontNode.value) ?? null) : null;
      if (!font) reasons.add('pdf_custom_font_encoding');
      if (stack.length !== 2 || sizeNode.type !== 'number') { reasons.add('pdf_malformed'); state = { ...state, font: null }; return; }
      state = { ...state, font, size: sizeNode.value };
      return;
    }
    if (op === 'gs') {
      const gsNode = stack[stack.length - 1];
      const gs = gsNode?.type === 'name' ? pageExtGStates.get(gsNode.value) : null;
      if (!gs || gs.invalid) { reasons.add('pdf_malformed'); state = { ...state, font: null }; }
      else if (gs.hasFont) { reasons.add('pdf_custom_font_encoding'); state = { ...state, font: null }; }
      else state = { ...state, ...gs.look };
      return;
    }
    if (op === 'Tj' || op === "'") {
      if (stack.length !== 1 || stack[0].type !== 'string') { reasons.add('pdf_invalid_text_op'); return; }
      if (op === "'") nextLine(0, -state.leading);
      pieces.push(showString(stack[0]));
      return;
    }
    if (op === '"') {
      if (stack.length !== 3 || stack[0].type !== 'number' || stack[1].type !== 'number' || stack[2].type !== 'string') {
        reasons.add('pdf_invalid_text_op');
        return;
      }
      state = { ...state, wordSpace: stack[0].value, charSpace: stack[1].value };
      nextLine(0, -state.leading);
      pieces.push(showString(stack[2]));
      return;
    }
    if (op === 'TJ') {
      if (stack.length !== 1 || stack[0].type !== 'array') { reasons.add('pdf_invalid_text_op'); return; }
      let word = '';
      for (const item of stack[0].items) {
        if (item.type === 'string') word += showString(item);
        else if (item.type === 'number') {
          if (item.value < -150) word += ' ';
          advance((-item.value / 1000) * state.size * (state.scale / 100));
        } else { reasons.add('pdf_invalid_text_op'); return; }
      }
      pieces.push(word);
    }
  };

  try {
    while (true) {
      checkTime();
      reader.skipWs();
      if (reader.pos >= streamText.length) break;
      const val = reader.readValue(0);
      if (val.type !== 'keyword') {
        collectContentStrings(val, hidden);
        stack.push(val);
        if (stack.length > 256) stack.shift();
        continue;
      }
      if (val.value === 'BI') { reasons.add('pdf_contains_images'); break; }
      if (val.value === 'q' && stateStack.length >= 64) { reasons.add('pdf_malformed'); break; }
      runOperator(val.value);
      stack.length = 0;
    }
  } catch (err) {
    if (err instanceof PdfLimitError && err.code === 'pdf_parse_timeout') throw err;
    reasons.add('pdf_malformed');
  }
  const layout = readPageLayout(glyphs, checkTime);
  for (const reason of layout.reasons) reasons.add(reason);
  return { pieces, layoutTexts: layout.texts, reasons };
}

export function scanPdfDocument(buf, userLimits = {}) {
  const limits = { ...DEFAULT_PDF_LIMITS, ...userLimits };
  const deadline = Date.now() + limits.maxParseMs;
  const checkTime = () => {
    if (Date.now() > deadline) throw new PdfLimitError('pdf_parse_timeout');
  };
  const fatal = (code) => ({ ok: false, fatalOpaque: true, texts: [], reasons: [code] });

  if (!Buffer.isBuffer(buf) || buf.length === 0) return fatal('pdf_malformed');
  if (buf.length > limits.maxBytes) return fatal('pdf_oversized');

  try {
    checkTime();
    const raw = buf.toString('latin1');
    if (!/^%PDF-(?:1\.[0-7]|2\.0)[\r\n]/.test(raw)) return fatal('pdf_malformed');

    const eofMatches = raw.match(/%%EOF/g) || [];
    if (eofMatches.length === 0) return fatal('pdf_malformed');
    if (eofMatches.length > 1) return fatal('pdf_incremental_update');
    if (!/%%EOF\s*$/.test(raw)) return fatal('pdf_malformed');

    const startxrefMatch = /startxref\s+(\d+)\s+%%EOF\s*$/.exec(raw);
    if (!startxrefMatch) return fatal('pdf_malformed');
    const xrefOffset = Number(startxrefMatch[1]);
    if (!Number.isInteger(xrefOffset) || xrefOffset < 0 || xrefOffset >= raw.length) return fatal('pdf_malformed');
    if (!/^xref[\r\n ]/.test(raw.slice(xrefOffset, xrefOffset + 10))) return fatal('pdf_unsupported_xref_stream');

    const pos = xrefOffset + 4;
    const inUse = new Map();
    const trailerIdx = raw.indexOf('trailer', pos);
    if (trailerIdx === -1) return fatal('pdf_malformed');
    const xrefLines = raw.slice(pos, trailerIdx).split(/\r\n|\n|\r/).filter((l) => l.length > 0);
    let li = 0;
    while (li < xrefLines.length) {
      checkTime();
      const hdr = /^(\d+)\s+(\d+)\s*$/.exec(xrefLines[li]);
      if (!hdr) return fatal('pdf_malformed');
      const firstObj = Number(hdr[1]);
      const count = Number(hdr[2]);
      if (count > limits.maxObjects || inUse.size + count > limits.maxObjects * 2) return fatal('pdf_too_many_objects');
      li += 1;
      for (let k = 0; k < count; k += 1) {
        checkTime();
        if (li >= xrefLines.length) return fatal('pdf_malformed');
        const entry = /^(\d{10}) (\d{5}) ([nf]) ?$/.exec(xrefLines[li]);
        if (!entry) return fatal('pdf_malformed');
        li += 1;
        if (entry[3] === 'n') {
          const objNum = firstObj + k;
          if (inUse.has(objNum)) return fatal('pdf_malformed');
          inUse.set(objNum, { offset: Number(entry[1]), gen: Number(entry[2]) });
          if (inUse.size > limits.maxObjects) return fatal('pdf_too_many_objects');
        }
      }
    }

    const hidden = []; // comments and undrawn strings: screened for patient details and secrets
    const trailerReader = new PdfReader(raw, trailerIdx + 7, checkTime, limits.maxDepth, { comments: hidden });
    const trailer = trailerReader.readValue(0);
    const covered = [[xrefOffset, trailerReader.pos]];
    const source = [raw.slice(trailerIdx, trailerReader.pos)]; // dictionary and content bytes, screened as written
    if (trailer.type !== 'dict') return fatal('pdf_malformed');
    if (trailer.entries.has('Prev')) return fatal('pdf_incremental_update');
    if (trailer.entries.has('XRefStm')) return fatal('pdf_unsupported_xref_stream');
    if (trailer.entries.has('Encrypt')) return fatal('pdf_encrypted');
    const rootRef = trailer.entries.get('Root');
    if (!rootRef || rootRef.type !== 'ref') return fatal('pdf_malformed');

    const objects = new Map();
    const streamRanges = [];
    for (const [objNum, info] of inUse) {
      checkTime();
      if (info.offset < 0 || info.offset >= raw.length) return fatal('pdf_malformed');
      const r = new PdfReader(raw, info.offset, checkTime, limits.maxDepth, { comments: hidden });
      if (Number(r.readWord()) !== objNum || Number(r.readWord()) !== info.gen || r.readWord() !== 'obj') {
        return fatal('pdf_malformed');
      }
      const value = r.readValue(0);
      r.skipWs();
      let streamRaw = null;
      if (raw.slice(r.pos, r.pos + 6) === 'stream') {
        if (value.type !== 'dict') return fatal('pdf_malformed');
        let sPos = r.pos + 6;
        if (raw[sPos] === '\r' && raw[sPos + 1] === '\n') sPos += 2;
        else if (raw[sPos] === '\n' || raw[sPos] === '\r') sPos += 1;
        else return fatal('pdf_malformed');
        const endIdx = raw.indexOf('endstream', sPos);
        if (endIdx === -1) return fatal('pdf_truncated_stream');
        streamRaw = { start: sPos, end: endIdx };
        r.pos = endIdx + 9;
        r.skipWs();
        streamRanges.push([sPos, endIdx]);
      }
      if (r.readWord() !== 'endobj') return fatal('pdf_malformed');
      covered.push([info.offset, r.pos]);
      source.push(raw.slice(info.offset, streamRaw ? streamRaw.start : r.pos));
      objects.set(objNum, { num: objNum, gen: info.gen, value, streamRaw, decoded: null });
    }

    const isInStream = (idx) => streamRanges.some(([s, e]) => idx >= s && idx < e);
    // Leading run excludes end-of-line bytes: `\s*` here was quadratic on a long run of newlines.
    const objDeclRe = /(?:^|[\r\n])[ \t\f\0]*(\d+)\s+(\d+)\s+obj\b/g;
    let dm;
    while ((dm = objDeclRe.exec(raw)) !== null) {
      checkTime();
      if (isInStream(dm.index)) continue;
      if (!inUse.has(Number(dm[1]))) return fatal('pdf_unreferenced_objects');
    }

    // Bytes outside every object, the xref table and the trailer may hold only comments and startxref.
    let gapStart = 0;
    const gaps = [];
    for (const [start, end] of covered.sort((x, y) => x[0] - y[0])) {
      if (start > gapStart) gaps.push(raw.slice(gapStart, start));
      gapStart = Math.max(gapStart, end);
    }
    gaps.push(raw.slice(gapStart));
    const gapText = gaps.join('\n');
    hidden.push(...(gapText.match(/%[^\r\n]*/g) || []));
    const strayBytes = gapText.replace(/%[^\r\n]*/g, '').replace(/startxref\s+\d+/g, '');
    const hasStrayBytes = /[^\0\t\n\f\r ]/.test(strayBytes);
    if (hasStrayBytes) hidden.push(strayBytes);

    const lookupRefObject = (ref) => {
      if (!ref || ref.type !== 'ref') return null;
      const obj = objects.get(ref.num);
      if (!obj || obj.gen !== ref.gen) return null;
      return obj;
    };
    const validateAllRefs = (node) => {
      if (!node) return;
      checkTime();
      if (node.type === 'ref') {
        if (!lookupRefObject(node)) throw new PdfLimitError('pdf_malformed');
        return;
      }
      if (node.type === 'array') {
        for (const item of node.items) validateAllRefs(item);
        return;
      }
      if (node.type === 'dict') {
        for (const val of node.entries.values()) validateAllRefs(val);
      }
    };
    validateAllRefs(trailer);
    for (const obj of objects.values()) validateAllRefs(obj.value);

    const resolveRef = (node) => {
      if (!node || node.type !== 'ref') return node;
      const obj = lookupRefObject(node);
      if (!obj) throw new PdfLimitError('pdf_malformed');
      return obj.value;
    };

    let totalInflated = 0;
    const decodeObjectStream = (obj) => {
      if (!obj.streamRaw) return null;
      if (obj.decoded !== null) return obj.decoded;
      const dict = obj.value.entries;
      const lenNode = resolveRef(dict.get('Length'));
      if (!lenNode || lenNode.type !== 'number' || !Number.isInteger(lenNode.value) || lenNode.value < 0) {
        throw new PdfLimitError('pdf_malformed');
      }
      const sStart = obj.streamRaw.start;
      const sEnd = sStart + lenNode.value;
      if (sEnd > raw.length) throw new PdfLimitError('pdf_truncated_stream');
      if (!/^(?:\r\n|\n|\r)?endstream\b/.test(raw.slice(sEnd, sEnd + 16))) throw new PdfLimitError('pdf_malformed');
      if (sEnd > obj.streamRaw.end) throw new PdfLimitError('pdf_malformed'); // the object was read as ending earlier
      if (dict.has('F') || dict.has('FFilter')) throw new PdfLimitError('pdf_external_stream'); // data kept in another file
      if (dict.has('DecodeParms')) {
        const dp = resolveRef(dict.get('DecodeParms'));
        if (dp && dp.type !== 'null' && !(dp.type === 'dict' && dp.entries.size === 0)) {
          throw new PdfLimitError('pdf_unsupported_decode_parms');
        }
      }
      const filterNode = resolveRef(dict.get('Filter'));
      let filters = [];
      if (filterNode) {
        if (filterNode.type === 'name') filters = [filterNode.value];
        else if (filterNode.type === 'array' && filterNode.items.every((i) => i.type === 'name')) {
          filters = filterNode.items.map((i) => i.value);
        } else throw new PdfLimitError('pdf_unsupported_stream_filter');
      }
      let data = Buffer.from(raw.slice(sStart, sEnd), 'latin1');
      if (['ASCII85Decode', 'A85'].includes(filters[0])) {
        try { data = decodeAscii85(data); } catch { throw new PdfLimitError('pdf_stream_not_decodable'); }
        if (data.length > limits.maxInflateBytes) throw new PdfLimitError('pdf_decompression_limit');
        filters = filters.slice(1);
      }
      if (filters.length > 1 || (filters.length === 1 && !['FlateDecode', 'Fl'].includes(filters[0]))) {
        throw new PdfLimitError('pdf_unsupported_stream_filter');
      }
      if (filters.length === 1) {
        const remaining = limits.maxTotalInflateBytes - totalInflated;
        if (remaining <= 0) throw new PdfLimitError('pdf_decompression_limit');
        const cap = Math.min(limits.maxInflateBytes, remaining);
        try {
          data = inflateWhole(data, cap);
        } catch (err) {
          if (err?.code === 'ERR_BUFFER_TOO_LARGE' || /cannot create a buffer|output length/i.test(err?.message || '')) {
            throw new PdfLimitError('pdf_decompression_limit');
          }
          if (err?.code === 'PDF_TRAILING_STREAM_DATA') throw new PdfLimitError('pdf_trailing_stream_data');
          throw new PdfLimitError('pdf_stream_not_decodable');
        }
        totalInflated += data.length;
      } else {
        totalInflated += data.length;
        if (totalInflated > limits.maxTotalInflateBytes) throw new PdfLimitError('pdf_decompression_limit');
      }
      obj.decoded = data;
      return data;
    };

    const flags = new Set();
    const texts = [];
    if (hasStrayBytes) flags.add('pdf_malformed');
    collectNodeStrings(trailer, texts, checkTime);
    for (const obj of objects.values()) {
      checkTime();
      collectNodeStrings(obj.value, texts, checkTime);
      collectNodeFlags(obj.value, flags, checkTime);
    }

    if (flags.has('pdf_encrypted')) return fatal('pdf_encrypted');
    if (flags.has('pdf_unsupported_object_stream')) return fatal('pdf_unsupported_object_stream');
    if (flags.has('pdf_unsupported_xref_stream')) return fatal('pdf_unsupported_xref_stream');

    const validateFont = (fontNode) => {
      const fd = resolveRef(fontNode);
      if (!fd || fd.type !== 'dict') { flags.add('pdf_glyph_encoded_fonts'); return null; }
      const sub = resolveRef(fd.entries.get('Subtype'));
      if (!sub || sub.type !== 'name' || !ALLOWED_SIMPLE_FONT_SUBTYPES.has(sub.value)) {
        flags.add('pdf_glyph_encoded_fonts');
        return null;
      }
      const base = resolveRef(fd.entries.get('BaseFont'));
      if (base?.type === 'name' && DISALLOWED_BASE_FONTS.has(base.value)) {
        flags.add('pdf_glyph_encoded_fonts');
        return null;
      }
      if (fd.entries.has('ToUnicode')) { flags.add('pdf_custom_font_encoding'); return null; }
      if (fd.entries.has('FontDescriptor')) {
        const desc = resolveRef(fd.entries.get('FontDescriptor'));
        if (!desc || desc.type !== 'dict') { flags.add('pdf_custom_font_encoding'); return null; }
        // Embedded font programs cannot be verified against the declared encoding without a validated ToUnicode CMap/program parser.
        if (desc.entries.has('FontFile') || desc.entries.has('FontFile2') || desc.entries.has('FontFile3')) {
          flags.add('pdf_custom_font_encoding');
          return null;
        }
      }
      if (fd.entries.has('FontFile') || fd.entries.has('FontFile2') || fd.entries.has('FontFile3')) {
        flags.add('pdf_custom_font_encoding');
        return null;
      }
      if (!fd.entries.has('Encoding')) { flags.add('pdf_custom_font_encoding'); return null; }
      const enc = resolveRef(fd.entries.get('Encoding'));
      if (!enc || enc.type !== 'name' || !ALLOWED_FONT_ENCODINGS.has(enc.value)) {
        flags.add('pdf_custom_font_encoding');
        return null;
      }
      return enc.value;
    };

    // Advance width of a drawn code, or null when it is not known for sure: a non-standard font without /Widths, a
    // standard font whose /Widths disagree with its real metrics (readers differ on which wins), or an absurd width.
    const fontWidths = (fd) => {
      const standard = standardWidthOf(resolveRef(fd.entries.get('BaseFont'))?.value);
      const list = resolveRef(fd.entries.get('Widths'));
      const first = resolveRef(fd.entries.get('FirstChar'));
      const declared = list?.type === 'array' && first?.type === 'number' ? list.items.map(resolveRef) : null;
      if (fd.entries.has('Widths') && !declared) return () => null;
      return (code, ch) => {
        const node = declared?.[code - first.value];
        if (node && node.type !== 'number') return null;
        if (standard) return node && Math.abs(node.value - standard(ch)) > 50 ? null : standard(ch);
        return node && node.value >= 100 && node.value <= 1500 ? node.value : null;
      };
    };

    for (const obj of objects.values()) {
      checkTime();
      if (obj.value.type === 'dict' && obj.value.entries.get('Type')?.value === 'Font') validateFont(obj.value);
    }

    const catalog = resolveRef(rootRef);
    if (!catalog || catalog.type !== 'dict' || catalog.entries.get('Type')?.value !== 'Catalog') return fatal('pdf_malformed');
    const pagesRef = catalog.entries.get('Pages');
    if (!pagesRef || pagesRef.type !== 'ref') return fatal('pdf_malformed');
    const pagesRoot = resolveRef(pagesRef);
    if (!pagesRoot || pagesRoot.type !== 'dict' || pagesRoot.entries.get('Type')?.value !== 'Pages') return fatal('pdf_malformed');
    const declaredCount = resolveRef(pagesRoot.entries.get('Count'));
    if (!declaredCount || declaredCount.type !== 'number' || !Number.isInteger(declaredCount.value)) return fatal('pdf_malformed');

    const leafPages = [];
    const seenPageTreeIds = new Set();
    // The visible part of a page: CropBox within MediaBox, both inheritable.
    const readBox = (node) => {
      const list = resolveRef(node);
      const n = list?.type === 'array' ? list.items.map(resolveRef) : [];
      if (n.length !== 4 || n.some((v) => v?.type !== 'number')) throw new PdfLimitError('pdf_malformed');
      return boxOf([[n[0].value, n[1].value], [n[2].value, n[3].value]]);
    };
    const walkPages = (nodeRef, inheritedResources, inheritedBoxes, depth) => {
      checkTime();
      const nodeObj = lookupRefObject(nodeRef);
      if (!nodeObj || depth > limits.maxDepth || seenPageTreeIds.has(nodeObj.num)) throw new PdfLimitError('pdf_malformed');
      seenPageTreeIds.add(nodeObj.num);
      const node = nodeObj.value;
      if (!node || node.type !== 'dict') throw new PdfLimitError('pdf_malformed');
      const resources = resolveRef(node.entries.get('Resources')) ?? inheritedResources;
      const boxes = ['MediaBox', 'CropBox'].map((name, i) => node.entries.get(name) ?? inheritedBoxes[i]);
      const typeName = node.entries.get('Type')?.value;
      if (typeName === 'Pages') {
        const kids = resolveRef(node.entries.get('Kids'));
        if (!kids || kids.type !== 'array') throw new PdfLimitError('pdf_malformed');
        for (const kid of kids.items) {
          if (kid.type !== 'ref') throw new PdfLimitError('pdf_malformed');
          walkPages(kid, resources, boxes, depth + 1);
        }
      } else if (typeName === 'Page') {
        const media = readBox(boxes[0]);
        leafPages.push({ nodeId: nodeObj.num, node, resources, box: boxes[1] ? overlapBox(media, readBox(boxes[1])) : media });
        if (leafPages.length > limits.maxPages) throw new PdfLimitError('pdf_too_many_pages');
      } else {
        throw new PdfLimitError('pdf_malformed');
      }
    };
    walkPages(pagesRef, null, [], 0);

    if (leafPages.length === 0) return fatal('pdf_no_pages');
    if (leafPages.length !== declaredCount.value) return fatal('pdf_malformed');

    for (const [objNum, obj] of objects) {
      if (obj.value.type === 'dict' && obj.value.entries.get('Type')?.value === 'Page' && !seenPageTreeIds.has(objNum)) {
        return fatal('pdf_unlinked_page');
      }
    }

    for (const page of leafPages) {
      checkTime();
      const annots = resolveRef(page.node.entries.get('Annots'));
      if (annots && annots.type === 'array' && annots.items.length > 0) {
        for (const aRef of annots.items) {
          const a = resolveRef(aRef);
          const sub = a?.type === 'dict' ? a.entries.get('Subtype')?.value : null;
          if (sub === 'Widget') flags.add('pdf_contains_forms');
          else if (sub === 'FileAttachment') flags.add('pdf_contains_attachments');
          else flags.add('pdf_contains_annotations');
        }
      }
      if (page.resources && page.resources.type === 'dict') {
        const xobjs = resolveRef(page.resources.entries.get('XObject'));
        if (xobjs && xobjs.type === 'dict' && xobjs.entries.size > 0) {
          for (const xoRef of xobjs.entries.values()) {
            const xo = resolveRef(xoRef);
            const sub = xo?.type === 'dict' ? xo.entries.get('Subtype')?.value : null;
            if (sub === 'Image') flags.add('pdf_contains_images');
            else if (sub === 'Form') flags.add('pdf_contains_form_xobject');
            else flags.add('pdf_unread_xobject');
          }
        }
        const pageFonts = new Map();
        const fonts = resolveRef(page.resources.entries.get('Font'));
        if (fonts && fonts.type === 'dict') {
          for (const [fName, fRef] of fonts.entries.entries()) {
            const encoding = validateFont(fRef);
            if (encoding) pageFonts.set(fName, { encoding, widthOf: fontWidths(resolveRef(fRef)) });
          }
        }
        page.fonts = pageFonts;
        const pageExtGStates = new Map();
        if (page.resources.entries.has('ExtGState')) {
          const extGStates = resolveRef(page.resources.entries.get('ExtGState'));
          if (!extGStates || extGStates.type !== 'dict') {
            flags.add('pdf_malformed');
          } else {
            for (const [gsName, gsRef] of extGStates.entries.entries()) {
              const gsDict = resolveRef(gsRef);
              if (!gsDict || gsDict.type !== 'dict') {
                flags.add('pdf_malformed');
                pageExtGStates.set(gsName, { invalid: true });
              } else if (gsDict.entries.has('Font')) {
                flags.add('pdf_custom_font_encoding');
                pageExtGStates.set(gsName, { hasFont: true });
              } else {
                const look = {};
                const [fillAlpha, strokeAlpha, mask] = ['ca', 'CA', 'SMask'].map((name) => resolveRef(gsDict.entries.get(name)));
                if (fillAlpha) look.fillAlpha = fillAlpha.type === 'number' ? fillAlpha.value : 0;
                if (strokeAlpha) look.strokeAlpha = strokeAlpha.type === 'number' ? strokeAlpha.value : 0;
                if (mask) look.masked = mask.value !== 'None';
                pageExtGStates.set(gsName, { look });
              }
            }
          }
        }
        page.extGStates = pageExtGStates;
        // Colour spaces with plain grey, RGB or CMYK parts, by number of parts. Any other space is left out.
        page.colourSpaces = new Map();
        const spaces = resolveRef(page.resources.entries.get('ColorSpace'));
        for (const [csName, csRef] of spaces?.type === 'dict' ? spaces.entries : []) {
          const space = resolveRef(csRef);
          const family = space?.type === 'array' ? resolveRef(space.items[0])?.value : space?.value;
          const profile = family === 'ICCBased' ? resolveRef(space.items[1]) : null;
          const size = SPACE_SIZES[family] ?? (profile?.type === 'dict' ? resolveRef(profile.entries.get('N'))?.value : null);
          if ([1, 3, 4].includes(size)) page.colourSpaces.set(csName, size);
        }
      } else {
        page.fonts = new Map();
        page.extGStates = new Map();
        page.colourSpaces = new Map();
      }

      const contentsNode = page.node.entries.get('Contents');
      if (!contentsNode) { flags.add('pdf_image_only_or_empty_page'); continue; }
      const streamRefs = contentsNode.type === 'ref'
        ? (resolveRef(contentsNode)?.type === 'array' ? resolveRef(contentsNode).items : [contentsNode])
        : (contentsNode.type === 'array' ? contentsNode.items : null);
      if (!streamRefs || streamRefs.length === 0) { flags.add('pdf_image_only_or_empty_page'); continue; }

      const pageStreamParts = [];
      for (const sr of streamRefs) {
        if (sr.type !== 'ref') return fatal('pdf_malformed');
        const sObj = lookupRefObject(sr);
        if (!sObj || !sObj.streamRaw) return fatal('pdf_malformed');
        pageStreamParts.push(decodeObjectStream(sObj).toString('latin1'));
      }
      source.push(pageStreamParts.join('\n'));
      const extracted = extractPageContentText(pageStreamParts.join('\n'), page, checkTime, hidden);
      for (const reason of extracted.reasons) flags.add(reason);
      texts.push(...extracted.layoutTexts);
      const joinedNoSpace = extracted.pieces.join('');
      const joinedSpaced = extracted.pieces.join(' ');
      if (!joinedSpaced.trim()) flags.add('pdf_image_only_or_empty_page');
      else texts.push(joinedNoSpace, joinedSpaced);
      // A raw line break or tab inside a string draws nothing, so also screen the pieces without them.
      const unbroken = extracted.pieces.map(joinBroken);
      texts.push(unbroken.join(''), unbroken.join(' '));
    }

    for (const obj of objects.values()) {
      checkTime();
      if (!obj.streamRaw || obj.decoded !== null) continue;
      const sub = obj.value.entries.get('Subtype')?.value;
      if (sub === 'Image') flags.add('pdf_contains_images');
      else if (obj.value.entries.get('Type')?.value === 'EmbeddedFile') flags.add('pdf_contains_attachments');
      else {
        texts.push(decodeObjectStream(obj).toString('latin1'));
        flags.add('pdf_unread_stream');
      }
    }

    texts.push(...hidden);
    for (const t of [...texts]) {
      const joined = joinBroken(t);
      if (joined !== t) texts.push(joined);
    }
    texts.push(...source);
    const reasons = [...flags];
    return { ok: reasons.length === 0, fatalOpaque: false, pageCount: leafPages.length, texts, reasons };
  } catch (err) {
    if (err instanceof PdfLimitError) return fatal(err.code);
    return fatal('pdf_malformed');
  }
}
