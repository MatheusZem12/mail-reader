const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const gmail = require('../../src/main/providers/gmail');
const outlook = require('../../src/main/providers/outlook');
const { createEmailService, normalizeFilters, mergeDomains, parseEmailId, mimeTypeOf } = require('../../src/main/email-service');
const { createEmailCache } = require('../../src/main/storage/email-cache');
const { createAccountStore } = require('../../src/main/storage/account-store');
const { createSecretBox } = require('../../src/main/storage/secret-box');
const { createFakeFetch } = require('../fakes/fake-fetch');
const { createFakeGmail } = require('../fakes/fake-gmail');
const { createFakeGraph } = require('../fakes/fake-graph');

const plainBox = createSecretBox({ isEncryptionAvailable: () => false });
let seq = 0;
const tmpDirs = [];
process.on('exit', () => tmpDirs.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));

// The real providers and stores, over fake servers: only the network is fake.
function setup(t, { gmailMessages = [], graphMessages = [], withOutlook = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mail-reader-svc-'));
  tmpDirs.push(dir);
  const fakeGmail = createFakeGmail({ messages: gmailMessages });
  const fakeGraph = createFakeGraph({ messages: graphMessages });
  const fetch = createFakeFetch({ [fakeGmail.origin]: fakeGmail.handler, [fakeGraph.origin]: fakeGraph.handler });
  const original = globalThis.fetch;
  globalThis.fetch = fetch;
  t.after(() => { globalThis.fetch = original; });

  const accountStore = createAccountStore({ filePath: path.join(dir, 'accounts.json'), secretBox: plainBox });
  const emailCache = createEmailCache({ filePath: path.join(dir, 'cache.bin'), secretBox: plainBox });
  const g = { id: 'google-me@gmail.test', provider: 'google', email: 'me@gmail.test', name: 'me@gmail.test', accessToken: 'gmail-token', refreshToken: 'g-rt', expiresAt: Date.now() + 3600000 };
  const m = { id: `microsoft-svc${seq++}`, provider: 'microsoft', email: 'me@outlook.test', name: 'Me Outlook', accessToken: 'graph-token', refreshToken: 'm-rt', expiresAt: Date.now() + 3600000 };
  accountStore.addAccount(g);
  if (withOutlook) accountStore.addAccount(m);

  const refreshes = [];
  const auth = {
    google: { refreshAccessToken: async (account) => { refreshes.push(account.id); await new Promise((r) => setTimeout(r, 5)); return { accessToken: 'gmail-token', expiresAt: Date.now() + 3600000 }; } },
    microsoft: { refreshAccessToken: async (account) => { refreshes.push(account.id); return { accessToken: 'graph-token', expiresAt: Date.now() + 3600000, refreshToken: 'm-rt-2' }; } },
  };
  const events = [];
  const files = new Map();
  const service = createEmailService({
    accountStore, emailCache, auth,
    providers: { google: gmail, microsoft: outlook },
    emit: (channel, payload) => events.push({ channel, payload }),
    resolveAttachmentTokens: (tokens) => tokens.map((token) => files.get(token)).filter(Boolean),
  });
  return { service, fakeGmail, fakeGraph, fetch, accountStore, emailCache, auth, refreshes, events, files, dir, gId: g.id, mId: m.id };
}

const subjects = (result) => result.emails.map((e) => e.subject);

test('helpers', () => {
  assert.deepEqual(normalizeFilters({ folder: 'nope', query: '  x  ', dateFrom: 'bad', sortOrder: 'weird', unreadOnly: 1 }), {
    folder: 'inbox', query: 'x', dateFrom: '', dateTo: '', sortOrder: 'desc', unreadOnly: true, accountId: '',
  });
  assert.deepEqual(parseEmailId('microsoft::acc::AAQk=::x'), { provider: 'microsoft', accountId: 'acc', threadKey: 'AAQk=::x' });
  assert.throws(() => parseEmailId('garbage'), /Invalid e-mail id/);
  assert.equal(mimeTypeOf('Report.PDF'), 'application/pdf');
  assert.equal(mimeTypeOf('noext'), 'application/octet-stream');
});

test('mergeDomains groups subdomains and keeps first/last contact', () => {
  const list = mergeDomains([], [
    { from: 'Shop <news@mkt.shop.com.br>', date: '2026-01-05T00:00:00.000Z' },
    { from: 'sac@shop.com.br', date: '2026-01-01T00:00:00.000Z' },
    { from: 'Ana <ana@gmail.com>', date: '2026-01-03T00:00:00.000Z' },
    { from: 'broken', date: '2026-01-03T00:00:00.000Z' },
  ]);
  assert.deepEqual(list, [
    { domain: 'shop.com.br', name: 'Shop', count: 2, firstSeen: '2026-01-01T00:00:00.000Z', lastSeen: '2026-01-05T00:00:00.000Z' },
    { domain: 'gmail.com', name: 'Ana', count: 1, firstSeen: '2026-01-03T00:00:00.000Z', lastSeen: '2026-01-03T00:00:00.000Z' },
  ]);
  const more = mergeDomains(list, [{ from: 'x@shop.com.br', date: '2026-02-01T00:00:00.000Z' }]);
  assert.equal(more[0].count, 3);
  assert.equal(list[0].count, 2, 'the input list is not mutated');
});

test('the unified inbox merges both providers, newest first, and is cached', async (t) => {
  const { service, fetch } = setup(t, {
    gmailMessages: [
      { id: 'g1', threadId: 'G1', labelIds: ['INBOX'], date: '2026-01-04T10:00:00Z', headers: { Subject: 'gmail newest' } },
      { id: 'g2', threadId: 'G2', labelIds: ['INBOX'], date: '2026-01-02T10:00:00Z', headers: { Subject: 'gmail older' } },
    ],
    graphMessages: [
      { id: 'o1', conversationId: 'O1', date: '2026-01-03T10:00:00Z', subject: 'outlook middle' },
      { id: 'o2', conversationId: 'O2', date: '2026-01-01T10:00:00Z', subject: 'outlook oldest' },
    ],
  });

  const first = await service.listEmails({ folder: 'inbox' });
  assert.deepEqual(subjects(first), ['gmail newest', 'outlook middle', 'gmail older', 'outlook oldest']);
  assert.equal(first.total, 4);
  assert.equal(first.fromCache, false);
  assert.equal(first.hasMore, false);

  fetch.reset();
  const cached = await service.listEmails({ folder: 'inbox' });
  assert.equal(cached.fromCache, true);
  assert.equal(fetch.calls.length, 0, 'the second visit costs no request');
  assert.deepEqual(subjects(cached), subjects(first));

  assert.deepEqual(subjects(await service.listEmails({ folder: 'inbox', sortOrder: 'asc' })), ['outlook oldest', 'gmail older', 'outlook middle', 'gmail newest']);
  assert.deepEqual(subjects(await service.listEmails({ folder: 'inbox', query: 'older' })), ['gmail older']);
});

test('one account failing does not take down the other', async (t) => {
  const { service, fakeGraph, fakeGmail } = setup(t, {
    gmailMessages: [{ id: 'g1', threadId: 'G1', labelIds: ['INBOX'], headers: { Subject: 'from gmail' } }],
    graphMessages: [{ id: 'o1', subject: 'from outlook' }],
  });
  fakeGraph.state.token = 'rotated-elsewhere';
  const result = await service.listEmails({ folder: 'inbox', refresh: true });
  assert.deepEqual(subjects(result), ['from gmail']);
  assert.equal(result.errors.length, 1);
  assert.match(result.errors[0], /^me@outlook\.test: /);

  fakeGmail.state.token = 'also-gone';
  await assert.rejects(service.listEmails({ folder: 'inbox', refresh: true }), /me@gmail\.test.*\n.*me@outlook\.test/);
});

test('filtering by account lists just that mailbox', async (t) => {
  const { service, mId } = setup(t, {
    gmailMessages: [{ id: 'g1', threadId: 'G1', labelIds: ['INBOX'], headers: { Subject: 'from gmail' } }],
    graphMessages: [{ id: 'o1', subject: 'from outlook' }],
  });
  assert.deepEqual(subjects(await service.listEmails({ folder: 'inbox', accountId: mId })), ['from outlook']);
});

test('paging: load more, the background count, and resuming after a restart', async (t) => {
  const gmailMessages = Array.from({ length: 620 }, (_, i) => ({
    id: `m${i}`, threadId: `T${i}`, labelIds: ['INBOX'], date: new Date(Date.UTC(2026, 0, 1) + i * 60000).toISOString(), headers: { Subject: `s${i}` },
  }));
  const ctx = setup(t, { gmailMessages, withOutlook: false });

  const first = await ctx.service.listEmails({ folder: 'inbox' });
  assert.equal(first.emails.length, 50);
  assert.equal(first.hasMore, true);
  assert.equal(first.total, null, 'still counting');

  await new Promise((r) => setTimeout(r, 50));
  const totalEvent = ctx.events.find((e) => e.channel === 'list-total');
  assert.equal(totalEvent.payload.total, 620);
  assert.equal(totalEvent.payload.filters.folder, 'inbox');
  assert.equal(ctx.emailCache.getList('inbox').total, 620);

  const more = await ctx.service.listEmails({ folder: 'inbox', loadMore: true });
  assert.equal(more.emails.length, 100);
  assert.equal(more.total, 620);
  assert.equal(more.emails[99].subject, 's520');

  // A new process: same cache on disk, no listing session in memory.
  ctx.emailCache.flush();
  const restarted = createEmailService({
    accountStore: ctx.accountStore,
    emailCache: createEmailCache({ filePath: path.join(ctx.dir, 'cache.bin'), secretBox: plainBox }),
    providers: { google: gmail, microsoft: outlook }, auth: ctx.auth,
  });
  const fromCache = await restarted.listEmails({ folder: 'inbox' });
  assert.equal(fromCache.fromCache, true);
  assert.equal(fromCache.emails.length, 100);
  const resumed = await restarted.listEmails({ folder: 'inbox', loadMore: true });
  assert.equal(resumed.emails.length, 150, 'scrolling on continues past what the cache had');
  assert.equal(resumed.emails[149].subject, 's470');

  // With a filter the renderer holds the list and sends it back.
  const filtered = await ctx.service.listEmails({ folder: 'inbox', query: 's' });
  const filteredMore = await ctx.service.listEmails({ folder: 'inbox', query: 's', loadMore: true, currentEmails: filtered.emails });
  assert.equal(filteredMore.emails.length, 100);
});

test('opening a conversation is cached; refresh fetches it again', async (t) => {
  const { service, fetch, gId } = setup(t, {
    gmailMessages: [
      { id: 'a1', threadId: 'A', date: '2026-01-01T10:00:00Z', headers: { Subject: 'Hi' }, text: 'one' },
      { id: 'a2', threadId: 'A', date: '2026-01-02T10:00:00Z', headers: { Subject: 'Re: Hi' }, text: 'two', labelIds: ['INBOX', 'STARRED'] },
    ],
  });
  const id = `google::${gId}::A`;
  const detail = await service.getEmail(id);
  assert.equal(detail.subject, 'Re: Hi');
  assert.equal(detail.messageCount, 2);
  assert.equal(detail.isStarred, true);
  assert.deepEqual(detail.messages.map((m) => m.body), ['one', 'two']);

  fetch.reset();
  await service.getEmail(id);
  assert.equal(fetch.calls.length, 0);
  await service.getEmail(id, { refresh: true });
  assert.equal(fetch.calls.length, 1);
  await assert.rejects(service.getEmail(`google::${gId}::missing`), /Requested entity was not found/);
});

test('actions update the server and the cache together', async (t) => {
  const { service, fakeGmail, fakeGraph, emailCache, gId, mId } = setup(t, {
    gmailMessages: [
      { id: 'g1', threadId: 'G1', labelIds: ['INBOX', 'UNREAD'], date: '2026-01-04T10:00:00Z', headers: { Subject: 'g1' } },
      { id: 'g2', threadId: 'G2', labelIds: ['INBOX'], date: '2026-01-02T10:00:00Z', headers: { Subject: 'g2' } },
      { id: 'gt', threadId: 'GT', labelIds: ['TRASH'], date: '2026-01-01T10:00:00Z', headers: { Subject: 'old trash' } },
    ],
    graphMessages: [{ id: 'o1', conversationId: 'O1', date: '2026-01-03T10:00:00Z', subject: 'o1' }],
  });
  const g1 = `google::${gId}::G1`;
  const o1 = `microsoft::${mId}::O1`;
  const inbox = { folder: 'inbox' };
  const cachedSubjects = (folder) => emailCache.getList(folder)?.emails.map((e) => e.subject);

  await service.listEmails(inbox);
  await service.listEmails({ folder: 'trash' });

  await service.applyAction(g1, 'read', inbox);
  assert.equal(emailCache.getList('inbox').emails.find((e) => e.id === g1).isRead, true);
  assert.ok(!fakeGmail.state.messages.find((m) => m.id === 'g1').labelIds.includes('UNREAD'));

  await service.applyAction(g1, 'star', inbox);
  assert.equal(emailCache.getList('inbox').emails.find((e) => e.id === g1).isStarred, true);

  await service.applyAction(g1, 'trash', inbox);
  await service.applyAction(o1, 'trash', inbox);
  assert.deepEqual(cachedSubjects('inbox'), ['g2']);
  assert.deepEqual(cachedSubjects('trash'), ['g1', 'o1', 'old trash']);
  assert.equal(emailCache.getList('inbox').total, 1);
  assert.equal(emailCache.getList('trash').total, 3);
  assert.equal(fakeGraph.inFolder('deleteditems').length, 1);

  // Undo: back to the inbox, from the trash.
  await service.applyAction(o1, 'restore', { folder: 'trash' });
  assert.deepEqual(cachedSubjects('inbox'), ['o1', 'g2']);
  assert.equal(fakeGraph.inFolder('inbox').length, 1);

  await service.applyAction(g1, 'delete', { folder: 'trash' });
  assert.deepEqual(cachedSubjects('trash'), ['old trash']);
  assert.ok(!fakeGmail.state.messages.some((m) => m.id === 'g1'));

  await service.applyAction(o1, 'archive', inbox);
  assert.deepEqual(cachedSubjects('inbox'), ['g2']);
  assert.equal(fakeGraph.inFolder('archive').length, 1);
  // Undo, with "Archive" never opened: there is no cached row to bring back,
  // so the inbox is listed again instead of being left one conversation short.
  await service.applyAction(o1, 'unarchive', { folder: 'archive' });
  assert.equal(emailCache.getList('inbox'), null);
  assert.deepEqual(subjects(await service.listEmails(inbox)), ['o1', 'g2']);

  // With "Archive" loaded, the row just moves across.
  await service.listEmails({ folder: 'archive' });
  await service.applyAction(o1, 'archive', inbox);
  assert.deepEqual(cachedSubjects('archive'), ['o1']);
  await service.applyAction(o1, 'unarchive', { folder: 'archive' });
  assert.deepEqual(cachedSubjects('inbox'), ['o1', 'g2']);
  assert.deepEqual(cachedSubjects('archive'), []);

  await assert.rejects(service.applyAction(g1, 'explode', inbox), /Unknown action/);
  await assert.rejects(service.applyAction('garbage', 'trash', inbox), /Invalid e-mail id/);
});

test('emptying the trash clears every account, permanently', async (t) => {
  const { service, fakeGmail, fakeGraph, emailCache } = setup(t, {
    gmailMessages: [{ id: 'gt', labelIds: ['TRASH'] }, { id: 'keep', labelIds: ['INBOX'] }],
    graphMessages: [{ id: 'ot', folder: 'deleteditems' }, { id: 'okeep', folder: 'inbox' }],
  });
  await service.listEmails({ folder: 'trash' });
  await service.emptyFolder('trash');
  assert.deepEqual(fakeGmail.state.messages.map((m) => m.id), ['keep']);
  assert.deepEqual(fakeGraph.state.messages.map((m) => m.id), ['okeep']);
  assert.deepEqual(emailCache.getList('trash').emails, []);
  await assert.rejects(service.emptyFolder('inbox'), /Only the trash and spam/);
});

test('unread counts add up across accounts and ignore a broken one', async (t) => {
  const { service, fakeGraph } = setup(t, {
    gmailMessages: [{ id: 'a', labelIds: ['INBOX', 'UNREAD'] }, { id: 'b', labelIds: ['SPAM', 'UNREAD'] }],
    graphMessages: [{ id: 'c' }, { id: 'd' }, { id: 'e', isRead: true }],
  });
  assert.deepEqual(await service.getUnreadCounts(), { inbox: 3, spam: 1 });
  fakeGraph.state.token = 'gone';
  assert.deepEqual(await service.getUnreadCounts(), { inbox: 1, spam: 1 });
});

test('an expired token is renewed once, even with parallel callers', async (t) => {
  const { service, accountStore, refreshes, gId, mId } = setup(t, {
    gmailMessages: [{ id: 'g1', threadId: 'G1', labelIds: ['INBOX'] }],
    graphMessages: [{ id: 'o1' }],
  });
  accountStore.updateTokens(gId, { accessToken: 'stale', expiresAt: Date.now() - 1000 });
  accountStore.updateTokens(mId, { accessToken: 'stale', expiresAt: Date.now() + 30000 });

  await Promise.all([service.listEmails({ folder: 'inbox', refresh: true }), service.getUnreadCounts(), service.getUnreadCounts()]);
  assert.deepEqual(refreshes.sort(), [gId, mId].sort(), 'one renewal per account');
  assert.equal(accountStore.getAccountWithToken(mId).refreshToken, 'm-rt-2', 'the rotated refresh token was stored');
  assert.equal(accountStore.getAccountWithToken(gId).refreshToken, 'g-rt');
});

test('renewal failures say what to do', async (t) => {
  const { service, accountStore, auth, gId, mId } = setup(t, { gmailMessages: [{ id: 'g1' }], graphMessages: [{ id: 'o1' }] });
  accountStore.updateTokens(gId, { accessToken: 'stale', expiresAt: 1 });
  accountStore.updateTokens(mId, { accessToken: 'stale', expiresAt: 1 });
  auth.google.refreshAccessToken = async () => { throw new Error('invalid_grant: Token has been expired or revoked.'); };
  auth.microsoft.refreshAccessToken = async () => { throw new Error('Outlook session expired, reconnect the account'); };

  await assert.rejects(service.listEmails({ folder: 'inbox', refresh: true }), (err) => {
    assert.match(err.message, /me@gmail\.test: authorization expired, reconnect the account\. If this happens every week, publish your app/);
    assert.match(err.message, /me@outlook\.test: Outlook session expired, reconnect the account/);
    return true;
  });

  auth.google.refreshAccessToken = async () => { throw new Error('Network error: no connection to the server (ENOTFOUND)'); };
  auth.microsoft.refreshAccessToken = async () => { throw new Error('something odd'); };
  await assert.rejects(service.listEmails({ folder: 'inbox', refresh: true }), (err) => {
    assert.match(err.message, /me@gmail\.test: Network error/);
    assert.match(err.message, /me@outlook\.test: failed to renew the session: something odd/);
    return true;
  });
});

function sentHeaders(raw) {
  const head = raw.split('\r\n\r\n')[0].replace(/\r\n[ \t]+/g, ' ');
  return Object.fromEntries(head.split('\r\n').map((line) => [line.slice(0, line.indexOf(':')).toLowerCase(), line.slice(line.indexOf(':') + 1).trim()]));
}

test('sending: a new message, with validation and an attachment', async (t) => {
  const { service, fakeGmail, files, dir, gId } = setup(t, {});
  const file = path.join(dir, 'note.txt');
  fs.writeFileSync(file, 'file content');
  files.set('tok1', { path: file, name: 'note.txt', size: 12 });

  await assert.rejects(service.sendEmail({ accountId: gId, to: '', subject: 'x', body: 'y' }), /at least one recipient/);
  await assert.rejects(service.sendEmail({ accountId: gId, to: 'not an address', subject: 'x' }), /no valid address/);
  await assert.rejects(service.sendEmail({ accountId: gId, to: 'ana@x.com, bad@nodot', subject: 'x' }), /"bad@nodot" in "To" is not a valid address/);
  await assert.rejects(service.sendEmail({ accountId: 'nope', to: 'ana@x.com' }), /Account not found/);
  assert.equal(fakeGmail.state.sent.length, 0);

  await service.sendEmail({ accountId: gId, to: 'Ana <ana@x.com>; bob@y.com', cc: 'c@z.com', bcc: 'hidden@z.com', subject: 'Olá', body: 'Tudo bem?', attachmentTokens: ['tok1', 'unknown-token'] });
  const { raw, threadId } = fakeGmail.state.sent[0];
  const headers = sentHeaders(raw);
  assert.equal(headers.from, 'me@gmail.test');
  assert.equal(headers.to, 'Ana <ana@x.com>, bob@y.com');
  assert.equal(headers.cc, 'c@z.com');
  assert.equal(headers.bcc, 'hidden@z.com');
  assert.equal(threadId, null);
  assert.equal(headers['in-reply-to'], undefined);
  assert.match(raw, /filename="note\.txt"/);
  assert.match(raw, new RegExp(Buffer.from('file content').toString('base64')));
});

test('sending: a reply keeps the thread; a forward carries the chosen attachments', async (t) => {
  const { service, fakeGmail, fakeGraph, emailCache, gId, mId } = setup(t, {
    gmailMessages: [{
      id: 'a1', threadId: 'A', headers: { From: 'Ana <ana@x.com>', Subject: 'Doc', 'Message-ID': '<orig@x>', References: '<root@x>' }, text: 'see file',
      attachments: [{ filename: 'doc.pdf', mimeType: 'application/pdf', data: Buffer.from('PDFBYTES') }, { filename: 'skip.png', mimeType: 'image/png', data: Buffer.from('PNG') }],
    }],
  });
  const id = `google::${gId}::A`;
  const thread = await service.getEmail(id);
  await service.listEmails({ folder: 'sent' });

  await service.sendEmail({ accountId: gId, to: 'ana@x.com', subject: 'Re: Doc', body: 'thanks', reply: { emailId: id, messageId: 'a1', mode: 'reply' } });
  const reply = fakeGmail.state.sent[0];
  assert.equal(reply.threadId, 'A');
  assert.equal(sentHeaders(reply.raw)['in-reply-to'], '<orig@x>');
  assert.equal(sentHeaders(reply.raw).references, '<root@x> <orig@x>');
  assert.equal(emailCache.getBody(id), null, 'the conversation is fetched again next time');
  assert.equal(emailCache.getList('sent'), null, 'so is "Sent"');

  // Forwarded from the Outlook account: a new conversation, with one of the files.
  const pdfId = thread.messages[0].attachments.find((a) => a.name === 'doc.pdf').id;
  await service.sendEmail({ accountId: mId, to: 'bob@y.com', subject: 'Fwd: Doc', body: 'fyi', reply: { emailId: id, messageId: 'a1', mode: 'forward' }, forwardAttachmentIds: [pdfId] });
  const forward = fakeGraph.state.sent[0].raw;
  assert.match(sentHeaders(forward).from, /^Me Outlook <me@outlook\.test>$/);
  assert.equal(sentHeaders(forward)['in-reply-to'], undefined);
  assert.match(forward, /filename="doc\.pdf"/);
  assert.doesNotMatch(forward, /skip\.png/);
  assert.match(forward, new RegExp(Buffer.from('PDFBYTES').toString('base64')));
});

test('sending: attachments over the provider limit are refused before anything is sent', async (t) => {
  const { service, fakeGraph, files, dir, mId } = setup(t, {});
  const big = path.join(dir, 'big.bin');
  fs.writeFileSync(big, Buffer.alloc(3 * 1024 * 1024));
  files.set('big', { path: big, name: 'big.bin', size: 3 * 1024 * 1024 });
  await assert.rejects(service.sendEmail({ accountId: mId, to: 'a@b.com', attachmentTokens: ['big'] }), /The attachments add up to 3\.0 MB; Outlook takes up to 2\.8 MB/);
  assert.equal(fakeGraph.state.sent.length, 0);
});

test('the sender scan resumes where it stopped and never counts twice', async (t) => {
  const gmailMessages = Array.from({ length: 230 }, (_, i) => ({
    id: `m${i}`, labelIds: ['INBOX'], date: new Date(Date.UTC(2026, 0, 1) + i * 60000).toISOString(),
    headers: { From: i % 2 ? 'Shop <news@mkt.shop.com.br>' : 'Ana <ana@friends.org>' },
  }));
  const ctx = setup(t, { gmailMessages, graphMessages: [{ id: 'o1', from: 'pay@shop.com.br', fromName: 'Shop Pay' }] });

  const first = await ctx.service.listDomains({});
  assert.equal(first.scanned, 101);
  assert.equal(first.hasMore, true);

  const cached = await ctx.service.listDomains({});
  assert.equal(cached.fromCache, true);
  assert.equal(cached.scanned, 101);

  // A new process continues from the saved position.
  ctx.emailCache.flush();
  const restarted = createEmailService({
    accountStore: ctx.accountStore,
    emailCache: createEmailCache({ filePath: path.join(ctx.dir, 'cache.bin'), secretBox: plainBox }),
    providers: { google: gmail, microsoft: outlook }, auth: ctx.auth,
  });
  let result = await restarted.listDomains({ loadMore: true });
  assert.equal(result.scanned, 201);
  result = await restarted.listDomains({ loadMore: true });
  assert.equal(result.scanned, 231);
  assert.equal(result.hasMore, false);
  assert.deepEqual(result.domains.map((d) => [d.domain, d.count]), [['shop.com.br', 116], ['friends.org', 115]]);

  result = await restarted.listDomains({ loadMore: true });
  assert.equal(result.scanned, 231, 'nothing left to scan');

  const rescan = await restarted.listDomains({ refresh: true });
  assert.equal(rescan.scanned, 101, 'a refresh starts over');
});

test('removing an account wipes what was cached from it', async (t) => {
  const { service, emailCache, accountStore, gId, mId } = setup(t, {
    gmailMessages: [{ id: 'g1', threadId: 'G1', labelIds: ['INBOX'], headers: { Subject: 'gmail' } }],
    graphMessages: [{ id: 'o1', subject: 'outlook' }],
  });
  await service.listEmails({ folder: 'inbox' });
  await service.getEmail(`google::${gId}::G1`);
  service.removeAccount(gId);
  assert.deepEqual(accountStore.getAccounts().map((a) => a.id), [mId]);
  assert.deepEqual(emailCache.getList('inbox').emails.map((e) => e.subject), ['outlook']);
  assert.equal(emailCache.getBody(`google::${gId}::G1`), null);
  assert.deepEqual((await service.listEmails({ folder: 'inbox', refresh: true })).emails.map((e) => e.subject), ['outlook']);
});
