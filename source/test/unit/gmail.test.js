const test = require('node:test');
const assert = require('node:assert/strict');

const gmail = require('../../src/main/providers/gmail');
const { createFakeFetch } = require('../fakes/fake-fetch');
const { createFakeGmail } = require('../fakes/fake-gmail');

const account = { id: 'google-me@gmail.test', provider: 'google', email: 'me@gmail.test', accessToken: 'gmail-token' };

function setup(t, messages) {
  const fake = createFakeGmail({ messages });
  const fetch = createFakeFetch({ [fake.origin]: fake.handler });
  const original = globalThis.fetch;
  globalThis.fetch = fetch;
  t.after(() => { globalThis.fetch = original; });
  return { fake, fetch };
}

const listing = (filters) => gmail.createListing(async () => account, filters);
const ids = (rows) => rows.map((r) => r.id.split('::')[2]);

test('buildQuery', () => {
  assert.equal(gmail.buildQuery({ folder: 'inbox' }), 'in:inbox');
  assert.equal(
    gmail.buildQuery({ folder: 'trash', query: 'from:shop', dateFrom: '2026-01-01', dateTo: '2026-01-31', unreadOnly: true }),
    'in:trash after:2026/01/01 before:2026/02/01 is:unread from:shop'
  );
  assert.equal(gmail.buildQuery({ folder: 'archive' }), '-in:inbox -in:sent -in:draft -in:chats');
});

test('rows: one per thread, built from its newest message', async (t) => {
  setup(t, [
    { id: 'a1', threadId: 'A', date: '2026-01-01T10:00:00Z', labelIds: ['INBOX'], headers: { From: 'Ana <ana@x.com>', Subject: 'Trip' }, snippet: 'first' },
    { id: 'a2', threadId: 'A', date: '2026-01-03T10:00:00Z', labelIds: ['INBOX', 'UNREAD', 'STARRED'], headers: { From: 'Bob <bob@x.com>', Subject: 'Re: Trip' }, snippet: 'Tom &amp; Jerry &#39;s' },
    { id: 'b1', threadId: 'B', date: '2026-01-02T10:00:00Z', labelIds: ['INBOX'], headers: { From: 'Shop <news@shop.com>', Subject: 'Invoice' }, attachments: [{ filename: 'inv.pdf', mimeType: 'application/pdf', data: Buffer.from('pdf') }] },
    { id: 's1', threadId: 'S', date: '2026-01-04T10:00:00Z', labelIds: ['SPAM', 'UNREAD'], headers: { Subject: 'Win' } },
  ]);

  const l = listing({ folder: 'inbox' });
  const page = await l.next(50);
  assert.deepEqual(ids(page.rows), ['A', 'B']);
  assert.equal(page.hasMore, false);
  assert.equal(l.total, 2);

  const [a, b] = page.rows;
  assert.equal(a.id, 'google::google-me@gmail.test::A');
  assert.equal(a.subject, 'Re: Trip');
  assert.equal(a.from, 'Bob <bob@x.com>');
  assert.equal(a.snippet, "Tom & Jerry 's");
  assert.equal(a.messageCount, 2);
  assert.equal(a.isRead, false);
  assert.equal(a.isStarred, true);
  assert.equal(a.hasAttachments, false);
  assert.equal(b.isRead, true);
  assert.equal(b.hasAttachments, true);

  assert.deepEqual(ids((await listing({ folder: 'spam' }).next(50)).rows), ['S']);
  assert.deepEqual(ids((await listing({ folder: 'starred' }).next(50)).rows), ['A']);
  assert.deepEqual(ids((await listing({ folder: 'inbox', unreadOnly: true }).next(50)).rows), ['A']);
  assert.deepEqual(ids((await listing({ folder: 'inbox', query: 'invoice' }).next(50)).rows), ['B']);
  assert.deepEqual(ids((await listing({ folder: 'inbox', dateFrom: '2026-01-02', dateTo: '2026-01-02' }).next(50)).rows), ['B']);
});

test('newest first is lazy; the exact total arrives when the count completes', async (t) => {
  const messages = Array.from({ length: 1230 }, (_, i) => ({
    id: `m${i}`, threadId: `T${i}`, labelIds: ['INBOX'], date: new Date(Date.UTC(2026, 0, 1) + i * 60000).toISOString(),
  }));
  const { fetch } = setup(t, messages);

  const l = listing({ folder: 'inbox', sortOrder: 'desc' });
  const first = await l.next(50);
  assert.equal(first.rows.length, 50);
  assert.equal(ids(first.rows)[0], 'T1229');
  assert.equal(first.hasMore, true);
  assert.equal(l.total, null, 'not counted yet');
  assert.equal(fetch.count(/GET .*\/threads\?/), 1, 'one page of ids is enough for the first screen');

  const second = await l.next(50);
  assert.equal(ids(second.rows)[0], 'T1179');
  assert.equal(fetch.count(/GET .*\/threads\?/), 1);

  assert.equal(await l.complete(), 1230);
  assert.equal(fetch.count(/GET .*\/threads\?/), 3);
  l.adjustTotal(-2);
  assert.equal(l.total, 1228);
});

test('oldest first collects every id, then reverses', async (t) => {
  const messages = Array.from({ length: 620 }, (_, i) => ({
    id: `m${i}`, threadId: `T${i}`, labelIds: ['INBOX'], date: new Date(Date.UTC(2026, 0, 1) + i * 60000).toISOString(),
  }));
  setup(t, messages);
  const l = listing({ folder: 'inbox', sortOrder: 'asc' });
  const page = await l.next(3);
  assert.deepEqual(ids(page.rows), ['T0', 'T1', 'T2']);
  assert.equal(l.total, 620);
  assert.equal(page.hasMore, true);
});

test('a cancelled listing stops counting', async (t) => {
  const messages = Array.from({ length: 1600 }, (_, i) => ({ id: `m${i}`, threadId: `T${i}`, labelIds: ['INBOX'] }));
  const { fetch } = setup(t, messages);
  const l = listing({ folder: 'inbox' });
  await l.next(10);
  l.cancel();
  assert.equal(await l.complete(), null);
  assert.equal(fetch.count(/GET .*\/threads\?/), 1);
});

test('a thread deleted elsewhere mid-listing is skipped', async (t) => {
  const { fake } = setup(t, [
    { id: 'a', threadId: 'A', labelIds: ['INBOX'], date: '2026-01-02' },
    { id: 'b', threadId: 'B', labelIds: ['INBOX'], date: '2026-01-01' },
  ]);
  const original = fake.handler;
  const fetchOriginal = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (/\/threads\/A\?/.test(String(url))) fake.state.messages = fake.state.messages.filter((m) => m.threadId !== 'A');
    return fetchOriginal(url, init);
  };
  const page = await listing({ folder: 'inbox' }).next(50);
  assert.deepEqual(ids(page.rows), ['B']);
  assert.ok(original);
});

test('getThread: bodies, charsets, attachments and headers', async (t) => {
  setup(t, [
    {
      id: 'x1', threadId: 'X', date: '2026-01-01T10:00:00Z',
      headers: { From: 'Loja <news@loja.com.br>', To: 'me@gmail.test, "Lima, Ana" <ana@x.com>', Cc: 'c@x.com', Subject: 'Promoção', 'Message-ID': '<id1@loja>', References: '<r0@loja>', 'List-Unsubscribe': '<https://loja.com.br/unsub>, <mailto:unsub@loja.com.br>', 'Reply-To': 'sac@loja.com.br' },
      text: 'Olá, promoção de verão', html: '<p>Olá, <b>promoção</b> <img src="cid:logo1"></p>', charset: 'iso-8859-1',
      attachments: [
        { filename: 'logo.png', mimeType: 'image/png', data: Buffer.from('PNGDATA'), contentId: 'logo1' },
        { filename: 'catálogo.pdf', mimeType: 'application/pdf', data: Buffer.from('PDFDATA') },
        { filename: 'notes.txt', mimeType: 'text/plain', data: Buffer.from('attached text, not the body') },
      ],
    },
    { id: 'x2', threadId: 'X', date: '2026-01-02T10:00:00Z', labelIds: ['INBOX'], headers: { Subject: 'Re: Promoção' }, html: '<div>Only &amp; html</div>' },
  ]);

  const [first, second] = await gmail.getThread(account, 'X');
  assert.equal(first.body, 'Olá, promoção de verão', 'latin1 body decoded, text attachment left out');
  assert.match(first.bodyHtml, /<b>promoção<\/b>/);
  assert.deepEqual(first.to, ['me@gmail.test', '"Lima, Ana" <ana@x.com>']);
  assert.deepEqual(first.cc, ['c@x.com']);
  assert.equal(first.replyTo, 'sac@loja.com.br');
  assert.equal(first.messageIdHeader, '<id1@loja>');
  assert.equal(first.references, '<r0@loja>');
  assert.match(first.listUnsubscribe, /unsub/);
  assert.equal(first.isRead, false);
  assert.deepEqual(first.attachments.map((a) => [a.name, a.inline, a.contentId, a.size]), [
    ['logo.png', true, 'logo1', 7],
    ['catálogo.pdf', false, '', 7],
    ['notes.txt', false, '', 27],
  ]);
  assert.equal(second.body, 'Only & html', 'no text part: derived from the HTML');
  assert.equal(second.isRead, true);

  // Attachment ids are MIME part ids: they still work on a later fetch, when
  // Gmail's own attachmentId has changed.
  const pdf = await gmail.getAttachment(account, 'x1', first.attachments[1].id);
  assert.deepEqual([pdf.name, pdf.mimeType, pdf.content.toString()], ['catálogo.pdf', 'application/pdf', 'PDFDATA']);
  await assert.rejects(gmail.getAttachment(account, 'x1', '99'), /Attachment not found/);

  assert.deepEqual(await gmail.getInlineImages(account, 'x1'), {
    logo1: `data:image/png;base64,${Buffer.from('PNGDATA').toString('base64')}`,
  });
});

test('actions map to the right label changes', async (t) => {
  const { fake } = setup(t, [
    { id: 'a1', threadId: 'A', labelIds: ['INBOX', 'UNREAD'] },
    { id: 'a2', threadId: 'A', labelIds: ['INBOX', 'UNREAD'] },
    { id: 'b1', threadId: 'B', labelIds: ['SPAM'] },
  ]);
  const labels = (id) => fake.state.messages.find((m) => m.id === id)?.labelIds.slice().sort();
  const act = (thread, action, options) => gmail.applyAction(account, thread, action, options);

  await act('A', 'read');
  assert.deepEqual(labels('a1'), ['INBOX']);
  assert.deepEqual(labels('a2'), ['INBOX']);
  await act('A', 'unread');
  assert.deepEqual(labels('a2'), ['INBOX', 'UNREAD']);
  await act('A', 'star');
  assert.ok(labels('a1').includes('STARRED'));
  await act('A', 'unstar');
  assert.ok(!labels('a1').includes('STARRED'));
  await act('A', 'archive');
  assert.deepEqual(labels('a1'), ['UNREAD']);
  await act('A', 'unarchive');
  assert.deepEqual(labels('a1'), ['INBOX', 'UNREAD']);
  await act('A', 'spam');
  assert.deepEqual(labels('a1'), ['SPAM', 'UNREAD']);
  await act('A', 'restore', { fromFolder: 'spam' });
  assert.deepEqual(labels('a1'), ['INBOX', 'UNREAD']);
  await act('A', 'trash');
  assert.deepEqual(labels('a1'), ['TRASH', 'UNREAD']);
  await act('A', 'restore', { fromFolder: 'trash' });
  assert.deepEqual(labels('a1'), ['INBOX', 'UNREAD']);
  await act('A', 'delete');
  assert.equal(labels('a1'), undefined);
  await assert.rejects(act('B', 'explode'), /Unknown action/);
});

test('emptyFolder deletes everything in the folder and nothing else', async (t) => {
  const messages = [
    ...Array.from({ length: 1203 }, (_, i) => ({ id: `t${i}`, labelIds: ['TRASH'] })),
    { id: 'keep', labelIds: ['INBOX'] },
    { id: 'junk', labelIds: ['SPAM'] },
  ];
  const { fake, fetch } = setup(t, messages);
  assert.equal(await gmail.emptyFolder(account, 'trash'), 1203);
  assert.deepEqual(fake.state.messages.map((m) => m.id).sort(), ['junk', 'keep']);
  assert.equal(fetch.count(/POST .*batchDelete/), 2, 'batches of 1000');
  assert.equal(await gmail.emptyFolder(account, 'spam'), 1);
  assert.deepEqual(fake.state.messages.map((m) => m.id), ['keep']);
});

test('send, unread counts and the sender scan', async (t) => {
  const { fake } = setup(t, [
    { id: 'a', threadId: 'A', labelIds: ['INBOX', 'UNREAD'], headers: { From: 'Ana <ana@x.com>' }, date: '2026-01-03' },
    { id: 'a2', threadId: 'A', labelIds: ['INBOX', 'UNREAD'], headers: { From: 'Bob <bob@y.com>' }, date: '2026-01-02' },
    { id: 'b', threadId: 'B', labelIds: ['INBOX'], headers: { From: 'c@z.com' }, date: '2026-01-01' },
    { id: 's', threadId: 'S', labelIds: ['SPAM', 'UNREAD'] },
  ]);
  assert.deepEqual(await gmail.getUnreadCounts(account), { inbox: 1, spam: 1 });

  const page1 = await gmail.scanSenders(account, null, 2);
  assert.deepEqual(page1.senders.map((s) => s.from), ['Ana <ana@x.com>', 'Bob <bob@y.com>']);
  assert.ok(page1.cursor);
  const page2 = await gmail.scanSenders(account, page1.cursor, 2);
  assert.deepEqual(page2.senders.map((s) => s.from), ['c@z.com']);
  assert.equal(page2.cursor, null);

  await gmail.send(account, { mime: Buffer.from('From: me@gmail.test\r\nTo: x@y.com\r\nSubject: Hi\r\n\r\nbody'), threadKey: 'A' });
  assert.equal(fake.state.sent.length, 1);
  assert.equal(fake.state.sent[0].threadId, 'A');
  assert.match(fake.state.sent[0].raw, /^From: me@gmail.test\r\n/);
});

test('an expired token surfaces as a 401', async (t) => {
  setup(t, []);
  await assert.rejects(
    gmail.createListing(async () => ({ ...account, accessToken: 'stale' }), { folder: 'inbox' }).next(10),
    (err) => err.status === 401
  );
});
