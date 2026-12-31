// Focused tests for strict structural PDF scanning in paperclip-upload-scan.mjs (Item 17c).
// Synthetic fixtures only — zero real patient data, keys, or documents.

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { test } from 'node:test';
import { deflateSync } from 'node:zlib';
import { checkPaperclipPhi, checkSecrets } from './paperclip-phi.mjs';
import { scanPdfDocument } from './paperclip-pdf-parser.mjs';
import { extractPdfText, scanUploadBody } from './paperclip-upload-scan.mjs';

const localVendor = new URL('./vendor/patient-filter.mjs', import.meta.url);
const repoVendor = new URL('../../pc/worker/vendor/patient-filter.mjs', import.meta.url);
const { redactObjectPatientData } = await import((existsSync(localVendor) ? localVendor : repoVendor).href);

const CHECKERS = { checkSecrets, redactObjectPatientData, checkPaperclipPhi };
const SYNTHETIC_KEY = 'sk-proj-' + 'AbCdEfGhIjKlMnOpQrStUvWx012345';

/** Build a valid classic PDF 1.4 with real xref table, trailer, startxref, and %%EOF. */
function buildPdf(objects, { rootId = 1, trailerExtra = '', eofExtra = '' } = {}) {
  const parts = [Buffer.from('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n')];
  let offset = parts[0].length;
  const offsets = new Map();

  for (const [id, content] of objects) {
    offsets.set(id, offset);
    const head = Buffer.from(`${id} 0 obj\n`);
    const body = Buffer.isBuffer(content) ? content : Buffer.from(content, 'latin1');
    const tail = Buffer.from('\nendobj\n');
    parts.push(head, body, tail);
    offset += head.length + body.length + tail.length;
  }

  const maxId = Math.max(...offsets.keys());
  const xrefOffset = offset;
  let xref = `xref\n0 ${maxId + 1}\n0000000000 65535 f \n`;
  for (let id = 1; id <= maxId; id += 1) {
    const off = offsets.get(id);
    xref += off !== undefined
      ? `${String(off).padStart(10, '0')} 00000 n \n`
      : '0000000000 65535 f \n';
  }
  const trailer = `trailer\n<< /Size ${maxId + 1} /Root ${rootId} 0 R${trailerExtra} >>\nstartxref\n${xrefOffset}\n%%EOF\n${eofExtra}`;
  parts.push(Buffer.from(xref + trailer, 'latin1'));
  return Buffer.concat(parts);
}

function streamObj(dictExtra, rawContent, { compress = true } = {}) {
  const data = compress ? deflateSync(Buffer.from(rawContent, 'latin1')) : Buffer.from(rawContent, 'latin1');
  const filter = compress ? ' /Filter /FlateDecode' : '';
  return Buffer.concat([
    Buffer.from(`<< /Length ${data.length}${filter}${dictExtra} >>\nstream\n`, 'latin1'),
    data,
    Buffer.from('\nendstream', 'latin1'),
  ]);
}

function buildTextPdf(pageTexts, { extraCatalog = '', extraObjects = [], extraPageDict = '', fontDict = null, compress = true, trailerExtra = '' } = {}) {
  const objs = [];
  const pageIds = [];
  let nextId = 4;

  const fontId = 3;
  objs.push([
    fontId,
    fontDict ?? '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
  ]);

  for (const text of pageTexts) {
    const pageId = nextId++;
    const contentId = nextId++;
    pageIds.push(pageId);
    const stream = text === null ? null : `BT /F1 12 Tf 72 720 Td (${text}) Tj ET`;
    if (stream !== null) {
      objs.push([contentId, streamObj('', stream, { compress })]);
      objs.push([
        pageId,
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${fontId} 0 R >> >> /Contents ${contentId} 0 R${extraPageDict} >>`,
      ]);
    } else {
      objs.push([
        pageId,
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${fontId} 0 R >> >>${extraPageDict} >>`,
      ]);
    }
  }

  for (const [fn] of extraObjects) {
    fn(objs, () => nextId++);
  }

  objs.unshift([2, `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`]);
  objs.unshift([1, `<< /Type /Catalog /Pages 2 0 R${extraCatalog} >>`]);
  return buildPdf(objs, { trailerExtra });
}

function scanPdf(buf, opts = {}) {
  return scanUploadBody({
    rawBody: buf,
    contentType: 'application/pdf',
    pathname: '/api/issues/synthetic/attachments',
    urlFilename: 'synthetic.pdf',
    disposition: '',
    checkers: CHECKERS,
    ...opts,
  });
}

test('Item 17c: clean multi-page text PDF passes', () => {
  const pdf = buildTextPdf([
    'Weekly ward operational summary page one',
    'Weekly ward operational summary page two',
  ]);
  const res = scanPdf(pdf);
  assert.equal(res.ok, true, JSON.stringify(res));
});

test('Item 17c: synthetic patient name + UMRN on last page is refused', () => {
  const pdf = buildTextPdf([
    'Routine service schedule page one',
    'All meetings confirmed page two',
    'Patient: Test Person UMRN: Z9999999',
  ]);
  const res = scanPdf(pdf);
  assert.equal(res.ok, false);
  assert.equal(res.error, 'phi_blocked');
});

test('Item 17c: synthetic API key in form field is refused', () => {
  // Clean form field without secrets stays refused as unscannable.
  const objs = [
    [1, `<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [6 0 R] >> >>`],
    [2, '<< /Type /Pages /Kids [4 0 R] /Count 1 >>'],
    [3, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>'],
    [4, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents 5 0 R /Annots [6 0 R] >>'],
    [5, streamObj('', 'BT /F1 12 Tf (Clean cover page) Tj ET')],
    [6, `<< /Type /Annot /Subtype /Widget /FT /Tx /T (api_note) /V (${SYNTHETIC_KEY}) >>`],
  ];
  const formPdf = buildPdf(objs);
  const res = scanPdf(formPdf);
  assert.equal(res.ok, false);
  assert.equal(res.error, 'secret_blocked');

  // Even a clean form field without secrets stays refused as unscannable.
  const cleanForm = buildPdf([
    [1, '<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [6 0 R] >> >>'],
    [2, '<< /Type /Pages /Kids [4 0 R] /Count 1 >>'],
    [3, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>'],
    [4, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents 5 0 R /Annots [6 0 R] >>'],
    [5, streamObj('', 'BT /F1 12 Tf (Clean cover page) Tj ET')],
    [6, '<< /Type /Annot /Subtype /Widget /FT /Tx /T (note) /V (harmless) >>'],
  ]);
  const cleanFormRes = scanPdf(cleanForm);
  assert.equal(cleanFormRes.ok, false);
  assert.equal(cleanFormRes.error, 'attachment_unscannable');
  assert.ok(cleanFormRes.reasons.includes('pdf_contains_forms'));
});

test('Item 17c: image-only page, inline image, and empty page are refused', () => {
  const imagePdf = buildPdf([
    [1, '<< /Type /Catalog /Pages 2 0 R >>'],
    [2, '<< /Type /Pages /Kids [4 0 R 6 0 R] /Count 2 >>'],
    [3, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>'],
    [4, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents 5 0 R >>'],
    [5, streamObj('', 'BT /F1 12 Tf (Page one text) Tj ET')],
    [6, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /XObject << /Im1 7 0 R >> >> /Contents 8 0 R >>'],
    [7, streamObj(' /Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8', '\x00', { compress: false })],
    [8, streamObj('', 'q 100 0 0 100 0 0 cm /Im1 Do Q')],
  ]);
  const imgRes = scanPdf(imagePdf);
  assert.equal(imgRes.ok, false);
  assert.equal(imgRes.error, 'attachment_unscannable');
  assert.ok(imgRes.reasons.includes('pdf_contains_images'));

  const inlineImgPdf = buildPdf([
    [1, '<< /Type /Catalog /Pages 2 0 R >>'],
    [2, '<< /Type /Pages /Kids [4 0 R] /Count 1 >>'],
    [3, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>'],
    [4, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents 5 0 R >>'],
    [5, streamObj('', 'BT /F1 12 Tf (Clean header) Tj ET BI /W 1 /H 1 /CS /G /BPC 8 ID x EI')],
  ]);
  const inlineRes = scanPdf(inlineImgPdf);
  assert.equal(inlineRes.ok, false);
  assert.ok(inlineRes.reasons.includes('pdf_contains_images'));

  const emptyPagePdf = buildTextPdf(['Page one readable', null]);
  const emptyRes = scanPdf(emptyPagePdf);
  assert.equal(emptyRes.ok, false);
  assert.ok(emptyRes.reasons.includes('pdf_image_only_or_empty_page'));
});

test('Item 17c: encrypted PDF, attachment PDF, oversized PDF, too many pages, damaged PDF, and timeout are refused', () => {
  const encPdf = buildTextPdf(['Hidden text'], { trailerExtra: ' /Encrypt 99 0 R' });
  const encRes = scanPdf(encPdf);
  assert.equal(encRes.ok, false);
  assert.ok(encRes.reasons.includes('pdf_encrypted'));

  const attachPdf = buildPdf([
    [1, '<< /Type /Catalog /Pages 2 0 R /Names << /EmbeddedFiles << /Names [(a.txt) 6 0 R] >> >> >>'],
    [2, '<< /Type /Pages /Kids [4 0 R] /Count 1 >>'],
    [3, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>'],
    [4, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents 5 0 R >>'],
    [5, streamObj('', 'BT /F1 12 Tf (Cover page) Tj ET')],
    [6, '<< /Type /Filespec /F (a.txt) /EF << /F 7 0 R >> >>'],
    [7, streamObj(' /Type /EmbeddedFile', 'attached secret text')],
  ]);
  const attRes = scanPdf(attachPdf);
  assert.equal(attRes.ok, false);
  assert.ok(attRes.reasons.includes('pdf_contains_attachments'));

  const tooManyPages = buildTextPdf(Array.from({ length: 51 }, (_, i) => `Page ${i + 1}`));
  const pagesRes = scanPdf(tooManyPages);
  assert.equal(pagesRes.ok, false);
  assert.ok(pagesRes.reasons.includes('pdf_too_many_pages'));

  const oversized = buildTextPdf(['A'.repeat(10)]);
  const bigRes = scanPdf(oversized, { pdfLimits: { maxBytes: 100 } });
  assert.equal(bigRes.ok, false);
  assert.ok(bigRes.reasons.includes('pdf_oversized'));

  const timeoutPdf = buildTextPdf(['Clean page']);
  const toRes = scanPdf(timeoutPdf, { pdfLimits: { maxParseMs: -1 } });
  assert.equal(toRes.ok, false);
  assert.ok(toRes.reasons.includes('pdf_parse_timeout'));

  const countMismatch = buildPdf([
    [1, '<< /Type /Catalog /Pages 2 0 R >>'],
    [2, '<< /Type /Pages /Kids [4 0 R] /Count 2 >>'],
    [3, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>'],
    [4, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents 5 0 R >>'],
    [5, streamObj('', 'BT /F1 12 Tf (Single page) Tj ET')],
  ]);
  const cmRes = scanPdf(countMismatch);
  assert.equal(cmRes.ok, false);
  assert.equal(cmRes.error, 'attachment_unscannable');

  // Custom /Differences encoding could disguise glyphs and must fail closed.
  const customFontPdf = buildTextPdf(['Benign text'], {
    fontDict: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding << /Type /Encoding /Differences [65 /B] >> >>',
  });
  const cfRes = scanPdf(customFontPdf);
  assert.equal(cfRes.ok, false);
  assert.ok(cfRes.reasons.includes('pdf_custom_font_encoding'));

  // Decompression limit, incremental update, Type0 CID font, and circular /Pages tree all fail closed.
  const bombPdf = buildTextPdf(['A'.repeat(2000)]);
  const bombRes = scanPdf(bombPdf, { pdfLimits: { maxTotalInflateBytes: 100 } });
  assert.equal(bombRes.ok, false);
  assert.ok(bombRes.reasons.includes('pdf_decompression_limit'));

  const incPdf = Buffer.concat([buildTextPdf(['Page one']), Buffer.from('\n%%EOF\n')]);
  const incRes = scanPdf(incPdf);
  assert.equal(incRes.ok, false);
  assert.ok(incRes.reasons.includes('pdf_incremental_update'));

  const type0Pdf = buildTextPdf(['Glyph text'], {
    fontDict: '<< /Type /Font /Subtype /Type0 /BaseFont /Helvetica /Encoding /Identity-H >>',
  });
  const t0Res = scanPdf(type0Pdf);
  assert.equal(t0Res.ok, false);
  assert.ok(t0Res.reasons.includes('pdf_glyph_encoded_fonts'));

  const cyclePdf = buildPdf([
    [1, '<< /Type /Catalog /Pages 2 0 R >>'],
    [2, '<< /Type /Pages /Kids [2 0 R] /Count 1 >>'],
  ]);
  const cycRes = scanPdf(cyclePdf);
  assert.equal(cycRes.ok, false);
  assert.equal(cycRes.error, 'attachment_unscannable');
});

test('Item 17c: generation-mismatched and unresolved indirect references are refused before scanning', () => {
  // Stream reference with wrong generation (5 1 R vs xref 5 0 obj) must fail closed.
  const badStreamGen = buildPdf([
    [1, '<< /Type /Catalog /Pages 2 0 R >>'],
    [2, '<< /Type /Pages /Kids [4 0 R] /Count 1 >>'],
    [3, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>'],
    [4, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents 5 1 R >>'],
    [5, streamObj('', 'BT /F1 12 Tf (Clean page text) Tj ET')],
  ]);
  const bsRes = scanPdf(badStreamGen);
  assert.equal(bsRes.ok, false);
  assert.ok(bsRes.reasons.includes('pdf_malformed'), JSON.stringify(bsRes));

  // Page /Kids reference with wrong generation must fail closed.
  const badPageGen = buildPdf([
    [1, '<< /Type /Catalog /Pages 2 0 R >>'],
    [2, '<< /Type /Pages /Kids [4 2 R] /Count 1 >>'],
    [3, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>'],
    [4, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents 5 0 R >>'],
    [5, streamObj('', 'BT /F1 12 Tf (Clean page text) Tj ET')],
  ]);
  const bpRes = scanPdf(badPageGen);
  assert.equal(bpRes.ok, false);
  assert.ok(bpRes.reasons.includes('pdf_malformed'), JSON.stringify(bpRes));

  // Unresolved reference inside trailer /Info dict must fail closed.
  const badInfoRef = buildTextPdf(['Clean page text'], { trailerExtra: ' /Info 99 0 R' });
  const biRes = scanPdf(badInfoRef);
  assert.equal(biRes.ok, false);
  assert.ok(biRes.reasons.includes('pdf_malformed'), JSON.stringify(biRes));
});

test('Item 17c: faithful WinAnsi/MacRoman decoding catches encoded patient names; missing/unmapped encoding fails closed', () => {
  // MacRoman byte 0x8E decodes faithfully to 'é' (distinct from Latin-1 'Ž'); verify UMRN+name still blocks.
  const macPdf = buildPdf([
    [1, '<< /Type /Catalog /Pages 2 0 R >>'],
    [2, '<< /Type /Pages /Kids [4 0 R] /Count 1 >>'],
    [3, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /MacRomanEncoding >>'],
    [4, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents 5 0 R >>'],
    [5, streamObj('', 'BT /F1 12 Tf (Patient: Ren\x8e Test UMRN: Z9999999) Tj ET')],
  ]);
  const macRes = scanPdf(macPdf);
  assert.equal(macRes.ok, false);
  assert.equal(macRes.error, 'phi_blocked', JSON.stringify(macRes));

  // WinAnsi non-ASCII clean note (0xE9 = 'é', 0x96 = '–') passes cleanly.
  const winClean = buildPdf([
    [1, '<< /Type /Catalog /Pages 2 0 R >>'],
    [2, '<< /Type /Pages /Kids [4 0 R] /Count 1 >>'],
    [3, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>'],
    [4, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents 5 0 R >>'],
    [5, streamObj('', 'BT /F1 12 Tf (Caf\xe9 rota \x96 weekly summary) Tj ET')],
  ]);
  assert.equal(scanPdf(winClean).ok, true);

  // Undefined WinAnsi byte (0x81) and unencoded high byte in StandardEncoding fail closed.
  const undefWin = buildTextPdf(['Bad byte \x81 here']);
  assert.equal(scanPdf(undefWin).ok, false);
  assert.ok(scanPdf(undefWin).reasons.includes('pdf_custom_font_encoding'));

  const stdHigh = buildTextPdf(['High byte \xe9'], {
    fontDict: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /StandardEncoding >>',
  });
  assert.equal(scanPdf(stdHigh).ok, false);
  assert.ok(scanPdf(stdHigh).reasons.includes('pdf_custom_font_encoding'));

  // Missing /Encoding fails closed (font's implicit built-in encoding is not guaranteed).
  const noEnc = buildTextPdf(['Clean text'], {
    fontDict: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  });
  assert.equal(scanPdf(noEnc).ok, false);
  assert.ok(scanPdf(noEnc).reasons.includes('pdf_custom_font_encoding'));
});

test('Item 17c: q/Q graphics state saves and restores active font encoding and rejects underflow/unset font', () => {
  // /F1 = MacRomanEncoding, /F2 = WinAnsiEncoding: Q restores /F1 so 0x8E decodes as 'é' (catches patient UMRN).
  const switchPdf = buildPdf([
    [1, '<< /Type /Catalog /Pages 2 0 R >>'],
    [2, '<< /Type /Pages /Kids [4 0 R] /Count 1 >>'],
    [3, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /MacRomanEncoding >>'],
    [6, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>'],
    [4, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R /F2 6 0 R >> >> /Contents 5 0 R >>'],
    [5, streamObj('', 'BT /F1 12 Tf q /F2 12 Tf (Header) Tj Q (Patient: Ren\x8e Test UMRN: Z9999999) Tj ET')],
  ]);
  const swRes = scanPdf(switchPdf);
  assert.equal(swRes.ok, false, JSON.stringify(swRes));
  assert.equal(swRes.error, 'phi_blocked', JSON.stringify(swRes));

  // Clean MacRoman text restored after Q passes (0x8E = 'é', 0x87 = 'á').
  const switchClean = buildPdf([
    [1, '<< /Type /Catalog /Pages 2 0 R >>'],
    [2, '<< /Type /Pages /Kids [4 0 R] /Count 1 >>'],
    [3, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /MacRomanEncoding >>'],
    [6, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>'],
    [4, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R /F2 6 0 R >> >> /Contents 5 0 R >>'],
    [5, streamObj('', 'BT /F1 12 Tf q /F2 12 Tf (hi) Tj Q 1 0 0 1 72 700 Tm (Caf\x8e \x87 rota) Tj ET')],
  ]);
  assert.equal(scanPdf(switchClean).ok, true);

  // Q restoring unset font before text render fails closed.
  const unsetAfterQ = buildPdf([
    [1, '<< /Type /Catalog /Pages 2 0 R >>'],
    [2, '<< /Type /Pages /Kids [4 0 R] /Count 1 >>'],
    [3, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>'],
    [4, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents 5 0 R >>'],
    [5, streamObj('', 'BT q /F1 12 Tf (hi) Tj Q (Unset font text) Tj ET')],
  ]);
  const uqRes = scanPdf(unsetAfterQ);
  assert.equal(uqRes.ok, false);
  assert.ok(uqRes.reasons.includes('pdf_custom_font_encoding'), JSON.stringify(uqRes));

  // Unmatched Q (stack underflow) fails closed as pdf_malformed.
  const badQ = buildPdf([
    [1, '<< /Type /Catalog /Pages 2 0 R >>'],
    [2, '<< /Type /Pages /Kids [4 0 R] /Count 1 >>'],
    [3, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>'],
    [4, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents 5 0 R >>'],
    [5, streamObj('', 'BT /F1 12 Tf Q (after) Tj ET')],
  ]);
  const bqRes = scanPdf(badQ);
  assert.equal(bqRes.ok, false);
  assert.ok(bqRes.reasons.includes('pdf_malformed'), JSON.stringify(bqRes));
});

test('Item 17c: gs operator fails closed on ExtGState /Font or missing ExtGState and allows benign ExtGState', () => {
  // ExtGState carrying /Font can silently override active font encoding and must fail closed.
  const gsFontPdf = buildPdf([
    [1, '<< /Type /Catalog /Pages 2 0 R >>'],
    [2, '<< /Type /Pages /Kids [4 0 R] /Count 1 >>'],
    [3, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>'],
    [6, '<< /Type /ExtGState /Font [3 0 R 12] >>'],
    [4, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> /ExtGState << /GS1 6 0 R >> >> /Contents 5 0 R >>'],
    [5, streamObj('', 'BT /F1 12 Tf /GS1 gs (Clean text) Tj ET')],
  ]);
  const gfRes = scanPdf(gsFontPdf);
  assert.equal(gfRes.ok, false, JSON.stringify(gfRes));
  assert.ok(gfRes.reasons.includes('pdf_custom_font_encoding'), JSON.stringify(gfRes));

  // Missing ExtGState reference in gs operator fails closed as pdf_malformed.
  const gsMissingPdf = buildPdf([
    [1, '<< /Type /Catalog /Pages 2 0 R >>'],
    [2, '<< /Type /Pages /Kids [4 0 R] /Count 1 >>'],
    [3, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>'],
    [4, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents 5 0 R >>'],
    [5, streamObj('', 'BT /F1 12 Tf /GS_MISSING gs (Clean text) Tj ET')],
  ]);
  const gmRes = scanPdf(gsMissingPdf);
  assert.equal(gmRes.ok, false, JSON.stringify(gmRes));
  assert.ok(gmRes.reasons.includes('pdf_malformed'), JSON.stringify(gmRes));

  // Benign ExtGState without /Font still passes.
  const gsCleanPdf = buildPdf([
    [1, '<< /Type /Catalog /Pages 2 0 R >>'],
    [2, '<< /Type /Pages /Kids [4 0 R] /Count 1 >>'],
    [3, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>'],
    [6, '<< /Type /ExtGState /ca 1 >>'],
    [4, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> /ExtGState << /GS1 6 0 R >> >> /Contents 5 0 R >>'],
    [5, streamObj('', 'BT /F1 12 Tf /GS1 gs (Clean text) Tj ET')],
  ]);
  assert.equal(scanPdf(gsCleanPdf).ok, true);
});

test('Item 17c: lone-CR line continuation cannot split an identifier past the checks', () => {
  for (const eol of ['\r', '\n', '\r\n']) {
    const res = scanPdf(buildTextPdf([`Patient: Test Person UMRN: Z999\\${eol}9999`]));
    assert.equal(res.error, 'phi_blocked', `${JSON.stringify(eol)} ${JSON.stringify(res)}`);
  }
});

test('Item 17c: patient details in undrawn places are refused', () => {
  const p = 'Patient: Test Person UMRN: Z9999999';
  const clean = buildTextPdf(['Weekly ward summary']).toString('latin1');
  const cases = {
    actualText: buildTextPdf([`x) Tj ET /Span << /ActualText (${p}) >> BDC EMC BT (y`]),
    contentComment: buildTextPdf([`x) Tj ET\n% ${p}\nBT (y`]),
    trailerString: buildTextPdf(['Weekly ward summary'], { trailerExtra: ` /Note (${p})` }),
    fileComment: Buffer.from(clean.replace('startxref', `% ${p}\nstartxref`), 'latin1'),
    strayBytes: Buffer.from(clean.replace('startxref', `${p}\nstartxref`), 'latin1'),
  };
  for (const [name, pdf] of Object.entries(cases)) assert.equal(scanPdf(pdf).error, 'phi_blocked', name);
});

// Timing helpers matching vm/services/paperclip-phi.test.mjs (#517): assert near-linear scaling
// instead of relying solely on a fixed wall-clock budget, while keeping the 4000 ms wall ceiling.
function bestOfMs(fn, runs = 3) {
  const usage = process.cpuUsage;
  let cpu = Infinity;
  let wall = Infinity;
  for (let i = 0; i < runs; i += 1) {
    const before = usage();
    const t0 = performance.now();
    fn();
    wall = Math.min(wall, performance.now() - t0);
    const { user, system } = usage(before);
    cpu = Math.min(cpu, (user + system) / 1000);
  }
  return { cpu, wall };
}

const cpuClockIsFine = (() => {
  let prev = process.cpuUsage();
  let step = Infinity;
  const t0 = performance.now();
  for (let seen = 0; seen < 20 && performance.now() - t0 < 50;) {
    const now = process.cpuUsage();
    const delta = now.user + now.system - (prev.user + prev.system);
    if (delta > 0) { step = Math.min(step, delta); prev = now; seen += 1; }
  }
  return step <= 100; // microseconds
})();

function assertLinearTime(label, run, small, large, { factor = 4, maxRatio = 12, ceilingMs = 4000, runs = 3 } = {}) {
  run(small); // warm up JIT and regex compilation
  run(large);
  const clock = cpuClockIsFine ? 'cpu' : 'wall';
  const tSmall = Math.max(bestOfMs(() => run(small), runs)[clock], 1);
  const measured = bestOfMs(() => run(large), runs);
  const tLarge = measured[clock];
  const { wall } = measured;
  const ratio = tLarge / tSmall;
  assert.ok(
    ratio < maxRatio,
    `${label}: ${factor}x input took ${ratio.toFixed(1)}x longer ${clock} time (${tSmall.toFixed(1)} ms -> ${tLarge.toFixed(1)} ms); expected < ${maxRatio}x`,
  );
  assert.ok(wall < ceilingMs, `${label}: took ${wall.toFixed(0)} ms (ceiling ${ceilingMs} ms)`);
}

test('Item 17c: a long run of newlines does not stall the parser', () => {
  assertLinearTime(
    'newline-run PDF scan',
    (n) => {
      const res = scanPdf(buildTextPdf([`Weekly ward summary${'\n'.repeat(n)}`], { compress: false }));
      assert.equal(res.ok, true);
    },
    50_000,
    200_000,
    { factor: 4, maxRatio: 12, ceilingMs: 4000, runs: 3 },
  );
});

test('Item 17c: embedded font program without validated ToUnicode CMap fails closed', () => {
  for (const key of ['FontFile', 'FontFile2', 'FontFile3']) {
    const pdf = buildPdf([
      [1, '<< /Type /Catalog /Pages 2 0 R >>'],
      [2, '<< /Type /Pages /Kids [4 0 R] /Count 1 >>'],
      [3, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding /FontDescriptor 6 0 R >>'],
      [6, `<< /Type /FontDescriptor /FontName /Helvetica /Flags 32 /${key} 7 0 R >>`],
      [7, streamObj('', 'fake-font-program', { compress: false })],
      [4, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents 5 0 R >>'],
      [5, streamObj('', 'BT /F1 12 Tf (Clean summary) Tj ET')],
    ]);
    const res = scanPdf(pdf);
    assert.equal(res.ok, false, key);
    assert.equal(res.error, 'attachment_unscannable', `${key}: ${JSON.stringify(res)}`);
    assert.ok(res.reasons.includes('pdf_custom_font_encoding'), `${key}: ${JSON.stringify(res)}`);
  }

  // Malformed or unresolved FontDescriptor reference also fails closed.
  const badDesc = buildTextPdf(['Clean summary'], {
    fontDict: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding /FontDescriptor 99 0 R >>',
  });
  const badDescRes = scanPdf(badDesc);
  assert.equal(badDescRes.ok, false);
  assert.ok(badDescRes.reasons.includes('pdf_custom_font_encoding') || badDescRes.reasons.includes('pdf_malformed'));

  // Metrics-only FontDescriptor without embedded font program still passes.
  const metricsOnly = buildPdf([
    [1, '<< /Type /Catalog /Pages 2 0 R >>'],
    [2, '<< /Type /Pages /Kids [4 0 R] /Count 1 >>'],
    [3, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding /FontDescriptor 6 0 R >>'],
    [6, '<< /Type /FontDescriptor /FontName /Helvetica /Flags 32 >>'],
    [4, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents 5 0 R >>'],
    [5, streamObj('', 'BT /F1 12 Tf (Clean summary) Tj ET')],
  ]);
  assert.equal(scanPdf(metricsOnly).ok, true);
});

test('Item 17c: malformed text-show operations fail closed; valid Tj/TJ/quote/double-quote pass', () => {
  const badOps = {
    tjMissingArg: 'BT /F1 12 Tf (ok) Tj Tj ET',
    tjWrongType: 'BT /F1 12 Tf (ok) Tj 123 Tj ET',
    tjExtraArg: 'BT /F1 12 Tf (a) (b) Tj ET',
    tjArrayArg: 'BT /F1 12 Tf (ok) Tj [(a)] Tj ET',
    singleQuoteMissing: "BT /F1 12 Tf (ok) Tj ' ET",
    singleQuoteWrongType: "BT /F1 12 Tf (ok) Tj /bad ' ET",
    doubleQuoteMissingCounts: 'BT /F1 12 Tf (ok) Tj (only-string) " ET',
    doubleQuoteBadCount: 'BT /F1 12 Tf (ok) Tj (bad) 0 (text) " ET',
    doubleQuoteBadText: 'BT /F1 12 Tf (ok) Tj 0 0 123 " ET',
    tjArrMissing: 'BT /F1 12 Tf (ok) Tj TJ ET',
    tjArrWrongType: 'BT /F1 12 Tf (ok) Tj (not-array) TJ ET',
    tjArrExtraArg: 'BT /F1 12 Tf (a) [(b)] TJ ET',
    tjArrBadElement: 'BT /F1 12 Tf (ok) Tj [(hi) /bad (there)] TJ ET',
  };
  for (const [name, stream] of Object.entries(badOps)) {
    const pdf = buildPdf([
      [1, '<< /Type /Catalog /Pages 2 0 R >>'],
      [2, '<< /Type /Pages /Kids [4 0 R] /Count 1 >>'],
      [3, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>'],
      [4, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents 5 0 R >>'],
      [5, streamObj('', stream)],
    ]);
    const res = scanPdf(pdf);
    assert.equal(res.ok, false, name);
    assert.equal(res.error, 'attachment_unscannable', `${name}: ${JSON.stringify(res)}`);
    assert.ok(res.reasons.includes('pdf_invalid_text_op'), `${name}: ${JSON.stringify(res)}`);
  }

  // Valid Tj, TJ, single-quote, and double-quote operations still pass.
  const validOps = buildPdf([
    [1, '<< /Type /Catalog /Pages 2 0 R >>'],
    [2, '<< /Type /Pages /Kids [4 0 R] /Count 1 >>'],
    [3, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>'],
    [4, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents 5 0 R >>'],
    [5, streamObj('', 'BT /F1 12 Tf 14 TL (Clean) Tj [(ward) -200 (summary)] TJ (line) \' 0 0 (end) " ET')],
  ]);
  const validRes = scanPdf(validOps);
  assert.equal(validRes.ok, true, JSON.stringify(validRes));
});

test('Item 17c: identifiers in names, operators or broken strings are refused', () => {
  const id = 'Patient: Test Person UMRN: Z9999999';
  const page = (stream) => buildTextPdf([`x) Tj ET\n${stream}\nBT (y`]);
  const secrets = {
    nameOperand: page(`/${SYNTHETIC_KEY} MP`),
    unknownOperator: page(SYNTHETIC_KEY),
    dictNameValue: buildTextPdf(['Weekly ward summary'], { extraPageDict: ` /Note /${SYNTHETIC_KEY}` }),
  };
  for (const [name, pdf] of Object.entries(secrets)) assert.equal(scanPdf(pdf).error, 'secret_blocked', name);
  for (const gap of ['\n', '\t', '\r', '\r\n']) {
    const res = scanPdf(buildTextPdf([id.replace('Z999', `Z999${gap}`)]));
    assert.equal(res.error, 'phi_blocked', `${JSON.stringify(gap)} ${JSON.stringify(res)}`);
  }
});

test('Item 17c: ordinary layout numbers, document id and wrapped lines still pass', () => {
  const hex = '9f86d081884c7d659a2feaa0c55ad015';
  const res = scanPdf(buildTextPdf(['Weekly ward summary\nRoom 12\tlevel 3', 'Rosters 2026 updated'], {
    trailerExtra: ` /ID [<${hex}> <${hex}>]`,
    extraPageDict: ' /CropBox [0 0 612 792] /Rotate 0',
  }));
  assert.equal(res.ok, true, JSON.stringify(res));
});

const PATIENT_LINE = 'Patient: Test Person UMRN: Z9999999 Ward';
const HELVETICA = '/Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding';
/** One-page PDF whose page content is exactly `stream`. */
function contentPdf(stream, { font = HELVETICA, contentObj = null, resources = '', pageExtra = '' } = {}) {
  return buildPdf([
    [1, '<< /Type /Catalog /Pages 2 0 R >>'],
    [2, '<< /Type /Pages /Kids [4 0 R] /Count 1 >>'],
    [3, `<< ${font} >>`],
    [4, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> ${resources} >> /Contents 5 0 R${pageExtra} >>`],
    [5, contentObj ?? streamObj('', stream)],
  ]);
}
const courierX = (i, pitch = 7.2) => (72 + i * pitch).toFixed(2);
const COURIER = HELVETICA.replace('/Helvetica', '/Courier');
/** Each character as its own Tj at its own place; `order` changes only the drawing order. */
const lettersAt = (text, { pitch = 7.2, order = (list) => list } = {}) => `BT /F1 12 Tf ${
  order([...text].map((ch, i) => [ch, i]).filter(([ch]) => ch !== ' '))
    .map(([ch, i]) => `1 0 0 1 ${courierX(i, pitch)} 700 Tm (${ch}) Tj`).join(' ')} ET`;

test('Item 17c: patient details drawn letter by letter are refused', () => {
  const chars = [...PATIENT_LINE];
  const cases = {
    // Every gap looks like a word gap to a reader of string boundaries, but not on the page.
    tjPerLetter: contentPdf(lettersAt(PATIENT_LINE), { font: COURIER }),
    reverseOrder: contentPdf(lettersAt(PATIENT_LINE, { order: (l) => l.reverse() }), { font: COURIER }),
    interleaved: contentPdf(lettersAt(PATIENT_LINE, { order: (l) => [...l.filter((_, i) => i % 2), ...l.filter((_, i) => !(i % 2))] }), { font: COURIER }),
    trackedTj: contentPdf(lettersAt(PATIENT_LINE, { pitch: 9 }), { font: COURIER }),
    relativeMoves: contentPdf(`BT /F1 12 Tf 72 700 Td ${chars.map((ch) => (ch === ' ' ? '7.2 0 Td' : `(${ch}) Tj 7.2 0 Td`)).join(' ')} ET`, { font: COURIER }),
    matrixMoves: contentPdf(chars.map((ch, i) => (ch === ' ' ? '' : `q 1 0 0 1 ${courierX(i)} 700 cm BT /F1 12 Tf (${ch}) Tj ET Q`)).join('\n'), { font: COURIER }),
    // The gap after each letter is cancelled by negative character spacing.
    tjArrayCancelled: contentPdf(`BT /F1 12 Tf -2.4 Tc 72 700 Td [${chars.map((ch) => `(${ch})`).join(' -200 ')}] TJ ET`),
    tjArrayUmrn: contentPdf(`BT /F1 12 Tf 72 700 Td (Patient: Test Person UMRN: ) Tj [${[...'Z9999999'].map((ch) => `(${ch})`).join(' -200 ')}] TJ ( Ward) Tj ET`),
    literalSpaces: contentPdf(`BT /F1 12 Tf 72 700 Td (${chars.join(' ')}) Tj ET`),
    charSpacing: contentPdf(`BT /F1 12 Tf 6 Tc 72 700 Td (${PATIENT_LINE}) Tj ET`),
    vertical: contentPdf(`BT /F1 12 Tf 14 TL 72 700 Td ${chars.filter((c) => c !== ' ').map((ch) => `(${ch}) '`).join(' ')} ET`),
    pairs: contentPdf(`BT /F1 12 Tf 72 700 Td (Patient: Test Person UMRN: ) Tj [(Z9) -400 (99) -400 (99) -400 (99)] TJ ( Ward) Tj ET`),
    cancelledSpaces: contentPdf('BT /F1 12 Tf 72 700 Td (Patient: Test Person UMRN: ) Tj -3.336 Tw (Z999 9999) Tj 0 Tw ( Ward) Tj ET'),
    splitNumberOutOfOrder: contentPdf('BT /F1 12 Tf 1 0 0 1 72 700 Tm (Patient: Test Person UMRN: ) Tj 1 0 0 1 300 700 Tm (9999 Ward) Tj 1 0 0 1 272.65 700 Tm (Z999) Tj ET'),
  };
  for (const [name, pdf] of Object.entries(cases)) {
    const res = scanPdf(pdf);
    assert.equal(res.ok, false, name);
    assert.ok(res.error === 'phi_blocked' || res.reasons.includes('pdf_letter_spaced_text'), `${name}: ${JSON.stringify(res)}`);
  }
  for (const name of ['tjPerLetter', 'reverseOrder', 'interleaved', 'relativeMoves', 'matrixMoves', 'tjArrayCancelled', 'pairs', 'cancelledSpaces', 'splitNumberOutOfOrder']) {
    assert.equal(scanPdf(cases[name]).error, 'phi_blocked', name);
  }
});

test('Item 17c: text whose place or look cannot be trusted is refused', () => {
  const cases = {
    pdf_overlapping_text: contentPdf('BT /F1 12 Tf 72 700 Td (Weekly) Tj 0 0 Td (Roster) Tj ET'),
    pdf_cancelled_space: contentPdf('BT /F1 12 Tf -3.336 Tw 72 700 Td (Weekly roster) Tj ET'),
    pdf_illegible_text: contentPdf('BT /F1 12 Tf 72 700 Td (Week) Tj /F1 0.1 Tf (xx) Tj /F1 12 Tf (ly) Tj ET'),
    pdf_invisible_text: contentPdf('BT /F1 12 Tf 72 700 Td (Week) Tj 3 Tr (xx) Tj 0 Tr (ly) Tj ET'),
    pdf_ambiguous_text_position: contentPdf('BT /F1 12 Tf 72 700 Td q (Week) Tj Q (ly) Tj ET'),
    pdf_malformed: contentPdf('BT /F1 12 Tf 72 Td (Weekly) Tj ET'),
    pdf_unknown_font_metrics: contentPdf('BT /F1 12 Tf 72 700 Td (Weekly) Tj ET', { font: HELVETICA.replace('/Helvetica', '/Mystery') }),
  };
  for (const [reason, pdf] of Object.entries(cases)) {
    const res = scanPdf(pdf);
    assert.equal(res.ok, false, reason);
    assert.ok(res.reasons.includes(reason), `${reason}: ${JSON.stringify(res)}`);
  }
  // The same layout holding a name and number: the patient check runs first and gives its own reason.
  const spaced = contentPdf('BT /F1 12 Tf -3.336 Tw 72 700 Td (Patient: Test Person UMRN: Z999 9999 Ward) Tj ET');
  assert.equal(scanPdf(spaced).error, 'phi_blocked');
  assert.ok(scanPdfDocument(spaced).reasons.includes('pdf_cancelled_space'));
  const lying = scanPdf(contentPdf('BT /F1 12 Tf 72 700 Td (Weekly) Tj ET', { font: `${HELVETICA} /FirstChar 32 /LastChar 126 /Widths [${Array(95).fill(1200).join(' ')}]` }));
  assert.ok(lying.reasons?.includes('pdf_unknown_font_metrics'), JSON.stringify(lying));
});

test('Item 17c: ordinary kerning, tables, justified text, simulated bold and headings still pass', () => {
  const at = (x, y, text) => `1 0 0 1 ${x} ${y} Tm (${text}) Tj`;
  const cases = {
    kerned: contentPdf('BT /F1 12 Tf 72 700 Td [(W) 40 (eekly ) -20 (r) 15 (oster f) 10 (or the T) 80 (eam) -278 (upda) 5 (te)] TJ ET'),
    table: contentPdf(`BT /F1 10 Tf ${[['Shift', 'Mon', 'Tue', 'Beds'], ['Early', '12', '7', '30'], ['Late', '9', '11', '28'], ['Night', '4', '5', '30']]
      .map((row, r) => row.map((cell, c) => at(72 + c * 80, 700 - r * 14, cell)).join(' ')).join(' ')} ET`),
    justified: contentPdf('BT /F1 11 Tf 14 TL 1.7 Tw 72 700 Td (Weekly roster for the team is up to date) Tj T* -0.4 Tw (and it will be on the wall by the end of May) Tj ET'),
    simulatedBold: contentPdf(`BT /F1 12 Tf ${at(72, 700, 'Weekly roster')} ${at(72.3, 700, 'Weekly roster')} ET`),
    flippedPage: contentPdf('q 1 0 0 -1 0 792 cm BT /F1 12 Tf 1 0 0 -1 72 92 Tm (Weekly roster) Tj ET Q'),
    scaledPage: contentPdf('q .1 0 0 .1 0 0 cm BT /F1 120 Tf 720 7000 Td (Weekly roster) Tj ET Q'),
    declaredWidths: contentPdf('BT /F1 12 Tf 72 700 Td (abc cab) Tj ET', { font: `${HELVETICA.replace('/Helvetica', '/Calibri')} /FirstChar 32 /LastChar 99 /Widths [226 ${Array(64).fill(500).join(' ')} 479 525 423]` }),
  };
  for (const [name, pdf] of Object.entries(cases)) assert.equal(scanPdf(pdf).ok, true, `${name}: ${JSON.stringify(scanPdf(pdf))}`);
});

test('Item 17c: bytes hidden after the end of a compressed stream are refused', () => {
  const data = deflateSync(Buffer.from('BT /F1 12 Tf 72 700 Td (Weekly roster) Tj ET'));
  const withTail = (tail, dictExtra = '') => contentPdf('', {
    contentObj: Buffer.concat([Buffer.from(`<< /Length ${data.length + tail.length} /Filter /FlateDecode${dictExtra} >>\nstream\n`), data, Buffer.from(tail, 'latin1'), Buffer.from('\nendstream')]),
  });
  for (const tail of [PATIENT_LINE, ' ', '\0', '\n\n', deflateSync(Buffer.from(PATIENT_LINE)).toString('latin1')]) {
    const res = scanPdf(withTail(tail));
    assert.equal(res.ok, false, JSON.stringify(tail));
    assert.ok(res.reasons.includes('pdf_trailing_stream_data'), JSON.stringify(res));
    assert.equal(extractPdfText(withTail(tail)).reason, 'pdf_trailing_stream_data');
  }
  for (const eol of ['', '\n', '\r\n']) assert.equal(scanPdf(withTail(eol)).ok, true, JSON.stringify(eol));

  // Siblings: bytes between /Length and endstream, an early "endstream" inside the data, and data kept in another file.
  const short = contentPdf('', { contentObj: Buffer.from(`<< /Length 44 >>\nstream\nBT /F1 12 Tf 72 700 Td (Weekly roster) Tj ET\n${PATIENT_LINE}\nendstream`) });
  assert.equal(scanPdf(short).ok, false);
  const early = 'BT /F1 12 Tf 72 700 Td (Weekly roster) Tj ET\n%\nendstream\nendobj\n% tail';
  assert.equal(scanPdf(contentPdf('', { contentObj: Buffer.from(`<< /Length ${early.length} >>\nstream\n${early}\nendstream`) })).ok, false);
  assert.ok(scanPdf(withTail('', ' /F (other.bin)')).reasons.includes('pdf_external_stream'));
});

const helvAt = (x, y, text, size = 12) => `/F1 ${size} Tf 1 0 0 1 ${x} ${y} Tm (${text}) Tj`;
/** Each non-space character at its own place, `pitch` points apart, in Helvetica. */
const spreadAt = (text, { x = 72, y = 700, pitch = 20, down = 0 } = {}) => [...text]
  .map((ch, i) => (ch === ' ' ? '' : helvAt(x + i * pitch, y - i * down, ch))).filter(Boolean).join(' ');

test('Item 17c: single-letter labels, option lists and table headers pass', () => {
  const quiz = [0, 1, 2].map((q) => [helvAt(72, 700 - q * 120, `Question ${q + 1}: which roster rule applies?`),
    spreadAt('ABCD', { x: 82, y: 660 - q * 120, pitch: 60 })].join(' ')).join(' ');
  const cases = {
    answerBoxes: `BT ${helvAt(72, 700, 'Pick one answer')} ET ${[0, 1, 2, 3].map((i) => `${72 + i * 60} 650 30 30 re S BT ${helvAt(82 + i * 60, 660, 'ABCD'[i])} ET`).join(' ')}`,
    quiz: `BT ${quiz} ET`,
    optionsDown: `BT ${[...'ABCDE'].map((ch, i) => `${helvAt(72, 700 - i * 20, ch)} ${helvAt(100, 700 - i * 20, `option number ${i + 1}`)}`).join(' ')} ET`,
    lettersOnlyDown: `BT ${spreadAt('ABCD', { pitch: 0, down: 30 })} ET`,
    weekdays: `BT ${spreadAt('MTWTF', { x: 150, pitch: 40 })} ${helvAt(72, 680, 'Early')} ${spreadAt('34256', { x: 150, y: 680, pitch: 40 })} ${helvAt(72, 660, 'Late')} ${spreadAt('12121', { x: 150, y: 660, pitch: 40 })} ET`,
    fullWeek: `BT ${spreadAt('SMTWTFS', { pitch: 40 })} ET`,
    months: `BT ${spreadAt('JFMAMJJASOND', { pitch: 30 })} ET`,
    answerKey: `BT ${[...'BCADB'].map((ch, i) => `${helvAt(72, 700 - i * 16, String(i + 1))} ${helvAt(120, 700 - i * 16, ch)}`).join(' ')} ET`,
    yesNo: `BT ${helvAt(72, 700, 'Done')} ${spreadAt('YNYYN', { x: 150, pitch: 40 })} ET`,
    proseLines: `BT ${['a ward', 'I think', 'a bed', 'I saw', 'a list'].map((t, i) => helvAt(72, 700 - i * 40, t)).join(' ')} ET`,
  };
  for (const [name, stream] of Object.entries(cases)) {
    const res = scanPdf(contentPdf(stream));
    assert.equal(res.ok, true, `${name}: ${JSON.stringify(res)}`);
  }
});

test('Item 17c: widely spaced identifiers are refused, along lines and down columns', () => {
  const name = helvAt(72, 740, 'Patient: Test Person');
  const phi = {
    boxedUmrn: `${name} ${spreadAt('Z9999999', { pitch: 24 })}`,
    // The number is split by an unrelated word on each line, so only the column reads as a number.
    columnUmrn: `${name} ${[...'Z9999999'].map((ch, i) => `${helvAt(72, 700 - i * 16, 'row')} ${helvAt(200, 700 - i * 16, ch)}`).join(' ')}`,
    columnUnderLabel: `${name} ${helvAt(190, 716, 'UMRN')} ${[...'9999999'].map((ch, i) => `${helvAt(72, 700 - i * 16, 'row')} ${helvAt(200, 700 - i * 16, ch)}`).join(' ')}`,
  };
  for (const [key, stream] of Object.entries(phi)) assert.equal(scanPdf(contentPdf(`BT ${stream} ET`)).error, 'phi_blocked', key);
  const refused = {
    boxedName: `${helvAt(72, 740, 'Name:')} ${spreadAt('TEST PERSON', { pitch: 24 })}`,
    boxedNameNoLabel: spreadAt('TEST PERSON', { pitch: 24 }),
    monthLikeName: spreadAt('JASON', { pitch: 24 }),
    alphabetStartName: spreadAt('STUART', { pitch: 24 }),
    mixedCaseFromAtoE: spreadAt('Abed', { pitch: 24 }),
    labelledFromAtoE: `${helvAt(72, 700, 'Name:')} ${spreadAt('ABED', { x: 150, pitch: 24 })}`,
    labelledShort: `${helvAt(72, 700, 'Patient:')} ${spreadAt('Joe', { x: 150, pitch: 24 })}`,
    downName: spreadAt('TESTPERSON', { pitch: 0, down: 20 }),
    downNameBesideText: [...'PERSON'].map((ch, i) => `${helvAt(72, 700 - i * 16, ch)} ${helvAt(120, 700 - i * 16, 'row')}`).join(' '),
    diagonalName: spreadAt('PERSON', { pitch: 24, down: 20 }),
    phone: spreadAt('0400000000', { pitch: 24 }),
    sixDigits: spreadAt('999999', { pitch: 24 }),
    lettersThenDigits: spreadAt('WX99999', { pitch: 24 }),
  };
  for (const [key, stream] of Object.entries(refused)) {
    const res = scanPdf(contentPdf(`BT ${stream} ET`));
    assert.equal(res.ok, false, key);
    assert.ok(res.error === 'phi_blocked' || res.reasons.includes('pdf_letter_spaced_text'), `${key}: ${JSON.stringify(res)}`);
  }
});

/** "Patient: Test Person UMRN: Z999", a decoy, then "9999 Ward": `hide` wraps only the decoy. */
const withDecoy = (hide, before = '') => `${before} BT ${helvAt(72, 700, 'Patient: Test Person UMRN: Z999')} ET ${hide(`BT ${helvAt(254.1, 700, 'xx')} ET`)} BT ${helvAt(266.1, 700, '9999 Ward')} ET`;

test('Item 17c: an identifier split by hidden decoy letters is refused', () => {
  assert.equal(scanPdf(contentPdf(withDecoy((d) => d))).ok, true, 'a visible decoy really does change the text');
  const gs = (dict) => ({ resources: `/ExtGState << /GS1 << ${dict} >> >>` });
  const spot = { resources: '/ColorSpace << /CS0 [/Separation /Spot /DeviceGray << /FunctionType 2 /Domain [0 1] /C0 [1] /C1 [0] /N 1 >>] >>' };
  const cases = {
    white: [(d) => `q 1 g ${d} Q`],
    nearWhite: [(d) => `q .97 .96 .98 rg ${d} Q`],
    whiteCmyk: [(d) => `q 0 0 0 0 k ${d} Q`],
    whiteStroke: [(d) => `q 1 G 1 Tr ${d} Q`],
    whiteNamedSpace: [(d) => `q /DeviceRGB cs 1 1 1 sc ${d} Q`],
    spotNoInk: [(d) => `q /CS0 cs 0 scn ${d} Q`, '', spot],
    sameAsFill: [(d) => `q .5 g ${d} Q`, 'q .5 g 60 690 500 30 re f Q'],
    clippedAway: [(d) => `q 0 0 10 10 re W n ${d} Q`],
    triangleClip: [(d) => `q 0 0 m 612 0 l 0 792 l h W n ${d} Q`],
    coveredOver: [(d) => `${d} q 1 g 254 695 12.1 20 re f Q`],
    transparent: [(d) => `q /GS1 gs ${d} Q`, '', gs('/ca 0')],
    softMask: [(d) => `q /GS1 gs ${d} Q`, '', gs('/SMask << /S /Alpha >>')],
    textClip: [(d) => `q BT /F1 12 Tf 4 Tr 72 100 Td (Week) Tj ET 0 Tr ${d} Q`],
    twoWays: [() => `q 1 g BT ${helvAt(254.1, 700, 'x')} ET Q q 0 0 10 10 re W n BT ${helvAt(260.1, 700, 'x')} ET Q`],
  };
  for (const [name, [hide, before, opts]] of Object.entries(cases)) {
    const res = scanPdf(contentPdf(withDecoy(hide, before), opts));
    assert.equal(res.error, 'phi_blocked', `${name}: ${JSON.stringify(res)}`);
  }
  // Decoys past the page edge: the line runs off the crop box, and only what is inside is seen.
  const edge = `BT ${helvAt(72, 700, 'Patient: Test Person UMRN: Z9999999123')} ET`;
  assert.equal(scanPdf(contentPdf(edge)).ok, true);
  assert.equal(scanPdf(contentPdf(edge, { pageExtra: ' /CropBox [0 0 281 792]' })).error, 'phi_blocked');
  assert.ok(scanPdf(contentPdf(edge, { pageExtra: ' /CropBox [0 0 /x 792]' })).reasons.includes('pdf_malformed'));
});

test('Item 17c: each reading of a layered page is screened as a whole', () => {
  const filler = (from) => `BT ${Array.from({ length: 6 }, (_, i) => helvAt(72, from - i * 16, `all shifts on this roster are covered by the usual team, week ${["one", "two", "three", "four", "five", "six"][i]}`)).join(' ')} ET`;
  const line = (y, text) => `BT ${helvAt(72, y, text)} ET`;
  const number = (y) => `BT /F1 12 Tf 1 0 0 1 72 ${y} Tm [(Z99) (9 9999)] TJ ET`; // kerned, so only the page layout reads it whole
  const white = (d) => `q 1 g ${d} Q`;
  // Plain text first and last keeps the name and number apart from the other readings of the page.
  const cases = {
    linesBetween: (layer) => `${filler(740)} ${line(640, 'Patient: Test Person')} ${layer(filler(620))} ${number(520)} ${filler(500)}`,
    // The name line also stands alone higher up, so each line of the second reading has been read before.
    repeatedLine: (layer) => `${filler(740)} ${line(640, 'Patient: Test Person')} ${filler(620)} ${line(520, 'Patient: T')} ${
      layer(`BT ${helvAt(126.024, 520, '77')} ET`)} BT ${helvAt(139.368, 520, 'est P')} ET ${layer(`BT ${helvAt(168.708, 520, '77')} ET`)} BT ${
      helvAt(182.052, 520, 'erson')} ET ${number(500)} ${filler(480)}`,
  };
  for (const [name, build] of Object.entries(cases)) {
    assert.equal(scanPdf(contentPdf(build((d) => d))).ok, true, `${name}: one plain layer`);
    const res = scanPdf(contentPdf(build(white)));
    assert.equal(res.error, 'phi_blocked', `${name}: ${JSON.stringify(res)}`);
  }
});

test('Item 17c: ordinary coloured, clipped and highlighted pages still pass', () => {
  const cases = {
    whiteHeadingOnBanner: `q 0 0 .5 rg 60 690 500 30 re f 1 g BT ${helvAt(72, 700, 'Weekly roster')} ET Q BT ${helvAt(72, 660, 'All shifts are covered')} ET`,
    clippedCells: `q 70 695 100 16 re W n BT ${helvAt(72, 700, 'Early')} ET Q q 170 695 100 16 re W n BT ${helvAt(172, 700, 'Late')} ET Q`,
    roundedClip: `q 60 690 m 560 690 l 570 690 570 700 570 710 c 60 710 l h W n BT ${helvAt(72, 700, 'Weekly roster')} ET Q`,
    highlightAfter: `BT ${helvAt(72, 700, 'Weekly roster')} ET q 1 1 0 rg 70 695 90 16 re f Q`,
    blackRules: `0 g 60 690 500 1 re f BT ${helvAt(72, 700, 'Weekly roster')} ET 60 720 500 1 re f`,
    whiteWeekHeader: `q 0 0 .5 rg 60 690 500 30 re f 1 g BT ${spreadAt('MTWTF', { pitch: 40 })} ET Q`,
  };
  for (const [name, stream] of Object.entries(cases)) assert.equal(scanPdf(contentPdf(stream)).ok, true, `${name}: ${JSON.stringify(scanPdf(contentPdf(stream)))}`);
});

/** Reference ASCII85 encoder for the tests. */
function a85(buf) {
  let out = '';
  for (let i = 0; i < buf.length; i += 4) {
    const chunk = buf.subarray(i, i + 4);
    let n = Buffer.concat([chunk, Buffer.alloc(4 - chunk.length)]).readUInt32BE();
    if (n === 0 && chunk.length === 4) { out += 'z'; continue; }
    const digits = [];
    for (let k = 0; k < 5; k += 1) { digits.unshift(String.fromCharCode(33 + (n % 85))); n = Math.floor(n / 85); }
    out += digits.slice(0, chunk.length + 1).join('');
  }
  return `${out}~>`;
}

test('Item 17c: ASCII85 + Flate streams are read strictly', () => {
  const page = (body, filter = '[ /ASCII85Decode /FlateDecode ]') => contentPdf('', {
    contentObj: Buffer.from(`<< /Filter ${filter} /Length ${body.length} >>\nstream\n${body}endstream`, 'latin1'),
  });
  const packed = (text) => a85(deflateSync(Buffer.from(`BT /F1 12 Tf 72 700 Td (${text}) Tj ET`)));
  for (const pad of ['', 'x', 'xx', 'xxx', 'xxxx']) assert.equal(scanPdf(page(packed(`Weekly roster${pad}`))).ok, true, pad);
  assert.equal(scanPdf(page(packed('Weekly roster').replace(/(.{20})/g, '$1\n'))).ok, true, 'line breaks');
  assert.equal(scanPdf(page(packed('Weekly roster'), '[/A85 /Fl]')).ok, true);
  assert.equal(scanPdf(page(a85(Buffer.from('BT /F1 12 Tf 72 700 Td (Weekly roster\0\0\0\0\0\0\0\0) Tj ET')), '/ASCII85Decode')).ok, false, 'decoded NUL bytes are not text');
  assert.equal(scanPdf(page(packed(PATIENT_LINE))).error, 'phi_blocked');

  const good = packed('Weekly roster');
  const bad = {
    noEnd: good.slice(0, -2), afterEnd: `${good}${PATIENT_LINE}`, secondEnd: `${good}~>`, badChar: `${good.slice(0, 5)}v${good.slice(5)}`,
    zInsideGroup: `${good.slice(0, 7)}z${good.slice(7)}`, loneFinalChar: `${a85(Buffer.from('abcd')).slice(0, -2)}!~>`, tooBig: 's8W-"~>', tooBigTail: 'uu~>',
    splitEnd: good.replace('~>', '~ >'), trailingData: a85(Buffer.concat([deflateSync(Buffer.from('BT ET')), Buffer.from(PATIENT_LINE)])),
  };
  for (const [name, body] of Object.entries(bad)) {
    const res = scanPdf(page(body));
    assert.equal(res.error, 'attachment_unscannable', `${name}: ${JSON.stringify(res)}`);
    assert.ok(res.reasons.some((r) => ['pdf_stream_not_decodable', 'pdf_trailing_stream_data'].includes(r)), `${name}: ${JSON.stringify(res)}`);
  }
  for (const filter of ['[/FlateDecode /ASCII85Decode]', '[/ASCII85Decode /ASCII85Decode]', '[/ASCII85Decode /LZWDecode]', '[/ASCIIHexDecode /FlateDecode]']) {
    assert.ok(scanPdf(page(good, filter)).reasons.includes('pdf_unsupported_stream_filter'), filter);
  }
});

test('Item 17c: null decode parameters mean none, and real ones are refused', () => {
  const text = 'BT /F1 12 Tf 72 700 Td (Weekly roster) Tj ET';
  const page = (parms, { chain = true, content = text } = {}) => {
    const flate = deflateSync(Buffer.from(content));
    const body = chain ? Buffer.from(a85(flate), 'latin1') : flate;
    return contentPdf('', { contentObj: Buffer.concat([
      Buffer.from(`<< /Filter ${chain ? '[/ASCII85Decode /FlateDecode]' : '/FlateDecode'} /DecodeParms ${parms} /Length ${body.length} >>\nstream\n`), body, Buffer.from('\nendstream')]) });
  };
  for (const parms of ['null', '[null null]', '[null << >>]']) {
    assert.equal(scanPdf(page(parms)).ok, true, `${parms}: ${JSON.stringify(scanPdf(page(parms)))}`);
    assert.equal(scanPdf(page(parms, { content: `BT /F1 12 Tf 72 700 Td (${PATIENT_LINE}) Tj ET` })).error, 'phi_blocked', parms);
  }
  for (const parms of ['null', '[null]']) assert.equal(scanPdf(page(parms, { chain: false })).ok, true, parms);
  for (const parms of ['[null << /Predictor 12 >>]', '<< /Predictor 12 >>', '[null /Other]', '[null [null]]', '[null]', '[null null null]', '7']) {
    assert.ok(scanPdf(page(parms)).reasons?.includes('pdf_unsupported_decode_parms'), parms);
  }
});
