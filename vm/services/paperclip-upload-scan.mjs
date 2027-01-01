// Attachment upload scanner for the Paperclip guard proxy (G32, josh 19 Dec 2026).
// Pulls the readable text out of an upload (multipart form, PDF, plain text) and runs the proxy's shared secret and
// patient checks over it. Fails closed: content that cannot be read, or that holds patient details (a binary
// cannot be masked, so a mask would not help), is refused. Zero dependencies (node:zlib only).

import { inflateWhole, scanPdfDocument } from './paperclip-pdf-parser.mjs';

const MAX_SCAN_BYTES = 2 * 1024 * 1024; // total extracted text the filters will be asked to read
const MAX_INFLATE_BYTES = 8 * 1024 * 1024;
const TEXT_TYPE_RE = /^(?:text\/|application\/(?:json|xml|x-ndjson|csv|markdown|yaml|x-yaml)|[a-z]+\/[a-z.+-]*(?:json|xml|csv|markdown|yaml)$)/i;
const TEXT_EXT_RE = /\.(?:txt|md|markdown|csv|tsv|json|ndjson|xml|yaml|yml|log|html?)$/i;

// The whole body must be valid UTF-8 with no NUL byte, or it is not treated as text (Codex review of PR 293): a lossy
// decode or a prefix-only check could forward bytes the filter never actually read.
const STRICT_UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });
function strictText(buf) {
  if (buf.includes(0)) return null;
  try { return STRICT_UTF8.decode(buf); } catch { return null; }
}
function looksLikeText(buf) {
  return strictText(buf) !== null;
}
// A declared charset other than UTF-8 / ASCII cannot be read faithfully here, so it is refused.
function charsetSupported(contentType) {
  const cs = /charset\s*=\s*"?([^";\s]+)/i.exec(String(contentType || ''))?.[1]?.toLowerCase();
  return !cs || ['utf-8', 'utf8', 'us-ascii', 'ascii'].includes(cs);
}

// Disposition parameters, or null when they are ambiguous or unreadable (Codex review of PR 293): a repeated
// parameter, both `filename` and `filename*`, or an RFC 5987 value that is not valid percent-encoded UTF-8.
// The receiver could pick a different value from the one scanned, so those uploads are refused.
function parseDisposition(value) {
  const out = {};
  for (const m of String(value || '').matchAll(/(\w+\*?)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^;\s]+))/g)) {
    const key = m[1].toLowerCase();
    if (Object.hasOwn(out, key)) return null;
    let v = (m[2] ?? m[3] ?? '').replace(/\\(.)/g, '$1');
    if (key.endsWith('*')) {
      const ext = /^([^']*)'[^']*'(.*)$/.exec(v);
      if (!ext || !['utf-8', 'utf8', 'us-ascii', ''].includes(ext[1].toLowerCase())) return null;
      try { v = decodeURIComponent(ext[2]); } catch { return null; }
    }
    out[key] = v;
  }
  if (Object.hasOwn(out, 'filename') && Object.hasOwn(out, 'filename*')) return null;
  if (Object.hasOwn(out, 'name') && Object.hasOwn(out, 'name*')) return null;
  return out;
}

/**
 * Split a multipart/form-data body into { headers, filename, name, contentType, body } parts.
 * Strict (Codex review of PR 293): the proxy forwards the original bytes, so the scan must cover all of them.
 * The body must start with the first delimiter line; every later delimiter must be CRLF + "--boundary" followed by
 * optional padding and CRLF (or "--" for the close); nothing but an optional CRLF may follow the close; every
 * part needs a header block of "Name: value" lines. Anything else returns null (refused as unscannable).
 */
export function parseMultipart(buf, boundary) {
  if (!/^[0-9A-Za-z'()+_,\-./:=? ]{1,70}$/.test(boundary) || boundary.endsWith(' ')) return null;
  const dash = Buffer.from(`--${boundary}`);
  const crlfDash = Buffer.from(`\r\n--${boundary}`);
  if (!buf.subarray(0, dash.length).equals(dash)) return null;
  // After a delimiter: optional linear whitespace, then CRLF (another part follows) or "--" (close).
  const afterDelimiter = (at) => {
    if (buf.subarray(at, at + 2).toString('latin1') === '--') return { close: true, next: at + 2 };
    let i = at;
    while (buf[i] === 0x20 || buf[i] === 0x09) i += 1;
    if (buf[i] === 0x0d && buf[i + 1] === 0x0a) return { close: false, next: i + 2 };
    return null;
  };
  const parts = [];
  let state = afterDelimiter(dash.length);
  while (state && !state.close) {
    const partStart = state.next;
    const next = buf.indexOf(crlfDash, partStart);
    if (next === -1) return null; // no closing delimiter
    const chunk = buf.subarray(partStart, next);
    const headEnd = chunk.indexOf('\r\n\r\n');
    let headText; let body;
    if (chunk.subarray(0, 2).toString('latin1') === '\r\n') { headText = ''; body = chunk.subarray(2); }
    else if (headEnd === -1) return null;
    else {
      headText = strictText(chunk.subarray(0, headEnd)); // part headers must be valid UTF-8, never decoded lossily
      if (headText === null) return null;
      body = chunk.subarray(headEnd + 4);
    }
    const headers = {};
    for (const line of headText ? headText.split('\r\n') : []) {
      const i = line.indexOf(':');
      if (i <= 0) return null; // not a header line
      const key = line.slice(0, i).trim().toLowerCase();
      if (Object.hasOwn(headers, key)) return null; // a repeated header is ambiguous
      headers[key] = line.slice(i + 1).trim();
    }
    const disp = parseDisposition(headers['content-disposition']);
    if (disp === null) return null;
    parts.push({
      headers, disp, name: disp['name*'] ?? disp.name ?? '', filename: disp['filename*'] ?? disp.filename ?? '',
      contentType: (headers['content-type'] || '').toLowerCase(), body,
    });
    state = afterDelimiter(next + crlfDash.length);
  }
  if (!state) return null; // a delimiter line with trailing bytes
  const rest = buf.subarray(state.next).toString('latin1');
  if (rest !== '' && rest !== '\r\n') return null; // bytes after the close delimiter would not be scanned
  return parts.length ? parts : null;
}

function unescapePdfLiteral(raw) {
  return raw
    .replace(/\\([nrtbf])/g, (_, c) => ({ n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' }[c]))
    .replace(/\\([0-7]{1,3})/g, (_, o) => String.fromCharCode(parseInt(o, 8) & 255))
    .replace(/\\\r?\n/g, '')
    .replace(/\\(.)/gs, '$1');
}

// PDF text strings may be UTF-16BE (FE FF byte-order mark) or UTF-8 (EF BB BF). Decode them faithfully so patient
// text stored that way is still scanned (Codex review of PR 293). Other bytes are read as latin1; any NUL bytes left
// (UTF-16 without a mark) carry no text and are dropped so the letters join up.
function decodePdfTextBytes(bytes) {
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    const body = Buffer.from(bytes.subarray(2, bytes.length - (bytes.length % 2)));
    body.swap16();
    return body.toString('utf16le');
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return bytes.subarray(2, bytes.length - (bytes.length % 2)).toString('utf16le');
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return bytes.subarray(3).toString('utf8');
  return bytes.toString('latin1').replace(/\u0000/g, '');
}

// PDF names may hide letters as #xx escapes (/FlateDecod#65 is /FlateDecode). Normalise before reading names.
function normalizePdfNames(text) {
  return text.replace(/\/[^\s/<>\[\]()%{}]*#[0-9a-fA-F]{2}[^\s/<>\[\]()%{}]*/g,
    (name) => name.replace(/#([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16))));
}

const KNOWN_PDF_FILTERS = new Set(['FlateDecode', 'Fl', 'LZWDecode', 'LZW', 'ASCII85Decode', 'A85', 'ASCIIHexDecode', 'AHx',
  'RunLengthDecode', 'RL', 'DCTDecode', 'DCT', 'JPXDecode', 'CCITTFaxDecode', 'CCF', 'JBIG2Decode', 'Crypt']);

function pdfStrings(text) {
  const out = [];
  let i = 0;
  while (i < text.length) {
    if (text[i] === '(') {
      let depth = 1; let j = i + 1;
      while (j < text.length && depth > 0) {
        if (text[j] === '\\') j += 1;
        else if (text[j] === '(') depth += 1;
        else if (text[j] === ')') depth -= 1;
        j += 1;
      }
      out.push(decodePdfTextBytes(Buffer.from(unescapePdfLiteral(text.slice(i + 1, j - 1)), 'latin1')));
      i = j;
    } else if (text[i] === '<' && text[i + 1] === '<') i += 2; // dictionary start, not a string
    else if (text[i] === '<') {
      // Hex string, e.g. <4A6F686E> Tj. Decoded so patient text written this way is still scanned.
      const close = text.indexOf('>', i + 1);
      if (close === -1) { i += 1; continue; }
      const hex = text.slice(i + 1, close).replace(/\s+/g, '');
      if (/^[0-9a-fA-F]*$/.test(hex)) {
        const even = hex.length % 2 ? `${hex}0` : hex;
        out.push(decodePdfTextBytes(Buffer.from(even, 'hex')));
        i = close + 1;
      } else i += 1;
    } else i += 1;
  }
  return out;
}

/**
 * Readable text of a PDF. Returns { texts, opaque, reason }. opaque=true when some content cannot be read
 * (encrypted, image-only filters, compressed with an unsupported filter, or CID/Type0 fonts whose strings are glyph ids).
 */
export function extractPdfText(buf) {
  const raw = buf.toString('latin1');
  const texts = [];
  let opaque = false; let reason = '';
  const flag = (why) => { if (!opaque) { opaque = true; reason = why; } };
  const names = normalizePdfNames(raw);
  if (/\/Encrypt\b/.test(names)) flag('pdf_encrypted');
  if (/\/(?:Identity-H|Identity-V|Type0|CIDFontType)/.test(names)) flag('pdf_glyph_encoded_fonts');
  const streamRe = /<<((?:(?!stream\r?\n)[\s\S])*?)>>\s*stream\r?\n/g;
  const outside = [];
  let last = 0; let m;
  while ((m = streamRe.exec(raw)) !== null) {
    const dataStart = streamRe.lastIndex;
    const end = raw.indexOf('endstream', dataStart);
    if (end === -1) { flag('pdf_truncated_stream'); break; }
    outside.push(raw.slice(last, m.index + m[0].length - 1));
    last = end;
    streamRe.lastIndex = end;
    const dict = normalizePdfNames(m[1]);
    if (/\/Subtype\s*\/Image/.test(dict)) { flag('pdf_contains_images'); continue; }
    // Read the /Filter value itself (a name or an array of names). Anything else, such as an indirect reference,
    // or a filter name not known to PDF, cannot be resolved here and fails closed.
    const filterKey = /\/Filter\b\s*(\[[^\]]*\]|\/[^\s/<>\[\]()%{}]+)?/.exec(dict);
    let filters = [];
    if (filterKey) {
      if (!filterKey[1]) { flag('pdf_unsupported_stream_filter'); continue; }
      const value = filterKey[1].startsWith('[') ? filterKey[1].slice(1, -1) : filterKey[1];
      if (value.replace(/\/[^\s/<>\[\]()%{}]+/g, '').trim()) { flag('pdf_unsupported_stream_filter'); continue; }
      filters = [...value.matchAll(/\/([^\s/<>\[\]()%{}]+)/g)].map((x) => x[1]);
      if (filters.some((f) => !KNOWN_PDF_FILTERS.has(f))) { flag('pdf_unsupported_stream_filter'); continue; }
    }
    let data = Buffer.from(raw.slice(dataStart, end), 'latin1');
    if (filters.length > 1 || (filters.length === 1 && !['FlateDecode', 'Fl'].includes(filters[0]))) {
      flag('pdf_unsupported_stream_filter'); continue;
    }
    if (filters.length === 1) {
      try { data = inflateWhole(data, MAX_INFLATE_BYTES); } catch (err) {
        flag(err?.code === 'PDF_TRAILING_STREAM_DATA' ? 'pdf_trailing_stream_data' : 'pdf_stream_not_decodable'); continue;
      }
    }
    const text = data.toString('latin1');
    // Strings joined as written (TJ arrays split words with kerning) and spaced, plus the stream itself.
    const strings = pdfStrings(text);
    texts.push(text, strings.join(''), strings.join(' '));
  }
  outside.push(raw.slice(last));
  const rest = outside.join('\n');
  texts.push(rest, pdfStrings(rest).join(' '));
  return { texts, opaque, reason };
}

function classifyFile({ filename, contentType, body }) {
  if (body.subarray(0, 5).toString('latin1') === '%PDF-') return 'pdf';
  if (TEXT_TYPE_RE.test(contentType) && looksLikeText(body)) return 'text';
  if ((!contentType || contentType.startsWith('application/octet-stream')) && TEXT_EXT_RE.test(filename) && looksLikeText(body)) return 'text';
  return 'opaque';
}

/**
 * Decide whether an upload may be forwarded.
 * @returns {{ok: true, scanned: string} | {ok: false, error: string, message: string, reasons?: string[]}}
 */
export function scanUploadBody({
  rawBody, contentType, contentEncoding, pathname, urlFilename, disposition, checkers, pdfLimits,
}) {
  const refuse = (error, message, reasons) => ({ ok: false, error, message, reasons });
  if (contentEncoding && String(contentEncoding).toLowerCase() !== 'identity') {
    return refuse('attachment_unscannable', 'Compressed upload bodies cannot be scanned', ['content_encoding']);
  }
  const ct = String(contentType || '').toLowerCase();
  const topDisp = parseDisposition(disposition);
  if (topDisp === null) return refuse('attachment_unscannable', 'The upload has ambiguous file details', ['disposition_ambiguous']);
  const meta = [String(pathname || ''), String(urlFilename || ''), String(topDisp['filename*'] ?? topDisp.filename ?? ''), ...Object.values(topDisp)];
  const texts = [];
  const reasons = [];
  const fatalReasons = [];
  const files = [];
  let sawPdf = false;

  if (ct.startsWith('multipart/form-data')) {
    if ((String(contentType || '').match(/boundary\s*=/gi) || []).length !== 1) {
      return refuse('attachment_unscannable', 'Multipart upload could not be parsed', ['multipart_malformed']);
    }
    const boundary = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(String(contentType || ""))?.slice(1).find(Boolean);
    const parts = boundary ? parseMultipart(rawBody, boundary) : null;
    if (!parts) return refuse('attachment_unscannable', 'Multipart upload could not be parsed', ['multipart_malformed']);
    for (const p of parts) {
      meta.push(p.name, p.filename, ...Object.values(p.disp), ...Object.entries(p.headers).map(([k, v]) => `${k}: ${v}`));
      if (p.filename || p.contentType.startsWith('application/') || (p.contentType && !p.contentType.startsWith('text/'))) {
        files.push({ filename: p.filename, contentType: p.contentType, body: p.body });
      } else {
        const field = charsetSupported(p.contentType) ? strictText(p.body) : null; // an ordinary form field
        if (field === null) reasons.push('text_not_utf8'); else texts.push(field);
      }
    }
  } else {
    if (!charsetSupported(ct)) return refuse('attachment_unscannable', 'The upload declares a text encoding the filter cannot read', ['text_not_utf8']);
    files.push({ filename: meta[2] || meta[1], contentType: ct.split(';')[0].trim(), body: rawBody });
  }

  for (const file of files) {
    const kind = classifyFile(file);
    if (kind === 'text') {
      const t = charsetSupported(file.contentType) ? strictText(file.body) : null;
      if (t === null) reasons.push('text_not_utf8'); else texts.push(t);
    } else if (kind === 'pdf') {
      sawPdf = true;
      const pdf = scanPdfDocument(file.body, pdfLimits);
      if (pdf.fatalOpaque) {
        fatalReasons.push(...pdf.reasons);
      } else {
        texts.push(...pdf.texts);
        if (!pdf.ok) reasons.push(...pdf.reasons);
      }
    } else reasons.push('content_not_readable');
  }
  if (fatalReasons.length) {
    return refuse('attachment_unscannable', 'The upload holds content the filter cannot read, so it is refused', [...new Set([...fatalReasons, ...reasons])]);
  }

  // Run secret & patient checks over all extracted text first so a secret or UMRN in a form field or last page
  // returns secret_blocked / phi_blocked before structural refusal reasons.
  const all = [...meta.filter(Boolean), ...texts];
  if (all.reduce((n, t) => n + t.length, 0) > MAX_SCAN_BYTES) {
    return refuse('attachment_unscannable', 'The upload holds more text than the filter will scan', ['too_large_to_scan']);
  }
  const payload = { upload: all };
  const secrets = checkers.checkSecrets(payload);
  if (secrets.blocked) return refuse('secret_blocked', 'The upload appears to contain a secret', secrets.reasons);
  const masked = checkers.redactObjectPatientData(payload);
  if (masked.blocked || masked.changed) {
    return refuse('phi_blocked', 'The upload appears to contain patient details and a file cannot be masked', masked.reasons || []);
  }
  const phi = checkers.checkPaperclipPhi(payload);
  if (phi.blocked) return refuse('phi_blocked', 'The upload appears to contain patient details', phi.reasons);
  // Unreadable structural features still fail closed even when extracted text looks clean.
  if (reasons.length) {
    return refuse('attachment_unscannable', 'The upload holds content the filter cannot read, so it is refused', [...new Set(reasons)]);
  }
  return { ok: true, scanned: sawPdf ? 'pdf_text' : 'content' };
}

/** Hide the three kinds in an upload's text parts. Everything else, and anything unreadable, passes byte for byte. */
export function lightUploadBody({ rawBody, contentType, contentEncoding, urlFilename = '', hide }) {
  const same = { body: rawBody, changed: false };
  if (contentEncoding && String(contentEncoding).toLowerCase() !== 'identity') return same;
  const hidden = (body, type, filename) => {
    if (classifyFile({ filename, contentType: type, body }) !== 'text' || !charsetSupported(type)) return null;
    const text = strictText(body);
    if (text === null) return null;
    const out = hide(text);
    return out.changed ? Buffer.from(out.value, 'utf8') : null;
  };
  const raw = String(contentType || '');
  if (!raw.toLowerCase().startsWith('multipart/form-data')) {
    const body = hidden(rawBody, raw.toLowerCase().split(';')[0].trim(), urlFilename);
    return body ? { body, changed: true } : same;
  }
  const boundary = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(raw)?.slice(1).find(Boolean);
  const parts = boundary ? parseMultipart(rawBody, boundary) : null;
  if (!parts) return same;
  const pieces = [];
  let from = 0;
  for (const part of parts) {
    const at = part.body.byteOffset - rawBody.byteOffset;
    if (part.body.buffer !== rawBody.buffer || at < from) return same;
    const body = hidden(part.body, part.contentType || (part.filename ? '' : 'text/plain'), part.filename || '');
    if (!body) continue;
    pieces.push(rawBody.subarray(from, at), body);
    from = at + part.body.length;
  }
  return from ? { body: Buffer.concat([...pieces, rawBody.subarray(from)]), changed: true } : same;
}
