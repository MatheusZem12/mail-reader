const test = require('node:test');
const assert = require('node:assert/strict');

const outlook = require('../../src/main/providers/outlook');
const { createFakeFetch } = require('../fakes/fake-fetch');
const { createFakeGraph } = require('../fakes/fake-graph');

let accountSeq = 0;

function setup(t, messages) {
  const fake = createFakeGraph({ messages });
  const fetch = createFakeFetch({ [fake.origin]: fake.handler });
  const original = globalThis.fetch;
  globalThis.fetch = fetch;
  t.after(() => { globalThis.fetch = original; });
  // A fresh id per test: the provider caches folder ids per account.
  const account = { id: `microsoft-u${accountSeq++}`, provider: 'microsoft', email: 'me@outlook.test', accessToken: 'graph-token' };
  const listing = (filters) => outlook.createListing(async () => account, filters);
  return { fake, fetch, account, listing };
}

const keys = (rows) => rows.map((r) => r.id.split('::')[2]);
const where = (fake, id) => fake.state.messages.find((m) => m.id === id)?.parentFolderId;

test('filters and searches are built the way Graph accepts them', () => {
  assert.equal(outlook.buildFilter({ folder: 'inbox' }), '');
  assert.equal(outlook.buildFilter({ folder: 'inbox', unreadOnly: true }), 'receivedDateTime ge 1900-01-01T00:00:00Z and isRead eq false');
  assert.equal(
    outlook.buildFilter({ folder: 'starred', dateFrom: '2026-01-01', dateTo: '2026-01-31' }),
    "receivedDateTime ge 2026-01-01T00:00:00Z and receivedDateTime lt 2026-02-01T00:00:00Z and flag/flagStatus eq 'flagged'"
  );
  assert.equal(
    outlook.buildSearch({ folder: 'inbox', query: '(from:shop OR shop)', dateFrom: '2026-01-01', dateTo: '2026-01-31', unreadOnly: true }),
    '"((from:shop OR shop)) AND received>=2026-01-01 AND received<=2026-01-31 AND isread:false"'
  );
  assert.equal(outlook.buildSearch({ folder: 'inbox', query: 'say "hi"' }), '"(say  hi)"');
  assert.match(outlook.listUrl({ folder: 'starred' }), /^\/me\/messages\?/);
  assert.match(outlook.listUrl({ folder: 'spam' }), /^\/me\/mailFolders\/junkemail\/messages\?/);
  assert.doesNotMatch(outlook.listUrl({ folder: 'inbox', query: 'x', dateFrom: '2026-01-01' }), /\$filter|\$orderby/);
});

test('rows are conversations, with no request per row', async (t) => {
  const { fetch, listing, account } = setup(t, [
    { id: 'a1', conversationId: 'A', date: '2026-01-01T10:00:00Z', subject: 'Trip', from: 'ana@x.com', fromName: 'Ana', isRead: true },
    { id: 'a2', conversationId: 'A', date: '2026-01-03T10:00:00Z', subject: 'RE: Trip', from: 'bob@x.com', fromName: 'Bob', preview: 'see you', flagged: true },
    { id: 'b1', conversationId: 'B', date: '2026-01-02T10:00:00Z', subject: 'Invoice', isRead: true, attachments: [{ name: 'i.pdf', contentType: 'application/pdf', content: Buffer.from('x') }] },
    { id: 'j1', conversationId: 'J', folder: 'junkemail', subject: 'Win' },
    { id: 'd1', conversationId: 'D', folder: 'deleteditems', subject: 'Old' },
  ]);

  const l = listing({ folder: 'inbox' });
  const page = await l.next(50);
  assert.deepEqual(keys(page.rows), ['A', 'B']);
  assert.equal(l.total, 2);
  assert.equal(page.hasMore, false);
  assert.equal(fetch.calls.length, 1, 'the whole page came in one request');

  const [a, b] = page.rows;
  assert.equal(a.id, `microsoft::${account.id}::A`);
  assert.equal(a.subject, 'RE: Trip');
  assert.equal(a.from, 'Bob <bob@x.com>');
  assert.equal(a.snippet, 'see you');
  assert.equal(a.messageCount, 2);
  assert.equal(a.isRead, false);
  assert.equal(a.isStarred, true);
  assert.equal(b.isRead, true);
  assert.equal(b.hasAttachments, true);

  assert.deepEqual(keys((await listing({ folder: 'spam' }).next(50)).rows), ['J']);
  assert.deepEqual(keys((await listing({ folder: 'trash' }).next(50)).rows), ['D']);
  assert.deepEqual(keys((await listing({ folder: 'starred' }).next(50)).rows), ['A']);
  assert.deepEqual(keys((await listing({ folder: 'inbox', unreadOnly: true }).next(50)).rows), ['A']);
  assert.deepEqual(keys((await listing({ folder: 'inbox', dateFrom: '2026-01-02', dateTo: '2026-01-02' }).next(50)).rows), ['B']);
  assert.deepEqual(keys((await listing({ folder: 'inbox', sortOrder: 'asc' }).next(50)).rows), ['B', 'A'], 'placed by the newest message');
});

test('a search with a period and "unread" works, and is sorted here', async (t) => {
  const { listing } = setup(t, [
    { id: 'z-old', conversationId: 'Old', date: '2026-01-05T10:00:00Z', subject: 'shop news', from: 'news@shop.com' },
    { id: 'a-new', conversationId: 'New', date: '2026-01-20T10:00:00Z', subject: 'shop sale', from: 'news@shop.com' },
    { id: 'm-read', conversationId: 'Read', date: '2026-01-10T10:00:00Z', subject: 'shop receipt', from: 'pay@shop.com', isRead: true },
    { id: 'other', conversationId: 'Other', date: '2026-01-11T10:00:00Z', subject: 'hello', from: 'ana@x.com' },
    { id: 'early', conversationId: 'Early', date: '2025-12-20T10:00:00Z', subject: 'shop xmas', from: 'news@shop.com' },
  ]);
  assert.deepEqual(keys((await listing({ folder: 'inbox', query: 'shop' }).next(50)).rows), ['New', 'Read', 'Old', 'Early']);
  assert.deepEqual(keys((await listing({ folder: 'inbox', query: 'shop', sortOrder: 'asc' }).next(50)).rows), ['Early', 'Old', 'Read', 'New']);
  assert.deepEqual(
    keys((await listing({ folder: 'inbox', query: '(from:shop OR shop)', dateFrom: '2026-01-01', dateTo: '2026-01-31', unreadOnly: true }).next(50)).rows),
    ['New', 'Old']
  );
});

test('newest first is lazy over a big folder', async (t) => {
  const messages = Array.from({ length: 1300 }, (_, i) => ({
    id: `m${String(i).padStart(4, '0')}`, conversationId: `C${i}`, date: new Date(Date.UTC(2026, 0, 1) + i * 60000).toISOString(),
  }));
  const { fetch, listing } = setup(t, messages);
  const l = listing({ folder: 'inbox' });
  const first = await l.next(50);
  assert.equal(keys(first.rows)[0], 'C1299');
  assert.equal(first.hasMore, true);
  assert.equal(l.total, null);
  assert.equal(fetch.calls.length, 1);
  assert.equal(await l.complete(), 1300);
  assert.equal(fetch.calls.length, 3);
});

test('getThread: body, attachments, headers — and the fallback without headers', async (t) => {
  const { fake, account } = setup(t, [
    {
      id: 'x1', conversationId: 'X', date: '2026-01-01T10:00:00Z', subject: 'Promo', from: 'news@shop.com', fromName: 'Shop',
      html: '<p>Hello <img src="cid:logo1"></p>', headers: { 'List-Unsubscribe': '<https://shop.com/u>', References: '<r0@shop>' },
      attachments: [
        { name: 'logo.png', contentType: 'image/png', content: Buffer.from('PNG'), isInline: true, contentId: 'logo1' },
        { name: 'doc.pdf', contentType: 'application/pdf', content: Buffer.from('PDF') },
      ],
    },
    { id: 'x2', conversationId: 'X', date: '2026-01-02T10:00:00Z', subject: 'RE: Promo', text: 'plain reply', folder: 'sentitems', isRead: true },
  ]);

  const messages = (await outlook.getThread(account, 'X')).sort((a, b) => new Date(a.date) - new Date(b.date));
  const [first, second] = messages;
  assert.equal(first.from, 'Shop <news@shop.com>');
  assert.equal(first.body, 'Hello');
  assert.match(first.bodyHtml, /cid:logo1/);
  assert.equal(first.messageIdHeader, '<x1@outlook.test>');
  assert.equal(first.listUnsubscribe, '<https://shop.com/u>');
  assert.equal(first.references, '<r0@shop>');
  assert.deepEqual(first.attachments.map((a) => [a.name, a.inline, a.size]), [['logo.png', true, 3], ['doc.pdf', false, 3]]);
  assert.equal(second.body, 'plain reply');
  assert.equal(second.bodyHtml, '');
  assert.deepEqual(second.attachments, []);

  fake.state.refuseHeaderSelect = true;
  const again = await outlook.getThread(account, 'X');
  assert.equal(again.length, 2, 'still opens when the mailbox refuses the raw headers');
  assert.equal(again.find((m) => m.id === 'x1').listUnsubscribe, '');

  const pdf = await outlook.getAttachment(account, 'x1', first.attachments[1].id);
  assert.deepEqual([pdf.name, pdf.mimeType, pdf.content.toString()], ['doc.pdf', 'application/pdf', 'PDF']);
  assert.deepEqual(await outlook.getInlineImages(account, 'x1'), { logo1: `data:image/png;base64,${Buffer.from('PNG').toString('base64')}` });
});

test('trash is always recoverable; delete only touches what is in the trash', async (t) => {
  const { fake, account } = setup(t, [
    { id: 'in1', conversationId: 'C', folder: 'inbox' },
    { id: 'in2', conversationId: 'C', folder: 'inbox' },
    { id: 'sent1', conversationId: 'C', folder: 'sentitems' },
    { id: 'gone1', conversationId: 'C', folder: 'deleteditems' },
    { id: 'other', conversationId: 'Other', folder: 'inbox' },
  ]);

  await outlook.applyAction(account, 'C', 'trash');
  assert.deepEqual(['in1', 'in2', 'sent1', 'gone1'].map((id) => where(fake, id)), Array(4).fill(fake.folderId('deleteditems')));
  assert.deepEqual(fake.state.permanentlyDeleted, [], 'nothing was destroyed — not even what already was in the trash');
  assert.equal(where(fake, 'other'), fake.folderId('inbox'));

  await outlook.applyAction(account, 'C', 'restore', { fromFolder: 'trash' });
  assert.deepEqual(['in1', 'in2', 'sent1', 'gone1'].map((id) => where(fake, id)), Array(4).fill(fake.folderId('inbox')));
  assert.ok(fake.state.messages.every((m) => !m.id.startsWith('moved-')), 'ids survived the moves (ImmutableId)');

  await outlook.applyAction(account, 'C', 'trash');
  fake.addMessage({ id: 'late', conversationId: 'C', folder: 'inbox' });
  await outlook.applyAction(account, 'C', 'delete');
  assert.deepEqual(fake.state.permanentlyDeleted.sort(), ['gone1', 'in1', 'in2', 'sent1']);
  assert.equal(where(fake, 'late'), fake.folderId('inbox'), 'a message outside the trash is left alone');
});

test('archive, spam, read and star', async (t) => {
  const { fake, account } = setup(t, [
    { id: 'm1', conversationId: 'C', folder: 'inbox', date: '2026-01-01T10:00:00Z' },
    { id: 'm2', conversationId: 'C', folder: 'inbox', date: '2026-01-02T10:00:00Z' },
    { id: 'm3', conversationId: 'C', folder: 'sentitems', date: '2026-01-03T09:00:00Z', isRead: true },
  ]);
  const msg = (id) => fake.state.messages.find((m) => m.id === id);
  const act = (action, options) => outlook.applyAction(account, 'C', action, options);

  await act('archive');
  assert.deepEqual(['m1', 'm2', 'm3'].map((id) => where(fake, id)), [fake.folderId('archive'), fake.folderId('archive'), fake.folderId('sentitems')]);
  await act('unarchive');
  assert.equal(where(fake, 'm1'), fake.folderId('inbox'));

  await act('read');
  assert.ok(msg('m1').isRead && msg('m2').isRead);
  await act('unread');
  assert.ok(!msg('m1').isRead && !msg('m3').isRead);

  await act('star');
  assert.deepEqual(['m1', 'm2', 'm3'].map((id) => msg(id).flag.flagStatus), ['notFlagged', 'notFlagged', 'flagged'], 'the newest message is flagged');
  await act('unstar');
  assert.ok(fake.state.messages.every((m) => m.flag.flagStatus === 'notFlagged'));

  await act('spam');
  assert.deepEqual(['m1', 'm2', 'm3'].map((id) => where(fake, id)), [fake.folderId('junkemail'), fake.folderId('junkemail'), fake.folderId('sentitems')]);
  await act('restore', { fromFolder: 'spam' });
  assert.equal(where(fake, 'm2'), fake.folderId('inbox'));
  await assert.rejects(act('explode'), /Unknown action/);
});

test('emptyFolder, unread counts, sender scan and send', async (t) => {
  const { fake, account } = setup(t, [
    { id: 'a', folder: 'inbox', from: 'ana@x.com', fromName: 'Ana', date: '2026-01-03T10:00:00Z' },
    { id: 'b', folder: 'inbox', from: 'bob@y.com', fromName: '', date: '2026-01-02T10:00:00Z', isRead: true },
    { id: 'j', folder: 'junkemail', from: 'spam@z.com', date: '2026-01-01T10:00:00Z' },
    { id: 't1', folder: 'deleteditems' },
    { id: 't2', folder: 'deleteditems' },
  ]);

  assert.deepEqual(await outlook.getUnreadCounts(account), { inbox: 1, spam: 1 });

  const page1 = await outlook.scanSenders(account, null, 3);
  assert.equal(page1.senders.length, 3);
  assert.ok(page1.cursor);
  const page2 = await outlook.scanSenders(account, page1.cursor, 3);
  assert.equal(page2.senders.length, 2);
  assert.equal(page2.cursor, null);
  const all = [...page1.senders, ...page2.senders].map((s) => s.from);
  assert.ok(all.includes('Ana <ana@x.com>') && all.includes('bob@y.com'));

  assert.equal(await outlook.emptyFolder(account, 'trash'), 2);
  assert.equal(fake.inFolder('deleteditems').length, 0);
  assert.equal(fake.inFolder('inbox').length, 2);

  await outlook.send(account, { mime: Buffer.from('From: me@outlook.test\r\nSubject: Hi\r\n\r\nbody') });
  assert.match(fake.state.sent[0].raw, /^From: me@outlook.test\r\nSubject: Hi/);
});
