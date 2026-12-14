// Small presentation helpers shared by the screens.

export function escapeHtml(text) {
  if (text == null) return '';
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// The display name of an address header, or the address when there is none.
export function fromName(from) {
  if (!from) return '';
  const match = String(from).match(/^\s*"?([^"<]+?)"?\s*</);
  return match ? match[1].trim() : String(from).replace(/[<>]/g, '').trim();
}

export function formatDateCompact(isoString) {
  if (!isoString) return '';
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return '';
  const now = new Date();
  if (date.toDateString() === now.toDateString()) {
    return date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  }
  if (date.getFullYear() === now.getFullYear()) {
    return date.toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
  }
  return date.toLocaleDateString(undefined, { day: '2-digit', month: '2-digit', year: '2-digit' });
}

export function formatDateFull(isoString) {
  if (!isoString) return '';
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString(undefined, {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function formatBytes(bytes) {
  const size = Number(bytes) || 0;
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(size < 10240 ? 1 : 0)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

// "1 e-mail", "3 e-mails"
export function count(n, word) {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

// Network/DNS failures — used to say "no connection" instead of showing the
// raw error and to stop a bulk operation that can only keep failing.
export function isNetworkError(err) {
  const msg = (err && err.message ? err.message : String(err || '')).toLowerCase();
  return /network error|eai_again|enotfound|econnrefused|econnreset|etimedout|epipe|getaddrinfo|failed to fetch|socket hang up|offline/.test(msg);
}

export function needsReconnect(message) {
  return /reconnect|authorization revoked|session expired|refresh token/i.test(message || '');
}
