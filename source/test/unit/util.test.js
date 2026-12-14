const test = require('node:test');
const assert = require('node:assert/strict');

const addresses = require('../../src/main/util/addresses');
const text = require('../../src/main/util/text');
const { buildMime, encodeHeaderText } = require('../../src/main/util/mime');
const { mapWithConcurrency, createQueue } = require('../../src/main/util/concurrency');

test('address lists split on the right commas', () => {
  const list = addresses.parseAddressList('"Lima, Ana" <Ana@Example.com>, bob@example.com; Carla Souza <carla@x.org>');
  assert.deepEqual(list, [
    { name: 'Lima, Ana', email: 'ana@example.com' },
    { name: '', email: 'bob@example.com' },
    { name: 'Carla Souza', email: 'carla@x.org' },
  ]);
  assert.deepEqual(addresses.parseAddressList(''), []);
  assert.equal(addresses.extractEmail('No Reply <NO-REPLY@Shop.com>'), 'no-reply@shop.com');
});

test('formatAddress quotes names that need it', () => {
  assert.equal(addresses.formatAddress({ name: 'Ana Lima', email: 'a@b.co' }), 'Ana Lima <a@b.co>');
  assert.equal(addresses.formatAddress({ name: 'Lima, Ana', email: 'a@b.co' }), '"Lima, Ana" <a@b.co>');
  assert.equal(addresses.formatAddress({ name: 'a@b.co', email: 'a@b.co' }), 'a@b.co');
  assert.equal(addresses.formatAddress({ name: '', email: '' }), '');
});

test('isValidEmail', () => {
  assert.ok(addresses.isValidEmail('a.b+c@sub.example.com'));
  for (const bad of ['', 'a@b', 'a b@c.com', '@c.com', 'a@.com', 'a@b.com,x']) {
    assert.equal(addresses.isValidEmail(bad), false, bad);
  }
});

test('senders are grouped by registrable domain', () => {
  assert.equal(addresses.senderDomain('Shop <news@mkt.shop.com.br>'), 'shop.com.br');
  assert.equal(addresses.senderDomain('x@e.acmebank.com'), 'acmebank.com');
  assert.equal(addresses.senderDomain('x@bbc.co.uk'), 'bbc.co.uk');
  assert.equal(addresses.senderDomain('x@mail.example.io'), 'example.io');
  assert.equal(addresses.senderDomain('x@gmail.com'), 'gmail.com');
  assert.equal(addresses.senderDomain('nobody'), null);
  assert.equal(addresses.senderDomain('x@localhost'), null);
});

test('html entities, including the ones outside the BMP', () => {
  assert.equal(text.decodeHtmlEntities('a &amp; b &lt;c&gt; &quot;d&quot; &#39;e&#39; &nbsp;f'), 'a & b <c> "d" \'e\'  f');
  assert.equal(text.decodeHtmlEntities('&#128512; &#x1F600; &hellip;'), '😀 😀 …');
  assert.equal(text.decodeHtmlEntities('&unknown; &#99999999999;'), '&unknown; &#99999999999;');
});

test('htmlToText keeps the structure and drops style/script', () => {
  const html = '<style>p{color:red}</style><p>Hello <b>Ana</b></p><script>x()</script><ul><li>one</li><li>two</li></ul><div>bye&nbsp;now</div>';
  assert.equal(text.htmlToText(html), 'Hello Ana\n• one\n• two\nbye now');
});

test('escapeHtml escapes both kinds of quote', () => {
  assert.equal(text.escapeHtml(`<a href="x" onclick='y'>&`), '&lt;a href=&quot;x&quot; onclick=&#39;y&#39;&gt;&amp;');
});

test('decodeBytes: UTF-8 first, then the declared charset', () => {
  assert.equal(text.decodeBytes(Buffer.from('ação', 'utf-8'), 'iso-8859-1'), 'ação');
  assert.equal(text.decodeBytes(Buffer.from('ação', 'latin1'), 'iso-8859-1'), 'ação');
  assert.equal(text.decodeBytes(Buffer.from('ação', 'latin1'), ''), 'ação');
  assert.equal(text.decodeBytes(Buffer.from('ação', 'latin1'), 'not-a-charset'), 'ação');
  assert.equal(text.charsetOf('text/html; charset="ISO-8859-1"'), 'ISO-8859-1');
});

test('base64url round trip', () => {
  const data = Buffer.from([251, 255, 254, 0, 1, 2, 3]);
  const encoded = text.bufferToBase64Url(data);
  assert.doesNotMatch(encoded, /[+/=]/);
  assert.deepEqual(text.base64UrlToBuffer(encoded), data);
});

function parseMime(buffer) {
  const raw = buffer.toString('utf-8');
  const [head, ...rest] = raw.split('\r\n\r\n');
  const headers = {};
  for (const line of head.replace(/\r\n[ \t]+/g, ' ').split('\r\n')) {
    const index = line.indexOf(':');
    headers[line.slice(0, index).toLowerCase()] = line.slice(index + 1).trim();
  }
  return { raw, headers, body: rest.join('\r\n\r\n') };
}

// As a mail client does: white space between two encoded-words is dropped.
function decodeWords(value) {
  return value
    .replace(/\?=\s+=\?/g, '?==?')
    .replace(/=\?UTF-8\?B\?([^?]*)\?=/g, (_, b64) => Buffer.from(b64, 'base64').toString('utf-8'));
}

test('buildMime: a plain message', () => {
  const { headers, body, raw } = parseMime(buildMime({
    from: { name: 'Ana', email: 'ana@example.com' },
    to: [{ name: 'Bob', email: 'bob@example.com' }],
    cc: [{ name: '', email: 'c@example.com' }],
    subject: 'Hello',
    text: 'Line one\nLine two',
    inReplyTo: '<abc@x>',
    references: '<r1@x> <abc@x>',
  }));
  assert.equal(headers.from, 'Ana <ana@example.com>');
  assert.equal(headers.to, 'Bob <bob@example.com>');
  assert.equal(headers.cc, 'c@example.com');
  assert.equal(headers.subject, 'Hello');
  assert.equal(headers['in-reply-to'], '<abc@x>');
  assert.equal(headers.references, '<r1@x> <abc@x>');
  assert.equal(headers['mime-version'], '1.0');
  assert.match(headers['content-type'], /^text\/plain; charset=UTF-8$/);
  assert.equal(Buffer.from(body, 'base64').toString('utf-8'), 'Line one\r\nLine two');
  assert.doesNotMatch(raw, /[^\r]\n/, 'every line break is CRLF');
});

test('buildMime: non-ASCII headers are encoded and survive a round trip', () => {
  const subject = 'Reunião amanhã às 15h — confirmação da programação do evento 🎉 e mais detalhes';
  const { headers, raw } = parseMime(buildMime({
    from: { name: 'José Conceição', email: 'jose@example.com' },
    to: [{ name: '', email: 'x@example.com' }],
    subject,
    text: 'olá',
  }));
  assert.equal(decodeWords(headers.subject), subject);
  assert.equal(decodeWords(headers.from), 'José Conceição <jose@example.com>');
  assert.ok(/^[\x00-\x7f]*$/.test(raw.split('\r\n\r\n')[0]), 'headers are pure ASCII');
  for (const line of raw.split('\r\n')) assert.ok(line.length <= 78, `line too long: ${line.length}`);
});

test('buildMime: header injection is neutralized', () => {
  const { headers, raw } = parseMime(buildMime({
    from: { name: '', email: 'a@example.com' },
    to: [{ name: 'Eve\r\nBcc: victim@example.com', email: 'e@example.com' }],
    subject: 'Hi\r\nBcc: victim@example.com',
    text: 'x',
    inReplyTo: '<a@b>\r\nX-Evil: 1',
  }));
  assert.equal(headers.bcc, undefined);
  assert.equal(headers['x-evil'], undefined);
  assert.equal(raw.split('\r\n').filter((l) => /^Bcc:/i.test(l)).length, 0);
});

test('buildMime: attachments', () => {
  const pdf = Buffer.from('%PDF-1.4 fake content '.repeat(20));
  const { headers, body } = parseMime(buildMime({
    from: { name: '', email: 'a@example.com' },
    to: [{ name: '', email: 'b@example.com' }],
    subject: 'Files',
    text: 'see attached',
    attachments: [{ name: 'relatório final.pdf', mimeType: 'application/pdf', content: pdf }],
  }));
  const boundary = headers['content-type'].match(/boundary="([^"]+)"/)[1];
  const parts = body.split(`--${boundary}`).slice(1, -1);
  assert.equal(parts.length, 2);
  assert.match(parts[1], /filename\*=UTF-8''relat%C3%B3rio%20final\.pdf/);
  assert.match(parts[1], /filename="relat_rio final\.pdf"/);
  const encoded = parts[1].split('\r\n\r\n')[1].replace(/\r\n/g, '');
  assert.deepEqual(Buffer.from(encoded, 'base64'), pdf);
  assert.ok(body.trimEnd().endsWith(`--${boundary}--`));
});

test('encodeHeaderText leaves ASCII alone', () => {
  assert.equal(encodeHeaderText('Plain subject'), 'Plain subject');
});

test('mapWithConcurrency respects the limit and the order', async () => {
  let inFlight = 0;
  let peak = 0;
  const result = await mapWithConcurrency([5, 1, 4, 2, 3, 6], 2, async (n) => {
    inFlight++;
    peak = Math.max(peak, inFlight);
    await new Promise((r) => setTimeout(r, n));
    inFlight--;
    return n * 2;
  });
  assert.deepEqual(result, [10, 2, 8, 4, 6, 12]);
  assert.equal(peak, 2);
  assert.deepEqual(await mapWithConcurrency([], 3, async () => 1), []);
});

test('createQueue runs tasks one at a time and survives a failure', async () => {
  const enqueue = createQueue();
  const log = [];
  const a = enqueue(async () => { log.push('a1'); await new Promise((r) => setTimeout(r, 5)); log.push('a2'); });
  const b = enqueue(async () => { log.push('b'); throw new Error('boom'); });
  const c = enqueue(async () => { log.push('c'); return 7; });
  await a;
  await assert.rejects(b, /boom/);
  assert.equal(await c, 7);
  assert.deepEqual(log, ['a1', 'a2', 'b', 'c']);
});
