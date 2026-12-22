// Strict zero-dependency PDF 1.0-2.0 structural parser for paperclip-upload-scan.mjs (Item 17c).
// Allows a PDF ONLY when every page's text is structurally verified and extracted without unread images,
// attachments, forms, active content, encryption, custom font encodings, or limit violations.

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
const ATTACHMENT_NAMES = new Set(['EmbeddedFiles', 'Filespec', 'AF', 'EF']);
const FORM_NAMES = new Set(['AcroForm', 'XFA']);
const ACTIVE_NAMES = new Set([
  'JS', 'JavaScript', 'Launch', 'OpenAction', 'AA', 'RichMedia', 'Movie', 'Sound', '3D',
  'GoToR', 'GoToE', 'URI', 'SubmitForm', 'ImportData',
]);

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

function extractPageContentText(streamText, pageFontEncodings, pageExtGStates, checkTime, hidden) {
  const reader = new PdfReader(streamText, 0, checkTime, 8, { rawBytes: true, comments: hidden });
  const stack = [];
  const fontStack = [];
  const pieces = [];
  let activeEncoding = null;
  let hasInlineImage = false;
  let hasDoOperator = false;
  let hasMalformed = false;
  let hasInvalidTextOp = false;
  let hasUnsupportedEncoding = false;
  const decodeArg = (node) => {
    const bytes = node.rawBytes ?? Buffer.from(node.value || '', 'latin1');
    const decoded = decodePageString(bytes, activeEncoding);
    if (!decoded.ok) { hasUnsupportedEncoding = true; return ''; }
    return decoded.text;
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
      const op = val.value;
      if (op === 'BI') { hasInlineImage = true; break; }
      if (op === 'Do') { hasDoOperator = true; stack.length = 0; continue; }
      if (op === 'q') {
        if (fontStack.length >= 64) { hasMalformed = true; break; }
        fontStack.push(activeEncoding);
        stack.length = 0;
        continue;
      }
      if (op === 'Q') {
        if (fontStack.length === 0) { hasMalformed = true; activeEncoding = null; stack.length = 0; continue; }
        activeEncoding = fontStack.pop();
        stack.length = 0;
        continue;
      }
      if (op === 'Tf') {
        const fontNode = stack.length >= 2 ? stack[stack.length - 2] : null;
        const enc = fontNode?.type === 'name' ? (pageFontEncodings.get(fontNode.value) ?? null) : null;
        activeEncoding = enc;
        if (!enc) hasUnsupportedEncoding = true;
        stack.length = 0;
        continue;
      }
      if (op === 'gs') {
        const gsNode = stack.pop();
        if (!gsNode || gsNode.type !== 'name') {
          hasMalformed = true;
          activeEncoding = null;
          stack.length = 0;
          continue;
        }
        const state = pageExtGStates.get(gsNode.value);
        if (!state || state.invalid) {
          hasMalformed = true;
          activeEncoding = null;
        } else if (state.hasFont) {
          hasUnsupportedEncoding = true;
          activeEncoding = null;
        }
        stack.length = 0;
        continue;
      }
      if (op === 'Tj' || op === "'") {
        if (stack.length !== 1 || stack[0].type !== 'string') {
          hasInvalidTextOp = true;
        } else {
          pieces.push(decodeArg(stack[0]));
        }
        stack.length = 0;
      } else if (op === '"') {
        if (
          stack.length !== 3
          || stack[0].type !== 'number'
          || stack[1].type !== 'number'
          || stack[2].type !== 'string'
        ) {
          hasInvalidTextOp = true;
        } else {
          pieces.push(decodeArg(stack[2]));
        }
        stack.length = 0;
      } else if (op === 'TJ') {
        if (stack.length !== 1 || stack[0].type !== 'array') {
          hasInvalidTextOp = true;
        } else {
          let word = '';
          let valid = true;
          for (const item of stack[0].items) {
            if (item.type === 'string') word += decodeArg(item);
            else if (item.type === 'number' && item.value < -150) word += ' ';
            else if (item.type !== 'number') { valid = false; break; }
          }
          if (!valid) hasInvalidTextOp = true;
          else pieces.push(word);
        }
        stack.length = 0;
      } else {
        stack.length = 0;
      }
    }
  } catch (err) {
    if (err instanceof PdfLimitError && err.code === 'pdf_parse_timeout') throw err;
    hasMalformed = true;
  }
  return { pieces, hasInlineImage, hasDoOperator, hasMalformed, hasInvalidTextOp, hasUnsupportedEncoding };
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
        streamRaw = { start: sPos };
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
      if (filters.length > 1 || (filters.length === 1 && !['FlateDecode', 'Fl'].includes(filters[0]))) {
        throw new PdfLimitError('pdf_unsupported_stream_filter');
      }
      if (filters.length === 1) {
        const remaining = limits.maxTotalInflateBytes - totalInflated;
        if (remaining <= 0) throw new PdfLimitError('pdf_decompression_limit');
        const cap = Math.min(limits.maxInflateBytes, remaining);
        try {
          data = inflateSync(data, { maxOutputLength: cap });
        } catch (err) {
          if (err?.code === 'ERR_BUFFER_TOO_LARGE' || /cannot create a buffer|output length/i.test(err?.message || '')) {
            throw new PdfLimitError('pdf_decompression_limit');
          }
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
    const walkPages = (nodeRef, inheritedResources, depth) => {
      checkTime();
      const nodeObj = lookupRefObject(nodeRef);
      if (!nodeObj || depth > limits.maxDepth || seenPageTreeIds.has(nodeObj.num)) throw new PdfLimitError('pdf_malformed');
      seenPageTreeIds.add(nodeObj.num);
      const node = nodeObj.value;
      if (!node || node.type !== 'dict') throw new PdfLimitError('pdf_malformed');
      const resources = resolveRef(node.entries.get('Resources')) ?? inheritedResources;
      const typeName = node.entries.get('Type')?.value;
      if (typeName === 'Pages') {
        const kids = resolveRef(node.entries.get('Kids'));
        if (!kids || kids.type !== 'array') throw new PdfLimitError('pdf_malformed');
        for (const kid of kids.items) {
          if (kid.type !== 'ref') throw new PdfLimitError('pdf_malformed');
          walkPages(kid, resources, depth + 1);
        }
      } else if (typeName === 'Page') {
        leafPages.push({ nodeId: nodeObj.num, node, resources });
        if (leafPages.length > limits.maxPages) throw new PdfLimitError('pdf_too_many_pages');
      } else {
        throw new PdfLimitError('pdf_malformed');
      }
    };
    walkPages(pagesRef, null, 0);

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
        const pageFontEncodings = new Map();
        const fonts = resolveRef(page.resources.entries.get('Font'));
        if (fonts && fonts.type === 'dict') {
          for (const [fName, fRef] of fonts.entries.entries()) {
            const encName = validateFont(fRef);
            if (encName) pageFontEncodings.set(fName, encName);
          }
        }
        page.fontEncodings = pageFontEncodings;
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
                pageExtGStates.set(gsName, { safe: true });
              }
            }
          }
        }
        page.extGStates = pageExtGStates;
      } else {
        page.fontEncodings = new Map();
        page.extGStates = new Map();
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
      const extracted = extractPageContentText(pageStreamParts.join('\n'), page.fontEncodings, page.extGStates, checkTime, hidden);
      if (extracted.hasInlineImage) flags.add('pdf_contains_images');
      if (extracted.hasDoOperator) flags.add('pdf_unread_xobject');
      if (extracted.hasMalformed) flags.add('pdf_malformed');
      if (extracted.hasInvalidTextOp) flags.add('pdf_invalid_text_op');
      if (extracted.hasUnsupportedEncoding) flags.add('pdf_custom_font_encoding');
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
