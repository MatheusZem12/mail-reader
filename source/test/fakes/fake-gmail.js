// An in-memory Gmail API, with the parts of its behavior the app depends on:
// labels, threads, the search operators the app sends, paging and the quirks
// (spam and trash hidden unless asked for, "before:" being exclusive).

const GMAIL_ORIGIN = 'https://gmail.googleapis.com';

function b64url(buffer) {
  return Buffer.from(buffer).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromB64url(text) {
  return Buffer.from(String(text).replace(/-/g, '+').replace(/_/g, '/'), 'base64');
}

function createFakeGmail({ email = 'me@gmail.test', token = 'gmail-token', messages = [] } = {}) {
  const state = {
    email,
    token,
    messages: [],
    sent: [], // raw MIME of everything sent
    failNext: null, // { status, body } — returned once, then cleared
    nextId: 1000,
  };

  function addMessage(input) {
    const id = input.id || `m${state.nextId++}`;
    const message = {
      id,
      threadId: input.threadId || `t-${id}`,
      labelIds: input.labelIds ? [...input.labelIds] : ['INBOX', 'UNREAD'],
      internalDate: String(new Date(input.date || '2026-01-01T12:00:00Z').getTime()),
      headers: { From: 'Sender <sender@example.com>', To: email, Subject: '(no subject)', ...input.headers },
      snippet: input.snippet ?? (input.text || '').slice(0, 80),
      text: input.text ?? '',
      html: input.html ?? '',
      charset: input.charset || 'utf-8',
      attachments: input.attachments || [],
    };
    state.messages.push(message);
    return message;
  }
  messages.forEach(addMessage);

  // ---- search ----

  function matchesTerm(message, term) {
    const lower = term.toLowerCase();
    const negate = lower.startsWith('-');
    const t = negate ? lower.slice(1) : lower;
    const has = (label) => message.labelIds.includes(label);
    let result;
    const day = (value) => new Date(`${value.replace(/\//g, '-')}T00:00:00Z`).getTime();

    if (t.startsWith('in:')) {
      const folder = t.slice(3);
      const label = { inbox: 'INBOX', spam: 'SPAM', trash: 'TRASH', sent: 'SENT', draft: 'DRAFT', drafts: 'DRAFT', chats: 'CHAT' }[folder];
      result = label ? has(label) : false;
    } else if (t === 'is:starred') result = has('STARRED');
    else if (t === 'is:unread') result = has('UNREAD');
    else if (t.startsWith('after:')) result = Number(message.internalDate) >= day(t.slice(6));
    else if (t.startsWith('before:')) result = Number(message.internalDate) < day(t.slice(7));
    else if (t.startsWith('from:')) result = message.headers.From.toLowerCase().includes(t.slice(5));
    else {
      const haystack = `${message.headers.From} ${message.headers.Subject} ${message.text} ${message.html}`.toLowerCase();
      result = haystack.includes(t);
    }
    return negate ? !result : result;
  }

  // Terms are ANDed; "(a OR b)" is one term.
  function matchesQuery(message, q) {
    const terms = [];
    const re = /\(([^)]*)\)|(\S+)/g;
    let m;
    while ((m = re.exec(q || ''))) terms.push(m[1] !== undefined ? { or: m[1].split(/\s+OR\s+/) } : { term: m[2] });
    return terms.every((t) => (t.or ? t.or.some((x) => matchesTerm(message, x.trim())) : matchesTerm(message, t.term)));
  }

  function search(q, includeSpamTrash) {
    return state.messages.filter((message) => {
      if (!includeSpamTrash && (message.labelIds.includes('SPAM') || message.labelIds.includes('TRASH'))) return false;
      return matchesQuery(message, q);
    });
  }

  function threadMessages(threadId) {
    return state.messages
      .filter((m) => m.threadId === threadId)
      .sort((a, b) => Number(a.internalDate) - Number(b.internalDate));
  }

  function page(items, params, key) {
    const size = Math.min(Number(params.get('maxResults')) || 100, 500);
    const start = Number(params.get('pageToken') || 0);
    const slice = items.slice(start, start + size);
    const result = { [key]: slice, resultSizeEstimate: items.length };
    if (start + size < items.length) result.nextPageToken = String(start + size);
    return result;
  }

  // ---- payloads ----

  function payloadOf(message, format, wantedHeaders) {
    const headerList = Object.entries(message.headers).map(([name, value]) => ({ name, value }));
    const hasAttachments = message.attachments.length > 0;
    const topType = hasAttachments ? 'multipart/mixed' : message.html ? 'multipart/alternative' : 'text/plain';
    headerList.push({ name: 'Content-Type', value: `${topType}; charset=${message.charset}` });

    if (format === 'metadata') {
      const wanted = wantedHeaders.map((h) => h.toLowerCase());
      return { headers: headerList.filter((h) => wanted.includes(h.name.toLowerCase())) };
    }

    const encode = (text) => b64url(message.charset === 'utf-8' ? Buffer.from(text, 'utf-8') : Buffer.from(text, 'latin1'));
    const parts = [];
    let n = 0;
    if (message.text) {
      parts.push({
        partId: String(n++), mimeType: 'text/plain', filename: '',
        headers: [{ name: 'Content-Type', value: `text/plain; charset=${message.charset}` }],
        body: { size: message.text.length, data: encode(message.text) },
      });
    }
    if (message.html) {
      parts.push({
        partId: String(n++), mimeType: 'text/html', filename: '',
        headers: [{ name: 'Content-Type', value: `text/html; charset=${message.charset}` }],
        body: { size: message.html.length, data: encode(message.html) },
      });
    }
    message.attachments.forEach((attachment, index) => {
      const headers = [{ name: 'Content-Type', value: attachment.mimeType }];
      if (attachment.contentId) headers.push({ name: 'Content-ID', value: `<${attachment.contentId}>` });
      headers.push({ name: 'Content-Disposition', value: attachment.contentId ? 'inline' : 'attachment' });
      parts.push({
        partId: String(n++), mimeType: attachment.mimeType, filename: attachment.filename, headers,
        // Like the real API: a fresh attachmentId on every fetch.
        body: { size: attachment.data.length, attachmentId: `att-${message.id}-${index}-${Math.random().toString(36).slice(2)}` },
      });
    });
    return { mimeType: topType, headers: headerList, parts };
  }

  function messageResource(message, format, wantedHeaders = []) {
    return {
      id: message.id,
      threadId: message.threadId,
      labelIds: [...message.labelIds],
      snippet: message.snippet,
      internalDate: message.internalDate,
      payload: payloadOf(message, format, wantedHeaders),
    };
  }

  function modify(messages, body) {
    for (const message of messages) {
      for (const label of body.removeLabelIds || []) message.labelIds = message.labelIds.filter((l) => l !== label);
      for (const label of body.addLabelIds || []) if (!message.labelIds.includes(label)) message.labelIds.push(label);
    }
  }

  function headerOf(raw, name) {
    const head = raw.split(/\r\n\r\n/)[0].replace(/\r\n[ \t]+/g, ' ');
    const match = head.match(new RegExp(`^${name}:\\s*(.*)$`, 'im'));
    return match ? match[1].trim() : '';
  }

  const notFound = { status: 404, body: { error: { code: 404, message: 'Requested entity was not found.', errors: [{ reason: 'notFound' }] } } };

  // ---- router ----

  async function handler({ method, url, headers, body }) {
    if (state.failNext) {
      const failure = state.failNext;
      state.failNext = null;
      return failure;
    }
    if (headers.get('authorization') !== `Bearer ${state.token}`) {
      return { status: 401, body: { error: { code: 401, message: 'Invalid Credentials', errors: [{ reason: 'authError' }] } } };
    }

    const route = url.pathname.replace('/gmail/v1/users/me', '');
    const params = url.searchParams;
    const json = body && headers.get('content-type')?.includes('json') ? JSON.parse(body) : {};
    let m;

    if (method === 'GET' && route === '/profile') return { body: { emailAddress: state.email } };

    if (method === 'GET' && route === '/threads') {
      const found = search(params.get('q'), params.get('includeSpamTrash') === 'true');
      const latest = new Map();
      for (const message of found) {
        const newest = Math.max(...threadMessages(message.threadId).map((x) => Number(x.internalDate)));
        latest.set(message.threadId, newest);
      }
      const threads = [...latest.entries()].sort((a, b) => b[1] - a[1]).map(([id]) => ({ id }));
      return { body: page(threads, params, 'threads') };
    }

    if ((m = route.match(/^\/threads\/([^/]+)$/))) {
      const messages = threadMessages(m[1]);
      if (messages.length === 0) return notFound;
      if (method === 'GET') {
        const format = params.get('format') || 'full';
        return { body: { id: m[1], messages: messages.map((x) => messageResource(x, format, params.getAll('metadataHeaders'))) } };
      }
      if (method === 'DELETE') {
        state.messages = state.messages.filter((x) => x.threadId !== m[1]);
        return { status: 204 };
      }
    }

    if (method === 'POST' && (m = route.match(/^\/threads\/([^/]+)\/(modify|trash|untrash)$/))) {
      const messages = threadMessages(m[1]);
      if (messages.length === 0) return notFound;
      if (m[2] === 'modify') modify(messages, json);
      if (m[2] === 'trash') modify(messages, { addLabelIds: ['TRASH'], removeLabelIds: ['INBOX'] });
      if (m[2] === 'untrash') modify(messages, { addLabelIds: ['INBOX'], removeLabelIds: ['TRASH'] });
      return { body: { id: m[1] } };
    }

    if (method === 'GET' && route === '/messages') {
      const found = search(params.get('q') || '', params.get('includeSpamTrash') === 'true')
        .sort((a, b) => Number(b.internalDate) - Number(a.internalDate))
        .map((x) => ({ id: x.id, threadId: x.threadId }));
      return { body: page(found, params, 'messages') };
    }

    if (method === 'POST' && route === '/messages/batchDelete') {
      const ids = new Set(json.ids || []);
      state.messages = state.messages.filter((x) => !ids.has(x.id));
      return { status: 204 };
    }

    if (method === 'POST' && route === '/messages/send') {
      const raw = fromB64url(json.raw).toString('utf-8');
      state.sent.push({ raw, threadId: json.threadId || null });
      const message = addMessage({
        threadId: json.threadId || undefined,
        labelIds: ['SENT'],
        date: new Date().toISOString(),
        headers: { From: headerOf(raw, 'From'), To: headerOf(raw, 'To'), Subject: headerOf(raw, 'Subject') },
        text: '(sent)',
      });
      return { body: { id: message.id, threadId: message.threadId, labelIds: ['SENT'] } };
    }

    if (method === 'GET' && (m = route.match(/^\/messages\/([^/]+)\/attachments\/([^/]+)$/))) {
      const message = state.messages.find((x) => x.id === m[1]);
      const index = Number((m[2].match(/^att-.+-(\d+)-[a-z0-9]+$/) || [])[1]);
      const attachment = message?.attachments[index];
      if (!attachment) return notFound;
      return { body: { size: attachment.data.length, data: b64url(attachment.data) } };
    }

    if (method === 'GET' && (m = route.match(/^\/messages\/([^/]+)$/))) {
      const message = state.messages.find((x) => x.id === m[1]);
      if (!message) return notFound;
      return { body: messageResource(message, params.get('format') || 'full', params.getAll('metadataHeaders')) };
    }

    if (method === 'GET' && (m = route.match(/^\/labels\/([A-Z]+)$/))) {
      const threads = new Set(
        state.messages.filter((x) => x.labelIds.includes(m[1]) && x.labelIds.includes('UNREAD')).map((x) => x.threadId)
      );
      return { body: { id: m[1], threadsUnread: threads.size } };
    }

    return { status: 400, body: { error: { code: 400, message: `fake gmail: unhandled ${method} ${route}` } } };
  }

  return { origin: GMAIL_ORIGIN, handler, state, addMessage };
}

module.exports = { createFakeGmail, GMAIL_ORIGIN };
