// How an automation decides that an e-mail came from one of its senders.
// Pure functions — the Automator screen runs them and the tests check them.

// A rule's terms: several senders separated by ";" — "acmebank;shopco;news"
// cleans all three at once. Typing an "@" in front or the full domain
// ("shopco.com") is tolerated.
export function ruleTerms(rule) {
  return String(rule?.query || '')
    .split(';')
    .map((t) => normalizeTerm(t))
    .filter(Boolean);
}

// Space is the only character that vanishes without separating: "ACME BANK" is
// one word ("acmebank"). Other special characters stay and count as
// separators; at the ends ("@shopco", "shopco.") they are typing noise.
export function normalizeTerm(term) {
  return String(term || '')
    .toLowerCase()
    .replace(/\s+/g, '')
    .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
}

// The address from the From header ("Name <x@domain.com>"). Only the address:
// the display name is left out on purpose, or someone named "Shopco" writing
// from a personal Gmail would match without being Shopco.
export function senderAddress(from) {
  const raw = String(from || '');
  const inAngles = raw.match(/<([^>]+)>/);
  const address = inAngles ? inAngles[1] : (raw.match(/\S+@\S+/)?.[0] || '');
  return address.trim().toLowerCase();
}

// Everything that isn't a letter or a digit splits a piece: "@", ".", "_", "-"…
const PIECE_SEPARATOR = /[^\p{L}\p{N}]+/u;

// Compared piece by piece, and EQUAL — not "starts with":
//
//   x@e.acmebank.com         →  [x, e, acmebank, com]
//   acmebank@gmail.com       →  [acmebank, gmail, com]
//   no-reply_acmebank@...    →  [no, reply, acmebank, ...]
//   term "acmebank"          →  matches all three (before or after the @)
//   term "acme"              →  no piece is "acme": matches nothing
//   term "bb"                →  no piece is "bb": @abbott.com stays
//
// A term with a separator ("shopco.com", "acme-bank") is a sequence: its pieces
// must appear in the same order, next to each other.
export function addressMatchesTerm(address, term) {
  if (!address || !term) return false;
  const pieces = address.split(PIECE_SEPARATOR).filter(Boolean);
  const wanted = term.split(PIECE_SEPARATOR).filter(Boolean);
  if (wanted.length === 0 || wanted.length > pieces.length) return false;
  return pieces.some((_, i) => wanted.every((w, j) => pieces[i + j] === w));
}

// What the provider's search returns still matches subject and body — it is a
// coarse sieve. This decides: without it, an e-mail that merely *mentions*
// "shopco" would go to the trash along with Shopco's own.
export function senderMatchesTerm(from, term) {
  return addressMatchesTerm(senderAddress(from), term);
}

// The search sent to the provider: "from:" so Gmail/Graph filter by sender,
// with the loose term in an OR because neither guarantees matching part of a
// word inside an address — better to fetch too much and sift here.
export function ruleSearchQuery(term) {
  return `(from:${term} OR ${term})`;
}

export function formatTerms(rule) {
  return ruleTerms(rule).map((t) => `"${t}"`).join(', ');
}

// Two rules with the same name can't be told apart in the list. Compared
// without accents, case or surrounding spaces.
export function normalizeName(name) {
  return String(name || '').trim().toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
}
