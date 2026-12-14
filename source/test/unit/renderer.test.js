// The renderer's pure logic — the parts that decide something and need no DOM.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { pathToFileURL } = require('url');

const load = (file) => import(pathToFileURL(path.join(__dirname, '../../src/renderer', file)).href);

test('automations match the sender address piece by piece, never the text', async () => {
  const m = await load('services/sender-match.js');

  assert.deepEqual(m.ruleTerms({ query: ' ACME BANK ; @shopco ;; news. ' }), ['acmebank', 'shopco', 'news']);
  assert.equal(m.senderAddress('"Shopco, Inc." <News@Mail.Shopco.com>'), 'news@mail.shopco.com');
  assert.equal(m.senderAddress('plain@example.com'), 'plain@example.com');

  const from = (address) => `Someone <${address}>`;
  assert.ok(m.senderMatchesTerm(from('x@e.acmebank.com'), 'acmebank'));
  assert.ok(m.senderMatchesTerm(from('acmebank@gmail.com'), 'acmebank'));
  assert.ok(m.senderMatchesTerm(from('no-reply_acmebank@mailer.net'), 'acmebank'));
  assert.ok(!m.senderMatchesTerm(from('x@e.acmebank.com'), 'acme'), 'part of a piece is not a match');
  assert.ok(!m.senderMatchesTerm(from('team@abbott.com'), 'bb'));
  // The display name is not the address.
  assert.ok(!m.senderMatchesTerm('Shopco <friend@gmail.com>', 'shopco'));

  // A term with a separator is a sequence of neighbouring pieces.
  assert.ok(m.senderMatchesTerm(from('news@mail.shopco.com'), 'shopco.com'));
  assert.ok(!m.senderMatchesTerm(from('news@shopco.mail.com'), 'shopco.com'));
  assert.ok(!m.senderMatchesTerm(from('a@b.c'), ''));

  assert.equal(m.ruleSearchQuery('shopco'), '(from:shopco OR shopco)');
  assert.equal(m.normalizeName('  Bancós '), 'bancos');
});

test('address lists, mailto links and unsubscribe headers', async () => {
  const a = await load('services/addresses.js');

  assert.deepEqual(a.splitAddressList('"Lima, Ana" <ana@example.com>, rui@example.com; x@y.z'), [
    '"Lima, Ana" <ana@example.com>', 'rui@example.com', 'x@y.z',
  ]);
  assert.equal(a.emailOf('"Lima, Ana" <ANA@Example.com>'), 'ana@example.com');
  assert.equal(a.emailOf('no address here'), '');
  assert.deepEqual(a.uniqueAddresses(['Ana <ana@x.com>', 'ANA@x.com', 'me@x.com', 'rui@x.com'], ['me@x.com']), ['Ana <ana@x.com>', 'rui@x.com']);

  assert.deepEqual(a.parseMailto('mailto:ana@example.com?subject=Hi%20there&body=Line'), { to: 'ana@example.com', subject: 'Hi there', body: 'Line' });
  assert.equal(a.parseMailto('https://example.com'), null);
  assert.equal(a.parseMailto('not a url'), null);

  assert.deepEqual(a.parseUnsubscribe('<mailto:leave@list.example>, <https://list.example/u?x=1>'), { type: 'url', value: 'https://list.example/u?x=1' });
  assert.deepEqual(a.parseUnsubscribe('<mailto:leave@list.example>'), { type: 'mailto', value: 'mailto:leave@list.example' });
  // Plain http and other schemes are not offered.
  assert.equal(a.parseUnsubscribe('<http://list.example/u>, <javascript:alert(1)>'), null);
  assert.equal(a.parseUnsubscribe(''), null);
});

test('remote content is noticed wherever an e-mail can hide it', async () => {
  const { hasRemoteContent } = await load('services/html-body.js');
  assert.ok(hasRemoteContent('<img src="https://t.example/p.gif">'));
  assert.ok(hasRemoteContent("<IMG width=1 SRC='//t.example/p.gif'>"));
  assert.ok(hasRemoteContent('<td style="background:url(http://t.example/bg.png)">'));
  assert.ok(hasRemoteContent('<table background="https://t.example/bg.png">'));
  assert.ok(!hasRemoteContent('<img src="cid:logo@x"> <img src="data:image/png;base64,AAAA"> <a href="https://example.com">x</a>'));
  assert.ok(!hasRemoteContent(''));
});

test('reply, reply to all and forward start with the right fields', async () => {
  globalThis.window = { electronAPI: {} }; // the bridge is only called when sending
  const { initialDraft } = await load('screens/compose.js');
  const account = { id: 'a', email: 'me@example.com' };
  const message = {
    from: 'Ana Lima <ana@example.com>',
    to: ['Me <me@example.com>', 'Rui <rui@example.com>'],
    cc: ['Bia <bia@example.com>', 'ME@example.com'],
    replyTo: '',
    subject: 'Plans',
    date: '2026-01-02T10:00:00Z',
    body: 'line one\n> quoted before',
    attachments: [{ id: 'f1', name: 'a.pdf', size: 10 }, { id: 'f2', name: 'logo.png', size: 5, inline: true }],
  };

  const reply = initialDraft({ mode: 'reply', message, account });
  assert.equal(reply.to, 'Ana Lima <ana@example.com>');
  assert.equal(reply.cc, '');
  assert.equal(reply.subject, 'Re: Plans');
  assert.match(reply.body, /Ana Lima wrote:\n> line one\n>> quoted before$/);

  const all = initialDraft({ mode: 'replyAll', message, account });
  assert.equal(all.to, 'Ana Lima <ana@example.com>');
  assert.equal(all.cc, 'Rui <rui@example.com>, Bia <bia@example.com>', 'everyone else, without me and without repeats');

  // Reply-To wins over From; "Re:" is not stacked.
  const list = initialDraft({ mode: 'reply', message: { ...message, replyTo: 'list@example.com', subject: 'RE: Plans' }, account });
  assert.equal(list.to, 'list@example.com');
  assert.equal(list.subject, 'RE: Plans');

  // Answering my own message writes to the same people again.
  const mine = initialDraft({ mode: 'replyAll', message: { ...message, from: 'Me <me@example.com>', to: ['Ana <ana@example.com>'], cc: ['Bia <bia@example.com>'] }, account });
  assert.equal(mine.to, 'Ana <ana@example.com>');
  assert.equal(mine.cc, 'Bia <bia@example.com>');

  const forward = initialDraft({ mode: 'forward', message, account });
  assert.equal(forward.to, '');
  assert.equal(forward.subject, 'Fwd: Plans');
  assert.match(forward.body, /Forwarded message[\s\S]*From: Ana Lima <ana@example\.com>[\s\S]*Subject: Plans[\s\S]*line one/);
  assert.deepEqual(forward.forwardable.map((f) => f.id), ['f1'], 'inline images are not offered as attachments');

  assert.deepEqual(initialDraft({ mode: 'new', to: 'x@y.z', subject: 's', body: 'b' }), { to: 'x@y.z', cc: '', subject: 's', body: 'b', forwardable: [] });
});

test('small formatters', async () => {
  const f = await load('services/format.js');
  assert.equal(f.escapeHtml(`<a href="x" onclick='y'>&`), '&lt;a href=&quot;x&quot; onclick=&#39;y&#39;&gt;&amp;');
  assert.equal(f.fromName('"Lima, Ana" <ana@example.com>'), 'Lima, Ana');
  assert.equal(f.fromName('ana@example.com'), 'ana@example.com');
  assert.equal(f.formatBytes(900), '900 B');
  assert.equal(f.formatBytes(2048), '2.0 KB');
  assert.equal(f.formatBytes(5 * 1024 * 1024), '5.0 MB');
  assert.equal(f.count(1, 'e-mail'), '1 e-mail');
  assert.equal(f.count(3, 'e-mail'), '3 e-mails');
  assert.ok(f.isNetworkError(new Error('Network error: getaddrinfo EAI_AGAIN')));
  assert.ok(!f.isNetworkError(new Error('Gmail: quota exceeded')));
  assert.ok(f.needsReconnect('me@x: authorization revoked or expired, reconnect the account'));
});
