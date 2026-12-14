// Address-header parsing for the compose window (who to reply to).

// Splits on the commas that separate addresses — not on the ones inside a
// quoted display name ("Lima, Ana" <ana@example.com>).
export function splitAddressList(value) {
  const parts = [];
  let current = '';
  let inQuotes = false;
  let angleDepth = 0;
  for (const ch of String(value || '')) {
    if (ch === '"') inQuotes = !inQuotes;
    else if (!inQuotes && ch === '<') angleDepth++;
    else if (!inQuotes && ch === '>') angleDepth = Math.max(0, angleDepth - 1);

    if ((ch === ',' || ch === ';') && !inQuotes && angleDepth === 0) {
      if (current.trim()) parts.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

export function emailOf(address) {
  const raw = String(address || '');
  const angled = raw.match(/<([^<>]+)>/);
  const found = angled ? angled[1] : (raw.match(/[^\s<>"(),;:]+@[^\s<>"(),;:]+/) || [''])[0];
  return found.trim().toLowerCase();
}

// Removes duplicates (by address) and the addresses in `exclude`.
export function uniqueAddresses(list, exclude = []) {
  const seen = new Set(exclude.map((e) => String(e).toLowerCase()));
  const result = [];
  for (const address of list) {
    const email = emailOf(address);
    if (!email || seen.has(email)) continue;
    seen.add(email);
    result.push(address);
  }
  return result;
}

// What a "mailto:" link asks for: { to, subject, body }.
export function parseMailto(href) {
  try {
    const url = new URL(href);
    if (url.protocol !== 'mailto:') return null;
    return {
      to: decodeURIComponent(url.pathname || ''),
      subject: url.searchParams.get('subject') || '',
      body: url.searchParams.get('body') || '',
    };
  } catch {
    return null;
  }
}

// The first target of a List-Unsubscribe header, preferring a web link.
// Returns { type: 'url' | 'mailto', value } or null.
export function parseUnsubscribe(header) {
  const targets = [...String(header || '').matchAll(/<([^<>]+)>/g)].map((m) => m[1].trim());
  const url = targets.find((t) => /^https:\/\//i.test(t));
  if (url) return { type: 'url', value: url };
  const mailto = targets.find((t) => /^mailto:/i.test(t));
  if (mailto) return { type: 'mailto', value: mailto };
  return null;
}
