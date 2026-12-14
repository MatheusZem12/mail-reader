// Text helpers shared by the providers: entities, HTML → text, base64url and
// charset-aware decoding of message bodies.

const NAMED_ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', copy: '©', reg: '®',
  hellip: '…', ndash: '–', mdash: '—', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”',
  bull: '•', middot: '·', euro: '€', trade: '™', laquo: '«', raquo: '»', deg: '°',
};

function codePointToString(code) {
  if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return '';
  try {
    return String.fromCodePoint(code);
  } catch {
    return '';
  }
}

function decodeHtmlEntities(text) {
  return String(text || '').replace(/&(#x[0-9a-f]+|#\d+|[a-z]+\d*);/gi, (match, entity) => {
    if (entity[0] === '#') {
      const code = entity[1] === 'x' || entity[1] === 'X'
        ? parseInt(entity.slice(2), 16)
        : parseInt(entity.slice(1), 10);
      return codePointToString(code) || match;
    }
    return NAMED_ENTITIES[entity.toLowerCase()] ?? match;
  });
}

// A readable plain-text rendering of an HTML body: used when a message has no
// text/plain part, and to quote the original in a reply.
function htmlToText(html) {
  const text = String(html || '')
    .replace(/<(style|script|head|title)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|li|h[1-6]|table|blockquote)>/gi, '\n')
    .replace(/<li\b[^>]*>/gi, '• ')
    .replace(/<[^>]+>/g, '');
  return decodeHtmlEntities(text)
    .replace(/[ \t\f\v ]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function base64UrlToBuffer(data) {
  if (!data) return Buffer.alloc(0);
  return Buffer.from(String(data).replace(/-/g, '+').replace(/_/g, '/'), 'base64');
}

function bufferToBase64Url(buffer) {
  return Buffer.from(buffer).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// Decodes a body part. UTF-8 is tried first and strictly: when the bytes aren't
// valid UTF-8 the part's declared charset is used, and windows-1252 is the last
// resort — it decodes any byte and is what old mailers meant by "latin1".
function decodeBytes(buffer, charset) {
  if (!buffer || buffer.length === 0) return '';
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch {}
  const declared = String(charset || '').trim().toLowerCase();
  if (declared && declared !== 'utf-8' && declared !== 'utf8') {
    try {
      return new TextDecoder(declared).decode(buffer);
    } catch {}
  }
  return new TextDecoder('windows-1252').decode(buffer);
}

function charsetOf(contentType) {
  const match = String(contentType || '').match(/charset\s*=\s*"?([^";\s]+)/i);
  return match ? match[1] : '';
}

function formatBytes(bytes) {
  const size = Number(bytes) || 0;
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(size < 10240 ? 1 : 0)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

module.exports = {
  decodeHtmlEntities,
  htmlToText,
  escapeHtml,
  base64UrlToBuffer,
  bufferToBase64Url,
  decodeBytes,
  charsetOf,
  formatBytes,
};
