// Repairs a PEM that lost its line breaks (a vault may return it on one line, with spaces or nothing between the
// header, the base64 body and the footer). Returns canonical PEM: header, body wrapped at 64 chars, footer, "\n" endings.
// Anything that is not a plain PEM block (no markers, or an encrypted PEM with headers) is returned unchanged.
// Never logs or throws on content: the key never appears in an error message.
const PEM_RE = /-----BEGIN ([A-Z0-9 ]+?)-----([\s\S]*?)-----END \1-----/;

export function normalizePem(input) {
  if (typeof input !== 'string' && !Buffer.isBuffer(input)) return input;
  const s = String(input);
  const m = PEM_RE.exec(s);
  if (!m) return input;
  const label = m[1];
  const raw = m[2].replace(/\\r|\\n/g, ''); // literal backslash-n left by an env/JSON round trip
  if (raw.includes(':')) return input; // RFC 1421 headers (Proc-Type, DEK-Info): leave as-is
  const body = raw.replace(/\s+/g, '');
  if (!body || !/^[A-Za-z0-9+/]+={0,2}$/.test(body)) return input;
  const lines = body.match(/.{1,64}/g).join('\n');
  return `-----BEGIN ${label}-----\n${lines}\n-----END ${label}-----\n`;
}
