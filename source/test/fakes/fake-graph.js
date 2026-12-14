// An in-memory Microsoft Graph mail API, with the rules of the real one that
// have bitten this app before:
//   - $search can't be combined with $filter or $orderby;
//   - $orderby needs its property to open the $filter;
//   - a conversationId filter can't be sorted;
//   - a message gets a new id when it moves, unless ImmutableId is asked for;
//   - a DELETE inside Deleted Items is permanent.

const GRAPH_ORIGIN = 'https://graph.microsoft.com';

const FOLDERS = ['inbox', 'sentitems', 'archive', 'junkemail', 'deleteditems', 'drafts'];
const folderId = (name) => `fid-${name}`;

function inefficient(message) {
  return { status: 400, body: { error: { code: 'InefficientFilter', message } } };
}

function createFakeGraph({ email = 'me@outlook.test', name = 'Me Outlook', token = 'graph-token', messages = [] } = {}) {
  const state = {
    email,
    name,
    token,
    messages: [],
    sent: [],
    permanentlyDeleted: [],
    failNext: null,
    refuseHeaderSelect: false, // makes $select=internetMessageHeaders fail with 400
    nextId: 1000,
  };

  function addMessage(input) {
    const id = input.id || `gm${state.nextId++}`;
    const message = {
      id,
      conversationId: input.conversationId || `conv-${id}`,
      parentFolderId: folderId(input.folder || 'inbox'),
      receivedDateTime: new Date(input.date || '2026-01-01T12:00:00Z').toISOString(),
      subject: input.subject ?? '(no subject)',
      from: { emailAddress: { name: input.fromName ?? 'Sender', address: input.from || 'sender@example.com' } },
      toRecipients: [{ emailAddress: { name: '', address: email } }],
      ccRecipients: [],
      replyTo: [],
      bodyPreview: input.preview ?? '',
      body: { contentType: input.html ? 'html' : 'text', content: input.html || input.text || '' },
      isRead: input.isRead ?? false,
      isDraft: false,
      flag: { flagStatus: input.flagged ? 'flagged' : 'notFlagged' },
      hasAttachments: (input.attachments || []).some((a) => !a.isInline),
      internetMessageId: `<${id}@outlook.test>`,
      internetMessageHeaders: Object.entries(input.headers || {}).map(([n, value]) => ({ name: n, value })),
      attachments: (input.attachments || []).map((a, i) => ({ id: `${id}-att${i}`, isInline: false, ...a })),
    };
    state.messages.push(message);
    return message;
  }
  messages.forEach(addMessage);

  // ---- OData ----

  function evalFilter(message, filter) {
    return filter.split(/\s+and\s+/i).every((clause) => {
      let m;
      if ((m = clause.match(/^conversationId eq '(.*)'$/))) return message.conversationId === m[1].replace(/''/g, "'");
      if ((m = clause.match(/^receivedDateTime (ge|lt) (\S+)$/))) {
        const bound = new Date(m[2]).getTime();
        const time = new Date(message.receivedDateTime).getTime();
        return m[1] === 'ge' ? time >= bound : time < bound;
      }
      if (clause === 'isRead eq false') return message.isRead === false;
      if (clause === "flag/flagStatus eq 'flagged'") return message.flag.flagStatus === 'flagged';
      throw new Error(`fake graph: unsupported filter clause "${clause}"`);
    });
  }

  // KQL as the app writes it: "(text) AND received>=D AND isread:false ..."
  function evalSearch(message, search) {
    const expression = search.replace(/^"|"$/g, '');
    return expression.split(/\s+AND\s+/).every((part) => {
      const p = part.trim();
      let m;
      if ((m = p.match(/^received>=(\S+)$/))) return message.receivedDateTime.slice(0, 10) >= m[1];
      if ((m = p.match(/^received<=(\S+)$/))) return message.receivedDateTime.slice(0, 10) <= m[1];
      if (p === 'isread:false') return message.isRead === false;
      if (p === 'isflagged:true') return message.flag.flagStatus === 'flagged';
      let inner = p;
      while (inner.startsWith('(') && inner.endsWith(')')) inner = inner.slice(1, -1).trim();
      const alternatives = inner.split(/\s+OR\s+/);
      return alternatives.some((alt) => {
        const term = alt.trim().toLowerCase();
        if (term.startsWith('from:')) return message.from.emailAddress.address.toLowerCase().includes(term.slice(5));
        const haystack = `${message.subject} ${message.from.emailAddress.address} ${message.from.emailAddress.name} ${message.body.content}`.toLowerCase();
        return haystack.includes(term);
      });
    });
  }

  function project(message, select) {
    if (!select) {
      const { attachments, internetMessageHeaders, ...rest } = message;
      return rest;
    }
    const result = {};
    for (const field of select.split(',')) {
      if (field in message && field !== 'attachments') result[field] = message[field];
    }
    result.id = message.id;
    return result;
  }

  function listMessages(source, url) {
    const params = url.searchParams;
    const filter = params.get('$filter');
    const orderby = params.get('$orderby');
    const search = params.get('$search');
    const select = params.get('$select');

    if (search && (filter || orderby)) {
      return { status: 400, body: { error: { code: 'SearchWithFilterOrOrderBy', message: '$search cannot be used with $filter or $orderby.' } } };
    }
    if (filter && orderby) {
      const property = orderby.split(' ')[0];
      if (!filter.startsWith(property)) {
        return inefficient('The restriction or sort order is too complex for this operation.');
      }
    }
    if (select && /internetMessageHeaders/.test(select) && state.refuseHeaderSelect) {
      return { status: 400, body: { error: { code: 'BadRequest', message: 'internetMessageHeaders is not supported here.' } } };
    }

    let items = [...source];
    if (filter) items = items.filter((message) => evalFilter(message, filter));
    if (search) {
      items = items.filter((message) => evalSearch(message, search));
      // Search results come back by relevance — here: deliberately not by date.
      items.sort((a, b) => a.id.localeCompare(b.id));
    }
    if (orderby) {
      const direction = / desc$/i.test(orderby) ? -1 : 1;
      items.sort((a, b) => (new Date(a.receivedDateTime) - new Date(b.receivedDateTime)) * direction);
    }

    const top = Math.min(Number(params.get('$top')) || 10, 1000);
    const skip = Number(params.get('$skip')) || 0;
    const body = { value: items.slice(skip, skip + top).map((message) => project(message, select)) };
    if (skip + top < items.length) {
      const next = new URL(url.href);
      next.searchParams.set('$skip', String(skip + top));
      body['@odata.nextLink'] = next.href;
    }
    return { body };
  }

  const notFound = { status: 404, body: { error: { code: 'ErrorItemNotFound', message: 'The specified object was not found in the store.' } } };

  // ---- router ----

  async function handler({ method, url, headers, body }) {
    if (state.failNext) {
      const failure = state.failNext;
      state.failNext = null;
      return failure;
    }
    if (headers.get('authorization') !== `Bearer ${state.token}`) {
      return { status: 401, body: { error: { code: 'InvalidAuthenticationToken', message: 'Access token is invalid.' } } };
    }

    const route = decodeURIComponent(url.pathname.replace('/v1.0', ''));
    const immutable = /IdType="ImmutableId"/.test(headers.get('prefer') || '');
    let m;

    if (method === 'GET' && route === '/me') {
      return { body: { id: 'user-1', displayName: state.name, mail: state.email, userPrincipalName: state.email } };
    }

    if (method === 'GET' && (m = route.match(/^\/me\/mailFolders\/([a-z]+)$/))) {
      if (!FOLDERS.includes(m[1])) return notFound;
      const inFolder = state.messages.filter((x) => x.parentFolderId === folderId(m[1]));
      return { body: { id: folderId(m[1]), unreadItemCount: inFolder.filter((x) => !x.isRead).length } };
    }

    if (method === 'GET' && (m = route.match(/^\/me\/mailFolders\/([a-z]+)\/messages$/))) {
      if (!FOLDERS.includes(m[1])) return notFound;
      return listMessages(state.messages.filter((x) => x.parentFolderId === folderId(m[1])), url);
    }

    if (method === 'GET' && route === '/me/messages') {
      const filter = url.searchParams.get('$filter') || '';
      if (/conversationId eq/.test(filter) && url.searchParams.get('$orderby')) {
        return inefficient('The restriction or sort order is too complex for this operation.');
      }
      return listMessages(state.messages, url);
    }

    if (method === 'POST' && route === '/me/sendMail') {
      if (!/^text\/plain/.test(headers.get('content-type') || '')) {
        return { status: 400, body: { error: { code: 'BadRequest', message: 'MIME content must be sent as text/plain.' } } };
      }
      const raw = Buffer.from(body, 'base64').toString('utf-8');
      state.sent.push({ raw });
      addMessage({ folder: 'sentitems', subject: (raw.match(/^Subject:\s*(.*)$/im) || [])[1] || '', from: state.email, isRead: true, date: new Date().toISOString() });
      return { status: 202 };
    }

    if ((m = route.match(/^\/me\/messages\/([^/]+)\/attachments$/)) && method === 'GET') {
      const message = state.messages.find((x) => x.id === m[1]);
      if (!message) return notFound;
      const select = (url.searchParams.get('$select') || '').split(',').filter(Boolean);
      // contentId only exists on the fileAttachment subtype; selecting it on
      // the base type is an error in the real API.
      if (select.includes('contentId') || select.includes('contentBytes')) {
        return { status: 400, body: { error: { code: 'BadRequest', message: "Could not find a property named 'contentId' on type 'microsoft.graph.attachment'." } } };
      }
      return {
        body: {
          value: message.attachments.map((a) => ({
            id: a.id, name: a.name, contentType: a.contentType, size: a.content.length, isInline: Boolean(a.isInline),
          })),
        },
      };
    }

    if ((m = route.match(/^\/me\/messages\/([^/]+)\/attachments\/([^/]+?)(\/\$value)?$/)) && method === 'GET') {
      const message = state.messages.find((x) => x.id === m[1]);
      const attachment = message?.attachments.find((a) => a.id === m[2]);
      if (!attachment) return notFound;
      if (m[3]) return { body: attachment.content, headers: { 'content-type': attachment.contentType } };
      return {
        body: {
          '@odata.type': '#microsoft.graph.fileAttachment',
          id: attachment.id, name: attachment.name, contentType: attachment.contentType,
          size: attachment.content.length, isInline: Boolean(attachment.isInline),
          contentId: attachment.contentId || null,
          contentBytes: attachment.content.toString('base64'),
        },
      };
    }

    if ((m = route.match(/^\/me\/messages\/([^/]+)\/move$/)) && method === 'POST') {
      const message = state.messages.find((x) => x.id === m[1]);
      if (!message) return notFound;
      const destination = JSON.parse(body).destinationId;
      if (!FOLDERS.includes(destination)) return notFound;
      message.parentFolderId = folderId(destination);
      if (!immutable) message.id = `moved-${state.nextId++}`;
      return { status: 201, body: project(message) };
    }

    if ((m = route.match(/^\/me\/messages\/([^/]+)$/))) {
      const message = state.messages.find((x) => x.id === m[1]);
      if (!message) return notFound;
      if (method === 'PATCH') {
        const patch = JSON.parse(body);
        if (patch.isRead !== undefined) message.isRead = patch.isRead;
        if (patch.flag) message.flag = { ...message.flag, ...patch.flag };
        return { body: project(message) };
      }
      if (method === 'DELETE') {
        if (message.parentFolderId === folderId('deleteditems') || message.parentFolderId === folderId('junkemail')) {
          state.messages = state.messages.filter((x) => x !== message);
          state.permanentlyDeleted.push(message.id);
        } else {
          message.parentFolderId = folderId('deleteditems');
        }
        return { status: 204 };
      }
      if (method === 'GET') return { body: project(message, url.searchParams.get('$select')) };
    }

    return { status: 400, body: { error: { code: 'BadRequest', message: `fake graph: unhandled ${method} ${route}` } } };
  }

  const inFolder = (name) => state.messages.filter((x) => x.parentFolderId === folderId(name));

  return { origin: GRAPH_ORIGIN, handler, state, addMessage, inFolder, folderId };
}

module.exports = { createFakeGraph, GRAPH_ORIGIN };
