// The Automator: saved rules that move to the trash, in bulk, every inbox
// e-mail received from the senders of each rule.
//
// A run has two steps, on purpose: first it only LOOKS and shows how many
// e-mails each rule found; nothing is moved until that count is confirmed.

import {
  listEmails,
  emailAction,
  getAutomationRules,
  saveAutomationRule,
  deleteAutomationRule,
} from '../services/email-api.js';
import { confirmDialog, automationFormDialog } from '../services/dialogs.js';
import { escapeHtml, formatDateCompact, isNetworkError, count } from '../services/format.js';
import {
  ruleTerms,
  senderMatchesTerm,
  ruleSearchQuery,
  formatTerms,
  normalizeName,
} from '../services/sender-match.js';
import { ICONS } from '../services/icons.js';

// Simultaneous moves. More than a handful and the mail APIs answer "too many
// concurrent requests".
const MOVE_CONCURRENCY = 5;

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

// ui: { listEl, readingPane, setInfo(text), showErrors(list), isActive() }
// controls: { newBtn, runAllBtn }
export function createAutomatorView(ui, { newBtn, runAllBtn }) {
  const { listEl, readingPane } = ui;
  let rules = [];
  let query = ''; // local filter by name/sender
  let running = false; // one run at a time

  // Rules created before the switch existed lack the field — they count as on.
  const isEnabled = (rule) => rule.enabled !== false;
  const enabledRules = () => rules.filter(isEnabled);

  function filteredRules() {
    if (!query) return rules;
    const q = query.toLowerCase();
    return rules.filter((r) => (r.name || '').toLowerCase().includes(q) || (r.query || '').toLowerCase().includes(q));
  }

  function runSummary(rule) {
    if (!rule.lastRunAt) return 'never run';
    return `last: ${count(rule.lastRunCount || 0, 'e-mail')} on ${formatDateCompact(rule.lastRunAt)}`;
  }

  function updateToolbar() {
    const active = enabledRules().length;
    ui.setInfo(rules.length === 0 ? '0 automations' : `${count(rules.length, 'automation')} · ${active} active`);
    // Offering "run all" only makes sense if some rule is on.
    runAllBtn.hidden = !ui.isActive() || active === 0;
    runAllBtn.textContent = running ? 'Running…' : `▶ Run all (${active})`;
    runAllBtn.disabled = running;
    newBtn.hidden = !ui.isActive();
  }

  function renderEmptyPane() {
    readingPane.innerHTML = `
      <div class="empty-state reading-empty">
        ${ICONS.boltLarge}
        <p>Run progress shows up here</p>
        <div class="automation-empty-hint">
          Each automation holds one or more senders separated by ";" (e.g.
          "acmebank;shopco;newsletter") and moves to the trash everything that
          <strong>came</strong> from them — mentioning the name in the subject or
          body doesn't count. The sender's address is split on "@", ".", "_", "-"
          and the piece has to equal what you typed: "acmebank" catches
          @e.acmebank.com and acmebank@gmail.com, but "acme" catches nothing.
          A run first shows how many e-mails it found and only moves them after
          you confirm. Use ⚡ to run one, or "Run all" for every enabled one.
        </div>
      </div>
    `;
  }

  function render() {
    updateToolbar();
    const filtered = filteredRules();

    if (rules.length === 0) {
      listEl.innerHTML = '<div class="empty-state">No automations yet.<br>Click "+ New automation" to create one.</div>';
      return;
    }
    if (filtered.length === 0) {
      listEl.innerHTML = `<div class="empty-state">Nothing found for "${escapeHtml(query)}".</div>`;
      return;
    }

    listEl.innerHTML = filtered.map((rule) => {
      const on = isEnabled(rule);
      const terms = ruleTerms(rule);
      return `
      <div class="automation-row ${on ? '' : 'off'}" data-id="${escapeHtml(rule.id)}">
        <label class="switch" title="${on ? 'Disable automation' : 'Enable automation'}">
          <input type="checkbox" class="rule-toggle" ${on ? 'checked' : ''}>
          <span class="switch-track"></span>
        </label>
        <div class="automation-row-body">
          <div class="automation-row-line1">
            <span class="automation-row-name">${escapeHtml(rule.name)}</span>
            ${on ? '' : '<span class="automation-off-badge">disabled</span>'}
          </div>
          <div class="automation-row-line2">${terms.length > 1 ? 'senders' : 'sender'}: ${escapeHtml(formatTerms(rule))} · ${escapeHtml(runSummary(rule))}</div>
        </div>
        <div class="automation-row-actions">
          <button class="icon-btn action-run" data-action="run" title="Run now">${ICONS.bolt}</button>
          <button class="icon-btn action-edit" data-action="edit" title="Edit automation">${ICONS.edit}</button>
          <button class="icon-btn action-delete" data-action="delete" title="Delete automation">${ICONS.trash}</button>
        </div>
      </div>`;
    }).join('');
  }

  // One listener for the whole list: rows come and go, the listener stays.
  function handleClick(e) {
    if (!ui.isActive()) return;
    const row = e.target.closest('.automation-row');
    if (!row) return;
    const rule = rules.find((r) => r.id === row.dataset.id);
    if (!rule) return;
    if (e.target.closest('.switch')) return; // handled by "change"
    const action = e.target.closest('[data-action]')?.dataset.action;
    if (action === 'run') runRules([rule], rule.name);
    else if (action === 'delete') removeRule(rule);
    else showForm(rule); // the edit button, or anywhere else on the row
  }

  function handleChange(e) {
    if (!ui.isActive() || !e.target.classList.contains('rule-toggle')) return;
    const rule = rules.find((r) => r.id === e.target.closest('.automation-row')?.dataset.id);
    if (rule) setEnabled(rule, e.target.checked);
  }

  // Turning a rule on or off touches no e-mail — it only decides whether the
  // rule joins "Run all". A disabled rule can still be run by hand.
  async function setEnabled(rule, enabled) {
    const previous = isEnabled(rule);
    rule.enabled = enabled; // optimistic
    render();
    try {
      rules = await saveAutomationRule({ id: rule.id, enabled });
    } catch (err) {
      rule.enabled = previous;
      ui.showErrors([err.message || 'Error saving the automation']);
    }
    if (ui.isActive()) render();
  }

  // `rule` may be an existing rule (edit) or a draft without id (prefilled new).
  async function showForm(rule = null) {
    if (running) return;
    const isEdit = Boolean(rule?.id);
    const values = await automationFormDialog({
      rule,
      validate: ({ name, query: q }) => {
        if (!name || !q) return 'Fill in the name and the senders.';
        if (ruleTerms({ query: q }).length === 0) return 'Enter at least one valid sender.';
        const target = normalizeName(name);
        const duplicate = rules.find((r) => r.id !== (isEdit ? rule.id : null) && normalizeName(r.name) === target);
        if (duplicate) return `An automation named "${duplicate.name}" already exists. Pick another name.`;
        return null;
      },
    });
    if (!values) return;

    try {
      rules = await saveAutomationRule({
        id: isEdit ? rule.id : crypto.randomUUID(),
        name: values.name,
        query: values.query,
        enabled: isEdit ? isEnabled(rule) : true,
      });
    } catch (err) {
      ui.showErrors([err.message || 'Error saving the automation']);
      return;
    }
    if (ui.isActive()) render();
  }

  async function removeRule(rule) {
    if (running) return;
    const confirmed = await confirmDialog({
      title: `Delete the automation "${rule.name}"?`,
      message: 'Existing e-mails are not affected.',
      confirmLabel: 'Delete',
      danger: true,
    });
    if (!confirmed) return;
    try {
      rules = await deleteAutomationRule(rule.id);
    } catch (err) {
      ui.showErrors([err.message || 'Error deleting the automation']);
      return;
    }
    if (ui.isActive()) render();
  }

  // ---------------- Running ----------------

  // Every page of one search — the run needs the whole list, not a page.
  async function collectSearch(searchQuery) {
    let result = await listEmails({ folder: 'inbox', query: searchQuery, sortOrder: 'desc' });
    let all = result.emails;
    let guard = 0; // in case hasMore gets stuck on true
    while (result.hasMore && guard < 500) {
      guard++;
      const before = all.length;
      result = await listEmails({ folder: 'inbox', loadMore: true, query: searchQuery, sortOrder: 'desc', currentEmails: all });
      all = result.emails;
      if (all.length === before) break;
    }
    return all;
  }

  // Everything a rule matches, one sender at a time and without repeats (two
  // terms of a rule often land on the same conversation). In a conversation
  // the sender considered is the last message's — the one on the list row.
  async function collectMatches(rule, onSearch) {
    const terms = ruleTerms(rule);
    const seen = new Set();
    const matches = []; // { id, query } — the query tells the move which cached total to adjust
    for (let i = 0; i < terms.length; i++) {
      onSearch?.({ term: terms[i], index: i, total: terms.length });
      const searchQuery = ruleSearchQuery(terms[i]);
      for (const email of await collectSearch(searchQuery)) {
        if (seen.has(email.id)) continue;
        // Only what came FROM the sender; a mention in the text doesn't count.
        if (!senderMatchesTerm(email.from, terms[i])) continue;
        seen.add(email.id);
        matches.push({ id: email.id, query: searchQuery });
      }
    }
    return matches;
  }

  async function moveMatches(rule, matches, onProgress) {
    let done = 0;
    // Once the network is gone there's no point trying each remaining e-mail:
    // the first connection error short-circuits the rest.
    let networkDown = false;
    onProgress(0);
    const results = await mapSettled(matches, MOVE_CONCURRENCY, async ({ id, query: searchQuery }) => {
      if (networkDown) throw new Error('offline');
      try {
        await emailAction(id, 'trash', { folder: 'inbox', query: searchQuery });
        onProgress(++done);
      } catch (err) {
        if (isNetworkError(err)) networkDown = true;
        throw err;
      }
    });
    const moved = results.filter((r) => r.status === 'fulfilled').length;
    if (moved > 0) {
      try {
        rules = await saveAutomationRule({ id: rule.id, lastRunAt: Date.now(), lastRunCount: moved });
      } catch {}
    }
    return { moved, failed: results.length - moved, networkDown };
  }

  function renderRunPanel(list, title) {
    readingPane.innerHTML = `
      <div class="reading-header">
        <div class="reading-header-top">
          <div class="email-meta"><span class="automation-badge">Automator</span></div>
        </div>
        <h2>${escapeHtml(title)}</h2>
      </div>
      <div class="run-all-list">
        ${list.map((rule) => `
          <div class="run-all-item" data-id="${escapeHtml(rule.id)}">
            <span class="run-all-item-name">${escapeHtml(rule.name)}</span>
            <span class="run-all-item-status">queued</span>
          </div>
        `).join('')}
      </div>
      <div class="rule-run-status" id="run-all-summary"></div>
    `;
  }

  function panel() {
    const item = (id) => readingPane.querySelector(`.run-all-item[data-id="${CSS.escape(id)}"]`);
    return {
      // The pane may have been replaced meanwhile — then there's nothing to update.
      status(id, text, cls = '') {
        const el = item(id)?.querySelector('.run-all-item-status');
        if (!el) return;
        el.className = `run-all-item-status ${cls}`.trim();
        el.textContent = text;
      },
      active(id, on) {
        item(id)?.classList.toggle('running', on);
      },
      summary(text, cls = '', busy = false) {
        const el = readingPane.querySelector('#run-all-summary');
        if (!el) return;
        el.className = `rule-run-status ${cls}`.trim();
        el.innerHTML = `${busy ? '<div class="spinner-small"></div>' : ''}${escapeHtml(text)}`;
      },
    };
  }

  // Runs rules one at a time. Sequential on purpose: each rule already fires
  // MOVE_CONCURRENCY moves in parallel.
  async function runRules(list, title) {
    if (running || list.length === 0) return;
    running = true;
    renderRunPanel(list, title);
    render();
    const view = panel();

    try {
      // Step 1 — look, move nothing.
      const found = []; // { rule, matches }
      for (let i = 0; i < list.length; i++) {
        const rule = list[i];
        view.summary(list.length > 1 ? `Searching ${i + 1} of ${list.length}: ${rule.name}…` : `Searching "${rule.name}"…`, '', true);
        view.active(rule.id, true);
        view.status(rule.id, 'searching…');
        try {
          const matches = await collectMatches(rule, ({ term, index, total }) => {
            view.status(rule.id, total > 1 ? `searching "${term}" (${index + 1}/${total})…` : 'searching…');
          });
          found.push({ rule, matches });
          view.status(rule.id, matches.length === 0 ? 'nothing found' : `${count(matches.length, 'e-mail')} found`);
        } catch (err) {
          view.status(rule.id, err.message || 'error', 'error');
          if (isNetworkError(err)) {
            view.summary('No internet connection — the run was stopped and nothing was moved. Check your network and try again.', 'error');
            return;
          }
        } finally {
          view.active(rule.id, false);
        }
      }

      const toMove = found.filter((f) => f.matches.length > 0);
      const total = toMove.reduce((sum, f) => sum + f.matches.length, 0);
      if (total === 0) {
        view.summary('Nothing to clean: no e-mail from these senders in the inbox.', 'success');
        return;
      }

      // Step 2 — only with the count in front of the user.
      view.summary(`${count(total, 'e-mail')} found. Waiting for your confirmation…`);
      const confirmed = await confirmDialog({
        title: `Move ${count(total, 'e-mail')} to the trash?`,
        message: 'They stay in the trash, from where they can be restored.',
        details: toMove.map((f) => `${f.rule.name}: ${count(f.matches.length, 'e-mail')}`),
        confirmLabel: 'Move to the trash',
        danger: true,
      });
      if (!confirmed) {
        view.summary('Cancelled — nothing was moved.');
        return;
      }

      let totalMoved = 0;
      let failedRules = 0;
      for (const { rule, matches } of toMove) {
        view.summary(`Moving the e-mails of "${rule.name}"…`, '', true);
        view.active(rule.id, true);
        const result = await moveMatches(rule, matches, (done) => view.status(rule.id, `moving ${done} of ${matches.length}…`));
        view.active(rule.id, false);
        totalMoved += result.moved;

        if (result.networkDown) {
          view.status(rule.id, `no connection — ${result.moved} moved before it dropped`, 'error');
          view.summary(`The connection dropped — the run was stopped after moving ${count(totalMoved, 'e-mail')}. Check your network and run it again.`, 'error');
          return;
        }
        if (result.failed > 0) {
          failedRules++;
          view.status(rule.id, `${result.moved} moved, ${result.failed} failed`, 'error');
        } else {
          view.status(rule.id, `${count(result.moved, 'e-mail')} to the trash`, 'success');
        }
      }

      view.summary(
        failedRules > 0
          ? `${count(totalMoved, 'e-mail')} moved to the trash. ${count(failedRules, 'automation')} had failures — run again to retry.`
          : `Done — ${count(totalMoved, 'e-mail')} moved to the trash.`,
        failedRules > 0 ? 'error' : 'success'
      );
      ui.onMailChanged?.();
    } finally {
      running = false;
      if (ui.isActive()) render();
    }
  }

  listEl.addEventListener('click', handleClick);
  listEl.addEventListener('change', handleChange);
  newBtn.addEventListener('click', () => ui.isActive() && showForm());
  runAllBtn.addEventListener('click', () => {
    if (!ui.isActive()) return;
    const list = enabledRules();
    runRules(list, `${count(list.length, 'active automation')}`);
  });

  return {
    isRunning: () => running,

    async start() {
      renderEmptyPane();
      listEl.innerHTML = '<div class="loading-state"><div class="spinner"></div>Loading automations…</div>';
      try {
        rules = await getAutomationRules();
      } catch (err) {
        rules = [];
        ui.showErrors([err.message || 'Error loading automations']);
      }
      if (ui.isActive()) render();
    },

    setQuery(value) {
      query = value;
      render();
    },

    // From the Domains screen: a new automation already filled in. The rules
    // are loaded first — this screen may never have been opened, and the form
    // checks the new name against the existing ones.
    async createFor(domain, name) {
      try {
        rules = await getAutomationRules();
      } catch {}
      return showForm({ name, query: domain });
    },
  };
}
