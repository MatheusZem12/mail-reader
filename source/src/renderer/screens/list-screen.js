// The main screen: folder nav, the unified list, the reading pane and
// everything that acts on mail. The Automator and Domains tabs share the same
// two panes and live in their own modules.

import { navigate, onScreenDispose } from '../app.js';
import {
  listEmails,
  getEmail,
  emailAction,
  emptyFolder,
  getAccounts,
  getUnreadCounts,
  getInlineImages,
  saveAttachment,
  showSavedFile,
  openExternal,
  getBodyZoom,
  setBodyZoom,
  getPreferences,
  savePreferences,
  getAppInfo,
  notifyNewMail,
  onZoomChange,
  onListTotal,
  onMenuCommand,
} from '../services/email-api.js';
import { confirmDialog, preferencesDialog, isModalOpen } from '../services/dialogs.js';
import {
  escapeHtml,
  fromName,
  formatDateCompact,
  formatDateFull,
  formatBytes,
  count,
  needsReconnect,
} from '../services/format.js';
import { emailOf, parseMailto, parseUnsubscribe } from '../services/addresses.js';
import { renderHtmlBody, hasRemoteContent } from '../services/html-body.js';
import { showToast, hideToast } from '../services/toast.js';
import { ICONS, iconOf } from '../services/icons.js';
import { openCompose } from './compose.js';
import { createAutomatorView } from './automator-view.js';
import { createDomainsView } from './domains-view.js';

const BASE_FONT_SIZE = 14;

// A cached list older than this is refreshed in the background on entering.
const STALE_MS = 2 * 60 * 1000;
// How often the app looks for new mail on its own.
const AUTO_CHECK_MS = 2 * 60 * 1000;

// Simultaneous actions. Selecting many e-mails and acting on all of them fired
// one request each at once — the APIs reject that above a few dozen.
const ACTION_CONCURRENCY = 5;

// Keyboard navigation moves the highlight at once but only fetches the body
// after the user rests on a row this long (holding the arrow passes over many).
const READ_DEBOUNCE_MS = 400;

async function mapSettled(items, limit, fn) {
  const results = new Array(items.length);
  let cursor = 0;
  async function worker() {
    while (cursor < items.length) {
      const i = cursor++;
      try {
        results[i] = { status: 'fulfilled', value: await fn(items[i], i) };
      } catch (err) {
        results[i] = { status: 'rejected', reason: err };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

// Side nav, in screen order: mail folders first, then the screens of their own.
const NAV_ITEMS = [
  { folder: 'inbox', label: 'Inbox', icon: 'inbox' },
  { folder: 'starred', label: 'Starred', icon: 'star' },
  { folder: 'sent', label: 'Sent', icon: 'send' },
  { folder: 'archive', label: 'Archive', icon: 'archive' },
  { folder: 'spam', label: 'Spam', icon: 'spam' },
  { folder: 'trash', label: 'Trash', icon: 'trash' },
  { separator: true },
  { folder: 'automator', label: 'Automator', icon: 'bolt' },
  { folder: 'domains', label: 'Domains', icon: 'globe' },
];

// The folders that list e-mails, with what changes from one to the other.
const EMAIL_FOLDERS = {
  inbox: { placeholder: 'Search by sender, subject or content…', empty: 'The inbox is empty.' },
  starred: { placeholder: 'Search starred e-mails…', empty: 'No starred e-mails.' },
  sent: { placeholder: 'Search sent e-mails…', empty: 'No sent e-mails.' },
  archive: { placeholder: 'Search the archive…', empty: 'The archive is empty.' },
  spam: { placeholder: 'Search spam…', empty: 'No e-mails marked as spam.' },
  trash: { placeholder: 'Search the trash…', empty: 'The trash is empty.' },
};

const isEmailFolder = (folder) => Object.hasOwn(EMAIL_FOLDERS, folder);

// Which moves make sense for a row, depending on the folder it is listed in.
function movesFor(folder) {
  return {
    archive: folder === 'inbox',
    unarchive: folder === 'archive',
    spam: folder === 'inbox' || folder === 'archive',
    restore: folder === 'trash' || folder === 'spam',
    permanent: folder === 'trash',
    readState: folder !== 'trash' && folder !== 'sent',
    star: folder !== 'trash' && folder !== 'spam',
  };
}

const MONTH_LABELS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

export async function renderListScreen(container) {
  container.innerHTML = `
    <header class="app-header">
      <h1>Mail Reader</h1>
      <div class="header-center">
        <div class="search-box">
          ${iconOf('search', 16)}
          <input type="text" id="search-input" placeholder="${EMAIL_FOLDERS.inbox.placeholder}" spellcheck="false">
          <button class="search-clear" id="search-clear" title="Clear" hidden>&times;</button>
        </div>
        <div class="filter-wrap" id="filter-wrap">
          <button class="icon-btn filter-toggle-btn" id="filter-toggle-btn" title="Filters">
            ${ICONS.filter}
            <span class="filter-badge" id="filter-badge" hidden></span>
          </button>
          <div class="filter-popover" id="filter-popover" hidden>
            <div class="calendar-nav">
              <button class="icon-btn" id="cal-prev-btn" title="Previous month">${iconOf('chevronLeft', 16)}</button>
              <span class="calendar-month-label" id="calendar-month-label"></span>
              <button class="icon-btn" id="cal-next-btn" title="Next month">${iconOf('chevronRight', 16)}</button>
            </div>
            <div class="calendar-weekdays">
              <span>S</span><span>M</span><span>T</span><span>W</span><span>T</span><span>F</span><span>S</span>
            </div>
            <div class="calendar-grid" id="calendar-grid"></div>
            <div class="filter-options">
              <label class="filter-option">
                <input type="checkbox" id="filter-unread"> Unread only
              </label>
              <label class="filter-option" id="filter-account-row" hidden>
                Account
                <select id="filter-account"></select>
              </label>
            </div>
            <div class="filter-popover-footer">
              <button class="btn-link" id="filter-clear">Clear filters</button>
              <button class="icon-btn sort-toggle-btn" id="sort-toggle-btn" title="Newest first">${iconOf('arrowDown', 16)}</button>
            </div>
          </div>
        </div>
      </div>
      <div class="app-header-actions">
        <span class="sync-info" id="sync-info"></span>
        <div class="zoom-control" title="E-mail body zoom">
          <button class="icon-btn" id="zoom-out-btn" title="Zoom out (Ctrl+-)">−</button>
          <button class="zoom-label" id="zoom-label" title="Reset zoom (Ctrl+0)">100%</button>
          <button class="icon-btn" id="zoom-in-btn" title="Zoom in (Ctrl+=)">+</button>
        </div>
        <button class="icon-btn" id="refresh-btn" title="Sync now (F5)">${iconOf('refresh', 20)}</button>
        <button class="icon-btn" id="preferences-btn" title="Preferences">${iconOf('settings', 20)}</button>
        <button class="icon-btn" id="accounts-btn" title="Accounts">${iconOf('user', 20)}</button>
      </div>
    </header>
    <div class="app-body">
      <nav class="folder-nav" id="folder-nav">
        <button class="compose-btn" id="compose-btn" title="New message (C)">
          ${ICONS.plus}<span class="folder-nav-label">New message</span>
        </button>
        ${NAV_ITEMS.map((item) => item.separator ? '<div class="folder-nav-separator"></div>' : `
          <button class="folder-nav-item ${item.folder === 'inbox' ? 'active' : ''}" data-folder="${item.folder}" title="${item.label}">
            <span class="folder-nav-icon">${iconOf(item.icon, 17)}</span>
            <span class="folder-nav-label">${item.label}</span>
            <span class="folder-nav-badge" data-badge="${item.folder}" hidden></span>
          </button>
        `).join('')}
      </nav>
      <div class="split-view">
        <div class="list-pane" id="list-pane">
          <div class="list-toolbar">
            <input type="checkbox" id="select-all" title="Select all">
            <span class="selection-info" id="selection-info"></span>
            <button class="btn-action-text" id="new-automation-btn" hidden>+ New automation</button>
            <button class="btn-action-text" id="run-all-automations-btn" hidden>▶ Run all</button>
            <button class="btn-action-text" id="scan-all-btn" hidden>Scan the whole mailbox</button>
            <button class="btn-action-text" id="read-selected" hidden></button>
            <button class="btn-action-text" id="archive-selected" hidden></button>
            <button class="btn-action-text" id="restore-selected" hidden></button>
            <button class="btn-danger-text" id="delete-selected" hidden></button>
            <button class="btn-danger-text" id="empty-folder-btn" hidden></button>
          </div>
          <div class="sync-errors" id="sync-errors" title="Click to dismiss" hidden></div>
          <div id="email-list" class="email-list" tabindex="-1">
            <div class="loading-state"><div class="spinner"></div>Loading e-mails…</div>
          </div>
        </div>
        <div class="split-divider" id="split-divider"></div>
        <div class="reading-pane" id="reading-pane"></div>
      </div>
    </div>
    <div class="link-preview" id="link-preview" hidden></div>
  `;

  const $ = (selector) => container.querySelector(selector);
  const listEl = $('#email-list');
  const readingPane = $('#reading-pane');
  const searchInput = $('#search-input');
  const searchClear = $('#search-clear');
  const selectAllEl = $('#select-all');
  const selectionInfo = $('#selection-info');
  const readSelectedBtn = $('#read-selected');
  const archiveSelectedBtn = $('#archive-selected');
  const restoreSelectedBtn = $('#restore-selected');
  const deleteSelectedBtn = $('#delete-selected');
  const emptyFolderBtn = $('#empty-folder-btn');
  const filterWrapEl = $('#filter-wrap');
  const filterBadge = $('#filter-badge');
  const filterPopover = $('#filter-popover');
  const calendarMonthLabel = $('#calendar-month-label');
  const calendarGrid = $('#calendar-grid');
  const filterUnreadEl = $('#filter-unread');
  const filterAccountRow = $('#filter-account-row');
  const filterAccountEl = $('#filter-account');
  const sortToggleBtn = $('#sort-toggle-btn');
  const syncErrorsEl = $('#sync-errors');
  const syncInfoEl = $('#sync-info');
  const refreshBtn = $('#refresh-btn');
  const folderNavItems = container.querySelectorAll('.folder-nav-item');
  const zoomLabel = $('#zoom-label');
  const listPaneEl = $('#list-pane');
  const splitViewEl = container.querySelector('.split-view');
  const splitDivider = $('#split-divider');
  const linkPreview = $('#link-preview');

  // Every global listener, timer and subscription of this screen goes away
  // with it (see onScreenDispose at the end).
  const teardown = new AbortController();
  const disposers = [];
  let disposed = false;

  // ---------------- State ----------------

  let emails = [];
  let folder = 'inbox';
  let query = '';
  let dateFrom = ''; // 'YYYY-MM-DD' or ''
  let dateTo = '';
  let sortOrder = 'desc'; // 'desc' = newest first
  let unreadOnly = false;
  let accountFilter = ''; // an account id, or '' for all
  let hasMore = true;
  let total = null; // the listing's real total (null until the server says)
  let syncing = false;
  let loadingMore = false;
  let mutating = false; // one batch of actions at a time

  let openId = null; // the conversation in the reading pane
  let openThread = null; // its detail, once loaded
  let focusId = null; // the row the keyboard is on
  let selectionAnchorId = null; // where a Shift+arrow selection started
  let selectionLow = null; // the lowest and highest index it reached
  let selectionHigh = null;
  const selectedIds = new Set();

  let accounts = [];
  let preferences = { remoteImages: 'ask', notifications: true, trustedImageSenders: [] };
  const imagesShownFor = new Set(); // message ids the user asked to show images for
  let bodyZoom = 1;
  let openBodies = []; // { frame } | { pre } of each message already rendered
  let lastUndo = null; // { ids, action, view } of the last undoable move
  let lastInboxUnread = null;

  const viewFilters = () => ({ folder, query, dateFrom, dateTo, sortOrder, unreadOnly, accountId: accountFilter });
  const signatureOf = (f) => [f.folder, f.query, f.dateFrom, f.dateTo, f.sortOrder, f.unreadOnly ? 1 : 0, f.accountId || ''].join('\u0001');
  // What is being asked of the server. If it changes while an answer is on its
  // way, that answer is stale and must not be applied.
  const currentSignature = () => signatureOf(viewFilters());
  const rowOf = (id) => emails.find((e) => e.id === id) || null;

  // ---------------- Shared UI helpers ----------------

  function showErrors(errors) {
    const list = (errors || []).filter(Boolean);
    syncErrorsEl.hidden = list.length === 0;
    syncErrorsEl.textContent = list.length ? `⚠ ${list.join(' · ')}` : '';
  }
  syncErrorsEl.addEventListener('click', () => showErrors([]));

  function updateSyncInfo(syncedAt) {
    if (!syncedAt) return;
    const time = new Date(syncedAt).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
    syncInfoEl.textContent = `Synced at ${time}`;
  }

  const viewUi = (name) => ({
    listEl,
    readingPane,
    refreshBtn,
    showErrors,
    updateSyncInfo,
    setInfo: (text) => {
      selectionInfo.textContent = text;
    },
    isActive: () => !disposed && folder === name,
    onMailChanged: () => refreshUnreadCounts(),
  });

  const automator = createAutomatorView(viewUi('automator'), {
    newBtn: $('#new-automation-btn'),
    runAllBtn: $('#run-all-automations-btn'),
  });
  const domainsView = createDomainsView(viewUi('domains'), {
    scanAllBtn: $('#scan-all-btn'),
    // "from:" keeps it to who sent it — a bare word would also match the text.
    onSeeEmails: (domain) => switchFolder('inbox', { presetQuery: `from:${domain}` }),
    onCreateAutomation: (domain, name) => automator.createFor(domain, name),
  });

  // ---------------- The list ----------------

  function rowHtml(email) {
    const moves = movesFor(folder);
    const who = folder === 'sent'
      ? `To: ${escapeHtml((email.to || []).map(fromName).join(', ') || '(no recipient)')}`
      : escapeHtml(fromName(email.from) || '(unknown sender)');
    const classes = ['email-row'];
    if (!email.isRead) classes.push('unread');
    if (email.id === openId) classes.push('open');
    if (email.id === focusId) classes.push('focused');

    const actions = [];
    if (moves.readState) {
      actions.push(email.isRead
        ? `<button class="icon-btn" data-row-action="unread" title="Mark as unread">${ICONS.mail}</button>`
        : `<button class="icon-btn" data-row-action="read" title="Mark as read">${ICONS.mailOpen}</button>`);
    }
    if (moves.archive) actions.push(`<button class="icon-btn" data-row-action="archive" title="Archive">${ICONS.archive}</button>`);
    if (moves.unarchive) actions.push(`<button class="icon-btn" data-row-action="unarchive" title="Move to the inbox">${ICONS.inbox}</button>`);
    if (moves.restore) {
      actions.push(folder === 'spam'
        ? `<button class="icon-btn row-restore" data-row-action="restore" title="Not spam — move to the inbox">${ICONS.notSpam}</button>`
        : `<button class="icon-btn row-restore" data-row-action="restore" title="Restore to the inbox">${ICONS.restore}</button>`);
    }
    actions.push(`<button class="icon-btn" data-row-action="${moves.permanent ? 'delete' : 'trash'}" title="${moves.permanent ? 'Delete forever' : 'Move to the trash'}">${ICONS.trash}</button>`);

    return `
      <div class="${classes.join(' ')}" data-id="${escapeHtml(email.id)}">
        <input type="checkbox" class="row-check" ${selectedIds.has(email.id) ? 'checked' : ''} aria-label="Select">
        ${moves.star ? `<button class="row-star ${email.isStarred ? 'on' : ''}" data-row-action="${email.isStarred ? 'unstar' : 'star'}" title="${email.isStarred ? 'Remove the star' : 'Star'}">${iconOf('star', 15)}</button>` : ''}
        <span class="provider-dot ${email.provider}" title="${email.provider === 'google' ? 'Gmail' : 'Outlook'} — ${escapeHtml(email.accountEmail)}"></span>
        <div class="email-row-body">
          <div class="email-row-line1">
            <span class="email-row-from">${who}${email.messageCount > 1 ? ` <span class="email-row-count">${email.messageCount}</span>` : ''}</span>
            <span class="email-row-meta">${email.hasAttachments ? `<span class="email-row-clip" title="Has attachments">${iconOf('paperclip', 13)}</span>` : ''}<span class="email-row-date">${formatDateCompact(email.date)}</span></span>
          </div>
          <div class="email-row-line2">
            <span class="email-row-subject">${escapeHtml(email.subject)}</span>${email.snippet ? `<span class="email-row-snippet"> — ${escapeHtml(email.snippet)}</span>` : ''}
          </div>
        </div>
        <div class="email-row-actions">${actions.join('')}</div>
      </div>
    `;
  }

  function renderList() {
    if (!isEmailFolder(folder)) return;

    if (emails.length === 0) {
      const filtered = query || dateFrom || dateTo || unreadOnly;
      const message = query
        ? `Nothing found for "${escapeHtml(query)}".`
        : filtered ? 'No e-mails match these filters.' : EMAIL_FOLDERS[folder].empty;
      listEl.innerHTML = `<div class="empty-state">${message}</div>`;
      updateToolbar();
      return;
    }

    let footer = '';
    if (loadingMore) footer = '<div class="load-more-row"><div class="spinner spinner-small"></div></div>';
    else if (!hasMore) footer = `<div class="load-more-row load-more-end">${query ? 'No more results' : 'No more e-mails'}</div>`;

    // The list element stays; only its content is replaced, so the scroll
    // position survives a re-render.
    const scrollTop = listEl.scrollTop;
    listEl.innerHTML = emails.map(rowHtml).join('') + footer;
    listEl.scrollTop = scrollTop;
    updateToolbar();
  }

  // Selection, focus and "open" change far more often than the rows do: those
  // are updated in place instead of rebuilding the whole list.
  function syncRowStates() {
    for (const row of listEl.querySelectorAll('.email-row')) {
      const id = row.dataset.id;
      row.classList.toggle('open', id === openId);
      row.classList.toggle('focused', id === focusId);
      const check = row.querySelector('.row-check');
      if (check) check.checked = selectedIds.has(id);
    }
    updateToolbar();
  }

  function updateToolbar() {
    if (!isEmailFolder(folder)) return;
    // Keeps the selection consistent with what is in the list.
    const validIds = new Set(emails.map((e) => e.id));
    for (const id of selectedIds) {
      if (!validIds.has(id)) selectedIds.delete(id);
    }
    if (focusId && !validIds.has(focusId)) focusId = null;
    if (selectionAnchorId && !validIds.has(selectionAnchorId)) resetSelectionSession();

    const selected = selectedIds.size;
    selectAllEl.checked = emails.length > 0 && selected === emails.length;
    selectAllEl.indeterminate = selected > 0 && !selectAllEl.checked;

    const unit = query ? 'result' : 'e-mail';
    if (selected > 0) selectionInfo.textContent = `${selected} selected`;
    else if (total != null) selectionInfo.textContent = `${emails.length} of ${count(total, unit)}`;
    else selectionInfo.textContent = count(emails.length, unit);

    const moves = movesFor(folder);
    const chosen = emails.filter((e) => selectedIds.has(e.id));
    const anyUnread = chosen.some((e) => !e.isRead);

    readSelectedBtn.hidden = selected === 0 || !moves.readState;
    readSelectedBtn.textContent = anyUnread ? `Mark as read (${selected})` : `Mark as unread (${selected})`;
    readSelectedBtn.dataset.action = anyUnread ? 'read' : 'unread';
    archiveSelectedBtn.hidden = selected === 0 || !(moves.archive || moves.unarchive);
    archiveSelectedBtn.textContent = moves.unarchive ? `Move to the inbox (${selected})` : `Archive (${selected})`;
    restoreSelectedBtn.hidden = selected === 0 || !moves.restore;
    restoreSelectedBtn.textContent = folder === 'spam' ? `Not spam (${selected})` : `Restore (${selected})`;
    deleteSelectedBtn.hidden = selected === 0;
    deleteSelectedBtn.textContent = moves.permanent ? `Delete forever (${selected})` : `Delete (${selected})`;
    // Independent of the selection — it empties the whole folder.
    emptyFolderBtn.hidden = !(folder === 'trash' || folder === 'spam') || emails.length === 0 || selected > 0;
    emptyFolderBtn.textContent = folder === 'spam' ? 'Empty spam' : 'Empty trash';
  }

  function resetSelectionSession() {
    selectionAnchorId = null;
    selectionLow = null;
    selectionHigh = null;
  }

  function scrollRowIntoView(emailId) {
    listEl.querySelector(`.email-row[data-id="${CSS.escape(emailId)}"]`)?.scrollIntoView({ block: 'nearest' });
  }

  // One listener each for the whole list: rows come and go, these stay.
  listEl.addEventListener('click', (e) => {
    if (!isEmailFolder(folder)) return;
    const row = e.target.closest('.email-row');
    if (!row) return;
    const id = row.dataset.id;
    if (e.target.closest('.row-check')) return; // handled by "change"
    const action = e.target.closest('[data-row-action]')?.dataset.rowAction;
    if (action) {
      runAction([id], action);
      return;
    }
    openEmail(id);
  });

  listEl.addEventListener('change', (e) => {
    if (!isEmailFolder(folder) || !e.target.classList.contains('row-check')) return;
    const id = e.target.closest('.email-row')?.dataset.id;
    if (!id) return;
    if (e.target.checked) selectedIds.add(id);
    else selectedIds.delete(id);
    updateToolbar();
  });

  listEl.addEventListener('scroll', () => {
    if (listEl.scrollTop + listEl.clientHeight < listEl.scrollHeight - 150) return;
    if (folder === 'domains') domainsView.loadMore();
    else if (isEmailFolder(folder)) loadMore();
  }, { passive: true });

  // ---------------- Reading pane ----------------

  function updateZoomLabel() {
    zoomLabel.textContent = `${Math.round(bodyZoom * 100)}%`;
  }

  function applyBodyZoom(value) {
    bodyZoom = Math.min(2, Math.max(0.5, Math.round(value * 10) / 10));
    updateZoomLabel();
    setBodyZoom(bodyZoom).catch(() => {});
    for (const body of openBodies) {
      body.frame?._applyZoom?.(bodyZoom);
      if (body.pre) body.pre.style.fontSize = `${BASE_FONT_SIZE * bodyZoom}px`;
    }
  }

  function showLinkPreview(href) {
    linkPreview.hidden = !href;
    linkPreview.textContent = href || '';
  }

  function clearReadingPane() {
    openId = null;
    openThread = null;
    openBodies = [];
    showLinkPreview(null);
    if (!isEmailFolder(folder)) return; // the other tabs draw their own
    readingPane.innerHTML = `
      <div class="empty-state reading-empty">
        ${ICONS.mailLarge}
        <p>Select an e-mail to read</p>
        <div class="reading-empty-shortcuts">
          <div><kbd>↑</kbd><kbd>↓</kbd> navigate</div>
          <div><kbd>C</kbd> new message &nbsp; <kbd>R</kbd> reply &nbsp; <kbd>F</kbd> forward</div>
          <div><kbd>E</kbd> archive &nbsp; <kbd>Delete</kbd> trash &nbsp; <kbd>Z</kbd> undo</div>
          <div><kbd>S</kbd> star &nbsp; <kbd>U</kbd> read/unread &nbsp; <kbd>/</kbd> search</div>
        </div>
      </div>
    `;
  }

  // Moves the highlight at once (no network), separately from fetching the body.
  function focusRow(emailId, { resetSelection = true } = {}) {
    openId = emailId;
    focusId = emailId;
    // Opening by a click or a plain arrow ends a Shift+arrow selection.
    if (resetSelection) resetSelectionSession();
    syncRowStates();
  }

  let openDebounce = null;
  function scheduleOpen(emailId, options) {
    focusRow(emailId, options);
    clearTimeout(openDebounce);
    openDebounce = setTimeout(() => {
      if (openId === emailId) openEmail(emailId, { ...options, skipFocus: true });
    }, READ_DEBOUNCE_MS);
  }

  function imagesAllowedFor(message) {
    return preferences.remoteImages === 'always'
      || imagesShownFor.has(message.id)
      || preferences.trustedImageSenders.includes(emailOf(message.from));
  }

  function handleBodyLink(href) {
    const mailto = parseMailto(href);
    if (mailto) {
      compose({ mode: 'new', to: mailto.to, subject: mailto.subject, body: mailto.body });
      return;
    }
    openExternal(href);
  }

  async function openEmail(emailId, { resetSelection = true, skipFocus = false, refresh = false } = {}) {
    if (!skipFocus) focusRow(emailId, { resetSelection });
    clearTimeout(openDebounce); // a real open cancels a pending debounced one
    openThread = null;
    readingPane.innerHTML = '<div class="loading-state"><div class="spinner"></div>Loading e-mail…</div>';

    let thread;
    try {
      thread = await getEmail(emailId, { refresh });
    } catch (err) {
      if (openId !== emailId) return;
      readingPane.innerHTML = `
        <div class="empty-state">
          <p>Error loading the e-mail:<br>${escapeHtml(err.message || 'Unknown error')}</p>
          <button class="btn btn-primary" id="reading-retry" style="margin-top: 16px;">Try again</button>
        </div>
      `;
      readingPane.querySelector('#reading-retry')?.addEventListener('click', () => openEmail(emailId, { refresh: true }));
      return;
    }
    if (openId !== emailId || disposed) return; // the user already moved on

    openThread = thread;
    renderThread(thread);

    // Reading it is what marks it as read (not in the trash or in spam, where
    // nothing should change just by looking).
    const row = rowOf(emailId);
    if (row && !row.isRead && movesFor(folder).readState && folder !== 'spam') setFlag([emailId], 'read');
  }

  function renderThread(thread) {
    const emailId = thread.id;
    const messages = thread.messages || [];
    const lastIndex = messages.length - 1;
    const moves = movesFor(folder);
    const row = rowOf(emailId);
    const starred = row ? row.isStarred : thread.isStarred;
    const unsubscribe = parseUnsubscribe([...messages].reverse().find((m) => m.listUnsubscribe)?.listUnsubscribe);

    const button = (id, title, icon, extra = '') =>
      `<button class="icon-btn ${extra}" id="${id}" title="${title}">${icon}</button>`;

    const actions = [
      button('reading-reply', 'Reply (R)', ICONS.reply),
      button('reading-reply-all', 'Reply to all (A)', ICONS.replyAll),
      button('reading-forward', 'Forward (F)', ICONS.forward),
      '<span class="reading-actions-separator"></span>',
      moves.star ? button('reading-star', starred ? 'Remove the star (S)' : 'Star (S)', ICONS.star, starred ? 'star-on' : '') : '',
      moves.readState ? button('reading-unread', 'Mark as unread (U)', ICONS.mail) : '',
      moves.archive ? button('reading-archive', 'Archive (E)', ICONS.archive) : '',
      moves.unarchive ? button('reading-unarchive', 'Move to the inbox', ICONS.inbox) : '',
      moves.spam ? button('reading-spam', 'Mark as spam (!)', ICONS.spam) : '',
      moves.restore ? button('reading-restore', folder === 'spam' ? 'Not spam — move to the inbox' : 'Restore to the inbox', folder === 'spam' ? ICONS.notSpam : ICONS.restore) : '',
      button('reading-delete', moves.permanent ? 'Delete forever (Delete)' : 'Move to the trash (Delete)', ICONS.trash),
    ].join('');

    // The whole conversation stacked, as in webmail: the newest message open,
    // the earlier ones collapsed to one line and expanded on click.
    const messagesHtml = messages.map((msg, index) => {
      const files = (msg.attachments || []).filter((a) => !a.inline);
      return `
        <div class="thread-message ${index === lastIndex ? 'expanded' : ''}" data-index="${index}">
          <div class="thread-message-summary">
            <span class="thread-message-from">${escapeHtml(fromName(msg.from) || msg.from)}</span>
            <span class="thread-message-snippet">${escapeHtml(msg.snippet || '')}</span>
            <span class="thread-message-date">${formatDateCompact(msg.date)}</span>
          </div>
          <div class="thread-message-detail">
            <div class="detail-row"><strong>From:</strong> ${escapeHtml(msg.from)}</div>
            <div class="detail-row"><strong>To:</strong> ${escapeHtml((msg.to || []).join(', '))}</div>
            ${msg.cc?.length ? `<div class="detail-row"><strong>Cc:</strong> ${escapeHtml(msg.cc.join(', '))}</div>` : ''}
            <div class="detail-row"><strong>Date:</strong> ${formatDateFull(msg.date)}</div>
            ${files.length ? `
              <div class="attachments">
                ${files.map((a) => `
                  <button class="attachment-chip" data-attachment="${escapeHtml(a.id)}" title="Save ${escapeHtml(a.name)}">
                    ${iconOf('download', 14)}
                    <span class="attachment-name">${escapeHtml(a.name)}</span>
                    <span class="attachment-size">${formatBytes(a.size)}</span>
                  </button>`).join('')}
              </div>` : ''}
            <div class="images-banner" hidden></div>
            <div class="thread-message-body-host"></div>
          </div>
        </div>
      `;
    }).join('');

    readingPane.innerHTML = `
      <div class="reading-header">
        <div class="reading-header-top">
          <div class="email-meta">
            <span class="provider-badge ${thread.provider}">${thread.provider === 'google' ? 'Gmail' : 'Outlook'}</span>
            <span class="account-email">${escapeHtml(thread.accountEmail)}</span>
            ${messages.length > 1 ? `<span class="thread-count">${messages.length} messages</span>` : ''}
          </div>
          <div class="reading-actions">${actions}</div>
        </div>
        <h2>${escapeHtml(thread.subject)}</h2>
        ${unsubscribe ? '<button class="btn-link unsubscribe-btn" id="reading-unsubscribe">Unsubscribe from this sender</button>' : ''}
      </div>
      <div class="thread-messages">${messagesHtml}</div>
    `;
    readingPane.scrollTop = 0;

    openBodies = [];
    const rendered = new Map(); // message index → what was rendered there

    function renderBody(index) {
      const msg = messages[index];
      const block = readingPane.querySelector(`.thread-message[data-index="${index}"]`);
      if (!block) return;
      const previous = rendered.get(index);
      let host = block.querySelector('.thread-message-body-host');
      if (previous) {
        // Rendering again (images were just allowed): swap the old body out.
        host = document.createElement('div');
        host.className = 'thread-message-body-host';
        (previous.frame || previous.pre).replaceWith(host);
        openBodies = openBodies.filter((b) => b !== previous);
      }
      if (!host) return;

      let entry;
      if (msg.bodyHtml) {
        const allowed = imagesAllowedFor(msg);
        const banner = block.querySelector('.images-banner');
        const blocked = !allowed && hasRemoteContent(msg.bodyHtml);
        banner.hidden = !blocked;
        if (blocked) {
          const sender = emailOf(msg.from);
          banner.innerHTML = `
            ${iconOf('imageOff', 15)}
            <span>Remote images are blocked, so the sender can't tell that you opened this.</span>
            <button class="btn-link" data-images="once">Show images</button>
            ${sender ? `<button class="btn-link" data-images="always" title="${escapeHtml(sender)}">Always show from this sender</button>` : ''}
          `;
        }
        entry = {
          frame: renderHtmlBody(host, msg.bodyHtml, {
            allowRemoteImages: allowed,
            zoom: bodyZoom,
            loadInlineImages: () => getInlineImages(emailId, msg.id),
            onLinkClick: handleBodyLink,
            onLinkHover: showLinkPreview,
            onKeydown: handleKeys,
          }),
        };
      } else {
        const pre = document.createElement('pre');
        pre.className = 'detail-body';
        pre.textContent = msg.body || '';
        pre.style.fontSize = `${BASE_FONT_SIZE * bodyZoom}px`;
        host.replaceWith(pre);
        entry = { pre };
      }
      rendered.set(index, entry);
      openBodies.push(entry);
    }

    if (lastIndex >= 0) renderBody(lastIndex);

    // One listener for the conversation: expand/collapse, attachments, images.
    readingPane.querySelector('.thread-messages').addEventListener('click', async (e) => {
      const block = e.target.closest('.thread-message');
      if (!block) return;
      const index = Number(block.dataset.index);
      const msg = messages[index];

      const chip = e.target.closest('[data-attachment]');
      if (chip) {
        chip.disabled = true;
        try {
          const saved = await saveAttachment(emailId, msg.id, chip.dataset.attachment);
          if (saved) {
            showToast(`Saved ${saved.name}`, { actionLabel: 'Show in folder', onAction: () => showSavedFile(saved.path), kind: 'success' });
          }
        } catch (err) {
          showErrors([err.message || 'Could not save the attachment']);
        } finally {
          chip.disabled = false;
        }
        return;
      }

      const images = e.target.closest('[data-images]')?.dataset.images;
      if (images) {
        imagesShownFor.add(msg.id);
        if (images === 'always') {
          const sender = emailOf(msg.from);
          try {
            preferences = await savePreferences({ trustedImageSenders: [...preferences.trustedImageSenders, sender] });
          } catch {}
        }
        if (openId === emailId) renderBody(index);
        return;
      }

      if (e.target.closest('.thread-message-summary')) {
        const expanding = !block.classList.contains('expanded');
        block.classList.toggle('expanded', expanding);
        if (expanding && !rendered.has(index)) renderBody(index);
      }
    });

    const on = (id, handler) => readingPane.querySelector(`#${id}`)?.addEventListener('click', handler);
    on('reading-reply', () => compose({ mode: 'reply' }));
    on('reading-reply-all', () => compose({ mode: 'replyAll' }));
    on('reading-forward', () => compose({ mode: 'forward' }));
    on('reading-star', () => runAction([emailId], (rowOf(emailId)?.isStarred ?? thread.isStarred) ? 'unstar' : 'star'));
    on('reading-unread', () => {
      runAction([emailId], 'unread');
      clearReadingPane();
      syncRowStates();
    });
    on('reading-archive', () => runAction([emailId], 'archive'));
    on('reading-unarchive', () => runAction([emailId], 'unarchive'));
    on('reading-spam', () => runAction([emailId], 'spam'));
    on('reading-restore', () => runAction([emailId], 'restore'));
    on('reading-delete', () => runAction([emailId], moves.permanent ? 'delete' : 'trash'));
    on('reading-unsubscribe', async () => {
      if (!unsubscribe) return;
      if (unsubscribe.type === 'mailto') {
        const mailto = parseMailto(unsubscribe.value);
        compose({ mode: 'new', accountId: thread.accountId, to: mailto?.to || '', subject: mailto?.subject || 'unsubscribe', body: mailto?.body || '' });
        return;
      }
      let host = unsubscribe.value;
      try {
        host = new URL(unsubscribe.value).host;
      } catch {}
      const go = await confirmDialog({
        title: 'Open the unsubscribe page?',
        message: `The sender's page on ${host} will open in your browser.`,
        confirmLabel: 'Open',
      });
      if (go) openExternal(unsubscribe.value);
    });
  }

  function updateReadingStar() {
    const btn = readingPane.querySelector('#reading-star');
    if (!btn || !openId) return;
    const starred = rowOf(openId)?.isStarred ?? openThread?.isStarred ?? false;
    btn.classList.toggle('star-on', starred);
    btn.title = starred ? 'Remove the star (S)' : 'Star (S)';
  }

  // ---------------- Writing ----------------

  // mode: new | reply | replyAll | forward — the last three act on the newest
  // message of the open conversation.
  async function compose({ mode = 'new', ...fields } = {}) {
    if (isModalOpen()) return;
    if (accounts.length === 0) {
      showErrors(['Connect an account before writing a message.']);
      return;
    }
    let options = { accounts, mode: 'new', accountId: accountFilter || accounts[0].id, ...fields };

    if (mode !== 'new') {
      if (!openThread) return;
      const messages = openThread.messages.filter((m) => !m.isDraft);
      const message = messages[messages.length - 1];
      if (!message) return;
      options = { accounts, mode, accountId: openThread.accountId, emailId: openThread.id, message };
    }

    const repliedTo = options.emailId;
    const sent = await openCompose(options);
    if (!sent || disposed) return;
    // The conversation gained a message, and so did "Sent".
    if (repliedTo && openId === repliedTo) openEmail(repliedTo, { refresh: true, skipFocus: true });
    if (folder === 'sent') sync({ refresh: true });
  }

  // ---------------- Actions ----------------

  const MOVE_ACTIONS = new Set(['trash', 'delete', 'restore', 'archive', 'unarchive', 'spam']);
  const FLAG_PATCH = {
    read: { isRead: true },
    unread: { isRead: false },
    star: { isStarred: true },
    unstar: { isStarred: false },
  };

  function runAction(ids, action, options) {
    if (ids.length === 0) return undefined;
    return MOVE_ACTIONS.has(action) ? moveEmails(ids, action, options) : setFlag(ids, action);
  }

  // read / unread / star / unstar: the list changes at once and the request
  // follows; whatever the server refuses is put back.
  async function setFlag(ids, action) {
    const patch = FLAG_PATCH[action];
    const key = Object.keys(patch)[0];
    const view = viewFilters();
    const targets = ids.filter((id) => rowOf(id) && rowOf(id)[key] !== patch[key]);
    if (targets.length === 0) return;

    const apply = (list, value) => {
      const wanted = new Set(list);
      for (const email of emails) {
        if (wanted.has(email.id)) email[key] = value;
      }
    };
    apply(targets, patch[key]);
    renderList();
    updateReadingStar();
    if (key === 'isRead') bumpUnreadBadge(targets, action === 'read' ? -1 : 1);

    const results = await mapSettled(targets, ACTION_CONCURRENCY, (id) => emailAction(id, action, view));
    const failed = targets.filter((_, i) => results[i].status === 'rejected');
    if (failed.length > 0 && currentSignature() === signatureOf(view)) {
      apply(failed, !patch[key]);
      renderList();
      updateReadingStar();
      showErrors([`${count(failed.length, 'e-mail')} could not be updated: ${results.find((r) => r.status === 'rejected').reason?.message || ''}`]);
    }
    // A starred list no longer holds what lost its star.
    if (action === 'unstar' && folder === 'starred' && currentSignature() === signatureOf(view)) {
      removeFromList(targets.filter((id) => !failed.includes(id)));
    }
    refreshUnreadCounts();
  }

  function removeFromList(ids) {
    const gone = new Set(ids);
    const removed = emails.filter((e) => gone.has(e.id)).length;
    emails = emails.filter((e) => !gone.has(e.id));
    // Optimistic; the next page, if one is fetched, brings the real total.
    if (total != null) total = Math.max(0, total - removed);
    for (const id of gone) selectedIds.delete(id);
    if (openId && gone.has(openId)) clearReadingPane();
    renderList();
    // Refills the list with what comes next on the server.
    if (removed > 0 && hasMore) loadMore();
  }

  const UNDO = {
    trash: { action: 'restore', from: 'trash', done: 'moved to the trash' },
    archive: { action: 'unarchive', from: 'archive', done: 'archived' },
    spam: { action: 'restore', from: 'spam', done: 'marked as spam' },
  };

  // trash / delete / restore / archive / unarchive / spam: the conversation
  // leaves the list it is in. `openNext` opens that row afterwards (keyboard).
  async function moveEmails(ids, action, { openNext = null } = {}) {
    // Holding Delete repeats faster than the API takes in parallel.
    if (mutating) return;

    if (action === 'delete') {
      const confirmed = await confirmDialog({
        title: `Delete ${count(ids.length, 'e-mail')} forever?`,
        message: 'This cannot be undone.',
        confirmLabel: 'Delete forever',
        danger: true,
      });
      if (!confirmed) return;
    }

    mutating = true;
    const view = viewFilters();
    try {
      const results = await mapSettled(ids, ACTION_CONCURRENCY, (id) => emailAction(id, action, view));
      if (currentSignature() !== signatureOf(view) || disposed) return;

      const done = ids.filter((_, i) => results[i].status === 'fulfilled');
      const failures = results.filter((r) => r.status === 'rejected');
      removeFromList(done);
      if (failures.length > 0) {
        showErrors([`${count(failures.length, 'e-mail')} failed: ${failures[0].reason?.message || ''}`]);
      }
      if (done.length === 0) return;

      const undo = UNDO[action];
      if (undo && folder === 'inbox') {
        lastUndo = { ids: done, action: undo.action, view: { folder: undo.from } };
        showToast(`${count(done.length, 'e-mail')} ${undo.done}.`, { actionLabel: 'Undo', onAction: undoLast });
      } else {
        lastUndo = null;
      }
      if (openNext && rowOf(openNext)) openEmail(openNext);
      refreshUnreadCounts();
    } finally {
      mutating = false;
    }
  }

  async function undoLast() {
    if (!lastUndo || mutating) return;
    const { ids, action, view } = lastUndo;
    lastUndo = null;
    hideToast();
    mutating = true;
    try {
      const results = await mapSettled(ids, ACTION_CONCURRENCY, (id) => emailAction(id, action, view));
      const failures = results.filter((r) => r.status === 'rejected');
      if (failures.length > 0) showErrors([`${count(failures.length, 'e-mail')} could not be brought back: ${failures[0].reason?.message || ''}`]);
    } finally {
      mutating = false;
    }
    if (disposed) return;
    if (isEmailFolder(folder)) sync({ refresh: true });
    refreshUnreadCounts();
  }

  // ---------------- Loading ----------------

  async function loadMore() {
    if (loadingMore || !hasMore || syncing || !isEmailFolder(folder)) return;
    loadingMore = true;
    const requested = currentSignature();
    renderList();

    try {
      const result = await listEmails({ ...viewFilters(), loadMore: true, currentEmails: emails });
      if (currentSignature() === requested) {
        emails = result.emails;
        hasMore = result.hasMore;
        if (result.total != null) total = result.total;
        if (result.errors?.length) showErrors(result.errors);
      }
    } catch (err) {
      if (currentSignature() === requested) {
        // Stop asking for more on every scroll; "sync" starts over.
        hasMore = false;
        showErrors([err.message || 'Error loading more e-mails']);
      }
    } finally {
      loadingMore = false;
      if (currentSignature() === requested && !disposed) renderList();
    }
  }

  // quiet: a background refresh — no error screen, the list stays as it is.
  async function sync({ refresh, quiet = false }) {
    if (syncing || !isEmailFolder(folder)) return;
    syncing = true;
    refreshBtn.classList.add('spinning');
    const requested = currentSignature();
    let again = false;

    try {
      const result = await listEmails({ ...viewFilters(), refresh });
      if (currentSignature() !== requested || disposed) return; // changed tab/search meanwhile
      emails = result.emails;
      hasMore = result.hasMore;
      total = result.total;
      updateSyncInfo(result.syncedAt);
      showErrors(result.errors);
      renderList();
      // A conversation that left the folder elsewhere is no longer "open".
      if (openId && !rowOf(openId)) clearReadingPane();
      // A stale cache was good enough to paint; now get the real thing.
      again = result.fromCache && Date.now() - result.syncedAt > STALE_MS;
    } catch (err) {
      if (currentSignature() !== requested || disposed) return;
      const message = err.message || 'Unknown error';
      if (emails.length === 0 && !quiet) {
        listEl.innerHTML = `
          <div class="empty-state">
            <p>Error ${query ? 'searching' : 'loading'} e-mails:<br>${escapeHtml(message).replace(/\n/g, '<br>')}</p>
            <div class="empty-state-actions">
              <button class="btn btn-primary" id="retry-btn">Try again</button>
              ${needsReconnect(message) ? '<button class="btn" id="manage-accounts-btn">Manage accounts</button>' : ''}
            </div>
          </div>
        `;
        listEl.querySelector('#retry-btn')?.addEventListener('click', () => sync({ refresh: true }));
        listEl.querySelector('#manage-accounts-btn')?.addEventListener('click', () => navigate('login'));
      } else if (!quiet) {
        showErrors([message]);
      }
    } finally {
      syncing = false;
      refreshBtn.classList.remove('spinning');
    }
    if (again) await sync({ refresh: true, quiet: true });
    refreshUnreadCounts();
  }

  // Starts the listing over — whenever what is asked of the server changes.
  function restartListing() {
    emails = [];
    hasMore = true; // optimistic; sync() sets the real value
    total = null;
    loadingMore = false;
    selectedIds.clear();
    resetSelectionSession();
    lastUndo = null;
    clearReadingPane();
    showErrors([]);
    listEl.scrollTop = 0;
    listEl.innerHTML = `<div class="loading-state"><div class="spinner"></div>${query ? 'Searching…' : 'Loading e-mails…'}</div>`;
    updateToolbar();
    sync({ refresh: false });
  }

  // The exact total of a big folder is counted in the background and arrives
  // here when it is known.
  disposers.push(onListTotal(({ filters, total: counted }) => {
    if (signatureOf(filters) !== currentSignature()) return;
    total = counted;
    updateToolbar();
  }));

  // presetQuery: "See e-mails from this sender" on the Domains screen switches
  // to the inbox with the search already filled in.
  function switchFolder(next, { presetQuery = null } = {}) {
    if (next === folder && presetQuery == null) return;
    // The other tabs have local filters of their own, separate from the e-mail
    // search — entering or leaving one starts from scratch.
    const special = !isEmailFolder(next) || !isEmailFolder(folder);
    if (folder === 'domains') domainsView.stop();
    folder = next;
    folderNavItems.forEach((item) => item.classList.toggle('active', item.dataset.folder === folder));

    if (presetQuery != null) {
      query = presetQuery;
      searchInput.value = presetQuery;
    } else if (special) {
      query = '';
      searchInput.value = '';
    }
    searchClear.hidden = searchInput.value.length === 0;

    selectedIds.clear();
    for (const btn of container.querySelectorAll('.list-toolbar button')) btn.hidden = true;
    clearReadingPane();
    showErrors([]);
    closeFilterPopover();
    listEl.scrollTop = 0;

    const emailFolder = isEmailFolder(folder);
    selectAllEl.hidden = !emailFolder;
    filterWrapEl.hidden = !emailFolder;

    if (folder === 'domains') {
      searchInput.placeholder = 'Filter the loaded domains…';
      domainsView.setQuery('');
      domainsView.start();
    } else if (folder === 'automator') {
      searchInput.placeholder = 'Filter automations…';
      automator.setQuery('');
      automator.start();
    } else {
      searchInput.placeholder = EMAIL_FOLDERS[folder].placeholder;
      restartListing();
    }
  }

  // ---------------- Unread counters and new mail ----------------

  function paintBadges(counts) {
    for (const badge of container.querySelectorAll('.folder-nav-badge')) {
      const value = counts[badge.dataset.badge] || 0;
      badge.hidden = value === 0;
      badge.textContent = value > 999 ? '999+' : String(value);
    }
    document.title = counts.inbox > 0 ? `(${counts.inbox}) Mail Reader` : 'Mail Reader';
  }

  let badgeCounts = { inbox: 0, spam: 0 };
  // Immediate feedback when rows of the open folder change read state; the
  // real numbers follow from the server.
  function bumpUnreadBadge(ids, delta) {
    if (folder !== 'inbox' && folder !== 'spam') return;
    badgeCounts = { ...badgeCounts, [folder]: Math.max(0, (badgeCounts[folder] || 0) + delta * ids.length) };
    paintBadges(badgeCounts);
  }

  let countsTimer = null;
  function refreshUnreadCounts() {
    clearTimeout(countsTimer);
    countsTimer = setTimeout(async () => {
      try {
        const counts = await getUnreadCounts();
        if (disposed) return;
        badgeCounts = counts;
        lastInboxUnread = counts.inbox;
        paintBadges(counts);
      } catch {}
    }, 1200);
  }

  // Runs on a timer: notices mail that arrived on its own and keeps the list
  // on screen fresh — without disturbing whoever is in the middle of something.
  async function checkNewMail() {
    if (disposed || document.hidden && !preferences.notifications) return;
    let counts;
    try {
      counts = await getUnreadCounts();
    } catch {
      return;
    }
    if (disposed) return;
    const arrived = lastInboxUnread != null ? counts.inbox - lastInboxUnread : 0;
    lastInboxUnread = counts.inbox;
    badgeCounts = counts;
    paintBadges(counts);
    if (arrived > 0) {
      notifyNewMail({
        title: arrived === 1 ? 'New e-mail' : `${arrived} new e-mails`,
        body: `${count(counts.inbox, 'unread e-mail')} in the inbox.`,
      }).catch(() => {});
    }

    const idle = !syncing && !loadingMore && !mutating && selectedIds.size === 0 && !isModalOpen();
    const atTop = listEl.scrollTop < 200;
    const plainView = !query && !dateFrom && !dateTo;
    if (isEmailFolder(folder) && idle && atTop && plainView && (arrived > 0 || folder !== 'inbox' || emails.length <= 50)) {
      sync({ refresh: true, quiet: true });
    }
  }
  const autoCheck = setInterval(checkNewMail, AUTO_CHECK_MS);
  disposers.push(() => clearInterval(autoCheck));

  // ---------------- Search ----------------

  // The e-mail search goes to the server; the other tabs filter what they
  // already hold in memory.
  let searchTimer = null;
  function applySearch(value) {
    if (folder === 'domains') return domainsView.setQuery(value);
    if (folder === 'automator') return automator.setQuery(value);
    if (value === query) return undefined;
    query = value;
    return restartListing();
  }

  searchInput.addEventListener('input', () => {
    const value = searchInput.value.trim();
    searchClear.hidden = searchInput.value.length === 0;
    clearTimeout(searchTimer);
    if (!isEmailFolder(folder)) {
      applySearch(value);
      return;
    }
    searchTimer = setTimeout(() => applySearch(value), 400);
  });

  searchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      clearTimeout(searchTimer);
      applySearch(searchInput.value.trim());
    } else if (e.key === 'Escape') {
      searchInput.blur();
    }
  });

  searchClear.addEventListener('click', () => {
    clearTimeout(searchTimer);
    searchInput.value = '';
    searchClear.hidden = true;
    applySearch('');
    searchInput.focus();
  });

  // ---------------- Filters: period, unread, account, order ----------------

  let filterOpen = false;
  let calendarView = new Date(new Date().getFullYear(), new Date().getMonth(), 1);
  let rangeStart = null; // a range in progress on the calendar
  let rangeEnd = null;
  let hoverDate = null;

  const formatDay = (date) =>
    `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  const parseDay = (text) => {
    const [y, m, d] = text.split('-').map(Number);
    return new Date(y, m - 1, d);
  };
  const sameDay = (a, b) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();

  function updateFilterUi() {
    filterBadge.hidden = !dateFrom && !dateTo && !unreadOnly && !accountFilter;
    sortToggleBtn.title = sortOrder === 'asc' ? 'Oldest first' : 'Newest first';
    sortToggleBtn.classList.toggle('flipped', sortOrder === 'asc');
    filterUnreadEl.checked = unreadOnly;
    filterAccountEl.value = accountFilter;
  }

  function renderCalendar() {
    calendarMonthLabel.textContent = `${MONTH_LABELS[calendarView.getMonth()]} ${calendarView.getFullYear()}`;
    const year = calendarView.getFullYear();
    const month = calendarView.getMonth();
    const firstWeekday = new Date(year, month, 1).getDay();
    const days = new Date(year, month + 1, 0).getDate();
    const today = new Date();

    const cells = [];
    for (let i = 0; i < firstWeekday; i++) cells.push('<span class="calendar-day empty"></span>');
    for (let day = 1; day <= days; day++) {
      const date = new Date(year, month, day);
      const classes = ['calendar-day'];
      if (sameDay(date, today)) classes.push('today');
      if (rangeStart && sameDay(date, rangeStart)) classes.push('range-start');
      if (rangeEnd && sameDay(date, rangeEnd)) classes.push('range-end');
      if (rangeStart && rangeEnd && date > rangeStart && date < rangeEnd) classes.push('in-range');
      if (rangeStart && !rangeEnd && hoverDate && date > rangeStart && date <= hoverDate) classes.push('in-range-preview');
      cells.push(`<button type="button" class="${classes.join(' ')}" data-date="${formatDay(date)}">${day}</button>`);
    }
    calendarGrid.innerHTML = cells.join('');
  }

  function openFilterPopover() {
    filterOpen = true;
    filterPopover.hidden = false;
    // The calendar starts from the period already applied, if any.
    rangeStart = dateFrom ? parseDay(dateFrom) : null;
    rangeEnd = dateTo ? parseDay(dateTo) : null;
    hoverDate = null;
    const anchor = rangeStart || new Date();
    calendarView = new Date(anchor.getFullYear(), anchor.getMonth(), 1);
    renderCalendar();
  }

  function closeFilterPopover() {
    filterOpen = false;
    filterPopover.hidden = true;
  }

  $('#filter-toggle-btn').addEventListener('click', (e) => {
    e.stopPropagation();
    if (filterOpen) closeFilterPopover();
    else openFilterPopover();
  });

  document.addEventListener('click', (e) => {
    if (filterOpen && !filterWrapEl.contains(e.target)) closeFilterPopover();
  }, { signal: teardown.signal });

  $('#cal-prev-btn').addEventListener('click', () => {
    calendarView = new Date(calendarView.getFullYear(), calendarView.getMonth() - 1, 1);
    renderCalendar();
  });
  $('#cal-next-btn').addEventListener('click', () => {
    calendarView = new Date(calendarView.getFullYear(), calendarView.getMonth() + 1, 1);
    renderCalendar();
  });

  calendarGrid.addEventListener('click', (e) => {
    const btn = e.target.closest('.calendar-day:not(.empty)');
    if (!btn) return;
    const date = parseDay(btn.dataset.date);
    if (!rangeStart || rangeEnd || date < rangeStart) {
      // First click (or starting over): the range is still open.
      rangeStart = date;
      rangeEnd = null;
      hoverDate = null;
      renderCalendar();
      return;
    }
    rangeEnd = date;
    dateFrom = formatDay(rangeStart);
    dateTo = formatDay(rangeEnd);
    updateFilterUi();
    closeFilterPopover();
    restartListing();
  });

  calendarGrid.addEventListener('mouseover', (e) => {
    if (!rangeStart || rangeEnd) return;
    const btn = e.target.closest('.calendar-day:not(.empty)');
    if (!btn) return;
    hoverDate = parseDay(btn.dataset.date);
    renderCalendar();
  });

  filterUnreadEl.addEventListener('change', () => {
    unreadOnly = filterUnreadEl.checked;
    updateFilterUi();
    restartListing();
  });

  filterAccountEl.addEventListener('change', () => {
    accountFilter = filterAccountEl.value;
    updateFilterUi();
    restartListing();
  });

  $('#filter-clear').addEventListener('click', () => {
    const had = dateFrom || dateTo || unreadOnly || accountFilter;
    rangeStart = null;
    rangeEnd = null;
    hoverDate = null;
    dateFrom = '';
    dateTo = '';
    unreadOnly = false;
    accountFilter = '';
    renderCalendar();
    updateFilterUi();
    if (had) restartListing();
  });

  sortToggleBtn.addEventListener('click', () => {
    sortOrder = sortOrder === 'asc' ? 'desc' : 'asc';
    updateFilterUi();
    restartListing();
  });

  // ---------------- Toolbar and header ----------------

  folderNavItems.forEach((item) => {
    item.addEventListener('click', () => switchFolder(item.dataset.folder));
  });
  $('#compose-btn').addEventListener('click', () => compose());

  selectAllEl.addEventListener('change', () => {
    if (selectAllEl.checked) emails.forEach((e) => selectedIds.add(e.id));
    else selectedIds.clear();
    syncRowStates();
  });

  const selection = () => [...selectedIds];
  readSelectedBtn.addEventListener('click', () => runAction(selection(), readSelectedBtn.dataset.action));
  archiveSelectedBtn.addEventListener('click', () => runAction(selection(), movesFor(folder).unarchive ? 'unarchive' : 'archive'));
  restoreSelectedBtn.addEventListener('click', () => runAction(selection(), 'restore'));
  deleteSelectedBtn.addEventListener('click', () => runAction(selection(), movesFor(folder).permanent ? 'delete' : 'trash'));

  emptyFolderBtn.addEventListener('click', async () => {
    if (emails.length === 0 || mutating) return;
    const target = folder;
    const name = target === 'spam' ? 'spam' : 'trash';
    const confirmed = await confirmDialog({
      title: `Empty the ${name}?`,
      message: `Every e-mail in the ${name} of every account will be permanently deleted. This cannot be undone.`,
      confirmLabel: 'Empty',
      danger: true,
    });
    if (!confirmed) return;

    mutating = true;
    emptyFolderBtn.disabled = true;
    emptyFolderBtn.textContent = 'Emptying…';
    try {
      await emptyFolder(target);
      if (folder === target) {
        emails = [];
        total = 0;
        hasMore = false;
        selectedIds.clear();
        clearReadingPane();
        renderList();
      }
    } catch (err) {
      showErrors([err.message || `Error emptying the ${name}`]);
      if (folder === target) sync({ refresh: true });
    } finally {
      mutating = false;
      emptyFolderBtn.disabled = false;
      updateToolbar();
      refreshUnreadCounts();
    }
  });

  function syncNow() {
    if (folder === 'domains') domainsView.refresh();
    else if (folder === 'automator') {
      if (!automator.isRunning()) automator.start();
    } else sync({ refresh: true });
  }
  refreshBtn.addEventListener('click', syncNow);
  $('#accounts-btn').addEventListener('click', () => navigate('login'));

  $('#preferences-btn').addEventListener('click', async () => {
    if (isModalOpen()) return;
    try {
      const appInfo = await getAppInfo();
      const before = preferences.remoteImages;
      preferences = await preferencesDialog({
        preferences,
        appInfo,
        onChange: async (patch) => {
          preferences = await savePreferences(patch);
          return preferences;
        },
      });
      // The open message reflects the new choice right away.
      if (before !== preferences.remoteImages && openThread && openId === openThread.id) renderThread(openThread);
    } catch (err) {
      showErrors([err.message || 'Could not open the preferences']);
    }
  });

  $('#zoom-out-btn').addEventListener('click', () => applyBodyZoom(bodyZoom - 0.1));
  $('#zoom-in-btn').addEventListener('click', () => applyBodyZoom(bodyZoom + 0.1));
  zoomLabel.addEventListener('click', () => applyBodyZoom(1));

  // From the native menu (View → zoom, Ctrl+= / Ctrl+- / Ctrl+0).
  disposers.push(onZoomChange((action) => {
    if (action === 'reset') applyBodyZoom(1);
    else applyBodyZoom(bodyZoom + action);
  }));
  disposers.push(onMenuCommand((command) => {
    if (command === 'compose') compose();
    else if (command === 'sync') syncNow();
  }));

  // The divider between the list and the reading pane, draggable (35%–65%).
  let draggingDivider = false;
  splitDivider.addEventListener('mousedown', (e) => {
    draggingDivider = true;
    splitDivider.classList.add('dragging');
    e.preventDefault();
  });
  window.addEventListener('mousemove', (e) => {
    if (!draggingDivider) return;
    const rect = splitViewEl.getBoundingClientRect();
    const pct = Math.min(65, Math.max(35, ((e.clientX - rect.left) / rect.width) * 100));
    listPaneEl.style.flexBasis = `${pct}%`;
  }, { signal: teardown.signal });
  window.addEventListener('mouseup', () => {
    if (!draggingDivider) return;
    draggingDivider = false;
    splitDivider.classList.remove('dragging');
  }, { signal: teardown.signal });

  // ---------------- Keyboard ----------------

  // Applies a Shift+arrow selection window. Rows inside the window (between
  // the anchor and the focus) get checked; rows this session reached before
  // but that fell outside it get unchecked. Rows the session never touched
  // keep whatever selection they had.
  function applyRangeSelection(focusIndex) {
    const anchorIndex = emails.findIndex((e) => e.id === selectionAnchorId);
    if (anchorIndex === -1) return;
    const start = Math.min(anchorIndex, focusIndex);
    const end = Math.max(anchorIndex, focusIndex);
    for (let i = selectionLow; i <= selectionHigh; i++) {
      const id = emails[i]?.id;
      if (!id) continue;
      if (i >= start && i <= end) selectedIds.add(id);
      else selectedIds.delete(id);
    }
  }

  function moveFocus(delta, extendSelection) {
    if (emails.length === 0) return;
    const currentId = focusId ?? openId;
    let index = emails.findIndex((e) => e.id === currentId);

    if (extendSelection) {
      if (index === -1) {
        index = delta > 0 ? 0 : emails.length - 1;
        selectionAnchorId = emails[index].id;
        selectionLow = index;
        selectionHigh = index;
      } else {
        if (!selectionAnchorId) {
          selectionAnchorId = emails[index].id;
          selectionLow = index;
          selectionHigh = index;
        }
        index = Math.min(Math.max(index + delta, 0), emails.length - 1);
      }
      selectionLow = Math.min(selectionLow, index);
      selectionHigh = Math.max(selectionHigh, index);
      applyRangeSelection(index);
      // It opens in the reading pane too, without ending the range.
      scheduleOpen(emails[index].id, { resetSelection: false });
      scrollRowIntoView(emails[index].id);
      return;
    }

    const next = index === -1
      ? (delta > 0 ? 0 : emails.length - 1)
      : Math.min(Math.max(index + delta, 0), emails.length - 1);
    if (next !== index || !openId) {
      scheduleOpen(emails[next].id);
      scrollRowIntoView(emails[next].id);
    }
  }

  // The selection when there is one, else the open conversation — with the row
  // to open afterwards when acting on the open one.
  function keyboardTarget() {
    if (selectedIds.size > 0) return { ids: selection(), openNext: null };
    if (!openId) return { ids: [], openNext: null };
    const index = emails.findIndex((e) => e.id === openId);
    const neighbor = emails[index + 1] || emails[index - 1] || null;
    return { ids: [openId], openNext: neighbor?.id || null };
  }

  function handleKeys(e) {
    if (disposed || isModalOpen()) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const tag = document.activeElement?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;

    const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;

    if (key === '/') {
      e.preventDefault();
      searchInput.focus();
      searchInput.select();
      return;
    }
    if (key === 'c') {
      e.preventDefault();
      compose();
      return;
    }
    if (!isEmailFolder(folder)) return; // the rest only makes sense over e-mails

    const moves = movesFor(folder);
    const act = (action) => {
      const { ids, openNext } = keyboardTarget();
      if (ids.length === 0) return;
      e.preventDefault();
      runAction(ids, action, { openNext });
    };

    switch (key) {
      case 'ArrowDown':
      case 'j':
        e.preventDefault();
        moveFocus(1, e.shiftKey && key === 'ArrowDown');
        break;
      case 'ArrowUp':
      case 'k':
        e.preventDefault();
        moveFocus(-1, e.shiftKey && key === 'ArrowUp');
        break;
      case 'Delete':
      case '#':
        act(moves.permanent ? 'delete' : 'trash');
        break;
      case 'e':
        if (moves.archive) act('archive');
        break;
      case '!':
        if (moves.spam) act('spam');
        break;
      case 's': {
        if (!moves.star) break;
        const { ids } = keyboardTarget();
        if (ids.length === 0) break;
        e.preventDefault();
        runAction(ids, ids.every((id) => rowOf(id)?.isStarred) ? 'unstar' : 'star');
        break;
      }
      case 'u': {
        if (!moves.readState) break;
        const { ids } = keyboardTarget();
        if (ids.length === 0) break;
        e.preventDefault();
        runAction(ids, ids.some((id) => !rowOf(id)?.isRead) ? 'read' : 'unread');
        break;
      }
      case 'z':
        if (lastUndo) {
          e.preventDefault();
          undoLast();
        }
        break;
      case 'r':
        if (openThread) {
          e.preventDefault();
          compose({ mode: 'reply' });
        }
        break;
      case 'a':
        if (openThread) {
          e.preventDefault();
          compose({ mode: 'replyAll' });
        }
        break;
      case 'f':
        if (openThread) {
          e.preventDefault();
          compose({ mode: 'forward' });
        }
        break;
      case 'Escape':
        if (selectedIds.size > 0) {
          selectedIds.clear();
          resetSelectionSession();
          syncRowStates();
        }
        break;
      default:
    }
  }
  document.addEventListener('keydown', handleKeys, { signal: teardown.signal });

  // ---------------- Leaving the screen ----------------

  onScreenDispose(() => {
    disposed = true;
    teardown.abort();
    clearTimeout(openDebounce);
    clearTimeout(searchTimer);
    clearTimeout(countsTimer);
    domainsView.stop();
    hideToast();
    document.title = 'Mail Reader';
    for (const dispose of disposers) {
      try {
        dispose();
      } catch {}
    }
  });

  // ---------------- First load ----------------

  clearReadingPane();
  updateFilterUi();

  try {
    [bodyZoom, preferences, accounts] = await Promise.all([getBodyZoom(), getPreferences(), getAccounts()]);
  } catch (err) {
    showErrors([err.message || 'Error starting']);
  }
  if (disposed) return;
  updateZoomLabel();

  if (accounts.length === 0) {
    listEl.innerHTML = `
      <div class="empty-state">
        <p>No accounts connected.</p>
        <button class="btn btn-primary" id="add-account-btn" style="margin-top: 16px;">Add account</button>
      </div>
    `;
    listEl.querySelector('#add-account-btn')?.addEventListener('click', () => navigate('login'));
    return;
  }

  // Filtering by account only makes sense with more than one.
  filterAccountRow.hidden = accounts.length < 2;
  filterAccountEl.innerHTML = '<option value="">All accounts</option>' +
    accounts.map((a) => `<option value="${escapeHtml(a.id)}">${escapeHtml(a.email)}</option>`).join('');

  await sync({ refresh: false });
}
