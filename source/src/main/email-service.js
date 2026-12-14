// What the app can do with mail, across every connected account: the unified
// listing, opening a conversation, the actions on it, sending, attachments and
// the sender scan behind the Domains screen.
//
// Provider specifics live in providers/; storage and auth are injected, which
// is what lets the tests drive this file without Electron or a network.

const fs = require('fs');
const path = require('path');
const { buildMime } = require('./util/mime');
const { parseAddressList, isValidEmail, senderDomain, senderName } = require('./util/addresses');
const { formatBytes } = require('./util/text');

const PAGE_SIZE = 50;
const SCAN_PAGE_SIZE = 100;
// Listing sessions kept in memory; the least recently used go first.
const MAX_SESSIONS = 8;

const EMAIL_FOLDERS = ['inbox', 'starred', 'sent', 'archive', 'spam', 'trash'];
const ACTIONS = ['trash', 'delete', 'restore', 'archive', 'unarchive', 'spam', 'read', 'unread', 'star', 'unstar'];

// Raw attachment bytes a provider takes in one message. Graph caps a request
// at 4 MB and base64 adds a third; Gmail's limit is 25 MB for the encoded
// message.
const MAX_ATTACHMENT_BYTES = {
  google: 18 * 1024 * 1024,
  microsoft: 2.8 * 1024 * 1024,
};

const MIME_TYPES = {
  pdf: 'application/pdf', txt: 'text/plain', csv: 'text/csv', html: 'text/html', json: 'application/json',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml',
  zip: 'application/zip', gz: 'application/gzip', '7z': 'application/x-7z-compressed', rar: 'application/vnd.rar',
  doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  odt: 'application/vnd.oasis.opendocument.text', ods: 'application/vnd.oasis.opendocument.spreadsheet',
  mp3: 'audio/mpeg', mp4: 'video/mp4', xml: 'application/xml', ics: 'text/calendar', md: 'text/markdown',
};

function mimeTypeOf(fileName) {
  const ext = path.extname(String(fileName || '')).slice(1).toLowerCase();
  return MIME_TYPES[ext] || 'application/octet-stream';
}

function parseEmailId(emailId) {
  const [provider, accountId, ...rest] = String(emailId || '').split('::');
  const threadKey = rest.join('::');
  if (!provider || !accountId || !threadKey) throw new Error('Invalid e-mail id.');
  return { provider, accountId, threadKey };
}

function normalizeFilters(options = {}) {
  const isDate = (value) => /^\d{4}-\d{2}-\d{2}$/.test(value || '');
  return {
    folder: EMAIL_FOLDERS.includes(options.folder) ? options.folder : 'inbox',
    query: String(options.query || '').trim().slice(0, 500),
    dateFrom: isDate(options.dateFrom) ? options.dateFrom : '',
    dateTo: isDate(options.dateTo) ? options.dateTo : '',
    sortOrder: options.sortOrder === 'asc' ? 'asc' : 'desc',
    unreadOnly: Boolean(options.unreadOnly),
    accountId: options.accountId ? String(options.accountId) : '',
  };
}

// The default view — a whole folder, newest first, every account — is the only
// one the local cache serves; anything else always asks the server.
function isDefaultView(f) {
  return !f.query && !f.dateFrom && !f.dateTo && f.sortOrder === 'desc' && !f.unreadOnly && !f.accountId;
}

function filterKey(f) {
  return [f.folder, f.query, f.dateFrom, f.dateTo, f.sortOrder, f.unreadOnly ? 1 : 0, f.accountId].join('\u0001');
}

function dedupeAndSort(emails, sortOrder = 'desc') {
  const list = [...new Map(emails.map((e) => [e.id, e])).values()];
  const direction = sortOrder === 'asc' ? 1 : -1;
  return list.sort((a, b) => (new Date(a.date) - new Date(b.date)) * direction);
}

// Aggregates senders by registrable domain, keeping the count and the first
// and last time each was seen.
function mergeDomains(existingList, newSenders) {
  const map = new Map(existingList.map((d) => [d.domain, { ...d }]));
  for (const { from, date } of newSenders) {
    const domain = senderDomain(from);
    if (!domain || !date) continue;
    const name = senderName(from);
    const existing = map.get(domain);
    if (existing) {
      existing.count += 1;
      if (date > existing.lastSeen) existing.lastSeen = date;
      if (date < existing.firstSeen) existing.firstSeen = date;
      if ((!existing.name || existing.name === domain) && name) existing.name = name;
    } else {
      map.set(domain, { domain, name: name || domain, count: 1, firstSeen: date, lastSeen: date });
    }
  }
  return [...map.values()].sort((a, b) => b.count - a.count || a.domain.localeCompare(b.domain));
}

function createEmailService({ accountStore, emailCache, providers, auth, emit = () => {}, resolveAttachmentTokens = () => [] }) {
  // ---------------- Accounts and tokens ----------------

  const refreshing = new Map(); // accountId → promise of the renewal in flight

  function reconnectMessage(account, message) {
    // Already says what happened and what to do: pass it on as it is.
    if (/^Network error/i.test(message) || /reconnect the account/i.test(message)) return message;
    if (/invalid_grant|revoked|expired|AADSTS\d+|interaction_required|consent_required/i.test(message)) {
      // When this comes back every ~7 days it isn't the account: it is the Google
      // Cloud project left in "Testing", where Google expires the refresh token
      // after that long. Publishing the app (Audience → Publish app) fixes it.
      return account.provider === 'google'
        ? 'authorization expired, reconnect the account. If this happens every week, publish your app in Google Cloud (Audience → Publish app): in "Testing" Google expires access every 7 days.'
        : 'authorization revoked or expired, reconnect the account';
    }
    return `failed to renew the session: ${message}`;
  }

  async function renew(account) {
    try {
      const tokens = await auth[account.provider].refreshAccessToken(account);
      accountStore.updateTokens(account.id, tokens);
      return { ...account, ...tokens, refreshToken: tokens.refreshToken || account.refreshToken };
    } catch (err) {
      throw new Error(reconnectMessage(account, err.message || ''));
    }
  }

  // Returns the account with a token good for at least another minute, or null
  // if the account is gone. Concurrent callers share one renewal — two at once
  // would race, and Microsoft invalidates a refresh token once it is used.
  async function getValidAccount(accountId) {
    const account = accountStore.getAccountWithToken(accountId);
    if (!account) return null;
    if (!auth[account.provider]) throw new Error('Unsupported provider');

    const fresh = account.accessToken && account.expiresAt && Date.now() < account.expiresAt - 60000;
    if (fresh) return account;

    if (!refreshing.has(accountId)) {
      refreshing.set(accountId, renew(account).finally(() => refreshing.delete(accountId)));
    }
    return refreshing.get(accountId);
  }

  async function requireAccount(accountId) {
    const account = await getValidAccount(accountId);
    if (!account) throw new Error('Account not found');
    return account;
  }

  function providerOf(account) {
    const provider = providers[account.provider];
    if (!provider) throw new Error('Unsupported provider');
    return provider;
  }

  function describeError(account, err) {
    return `${account.email}: ${err?.message || 'unknown error'}`;
  }

  // ---------------- Listing ----------------

  const sessions = new Map(); // filterKey → { listings: Map(accountId → listing) }

  function rememberSession(key, session) {
    sessions.delete(key);
    sessions.set(key, session);
    while (sessions.size > MAX_SESSIONS) {
      const oldest = sessions.keys().next().value;
      for (const listing of sessions.get(oldest).listings.values()) listing.cancel?.();
      sessions.delete(oldest);
    }
  }

  function dropSessions(predicate = () => true) {
    for (const [key, session] of [...sessions]) {
      if (!predicate(key)) continue;
      for (const listing of session.listings.values()) listing.cancel?.();
      sessions.delete(key);
    }
  }

  function targetAccounts(filters) {
    const accounts = accountStore.getAccounts();
    return filters.accountId ? accounts.filter((a) => a.id === filters.accountId) : accounts;
  }

  // The sum of the accounts' totals, or null while any of them is still
  // counting (the UI then shows only the loaded count, without "of N").
  function sessionTotal(session) {
    let total = 0;
    for (const listing of session.listings.values()) {
      if (listing.total == null) return null;
      total += listing.total;
    }
    return total;
  }

  // Finishes the count in the background and tells the UI when it is known.
  function countInBackground(key, session, filters) {
    Promise.all([...session.listings.values()].map((listing) => listing.complete()))
      .then(() => {
        if (sessions.get(key) !== session) return;
        const total = sessionTotal(session);
        if (total == null) return;
        if (isDefaultView(filters)) emailCache.setTotal(filters.folder, total);
        emit('list-total', { filters, total });
      })
      .catch(() => {});
  }

  // Fetches `count` more rows from every account of a session, in parallel. A
  // failure in one account doesn't take down the others.
  async function nextPage(session, accounts, count) {
    const errors = [];
    const pages = await Promise.all(
      accounts.map(async (account) => {
        const listing = session.listings.get(account.id);
        if (!listing) return { rows: [], hasMore: false };
        try {
          return await listing.next(count);
        } catch (err) {
          errors.push(describeError(account, err));
          return { rows: [], hasMore: false };
        }
      })
    );
    return {
      rows: pages.flatMap((p) => p.rows),
      hasMore: pages.some((p) => p.hasMore),
      errors,
    };
  }

  function startSession(key, filters, accounts) {
    const session = { listings: new Map() };
    for (const account of accounts) {
      session.listings.set(
        account.id,
        providerOf(account).createListing(() => requireAccount(account.id), filters)
      );
    }
    rememberSession(key, session);
    return session;
  }

  async function listEmails(options = {}) {
    const filters = normalizeFilters(options);
    const key = filterKey(filters);
    const defaultView = isDefaultView(filters);

    if (options.loadMore) return loadMoreEmails(filters, key, options.currentEmails);

    if (defaultView && !options.refresh) {
      const cached = emailCache.getList(filters.folder);
      if (cached && cached.emails.length > 0) {
        return { ...cached, fromCache: true, errors: [] };
      }
    }

    const accounts = targetAccounts(filters);
    if (accounts.length === 0) {
      return { emails: [], syncedAt: Date.now(), fromCache: false, errors: [], hasMore: false, total: 0 };
    }

    const session = startSession(key, filters, accounts);
    const page = await nextPage(session, accounts, PAGE_SIZE);

    if (page.rows.length === 0 && page.errors.length === accounts.length) {
      sessions.delete(key);
      throw new Error(page.errors.join('\n'));
    }

    const emails = dedupeAndSort(page.rows, filters.sortOrder);
    const total = sessionTotal(session);
    if (total == null) countInBackground(key, session, filters);
    if (defaultView) emailCache.saveList(filters.folder, emails, page.hasMore, total);

    return { emails, syncedAt: Date.now(), fromCache: false, errors: page.errors, hasMore: page.hasMore, total };
  }

  // The next page. In the default view it is merged with the cached list; with
  // a filter, with what the renderer already has (`currentEmails`).
  async function loadMoreEmails(filters, key, currentEmails) {
    const defaultView = isDefaultView(filters);
    const existing = defaultView
      ? emailCache.getList(filters.folder)?.emails || []
      : Array.isArray(currentEmails) ? currentEmails : [];
    const accounts = targetAccounts(filters);

    let session = sessions.get(key);
    let count = PAGE_SIZE;
    if (session) {
      rememberSession(key, session);
    } else {
      // The list on screen came from the cache of a previous run: there is no
      // session to continue. Start one and walk past what is already shown.
      session = startSession(key, filters, accounts);
      count = existing.length + PAGE_SIZE;
    }

    const page = await nextPage(session, accounts, count);
    const emails = dedupeAndSort([...existing, ...page.rows], filters.sortOrder);
    const total = sessionTotal(session);
    if (total == null) countInBackground(key, session, filters);
    if (defaultView) emailCache.saveList(filters.folder, emails, page.hasMore, total);

    return { emails, syncedAt: Date.now(), fromCache: false, errors: page.errors, hasMore: page.hasMore, total };
  }

  // ---------------- Opening a conversation ----------------

  async function getEmail(emailId, { refresh = false } = {}) {
    if (!refresh) {
      const cached = emailCache.getBody(emailId);
      if (cached && Array.isArray(cached.messages)) return cached;
    }

    const { accountId, threadKey } = parseEmailId(emailId);
    const account = await requireAccount(accountId);
    const messages = await providerOf(account).getThread(account, threadKey);
    if (messages.length === 0) throw new Error('This conversation no longer exists.');

    const sorted = [...messages].sort((a, b) => new Date(a.date) - new Date(b.date));
    const detail = {
      id: emailId,
      provider: account.provider,
      accountId: account.id,
      accountEmail: account.email,
      subject: sorted[sorted.length - 1].subject || '(no subject)',
      messageCount: sorted.length,
      isStarred: sorted.some((m) => m.isStarred),
      messages: sorted,
    };
    emailCache.saveBody(emailId, detail);
    return detail;
  }

  // ---------------- Actions ----------------

  function adjustSessionTotal(filters, accountId, delta) {
    sessions.get(filterKey(filters))?.listings.get(accountId)?.adjustTotal(delta);
  }

  // Puts a row back in the inbox list. When the folder it comes from was never
  // loaded (undoing an archive, say) there is no row to move: the cached inbox
  // is then missing a conversation, so it is dropped and listed again.
  function moveBack(emailId, fromFolder) {
    const moved = emailCache.moveEmails([emailId], 'inbox', { fromFolders: [fromFolder] });
    if (moved === 0) emailCache.dropFolder('inbox');
  }

  // Keeps the cache and the cached totals in step with an action, so that
  // nothing has to be listed again just because one row moved.
  function reflectAction(emailId, accountId, action, view) {
    const defaultOf = (folder) => normalizeFilters({ folder });
    const leaveView = () => adjustSessionTotal(view, accountId, -1);
    const enter = (folder) => adjustSessionTotal(defaultOf(folder), accountId, +1);

    switch (action) {
      case 'trash':
        emailCache.moveEmails([emailId], 'trash');
        leaveView();
        enter('trash');
        break;
      case 'delete':
        emailCache.removeEmails([emailId]);
        leaveView();
        break;
      case 'restore':
        moveBack(emailId, view.folder);
        leaveView();
        enter('inbox');
        break;
      case 'archive':
        emailCache.moveEmails([emailId], 'archive', { fromFolders: ['inbox'] });
        if (view.folder === 'inbox') leaveView();
        enter('archive');
        break;
      case 'unarchive':
        moveBack(emailId, 'archive');
        if (view.folder === 'archive') leaveView();
        enter('inbox');
        break;
      case 'spam':
        emailCache.moveEmails([emailId], 'spam');
        leaveView();
        enter('spam');
        break;
      case 'read':
      case 'unread':
        emailCache.patchEmails([emailId], { isRead: action === 'read' });
        break;
      case 'star':
      case 'unstar':
        emailCache.patchEmails([emailId], { isStarred: action === 'star' });
        // The starred list changed; it is cheap to list again.
        emailCache.dropFolder('starred');
        break;
    }
  }

  // Every action works on the whole conversation — like the row it came from.
  // `view` is the listing the row is in (it tells "restore" where from, and
  // which cached total to adjust).
  async function applyAction(emailId, action, view = {}) {
    if (!ACTIONS.includes(action)) throw new Error(`Unknown action: ${action}`);
    const filters = normalizeFilters(view);
    const { accountId, threadKey } = parseEmailId(emailId);
    const account = await requireAccount(accountId);
    await providerOf(account).applyAction(account, threadKey, action, { fromFolder: filters.folder });
    reflectAction(emailId, accountId, action, filters);
  }

  // PERMANENTLY deletes everything in the trash (or in spam) of every account —
  // not only what was loaded on screen.
  async function emptyFolder(folder) {
    if (folder !== 'trash' && folder !== 'spam') throw new Error('Only the trash and spam can be emptied.');
    const errors = [];
    await Promise.all(
      accountStore.getAccounts().map(async (account) => {
        try {
          const valid = await requireAccount(account.id);
          await providerOf(valid).emptyFolder(valid, folder);
        } catch (err) {
          errors.push(describeError(account, err));
        }
      })
    );

    emailCache.clearFolder(folder);
    const marker = `${folder}\u0001`;
    dropSessions((key) => key.startsWith(marker));
    if (errors.length > 0) throw new Error(errors.join('\n'));
  }

  async function getUnreadCounts() {
    const counts = { inbox: 0, spam: 0 };
    await Promise.all(
      accountStore.getAccounts().map(async (account) => {
        try {
          const valid = await requireAccount(account.id);
          const result = await providerOf(valid).getUnreadCounts(valid);
          counts.inbox += result.inbox || 0;
          counts.spam += result.spam || 0;
        } catch {}
      })
    );
    return counts;
  }

  // ---------------- Attachments ----------------

  async function getAttachment(emailId, messageId, attachmentId) {
    const { accountId } = parseEmailId(emailId);
    const account = await requireAccount(accountId);
    return providerOf(account).getAttachment(account, String(messageId), String(attachmentId));
  }

  async function getInlineImages(emailId, messageId) {
    const { accountId } = parseEmailId(emailId);
    const account = await requireAccount(accountId);
    return providerOf(account).getInlineImages(account, String(messageId));
  }

  // ---------------- Sending ----------------

  function parseRecipients(value, label) {
    const list = parseAddressList(Array.isArray(value) ? value.join(', ') : value);
    const raw = String(Array.isArray(value) ? value.join(',') : value || '').trim();
    if (raw && list.length === 0) throw new Error(`"${label}" has no valid address.`);
    const invalid = list.find((a) => !isValidEmail(a.email));
    if (invalid) throw new Error(`"${invalid.email}" in "${label}" is not a valid address.`);
    return list;
  }

  // message: { accountId, to, cc, bcc, subject, body, attachmentTokens,
  //            reply: { emailId, messageId, mode }, forwardAttachmentIds }
  async function sendEmail(message = {}) {
    const account = await requireAccount(message.accountId);
    const provider = providerOf(account);

    const to = parseRecipients(message.to, 'To');
    const cc = parseRecipients(message.cc, 'Cc');
    const bcc = parseRecipients(message.bcc, 'Bcc');
    if (to.length + cc.length + bcc.length === 0) throw new Error('Add at least one recipient.');

    const attachments = [];
    for (const file of resolveAttachmentTokens(message.attachmentTokens || [])) {
      attachments.push({
        name: file.name,
        mimeType: mimeTypeOf(file.name),
        content: await fs.promises.readFile(file.path),
      });
    }

    let inReplyTo = '';
    let references = '';
    let threadKey = '';
    const reply = message.reply;
    if (reply?.emailId) {
      const origin = parseEmailId(reply.emailId);
      const thread = await getEmail(reply.emailId);
      const original = thread.messages.find((m) => m.id === reply.messageId) || thread.messages[thread.messages.length - 1];

      if (reply.mode === 'forward') {
        const wanted = new Set(message.forwardAttachmentIds || []);
        const sourceAccount = await requireAccount(origin.accountId);
        for (const attachment of original.attachments || []) {
          if (!wanted.has(attachment.id)) continue;
          attachments.push(await providerOf(sourceAccount).getAttachment(sourceAccount, original.id, attachment.id));
        }
      } else if (origin.accountId === account.id) {
        inReplyTo = original.messageIdHeader || '';
        references = [original.references, original.messageIdHeader].filter(Boolean).join(' ');
        threadKey = origin.threadKey;
      }
    }

    const size = attachments.reduce((sum, a) => sum + a.content.length, 0);
    const limit = MAX_ATTACHMENT_BYTES[account.provider];
    if (size > limit) {
      throw new Error(
        `The attachments add up to ${formatBytes(size)}; ${account.provider === 'google' ? 'Gmail' : 'Outlook'} takes up to ${formatBytes(limit)} per message through this app.`
      );
    }

    const mime = buildMime({
      from: { name: account.name && account.name !== account.email ? account.name : '', email: account.email },
      to,
      cc,
      bcc,
      subject: String(message.subject || '').slice(0, 900),
      text: String(message.body || ''),
      inReplyTo,
      references,
      attachments,
    });

    await provider.send(account, { mime, threadKey });

    // The conversation gained a message and "Sent" a row: both are stale.
    if (reply?.emailId) emailCache.dropBody(reply.emailId);
    emailCache.dropFolder('sent');
    const sentMarker = 'sent\u0001';
    dropSessions((key) => key.startsWith(sentMarker));
  }

  // ---------------- Domains (sender scan) ----------------
  //
  // No e-mail API lists "sites where you have an account" — it can only be
  // inferred from who has already e-mailed you. So the whole mailbox is walked,
  // a page at a time, reading only each message's sender, and the result is
  // grouped by domain. The position of each account's walk is saved along with
  // the result: the scan can be resumed after a restart without counting
  // anything twice.

  async function listDomains(options = {}) {
    const { refresh = false, loadMore = false } = options;
    const cached = emailCache.getDomains();

    if (!refresh && !loadMore && cached && cached.list.length > 0) {
      return { domains: cached.list, syncedAt: cached.syncedAt, fromCache: true, errors: [], hasMore: cached.hasMore, scanned: cached.scanned };
    }

    const accounts = accountStore.getAccounts();
    if (accounts.length === 0) {
      return { domains: [], syncedAt: Date.now(), fromCache: false, errors: [], hasMore: false, scanned: 0 };
    }

    const resume = loadMore && cached;
    // cursors[accountId]: undefined = not started, null = finished, else the
    // position to continue from.
    const cursors = resume ? { ...cached.cursors } : {};
    const errors = [];

    const results = await Promise.all(
      accounts.map(async (account) => {
        if (cursors[account.id] === null) return [];
        try {
          const valid = await requireAccount(account.id);
          const page = await providerOf(valid).scanSenders(valid, cursors[account.id], SCAN_PAGE_SIZE);
          cursors[account.id] = page.cursor;
          return page.senders;
        } catch (err) {
          errors.push(describeError(account, err));
          return [];
        }
      })
    );

    if (errors.length === accounts.length && !resume) throw new Error(errors.join('\n'));

    const senders = results.flat();
    const state = {
      list: mergeDomains(resume ? cached.list : [], senders),
      scanned: (resume ? cached.scanned : 0) + senders.length,
      // An account that failed keeps its cursor and is tried again next time.
      hasMore: accounts.some((account) => cursors[account.id] !== null),
      cursors,
    };
    emailCache.saveDomains(state);
    return { domains: state.list, syncedAt: Date.now(), fromCache: false, errors, hasMore: state.hasMore, scanned: state.scanned };
  }

  // ---------------- Account removal ----------------

  function removeAccount(accountId) {
    accountStore.removeAccount(accountId);
    emailCache.removeAccount(accountId);
    dropSessions();
  }

  function accountAdded() {
    // A new mailbox changes every unified listing.
    dropSessions();
    for (const folder of EMAIL_FOLDERS) emailCache.dropFolder(folder);
  }

  return {
    listEmails,
    getEmail,
    applyAction,
    emptyFolder,
    getUnreadCounts,
    getAttachment,
    getInlineImages,
    sendEmail,
    listDomains,
    removeAccount,
    accountAdded,
    getValidAccount,
  };
}

module.exports = {
  createEmailService,
  normalizeFilters,
  isDefaultView,
  mergeDomains,
  parseEmailId,
  mimeTypeOf,
  EMAIL_FOLDERS,
  ACTIONS,
  PAGE_SIZE,
};
