// Gmail, through its REST API. Every function takes an `account` that already
// carries a valid access token (email-service.js renews it before calling).
//
// A list row is a Gmail thread; `threadKey` is the thread id.

const { request, queryString } = require('../util/http');
const { mapWithConcurrency, createQueue } = require('../util/concurrency');
const {
  decodeHtmlEntities,
  htmlToText,
  base64UrlToBuffer,
  bufferToBase64Url,
  decodeBytes,
  charsetOf,
} = require('../util/text');
const { splitAddressList } = require('../util/addresses');

const BASE = 'https://gmail.googleapis.com/gmail/v1/users/me';

// Gmail rejects bursts with "Too many concurrent requests for user".
const CONCURRENCY = 6;
const ID_PAGE_SIZE = 500;
const MAX_INLINE_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_INLINE_IMAGES = 40;

const FOLDER_QUERY = {
  inbox: 'in:inbox',
  starred: 'is:starred',
  sent: 'in:sent',
  archive: '-in:inbox -in:sent -in:draft -in:chats',
  spam: 'in:spam',
  trash: 'in:trash',
};

function api(account, path, { method = 'GET', query, body, ...rest } = {}) {
  const headers = { Authorization: `Bearer ${account.accessToken}` };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  return request(`${BASE}${path}${queryString(query)}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    ...rest,
  });
}

// ---------------- Search ----------------

// Gmail's "before:" is exclusive, so the end date moves one day forward.
function addOneDay(dateStr) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

function buildQuery({ folder = 'inbox', query = '', dateFrom = '', dateTo = '', unreadOnly = false }) {
  const parts = [FOLDER_QUERY[folder] || FOLDER_QUERY.inbox];
  if (dateFrom) parts.push(`after:${dateFrom.replace(/-/g, '/')}`);
  if (dateTo) parts.push(`before:${addOneDay(dateTo).replace(/-/g, '/')}`);
  if (unreadOnly) parts.push('is:unread');
  if (query) parts.push(query);
  return parts.join(' ');
}

// ---------------- Listing ----------------

// A listing walks one folder/search of one account, a page at a time.
//
// Thread ids come cheap (500 per request) but only newest-first, so:
//   newest first — ids are fetched as the list is scrolled, and the rest is
//                  counted in the background for the exact total;
//   oldest first — every id is collected up front, then the list is reversed.
// The metadata of a row costs one request each and is only fetched for the
// page being shown.
function createListing(getAccount, filters) {
  const { folder = 'inbox', sortOrder = 'desc' } = filters;
  const q = buildQuery(filters);
  // Without this Gmail leaves SPAM/TRASH out even when the query names them.
  const includeSpamTrash = folder === 'trash' || folder === 'spam';
  const enqueue = createQueue();

  let ids = [];
  let pageToken;
  let idsComplete = false;
  let offset = 0;
  let totalDelta = 0;
  let cancelled = false;

  async function fetchIdPage() {
    if (idsComplete) return;
    const account = await getAccount();
    const data = await api(account, '/threads', {
      query: { q, includeSpamTrash, maxResults: ID_PAGE_SIZE, pageToken },
    });
    ids.push(...(data?.threads || []).map((t) => t.id));
    pageToken = data?.nextPageToken || undefined;
    if (!pageToken) {
      idsComplete = true;
      if (sortOrder === 'asc') ids.reverse();
    }
  }

  // Id pages are strictly sequential (each needs the previous page's token),
  // whoever asks — the page being shown or the background count.
  function ensureIds(needed) {
    return enqueue(async () => {
      while (!cancelled && !idsComplete && (sortOrder === 'asc' || ids.length < needed)) {
        await fetchIdPage();
      }
    });
  }

  return {
    async next(count) {
      await ensureIds(offset + count);
      const pageIds = ids.slice(offset, offset + count);
      offset += pageIds.length;
      const account = await getAccount();
      const rows = await mapWithConcurrency(pageIds, CONCURRENCY, async (threadId) => {
        try {
          return await getThreadSummary(account, threadId);
        } catch (err) {
          // A thread deleted elsewhere between the two requests: skip it.
          if (err.status === 404) return null;
          throw err;
        }
      });
      return { rows: rows.filter(Boolean), hasMore: !idsComplete || offset < ids.length };
    },
    get total() {
      return idsComplete ? Math.max(0, ids.length + totalDelta) : null;
    },
    async complete() {
      await ensureIds(Infinity);
      return this.total;
    },
    adjustTotal(delta) {
      totalDelta += delta;
    },
    // Stops the background count of a listing nobody is looking at any more.
    cancel() {
      cancelled = true;
    },
  };
}

// ---------------- Mapping ----------------

function headerGetter(payload) {
  const headers = payload?.headers || [];
  return (name) => {
    const wanted = name.toLowerCase();
    return headers.find((h) => String(h.name).toLowerCase() === wanted)?.value || '';
  };
}

function messageDate(msg) {
  const ms = parseInt(msg?.internalDate, 10);
  return new Date(Number.isFinite(ms) ? ms : 0).toISOString();
}

async function getThreadSummary(account, threadId) {
  const data = await api(account, `/threads/${encodeURIComponent(threadId)}`, {
    query: { format: 'metadata', metadataHeaders: ['Subject', 'From', 'To', 'Content-Type'] },
  });
  return mapThreadSummary(data, account);
}

// The row shows the last message (it is the newest in the conversation); it is
// unread if ANY message still is, as in Gmail itself.
function mapThreadSummary(thread, account) {
  const messages = thread.messages || [];
  const last = messages[messages.length - 1];
  const header = headerGetter(last?.payload);
  const hasLabel = (label) => messages.some((m) => (m.labelIds || []).includes(label));

  return {
    id: `google::${account.id}::${thread.id}`,
    accountId: account.id,
    provider: 'google',
    accountEmail: account.email,
    subject: header('Subject') || '(no subject)',
    from: header('From'),
    to: splitAddressList(header('To')),
    date: messageDate(last),
    snippet: decodeHtmlEntities(last?.snippet || ''),
    isRead: !hasLabel('UNREAD'),
    isStarred: hasLabel('STARRED'),
    // The metadata format brings no MIME parts; a multipart/mixed message is
    // the telltale sign of an attachment.
    hasAttachments: messages.some((m) => /^multipart\/mixed/i.test(headerGetter(m.payload)('Content-Type'))),
    messageCount: messages.length,
  };
}

function flattenParts(payload) {
  const result = [];
  const walk = (part) => {
    if (!part) return;
    result.push(part);
    for (const child of part.parts || []) walk(child);
  };
  walk(payload);
  return result;
}

function partHeader(part, name) {
  return headerGetter(part)(name);
}

function isAttachmentPart(part) {
  return Boolean(part.filename) || Boolean(part.body?.attachmentId);
}

function extractBody(payload) {
  let text = '';
  let html = '';
  for (const part of flattenParts(payload)) {
    if (isAttachmentPart(part) || !part.body?.data) continue;
    if (part.mimeType !== 'text/plain' && part.mimeType !== 'text/html') continue;
    const decoded = decodeBytes(base64UrlToBuffer(part.body.data), charsetOf(partHeader(part, 'Content-Type')));
    if (part.mimeType === 'text/plain') text += decoded;
    else html += decoded;
  }
  return { text, html };
}

function contentIdOf(part) {
  return partHeader(part, 'Content-ID').replace(/^<|>$/g, '').trim();
}

// The attachment `id` is the MIME part id ("1", "2.1"): unlike Gmail's own
// attachmentId, it doesn't change between two fetches of the same message.
function extractAttachments(payload) {
  return flattenParts(payload)
    .filter((part) => isAttachmentPart(part) && part.partId)
    .map((part) => {
      const contentId = contentIdOf(part);
      const disposition = partHeader(part, 'Content-Disposition');
      const isImage = /^image\//i.test(part.mimeType || '');
      return {
        id: part.partId,
        name: part.filename || `attachment-${part.partId}`,
        mimeType: part.mimeType || 'application/octet-stream',
        size: part.body?.size || 0,
        inline: isImage && Boolean(contentId) && !/^attachment/i.test(disposition),
        contentId,
      };
    });
}

function mapMessageDetail(msg, account) {
  const header = headerGetter(msg.payload);
  const { text, html } = extractBody(msg.payload);
  const labels = msg.labelIds || [];
  return {
    id: msg.id,
    accountId: account.id,
    subject: header('Subject') || '(no subject)',
    from: header('From'),
    to: splitAddressList(header('To')),
    cc: splitAddressList(header('Cc')),
    replyTo: header('Reply-To'),
    date: messageDate(msg),
    snippet: decodeHtmlEntities(msg.snippet || ''),
    isRead: !labels.includes('UNREAD'),
    isStarred: labels.includes('STARRED'),
    isDraft: labels.includes('DRAFT'),
    body: text || htmlToText(html),
    bodyHtml: html,
    attachments: extractAttachments(msg.payload),
    messageIdHeader: header('Message-ID'),
    references: header('References'),
    listUnsubscribe: header('List-Unsubscribe'),
  };
}

async function getThread(account, threadId) {
  const data = await api(account, `/threads/${encodeURIComponent(threadId)}`, { query: { format: 'full' } });
  return (data?.messages || []).map((msg) => mapMessageDetail(msg, account));
}

// ---------------- Actions ----------------

function modifyThread(account, threadId, { add = [], remove = [] }) {
  return api(account, `/threads/${encodeURIComponent(threadId)}/modify`, {
    method: 'POST',
    body: { addLabelIds: add, removeLabelIds: remove },
    idempotent: true,
  });
}

function threadAction(account, threadId, action) {
  return api(account, `/threads/${encodeURIComponent(threadId)}/${action}`, { method: 'POST', idempotent: true });
}

// What each action means in Gmail's label model. `fromFolder` only matters to
// "restore", which leaves the trash and spam in different ways.
async function applyAction(account, threadId, action, { fromFolder } = {}) {
  switch (action) {
    case 'trash':
      return threadAction(account, threadId, 'trash');
    case 'delete':
      return api(account, `/threads/${encodeURIComponent(threadId)}`, { method: 'DELETE' });
    case 'restore':
      if (fromFolder === 'spam') return modifyThread(account, threadId, { add: ['INBOX'], remove: ['SPAM'] });
      return threadAction(account, threadId, 'untrash');
    case 'archive':
      return modifyThread(account, threadId, { remove: ['INBOX'] });
    case 'unarchive':
      return modifyThread(account, threadId, { add: ['INBOX'] });
    case 'spam':
      return modifyThread(account, threadId, { add: ['SPAM'], remove: ['INBOX'] });
    case 'read':
      return modifyThread(account, threadId, { remove: ['UNREAD'] });
    case 'unread':
      return modifyThread(account, threadId, { add: ['UNREAD'] });
    case 'star':
      return modifyThread(account, threadId, { add: ['STARRED'] });
    case 'unstar':
      return modifyThread(account, threadId, { remove: ['STARRED'] });
    default:
      throw new Error(`Unknown action: ${action}`);
  }
}

// Gmail has no "empty folder" request: every message id in the folder is listed
// and deleted in batches of up to 1000.
async function emptyFolder(account, folder) {
  const q = folder === 'spam' ? 'in:spam' : 'in:trash';
  const ids = [];
  let pageToken;
  do {
    const data = await api(account, '/messages', {
      query: { q, includeSpamTrash: true, maxResults: 500, pageToken },
    });
    ids.push(...(data?.messages || []).map((m) => m.id));
    pageToken = data?.nextPageToken || undefined;
  } while (pageToken);

  for (let i = 0; i < ids.length; i += 1000) {
    await api(account, '/messages/batchDelete', {
      method: 'POST',
      body: { ids: ids.slice(i, i + 1000) },
      idempotent: true,
    });
  }
  return ids.length;
}

// ---------------- Attachments ----------------

async function readPartBytes(account, messageId, part) {
  if (part.body?.data) return base64UrlToBuffer(part.body.data);
  if (!part.body?.attachmentId) return Buffer.alloc(0);
  const data = await api(
    account,
    `/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(part.body.attachmentId)}`
  );
  return base64UrlToBuffer(data?.data);
}

function getFullMessage(account, messageId) {
  return api(account, `/messages/${encodeURIComponent(messageId)}`, { query: { format: 'full' } });
}

async function getAttachment(account, messageId, attachmentId) {
  const msg = await getFullMessage(account, messageId);
  const part = flattenParts(msg?.payload).find((p) => p.partId === attachmentId);
  if (!part) throw new Error('Attachment not found (the message may have changed).');
  return {
    name: part.filename || `attachment-${part.partId}`,
    mimeType: part.mimeType || 'application/octet-stream',
    content: await readPartBytes(account, messageId, part),
  };
}

// { contentId: dataUrl } for the images an HTML body embeds with "cid:".
async function getInlineImages(account, messageId) {
  const msg = await getFullMessage(account, messageId);
  const parts = flattenParts(msg?.payload)
    .filter((p) => /^image\//i.test(p.mimeType || '') && contentIdOf(p))
    .filter((p) => (p.body?.size || 0) <= MAX_INLINE_IMAGE_BYTES)
    .slice(0, MAX_INLINE_IMAGES);

  const images = {};
  await mapWithConcurrency(parts, CONCURRENCY, async (part) => {
    const bytes = await readPartBytes(account, messageId, part);
    images[contentIdOf(part)] = `data:${part.mimeType};base64,${bytes.toString('base64')}`;
  });
  return images;
}

// ---------------- Sending ----------------

function send(account, { mime, threadKey }) {
  const body = { raw: bufferToBase64Url(mime) };
  if (threadKey) body.threadId = threadKey;
  // Never retried on an unknown outcome: a second attempt could send twice.
  return api(account, '/messages/send', { method: 'POST', body, timeoutMs: 120000 });
}

// ---------------- Unread counters ----------------

async function getUnreadCounts(account) {
  const [inbox, spam] = await Promise.all([
    api(account, '/labels/INBOX'),
    api(account, '/labels/SPAM'),
  ]);
  return { inbox: inbox?.threadsUnread || 0, spam: spam?.threadsUnread || 0 };
}

// ---------------- Sender scan (Domains) ----------------

// One page of the whole mailbox (every folder but spam and trash): who sent
// each message and when. `cursor` is what the previous page returned.
async function scanSenders(account, cursor, pageSize) {
  const list = await api(account, '/messages', { query: { maxResults: pageSize, pageToken: cursor || undefined } });
  const messages = list?.messages || [];
  const senders = await mapWithConcurrency(messages, CONCURRENCY, async (m) => {
    try {
      const data = await api(account, `/messages/${encodeURIComponent(m.id)}`, {
        query: { format: 'metadata', metadataHeaders: ['From'] },
      });
      return { from: headerGetter(data?.payload)('From'), date: messageDate(data) };
    } catch (err) {
      if (err.status === 404) return null;
      throw err;
    }
  });
  return { senders: senders.filter(Boolean), cursor: list?.nextPageToken || null };
}

module.exports = {
  createListing,
  getThread,
  applyAction,
  emptyFolder,
  getAttachment,
  getInlineImages,
  send,
  getUnreadCounts,
  scanSenders,
  // exported for the tests
  buildQuery,
  mapThreadSummary,
  mapMessageDetail,
};
