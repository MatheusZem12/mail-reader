// E-mail address helpers. An address travels through the app as the plain
// header text ("Ana Lima <ana@example.com>"); these functions take it apart.

// Splits a header list on the commas that separate addresses — not on the ones
// inside a quoted display name ("Lima, Ana" <ana@example.com>) or a comment.
function splitAddressList(value) {
  const parts = [];
  let current = '';
  let inQuotes = false;
  let angleDepth = 0;
  let parenDepth = 0;
  const text = String(value || '');
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\' && inQuotes && i + 1 < text.length) {
      current += ch + text[++i];
      continue;
    }
    if (ch === '"') inQuotes = !inQuotes;
    else if (!inQuotes && ch === '<') angleDepth++;
    else if (!inQuotes && ch === '>') angleDepth = Math.max(0, angleDepth - 1);
    else if (!inQuotes && ch === '(') parenDepth++;
    else if (!inQuotes && ch === ')') parenDepth = Math.max(0, parenDepth - 1);

    if ((ch === ',' || ch === ';') && !inQuotes && angleDepth === 0 && parenDepth === 0) {
      if (current.trim()) parts.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

// "Ana Lima <ana@example.com>" → { name: 'Ana Lima', email: 'ana@example.com' }
function parseAddress(value) {
  const raw = String(value || '').trim();
  if (!raw) return { name: '', email: '' };
  const angled = raw.match(/^(.*)<([^<>]*)>\s*$/s);
  if (angled) {
    const name = angled[1].trim().replace(/^"(.*)"$/s, '$1').replace(/\\(.)/g, '$1').trim();
    return { name, email: angled[2].trim().toLowerCase() };
  }
  const bare = raw.match(/[^\s<>"(),;:]+@[^\s<>"(),;:]+/);
  return { name: '', email: bare ? bare[0].toLowerCase() : '' };
}

function parseAddressList(value) {
  return splitAddressList(value).map(parseAddress).filter((a) => a.email);
}

function extractEmail(value) {
  return parseAddress(value).email;
}

// Display names with anything beyond plain words must be quoted in a header.
function formatAddress({ name, email }) {
  if (!email) return '';
  if (!name || name.toLowerCase() === email.toLowerCase()) return email;
  if (/^[\p{L}\p{N} .'_-]+$/u.test(name) && !/^\s|\s$/.test(name)) return `${name} <${email}>`;
  return `"${name.replace(/(["\\])/g, '\\$1')}" <${email}>`;
}

function isValidEmail(email) {
  return /^[^\s@<>"(),;:]+@[^\s@<>"(),;:]+\.[^\s@<>"(),;:.]+$/.test(String(email || ''));
}

// Second-level labels that work as a public suffix under a country code
// ("shop.com.br", "bbc.co.uk"). Not the full public suffix list — just enough
// to group a company's subdomains under one name in the Domains screen.
const COUNTRY_SECOND_LEVEL = new Set([
  'com', 'co', 'net', 'org', 'gov', 'edu', 'ac', 'mil', 'nom', 'ne', 'or', 'go', 'gob', 'ind', 'adv',
]);

// "news.mkt.shop.com.br" → "shop.com.br"; "e.acmebank.com" → "acmebank.com"
function registrableDomain(host) {
  const labels = String(host || '').toLowerCase().replace(/\.+$/, '').split('.').filter(Boolean);
  if (labels.length <= 2) return labels.join('.');
  const tld = labels[labels.length - 1];
  const second = labels[labels.length - 2];
  const take = tld.length === 2 && COUNTRY_SECOND_LEVEL.has(second) ? 3 : 2;
  return labels.slice(-take).join('.');
}

function senderDomain(from) {
  const email = extractEmail(from);
  const at = email.lastIndexOf('@');
  if (at === -1) return null;
  const host = email.slice(at + 1).replace(/[^a-z0-9.-]/g, '');
  return host.includes('.') ? registrableDomain(host) : null;
}

function senderName(from) {
  return parseAddress(from).name;
}

module.exports = {
  splitAddressList,
  parseAddress,
  parseAddressList,
  extractEmail,
  formatAddress,
  isValidEmail,
  registrableDomain,
  senderDomain,
  senderName,
};
