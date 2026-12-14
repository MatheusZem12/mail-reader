// Builds the RFC 5322 message that both providers accept for sending (Gmail as
// `raw`, Graph as a base64 MIME body). Plain-text body in UTF-8, optional
// attachments, optional threading headers.

const crypto = require('crypto');
const { formatAddress } = require('./addresses');

const CRLF = '\r\n';

// Header text outside ASCII goes out as RFC 2047 encoded-words, split so that
// no line passes 76 characters (39 bytes become 52 in base64, plus 12 of
// wrapping, plus the longest header name) and no multi-byte character is cut
// in half.
function encodeHeaderText(text) {
  const value = String(text ?? '').replace(/[\r\n]+/g, ' ');
  if (/^[\x20-\x7e]*$/.test(value)) return value;

  const words = [];
  let chunk = '';
  for (const char of value) {
    if (Buffer.byteLength(chunk + char, 'utf-8') > 39) {
      words.push(chunk);
      chunk = '';
    }
    chunk += char;
  }
  if (chunk) words.push(chunk);
  return words.map((w) => `=?UTF-8?B?${Buffer.from(w, 'utf-8').toString('base64')}?=`).join(`${CRLF} `);
}

function encodeAddressHeader(addresses) {
  return addresses
    .filter((a) => a && a.email)
    .map(({ name, email }) => {
      const safeEmail = email.replace(/[\r\n<>]/g, '');
      if (!name || /^[\x20-\x7e]*$/.test(name)) return formatAddress({ name, email: safeEmail });
      return `${encodeHeaderText(name)} <${safeEmail}>`;
    })
    .join(`,${CRLF} `);
}

function wrapBase64(buffer) {
  return Buffer.from(buffer).toString('base64').replace(/(.{76})/g, `$1${CRLF}`).replace(/\r\n$/, '');
}

// RFC 2231 for the real name plus an ASCII fallback for clients that ignore it.
function fileNameParams(name) {
  const clean = String(name || 'attachment').replace(/[\r\n"\\/]/g, '_');
  const ascii = clean.replace(/[^\x20-\x7e]/g, '_');
  if (ascii === clean) return `"${ascii}"`;
  return `"${ascii}"; filename*=UTF-8''${encodeURIComponent(clean)}`;
}

function normalizeNewlines(text) {
  return String(text ?? '').replace(/\r\n?/g, '\n').replace(/\n/g, CRLF);
}

function sanitizeHeaderValue(value) {
  return String(value ?? '').replace(/[\r\n]+/g, ' ').trim();
}

// message: { from, to[], cc[], bcc[], subject, text, inReplyTo, references,
//            attachments: [{ name, mimeType, content: Buffer }] }
// Addresses are { name, email } objects.
function buildMime(message) {
  const { from, to = [], cc = [], bcc = [], subject = '', text = '', inReplyTo, references, attachments = [] } = message;

  const headers = [];
  headers.push(`From: ${encodeAddressHeader([from])}`);
  if (to.length) headers.push(`To: ${encodeAddressHeader(to)}`);
  if (cc.length) headers.push(`Cc: ${encodeAddressHeader(cc)}`);
  if (bcc.length) headers.push(`Bcc: ${encodeAddressHeader(bcc)}`);
  headers.push(`Subject: ${encodeHeaderText(subject)}`);
  headers.push(`Date: ${new Date().toUTCString().replace('GMT', '+0000')}`);
  if (inReplyTo) headers.push(`In-Reply-To: ${sanitizeHeaderValue(inReplyTo)}`);
  if (references) headers.push(`References: ${sanitizeHeaderValue(references)}`);
  headers.push('MIME-Version: 1.0');

  const textPart = [
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    wrapBase64(Buffer.from(normalizeNewlines(text), 'utf-8')),
  ].join(CRLF);

  if (attachments.length === 0) {
    return Buffer.from(`${headers.join(CRLF)}${CRLF}${textPart}${CRLF}`, 'utf-8');
  }

  const boundary = `=_mail-reader_${crypto.randomBytes(12).toString('hex')}`;
  const parts = [textPart];
  for (const attachment of attachments) {
    const type = sanitizeHeaderValue(attachment.mimeType) || 'application/octet-stream';
    parts.push([
      `Content-Type: ${type}; name=${fileNameParams(attachment.name)}`,
      `Content-Disposition: attachment; filename=${fileNameParams(attachment.name)}`,
      'Content-Transfer-Encoding: base64',
      '',
      wrapBase64(attachment.content),
    ].join(CRLF));
  }

  const body = parts.map((part) => `--${boundary}${CRLF}${part}${CRLF}`).join('') + `--${boundary}--${CRLF}`;
  headers.push(`Content-Type: multipart/mixed; boundary="${boundary}"`);
  return Buffer.from(`${headers.join(CRLF)}${CRLF}${CRLF}${body}`, 'utf-8');
}

module.exports = { buildMime, encodeHeaderText };
