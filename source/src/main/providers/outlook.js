// Outlook, through Microsoft Graph. Every function takes an `account` that
// already carries a valid access token.
//
// Graph has no thread resource, so a list row is a conversation: the messages
// that share a conversationId. `threadKey` is that conversationId.

const { request } = require('../util/http');
const { mapWithConcurrency, createQueue } = require('../util/concurrency');
const { htmlToText } = require('../util/text');
const { formatAddress } = require('../util/addresses');

const BASE = 'https://graph.microsoft.com/v1.0';

// Graph allows four concurrent requests per mailbox.
const CONCURRENCY = 4;
const LIST_PAGE_SIZE = 500;
const MAX_INLINE_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_INLINE_IMAGES = 40;

const GRAPH_FOLDER = {
  inbox: 'inbox',
  sent: 'sentitems',
  archive: 'archive',
  spam: 'junkemail',
  trash: 'deleteditems',
};

const SUMMARY_FIELDS = 'id,conversationId,receivedDateTime,subject,from,toRecipients,bodyPreview,isRead,flag,hasAttachments';
const DETAIL_FIELDS =
  'id,conversationId,subject,from,toRecipients,ccRecipients,replyTo,receivedDateTime,body,bodyPreview,' +
  'hasAttachments,isRead,isDraft,flag,parentFolderId,internetMessageId';

function graph(account, pathOrUrl, { method = 'GET', body, headers = {}, ...rest } = {}) {
  // Later pages arrive as a full URL in @odata.nextLink.
  const url = /^https?:\/\//i.test(pathOrUrl) ? pathOrUrl : `${BASE}${pathOrUrl}`;
  const allHeaders = {
    Authorization: `Bearer ${account.accessToken}`,
    // Without this a message gets a new id every time it changes folder.
    Prefer: 'IdType="ImmutableId"',
    ...headers,
  };
  if (body !== undefined && !allHeaders['Content-Type']) allHeaders['Content-Type'] = 'application/json';
  return request(url, {
    method,
    headers: allHeaders,
    body: body === undefined || typeof body === 'string' ? body : JSON.stringify(body),
    ...rest,
  });
}

function odata(params) {
  return Object.entries(params)
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .map(([key, value]) => `${key}=${encodeURIComponent(value)}`)
    .join('&');
}

async function fetchAll(account, firstUrl, options) {
  const items = [];
  let url = firstUrl;
  while (url) {
    const data = await graph(account, url, options);
    items.push(...(data?.value || []));
    url = data?.['@odata.nextLink'] || null;
  }
  return items;
}

// ---------------- Search ----------------

function addOneDay(dateStr) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

// Graph refuses $filter and $orderby together with $search, so a text search
// carries every other condition inside the search expression itself (KQL).
function buildSearch({ folder, query, dateFrom, dateTo, unreadOnly }) {
  const parts = [`(${query.replace(/"/g, ' ').trim()})`];
  if (dateFrom) parts.push(`received>=${dateFrom}`);
  if (dateTo) parts.push(`received<=${dateTo}`);
  if (unreadOnly) parts.push('isread:false');
  if (folder === 'starred') parts.push('isflagged:true');
  return `"${parts.join(' AND ')}"`;
}

// Graph only sorts by a property that also opens the $filter, so as soon as
// there is any condition the filter starts with a date bound.
function buildFilter({ folder, dateFrom, dateTo, unreadOnly }) {
  const conditions = [];
  if (dateTo) conditions.push(`receivedDateTime lt ${addOneDay(dateTo)}T00:00:00Z`);
  if (unreadOnly) conditions.push('isRead eq false');
  if (folder === 'starred') conditions.push("flag/flagStatus eq 'flagged'");
  if (conditions.length === 0 && !dateFrom) return '';
  return [`receivedDateTime ge ${dateFrom || '1900-01-01'}T00:00:00Z`, ...conditions].join(' and ');
}

function listUrl(filters) {
  const { folder = 'inbox', query = '', sortOrder = 'desc' } = filters;
  const base = folder === 'starred' || !GRAPH_FOLDER[folder]
    ? '/me/messages'
    : `/me/mailFolders/${GRAPH_FOLDER[folder]}/messages`;

  if (query) {
    return `${base}?${odata({ $select: SUMMARY_FIELDS, $top: LIST_PAGE_SIZE, $search: buildSearch(filters) })}`;
  }
  return `${base}?${odata({
    $select: SUMMARY_FIELDS,
    $top: LIST_PAGE_SIZE,
    $filter: buildFilter(filters),
    $orderby: `receivedDateTime ${sortOrder === 'asc' ? 'asc' : 'desc'}`,
  })}`;
}

// ---------------- Mapping ----------------

function recipient(r) {
  const address = r?.emailAddress?.address || '';
  if (!address) return '';
  return formatAddress({ name: r.emailAddress.name || '', email: address });
}

function recipients(list) {
  return (list || []).map(recipient).filter(Boolean);
}

function isoDate(value) {
  const date = new Date(value || 0);
  return Number.isNaN(date.getTime()) ? new Date(0).toISOString() : date.toISOString();
}

function isFlagged(msg) {
  return msg?.flag?.flagStatus === 'flagged';
}

// Builds the row of a conversation from the messages of it seen so far. As in
// Gmail, the row shows the newest message and is unread if any message is.
function conversationRow(conversationId, messages, account) {
  const sorted = [...messages].sort((a, b) => new Date(a.receivedDateTime) - new Date(b.receivedDateTime));
  const last = sorted[sorted.length - 1];
  return {
    id: `microsoft::${account.id}::${conversationId}`,
    accountId: account.id,
    provider: 'microsoft',
    accountEmail: account.email,
    subject: last?.subject || '(no subject)',
    from: recipient(last?.from),
    to: recipients(last?.toRecipients),
    date: isoDate(last?.receivedDateTime),
    snippet: last?.bodyPreview || '',
    isRead: sorted.every((m) => m.isRead),
    isStarred: sorted.some(isFlagged),
    hasAttachments: sorted.some((m) => m.hasAttachments),
    messageCount: sorted.length,
  };
}

// ---------------- Listing ----------------

// The messages of the folder arrive 500 at a time, already with everything a
// row needs, and are grouped by conversation here — no request per row.
//
//   newest first, no search — Graph sorts, and pages are fetched as the list is
//                             scrolled; the rest is counted in the background;
//   oldest first or search  — everything is collected first: a conversation is
//                             placed by its newest message, which is only known
//                             once all of its messages were seen (and a search
//                             comes back unsorted).
function createListing(getAccount, filters) {
  const { query = '', sortOrder = 'desc' } = filters;
  const lazy = !query && sortOrder !== 'asc';
  const enqueue = createQueue();

  const conversations = new Map(); // conversationId → messages seen so far
  let order = []; // conversation ids in display order
  let nextUrl = listUrl(filters);
  let complete = false;
  let offset = 0;
  let totalDelta = 0;
  let account = null;
  let cancelled = false;

  async function fetchPage() {
    if (complete) return;
    account = await getAccount();
    const data = await graph(account, nextUrl, query ? { headers: { ConsistencyLevel: 'eventual' } } : {});
    for (const msg of data?.value || []) {
      if (!msg.conversationId) continue;
      const seen = conversations.get(msg.conversationId);
      if (seen) {
        seen.push(msg);
      } else {
        conversations.set(msg.conversationId, [msg]);
        order.push(msg.conversationId);
      }
    }
    nextUrl = data?.['@odata.nextLink'] || null;
    if (!nextUrl) {
      complete = true;
      if (!lazy) {
        const newest = (id) => Math.max(...conversations.get(id).map((m) => new Date(m.receivedDateTime).getTime()));
        const direction = sortOrder === 'asc' ? 1 : -1;
        order = order
          .map((id) => ({ id, time: newest(id) }))
          .sort((a, b) => (a.time - b.time) * direction)
          .map((entry) => entry.id);
      }
    }
  }

  function ensure(needed) {
    return enqueue(async () => {
      while (!cancelled && !complete && (!lazy || order.length < needed)) {
        await fetchPage();
      }
    });
  }

  return {
    async next(count) {
      await ensure(offset + count);
      const pageIds = order.slice(offset, offset + count);
      offset += pageIds.length;
      if (!account) account = await getAccount();
      return {
        rows: pageIds.map((id) => conversationRow(id, conversations.get(id), account)),
        hasMore: !complete || offset < order.length,
      };
    },
    get total() {
      return complete ? Math.max(0, order.length + totalDelta) : null;
    },
    async complete() {
      await ensure(Infinity);
      return this.total;
    },
    adjustTotal(delta) {
      totalDelta += delta;
    },
    cancel() {
      cancelled = true;
    },
  };
}

// ---------------- Conversations ----------------

// Every message of a conversation, in every folder. No $orderby: combined with
// this filter Graph answers "the restriction or sort order is too complex" on
// many mailboxes — the caller sorts.
function conversationMessages(account, conversationId, select) {
  const filter = `conversationId eq '${String(conversationId).replace(/'/g, "''")}'`;
  return fetchAll(account, `/me/messages?${odata({ $select: select, $filter: filter, $top: 100 })}`);
}

const folderIdCache = new Map(); // `${accountId}:${wellKnownName}` → folder id

async function folderId(account, wellKnownName) {
  const key = `${account.id}:${wellKnownName}`;
  if (!folderIdCache.has(key)) {
    const data = await graph(account, `/me/mailFolders/${wellKnownName}?$select=id`);
    folderIdCache.set(key, data?.id || '');
  }
  return folderIdCache.get(key);
}

function listAttachments(account, messageId) {
  return fetchAll(
    account,
    `/me/messages/${encodeURIComponent(messageId)}/attachments?${odata({ $select: 'id,name,contentType,size,isInline' })}`
  );
}

function mapAttachment(a) {
  return {
    id: a.id,
    name: a.name || 'attachment',
    mimeType: a.contentType || 'application/octet-stream',
    size: a.size || 0,
    inline: Boolean(a.isInline) && /^image\//i.test(a.contentType || ''),
    contentId: '',
  };
}

function unsubscribeHeader(msg) {
  const header = (msg.internetMessageHeaders || []).find((h) => /^list-unsubscribe$/i.test(h.name || ''));
  return header?.value || '';
}

function referencesHeader(msg) {
  const header = (msg.internetMessageHeaders || []).find((h) => /^references$/i.test(h.name || ''));
  return header?.value || '';
}

function mapMessageDetail(msg, account, attachments) {
  const isHtml = String(msg.body?.contentType || '').toLowerCase() === 'html';
  const content = msg.body?.content || '';
  return {
    id: msg.id,
    accountId: account.id,
    subject: msg.subject || '(no subject)',
    from: recipient(msg.from),
    to: recipients(msg.toRecipients),
    cc: recipients(msg.ccRecipients),
    replyTo: recipients(msg.replyTo)[0] || '',
    date: isoDate(msg.receivedDateTime),
    snippet: msg.bodyPreview || '',
    isRead: Boolean(msg.isRead),
    isStarred: isFlagged(msg),
    isDraft: Boolean(msg.isDraft),
    body: isHtml ? htmlToText(content) : content,
    bodyHtml: isHtml ? content : '',
    attachments,
    messageIdHeader: msg.internetMessageId || '',
    references: referencesHeader(msg),
    listUnsubscribe: unsubscribeHeader(msg),
  };
}

async function getThread(account, conversationId) {
  let messages;
  try {
    // The raw headers bring "List-Unsubscribe" and "References"; if this
    // mailbox refuses them in a list request, the conversation still opens.
    messages = await conversationMessages(account, conversationId, `${DETAIL_FIELDS},internetMessageHeaders`);
  } catch (err) {
    if (err.status !== 400) throw err;
    messages = await conversationMessages(account, conversationId, DETAIL_FIELDS);
  }

  return mapWithConcurrency(messages, CONCURRENCY, async (msg) => {
    // hasAttachments is false when the only attachments are inline images, so
    // an HTML body that references "cid:" is checked too.
    const mayHaveAttachments = msg.hasAttachments || /cid:/i.test(msg.body?.content || '');
    let attachments = [];
    if (mayHaveAttachments) {
      try {
        attachments = (await listAttachments(account, msg.id)).map(mapAttachment);
      } catch {}
    }
    return mapMessageDetail(msg, account, attachments);
  });
}

// ---------------- Actions ----------------

function moveMessage(account, messageId, destination) {
  return graph(account, `/me/messages/${encodeURIComponent(messageId)}/move`, {
    method: 'POST',
    body: { destinationId: destination },
    idempotent: true,
  });
}

function patchMessage(account, messageId, body) {
  return graph(account, `/me/messages/${encodeURIComponent(messageId)}`, { method: 'PATCH', body });
}

// Moves the messages of a conversation that sit in `from` (or anywhere but
// `notIn`) to `destination`.
async function moveConversation(account, messages, { from, notIn, destination }) {
  const fromIds = from ? await Promise.all(from.map((name) => folderId(account, name))) : null;
  const excludedIds = notIn ? await Promise.all(notIn.map((name) => folderId(account, name))) : [];
  const targets = messages.filter((m) => {
    if (fromIds) return fromIds.includes(m.parentFolderId);
    return !excludedIds.includes(m.parentFolderId);
  });
  await mapWithConcurrency(targets, CONCURRENCY, (m) => moveMessage(account, m.id, destination));
}

async function applyAction(account, conversationId, action, { fromFolder } = {}) {
  const messages = await conversationMessages(account, conversationId, 'id,parentFolderId,isRead,isDraft,flag,receivedDateTime');

  switch (action) {
    case 'trash':
      // Messages already in Deleted Items stay put: a DELETE there would be
      // permanent, and this action must always be recoverable.
      return moveConversation(account, messages, { notIn: ['deleteditems', 'drafts'], destination: 'deleteditems' });
    case 'delete': {
      const trashId = await folderId(account, 'deleteditems');
      const targets = messages.filter((m) => m.parentFolderId === trashId);
      return mapWithConcurrency(targets, CONCURRENCY, (m) =>
        graph(account, `/me/messages/${encodeURIComponent(m.id)}`, { method: 'DELETE' })
      );
    }
    case 'restore':
      return moveConversation(account, messages, {
        from: [fromFolder === 'spam' ? 'junkemail' : 'deleteditems'],
        destination: 'inbox',
      });
    case 'archive':
      return moveConversation(account, messages, { from: ['inbox'], destination: 'archive' });
    case 'unarchive':
      return moveConversation(account, messages, { from: ['archive'], destination: 'inbox' });
    case 'spam':
      return moveConversation(account, messages, {
        notIn: ['junkemail', 'deleteditems', 'drafts', 'sentitems'],
        destination: 'junkemail',
      });
    case 'read':
    case 'unread': {
      const isRead = action === 'read';
      const targets = messages.filter((m) => Boolean(m.isRead) !== isRead);
      return mapWithConcurrency(targets, CONCURRENCY, (m) => patchMessage(account, m.id, { isRead }));
    }
    case 'star': {
      // Like Outlook itself: the flag goes on the newest message.
      const sorted = [...messages].sort((a, b) => new Date(a.receivedDateTime) - new Date(b.receivedDateTime));
      const last = sorted[sorted.length - 1];
      if (!last || isFlagged(last)) return null;
      return patchMessage(account, last.id, { flag: { flagStatus: 'flagged' } });
    }
    case 'unstar':
      return mapWithConcurrency(messages.filter(isFlagged), CONCURRENCY, (m) =>
        patchMessage(account, m.id, { flag: { flagStatus: 'notFlagged' } })
      );
    default:
      throw new Error(`Unknown action: ${action}`);
  }
}

// Graph v1.0 has no "empty folder": ids are listed and deleted one by one. A
// DELETE inside Deleted Items or Junk is final.
async function emptyFolder(account, folder) {
  const name = folder === 'spam' ? 'junkemail' : 'deleteditems';
  const messages = await fetchAll(account, `/me/mailFolders/${name}/messages?${odata({ $select: 'id', $top: 500 })}`);
  await mapWithConcurrency(messages, CONCURRENCY, async (m) => {
    try {
      await graph(account, `/me/messages/${encodeURIComponent(m.id)}`, { method: 'DELETE' });
    } catch (err) {
      if (err.status !== 404) throw err;
    }
  });
  return messages.length;
}

// ---------------- Attachments ----------------

async function getAttachment(account, messageId, attachmentId) {
  const base = `/me/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(attachmentId)}`;
  const meta = await graph(account, `${base}?$select=name,contentType,size`);
  const content = await graph(account, `${base}/$value`, { responseType: 'buffer', timeoutMs: 120000 });
  return {
    name: meta?.name || 'attachment',
    mimeType: meta?.contentType || 'application/octet-stream',
    content,
  };
}

// { contentId: dataUrl } for the images an HTML body embeds with "cid:". The
// content id only comes with the full attachment, so each inline image is
// fetched whole.
async function getInlineImages(account, messageId) {
  const candidates = (await listAttachments(account, messageId))
    .filter((a) => /^image\//i.test(a.contentType || '') && (a.size || 0) <= MAX_INLINE_IMAGE_BYTES)
    .slice(0, MAX_INLINE_IMAGES);

  const images = {};
  await mapWithConcurrency(candidates, CONCURRENCY, async (a) => {
    const full = await graph(
      account,
      `/me/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(a.id)}`
    );
    const contentId = String(full?.contentId || '').replace(/^<|>$/g, '');
    if (!contentId || !full?.contentBytes) return;
    images[contentId] = `data:${full.contentType || a.contentType};base64,${full.contentBytes}`;
  });
  return images;
}

// ---------------- Sending ----------------

// Graph takes the whole message in MIME, base64-encoded, as text/plain. The
// conversation is kept by the In-Reply-To/References headers of the message.
function send(account, { mime }) {
  return graph(account, '/me/sendMail', {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain' },
    body: Buffer.from(mime).toString('base64'),
    timeoutMs: 120000,
  });
}

// ---------------- Unread counters ----------------

async function getUnreadCounts(account) {
  const [inbox, spam] = await Promise.all([
    graph(account, '/me/mailFolders/inbox?$select=unreadItemCount'),
    graph(account, '/me/mailFolders/junkemail?$select=unreadItemCount'),
  ]);
  return { inbox: inbox?.unreadItemCount || 0, spam: spam?.unreadItemCount || 0 };
}

// ---------------- Sender scan (Domains) ----------------

async function scanSenders(account, cursor, pageSize) {
  const url = cursor || `/me/messages?${odata({ $select: 'from,receivedDateTime', $top: pageSize })}`;
  const data = await graph(account, url);
  const senders = (data?.value || []).map((msg) => ({
    from: recipient(msg.from),
    date: isoDate(msg.receivedDateTime),
  }));
  return { senders, cursor: data?.['@odata.nextLink'] || null };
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
  buildFilter,
  buildSearch,
  listUrl,
  conversationRow,
};
