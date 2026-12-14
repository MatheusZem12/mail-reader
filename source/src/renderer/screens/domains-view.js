// Domains: who has ever e-mailed you, grouped by domain — the closest thing
// an e-mail account has to a list of "sites where I have an account".

import { listDomains } from '../services/email-api.js';
import { escapeHtml, formatDateCompact, formatDateFull, count } from '../services/format.js';
import { ICONS } from '../services/icons.js';

// ui: { listEl, readingPane, refreshBtn, setInfo, showErrors, updateSyncInfo, isActive() }
// controls: { scanAllBtn, onSeeEmails(domain), onCreateAutomation(domain, name) }
export function createDomainsView(ui, { scanAllBtn, onSeeEmails, onCreateAutomation }) {
  const { listEl, readingPane, refreshBtn } = ui;
  let domains = [];
  let query = ''; // local filter — every scanned domain is in memory
  let hasMore = true;
  let scanned = 0;
  let selected = null;
  let busy = false; // a request in flight
  let scanningAll = false; // "scan everything" is walking the mailbox

  function filtered() {
    if (!query) return domains;
    const q = query.toLowerCase();
    return domains.filter((d) => d.domain.toLowerCase().includes(q) || d.name.toLowerCase().includes(q));
  }

  function updateToolbar() {
    const list = filtered();
    ui.setInfo(query
      ? `${list.length} of ${count(domains.length, 'domain')}`
      : `${count(domains.length, 'domain')} · ${count(scanned, 'e-mail')} scanned`);
    scanAllBtn.hidden = !ui.isActive() || (!hasMore && !scanningAll);
    scanAllBtn.textContent = scanningAll ? 'Stop scanning' : 'Scan the whole mailbox';
  }

  function renderEmptyPane() {
    readingPane.innerHTML = `
      <div class="empty-state reading-empty">
        ${ICONS.globeLarge}
        <p>Select a domain to see its details</p>
      </div>
    `;
  }

  function render() {
    updateToolbar();
    const list = filtered();

    if (domains.length === 0) {
      listEl.innerHTML = '<div class="empty-state">No domains found yet.</div>';
      return;
    }
    if (list.length === 0) {
      listEl.innerHTML = `<div class="empty-state">Nothing found for "${escapeHtml(query)}".</div>`;
      return;
    }

    const rows = list.map((d) => `
      <div class="domain-row ${d.domain === selected ? 'open' : ''}" data-domain="${escapeHtml(d.domain)}">
        <div class="domain-row-body">
          <div class="domain-row-line1">
            <span class="domain-row-name">${escapeHtml(d.name)}</span>
            <span class="domain-row-count">${d.count}</span>
          </div>
          <div class="domain-row-line2">${escapeHtml(d.domain)} · last seen ${formatDateCompact(d.lastSeen)}</div>
        </div>
      </div>
    `).join('');

    let footer = '';
    if (busy) footer = '<div class="load-more-row"><div class="spinner spinner-small"></div></div>';
    else if (!hasMore) footer = '<div class="load-more-row load-more-end">The whole mailbox has been scanned</div>';

    const scrollTop = listEl.scrollTop;
    listEl.innerHTML = rows + footer;
    listEl.scrollTop = scrollTop;
  }

  function open(domain) {
    selected = domain;
    listEl.querySelectorAll('.domain-row').forEach((row) => {
      row.classList.toggle('open', row.dataset.domain === domain);
    });
    const info = domains.find((d) => d.domain === domain);
    if (!info) return;

    readingPane.innerHTML = `
      <div class="reading-header">
        <h2>${escapeHtml(info.name)}</h2>
        <div class="detail-row"><strong>Domain:</strong> ${escapeHtml(info.domain)}</div>
        <div class="detail-row"><strong>E-mails received:</strong> ${info.count}</div>
        <div class="detail-row"><strong>First contact:</strong> ${formatDateFull(info.firstSeen)}</div>
        <div class="detail-row"><strong>Last contact:</strong> ${formatDateFull(info.lastSeen)}</div>
      </div>
      <div class="domain-actions">
        <button class="btn btn-primary" id="domain-see-emails">See e-mails from this sender</button>
        <button class="btn btn-ghost" id="domain-create-automation">Create a cleanup automation</button>
      </div>
    `;
    readingPane.querySelector('#domain-see-emails').addEventListener('click', () => onSeeEmails(info.domain));
    readingPane.querySelector('#domain-create-automation').addEventListener('click', () => onCreateAutomation(info.domain, info.name));
  }

  function apply(result) {
    domains = result.domains;
    hasMore = result.hasMore;
    scanned = result.scanned;
  }

  async function load({ refresh }) {
    if (busy) return;
    busy = true;
    refreshBtn.classList.add('spinning');
    try {
      const result = await listDomains({ refresh });
      if (!ui.isActive()) return;
      apply(result);
      ui.updateSyncInfo(result.syncedAt);
      ui.showErrors(result.errors);
    } catch (err) {
      if (!ui.isActive()) return;
      if (domains.length === 0) {
        listEl.innerHTML = `
          <div class="empty-state">
            <p>Error scanning e-mails:<br>${escapeHtml(err.message || 'Unknown error')}</p>
            <button class="btn btn-primary" id="domains-retry" style="margin-top: 16px;">Try again</button>
          </div>
        `;
        listEl.querySelector('#domains-retry')?.addEventListener('click', () => load({ refresh: true }));
        busy = false;
        refreshBtn.classList.remove('spinning');
        updateToolbar();
        return;
      }
      ui.showErrors([err.message || 'Error scanning e-mails']);
    } finally {
      busy = false;
      refreshBtn.classList.remove('spinning');
    }
    if (ui.isActive()) render();
  }

  // One more page. Returns false when it failed (so a loop can stop).
  async function loadMore() {
    if (busy || !hasMore) return true;
    busy = true;
    render();
    let ok = true;
    try {
      const result = await listDomains({ loadMore: true });
      if (!ui.isActive()) return false;
      apply(result);
      if (result.errors?.length) {
        ui.showErrors(result.errors);
        ok = false;
      }
    } catch (err) {
      ok = false;
      if (ui.isActive()) ui.showErrors([err.message || 'Error loading more domains']);
    } finally {
      busy = false;
      if (ui.isActive()) render();
    }
    return ok;
  }

  // Walks the rest of the mailbox, page after page, until it ends, it fails,
  // the user stops it or leaves the screen.
  async function scanAll() {
    if (scanningAll) {
      scanningAll = false;
      updateToolbar();
      return;
    }
    scanningAll = true;
    updateToolbar();
    while (scanningAll && hasMore && ui.isActive()) {
      if (!(await loadMore())) break;
    }
    scanningAll = false;
    if (ui.isActive()) updateToolbar();
  }

  listEl.addEventListener('click', (e) => {
    if (!ui.isActive()) return;
    const row = e.target.closest('.domain-row');
    if (row) open(row.dataset.domain);
  });
  scanAllBtn.addEventListener('click', () => ui.isActive() && scanAll());

  return {
    async start() {
      domains = [];
      hasMore = true;
      scanned = 0;
      selected = null;
      scanningAll = false;
      renderEmptyPane();
      listEl.innerHTML = '<div class="loading-state"><div class="spinner"></div>Scanning e-mails…</div>';
      await load({ refresh: false });
    },
    stop() {
      scanningAll = false;
    },
    refresh: () => load({ refresh: true }),
    loadMore,
    setQuery(value) {
      query = value;
      render();
    },
  };
}
