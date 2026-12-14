// The window for writing a message: a new one, a reply, a reply to all or a
// forward. Plain text, with attachments.

import { sendEmail, pickAttachments } from '../services/email-api.js';
import { confirmDialog } from '../services/dialogs.js';
import { escapeHtml, formatBytes, formatDateFull, fromName } from '../services/format.js';
import { emailOf, uniqueAddresses } from '../services/addresses.js';
import { showToast } from '../services/toast.js';

const TITLES = { new: 'New message', reply: 'Reply', replyAll: 'Reply to all', forward: 'Forward' };

function withPrefix(subject, prefix, pattern) {
  const clean = String(subject || '').trim();
  return pattern.test(clean) ? clean : `${prefix} ${clean}`.trim();
}

function quote(text) {
  return String(text || '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => (line.startsWith('>') ? `>${line}` : `> ${line}`))
    .join('\n');
}

// What the fields start with, for each way of opening the window.
// `message` is the message being answered; `account` the mailbox it is in.
export function initialDraft({ mode, message, account, to = '', subject = '', body = '' }) {
  if (mode === 'new' || !message) return { to, cc: '', subject, body, forwardable: [] };

  const mine = account?.email?.toLowerCase() || '';
  const sentByMe = emailOf(message.from) === mine;

  if (mode === 'forward') {
    const header = [
      '---------- Forwarded message ----------',
      `From: ${message.from}`,
      `Date: ${formatDateFull(message.date)}`,
      `Subject: ${message.subject}`,
      `To: ${(message.to || []).join(', ')}`,
      ...(message.cc?.length ? [`Cc: ${message.cc.join(', ')}`] : []),
    ].join('\n');
    return {
      to: '',
      cc: '',
      subject: withPrefix(message.subject, 'Fwd:', /^(fwd?|enc|encaminhada?):/i),
      body: `\n\n${header}\n\n${message.body || ''}`,
      forwardable: (message.attachments || []).filter((a) => !a.inline),
    };
  }

  // Answering my own message means writing again to whoever I wrote to.
  const primary = sentByMe ? message.to || [] : [message.replyTo || message.from];
  const everyoneElse = mode === 'replyAll'
    ? uniqueAddresses([...(sentByMe ? [] : message.to || []), ...(message.cc || [])], [mine, ...primary.map(emailOf)])
    : [];

  return {
    to: uniqueAddresses(primary).join(', '),
    cc: everyoneElse.join(', '),
    subject: withPrefix(message.subject, 'Re:', /^(re|res|aw|sv):/i),
    body: `\n\nOn ${formatDateFull(message.date)}, ${fromName(message.from) || message.from} wrote:\n${quote(message.body)}`,
    forwardable: [],
  };
}

// options: { accounts, accountId, mode, emailId, message, to, subject, body }
// Resolves true if the message was sent, false if the window was closed.
export function openCompose(options) {
  const { accounts = [], mode = 'new', emailId = null, message = null } = options;
  const preferred = accounts.find((a) => a.id === options.accountId) || accounts[0];
  const draft = initialDraft({ ...options, account: preferred });
  const forwardable = draft.forwardable;

  return new Promise((resolve) => {
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay compose-overlay';
    overlay.innerHTML = `
      <div class="modal compose" role="dialog" aria-modal="true">
        <div class="compose-header">
          <h3>${TITLES[mode] || TITLES.new}</h3>
          <button class="icon-btn" id="compose-close" title="Close (Esc)">&times;</button>
        </div>
        <div class="compose-field">
          <label for="compose-from">From</label>
          <select id="compose-from">
            ${accounts.map((a) => `<option value="${escapeHtml(a.id)}" ${a.id === preferred?.id ? 'selected' : ''}>${escapeHtml(a.email)}</option>`).join('')}
          </select>
        </div>
        <div class="compose-field">
          <label for="compose-to">To</label>
          <input type="text" id="compose-to" autocomplete="off" spellcheck="false" placeholder="name@example.com, …">
          <button class="btn-link" id="compose-toggle-cc" type="button">Cc/Bcc</button>
        </div>
        <div class="compose-field" id="compose-cc-row" hidden>
          <label for="compose-cc">Cc</label>
          <input type="text" id="compose-cc" autocomplete="off" spellcheck="false">
        </div>
        <div class="compose-field" id="compose-bcc-row" hidden>
          <label for="compose-bcc">Bcc</label>
          <input type="text" id="compose-bcc" autocomplete="off" spellcheck="false">
        </div>
        <div class="compose-field">
          <label for="compose-subject">Subject</label>
          <input type="text" id="compose-subject" autocomplete="off" maxlength="900">
        </div>
        <textarea class="compose-body" id="compose-body" placeholder="Write your message…"></textarea>
        <div class="compose-attachments" id="compose-attachments"></div>
        <div class="error-message" id="compose-error" hidden></div>
        <div class="compose-footer">
          <button class="btn btn-ghost" id="compose-attach" type="button">Attach files</button>
          <span class="compose-spacer"></span>
          <button class="btn btn-ghost" id="compose-discard" type="button">Discard</button>
          <button class="btn btn-primary" id="compose-send" type="button" title="Ctrl+Enter">Send</button>
        </div>
      </div>
    `;
    document.body.appendChild(overlay);

    const $ = (selector) => overlay.querySelector(selector);
    const fromSelect = $('#compose-from');
    const toInput = $('#compose-to');
    const ccInput = $('#compose-cc');
    const bccInput = $('#compose-bcc');
    const subjectInput = $('#compose-subject');
    const bodyInput = $('#compose-body');
    const attachmentsEl = $('#compose-attachments');
    const errorEl = $('#compose-error');
    const sendBtn = $('#compose-send');

    toInput.value = draft.to;
    ccInput.value = draft.cc;
    subjectInput.value = draft.subject;
    bodyInput.value = draft.body;
    if (draft.cc) $('#compose-cc-row').hidden = false;

    const picked = []; // { token, name, size }
    const forwarded = new Set(forwardable.map((a) => a.id));
    const initialState = JSON.stringify([draft.to, draft.cc, draft.subject, draft.body]);
    let sending = false;
    let closed = false;

    const keys = new AbortController();
    const previousFocus = document.activeElement;
    const close = (sent) => {
      if (closed) return;
      closed = true;
      keys.abort();
      overlay.remove();
      previousFocus?.focus?.();
      resolve(sent);
    };

    const isDirty = () =>
      picked.length > 0 ||
      JSON.stringify([toInput.value, ccInput.value, subjectInput.value, bodyInput.value]) !== initialState ||
      bccInput.value.trim() !== '';

    async function requestClose() {
      if (sending) return;
      if (isDirty()) {
        const discard = await confirmDialog({
          title: 'Discard this message?',
          message: 'What you wrote will be lost.',
          confirmLabel: 'Discard',
          cancelLabel: 'Keep writing',
          danger: true,
        });
        if (!discard) return;
      }
      close(false);
    }

    function showError(text) {
      errorEl.hidden = !text;
      errorEl.textContent = text || '';
    }

    function renderAttachments() {
      const chips = [
        ...forwardable.map((a) => `
          <label class="attachment-chip ${forwarded.has(a.id) ? '' : 'off'}" title="Attached to the original message">
            <input type="checkbox" data-forward="${escapeHtml(a.id)}" ${forwarded.has(a.id) ? 'checked' : ''}>
            <span class="attachment-name">${escapeHtml(a.name)}</span>
            <span class="attachment-size">${formatBytes(a.size)}</span>
          </label>`),
        ...picked.map((a) => `
          <span class="attachment-chip">
            <span class="attachment-name">${escapeHtml(a.name)}</span>
            <span class="attachment-size">${formatBytes(a.size)}</span>
            <button class="attachment-remove" data-token="${escapeHtml(a.token)}" title="Remove" type="button">&times;</button>
          </span>`),
      ];
      attachmentsEl.innerHTML = chips.join('');
      attachmentsEl.hidden = chips.length === 0;
    }
    renderAttachments();

    attachmentsEl.addEventListener('change', (e) => {
      const id = e.target.dataset?.forward;
      if (!id) return;
      if (e.target.checked) forwarded.add(id);
      else forwarded.delete(id);
      renderAttachments();
    });
    attachmentsEl.addEventListener('click', (e) => {
      const token = e.target.closest('.attachment-remove')?.dataset.token;
      if (!token) return;
      picked.splice(picked.findIndex((a) => a.token === token), 1);
      renderAttachments();
    });

    $('#compose-attach').addEventListener('click', async () => {
      try {
        const files = await pickAttachments();
        for (const file of files) picked.push(file);
        renderAttachments();
      } catch (err) {
        showError(err.message || 'Could not attach the file.');
      }
    });

    $('#compose-toggle-cc').addEventListener('click', () => {
      $('#compose-cc-row').hidden = false;
      $('#compose-bcc-row').hidden = false;
      $('#compose-toggle-cc').hidden = true;
      ccInput.focus();
    });

    async function send() {
      if (sending) return;
      showError('');
      if (!toInput.value.trim() && !ccInput.value.trim() && !bccInput.value.trim()) {
        showError('Add at least one recipient.');
        toInput.focus();
        return;
      }
      if (!subjectInput.value.trim()) {
        const goOn = await confirmDialog({
          title: 'Send without a subject?',
          message: 'This message has no subject.',
          confirmLabel: 'Send anyway',
        });
        if (!goOn) {
          subjectInput.focus();
          return;
        }
      }

      sending = true;
      sendBtn.disabled = true;
      sendBtn.textContent = 'Sending…';
      try {
        await sendEmail({
          accountId: fromSelect.value,
          to: toInput.value,
          cc: ccInput.value,
          bcc: bccInput.value,
          subject: subjectInput.value,
          body: bodyInput.value,
          attachmentTokens: picked.map((a) => a.token),
          reply: emailId && message && mode !== 'new' ? { emailId, messageId: message.id, mode } : null,
          forwardAttachmentIds: [...forwarded],
        });
        close(true);
        showToast('Message sent.', { kind: 'success', duration: 4000 });
      } catch (err) {
        sending = false;
        sendBtn.disabled = false;
        sendBtn.textContent = 'Send';
        showError(err.message || 'The message could not be sent.');
      }
    }

    sendBtn.addEventListener('click', send);
    $('#compose-discard').addEventListener('click', requestClose);
    $('#compose-close').addEventListener('click', requestClose);

    document.addEventListener('keydown', (e) => {
      // A confirmation open on top of this window gets the keys, not this one.
      const overlays = document.querySelectorAll('.modal-overlay');
      if (overlays[overlays.length - 1] !== overlay) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        requestClose();
      } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        send();
      }
    }, { signal: keys.signal });

    // Start where there is something to type: the recipient of a new message
    // or a forward, the top of the body of a reply.
    if (!toInput.value) {
      toInput.focus();
    } else {
      bodyInput.focus();
      bodyInput.setSelectionRange(0, 0);
      bodyInput.scrollTop = 0;
    }
  });
}
