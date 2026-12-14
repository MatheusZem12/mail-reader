// The app's own modals, instead of the native window.confirm — they follow the
// theme and let the buttons say what they do ("Delete", not "OK").

import { escapeHtml } from './format.js';
import { normalizeTerm } from './sender-match.js';

// True while any modal is open: the screen behind must ignore the keyboard.
export function isModalOpen() {
  return Boolean(document.querySelector('.modal-overlay'));
}

// Mounts an overlay and returns { overlay, close, isTop }. `close(value)`
// resolves the dialog; `isTop()` tells a key handler whether this dialog is
// the one in front (a confirmation may be open on top of it).
function mountModal(html, resolve) {
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';
  overlay.innerHTML = html;
  document.body.appendChild(overlay);
  const previousFocus = document.activeElement;

  const keys = new AbortController();
  let closed = false;
  const close = (value) => {
    if (closed) return;
    closed = true;
    keys.abort();
    overlay.remove();
    previousFocus?.focus?.();
    resolve(value);
  };
  const isTop = () => {
    const all = document.querySelectorAll('.modal-overlay');
    return all[all.length - 1] === overlay;
  };
  return { overlay, close, isTop, signal: keys.signal };
}

export function confirmDialog({ title, message, details = [], confirmLabel = 'Confirm', cancelLabel = 'Cancel', danger = false }) {
  return new Promise((resolve) => {
    const { overlay, close, isTop, signal } = mountModal(`
      <div class="modal" role="dialog" aria-modal="true">
        <h3>${escapeHtml(title)}</h3>
        <p>${escapeHtml(message)}</p>
        ${details.length ? `<ul class="modal-details">${details.map((d) => `<li>${escapeHtml(d)}</li>`).join('')}</ul>` : ''}
        <div class="modal-actions">
          <button class="btn btn-ghost" data-action="cancel">${escapeHtml(cancelLabel)}</button>
          <button class="btn ${danger ? 'btn-danger' : 'btn-primary'}" data-action="confirm">${escapeHtml(confirmLabel)}</button>
        </div>
      </div>
    `, resolve);

    overlay.querySelector('[data-action="cancel"]').addEventListener('click', () => close(false));
    overlay.querySelector('[data-action="confirm"]').addEventListener('click', () => close(true));
    overlay.addEventListener('mousedown', (e) => {
      if (e.target === overlay) close(false);
    });
    document.addEventListener('keydown', (e) => {
      if (!isTop()) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        close(false);
      }
    }, { signal });

    // Enter confirms through the focused button; a destructive dialog starts
    // on "Cancel" so that a stray Enter doesn't delete anything.
    overlay.querySelector(danger ? '[data-action="cancel"]' : '[data-action="confirm"]').focus();
  });
}

// The automation form. Resolves with { name, query } or null if cancelled.
// `validate` gets the values and returns an error message or null.
export function automationFormDialog({ rule = null, validate = () => null } = {}) {
  const isEdit = Boolean(rule?.id);
  return new Promise((resolve) => {
    const { overlay, close, isTop, signal } = mountModal(`
      <div class="modal modal-form" role="dialog" aria-modal="true">
        <h3>${isEdit ? 'Edit automation' : 'New automation'}</h3>
        <div class="form-group">
          <label for="dlg-rule-name">Name</label>
          <input type="text" id="dlg-rule-name" placeholder="E.g. Banks" value="${escapeHtml(rule?.name || '')}" autocomplete="off" maxlength="120">
        </div>
        <div class="form-group">
          <label for="dlg-rule-query">Senders</label>
          <input type="text" id="dlg-rule-query" placeholder="E.g. acmebank;shopco;newsletter" value="${escapeHtml(rule?.query || '')}" autocomplete="off">
          <div class="field-hint">
            Separate several with <strong>;</strong> — the automation cleans the e-mails
            <strong>received from</strong> each of them. The sender's address is split on
            <strong>@ . _ -</strong> and some piece has to be <strong>equal</strong> to
            what you type: <em>acmebank</em> catches <em>@e.acmebank.com</em> and
            <em>acmebank@gmail.com</em>, but <em>acme</em> catches nothing. Case
            and spaces are ignored (ACME BANK → acmebank).
          </div>
        </div>
        <div class="rule-terms-preview" id="dlg-rule-preview" hidden></div>
        <div class="error-message" id="dlg-rule-error" hidden></div>
        <div class="modal-actions">
          <button class="btn btn-ghost" data-action="cancel">Cancel</button>
          <button class="btn btn-primary" data-action="confirm">${isEdit ? 'Save' : 'Create automation'}</button>
        </div>
      </div>
    `, resolve);

    const nameInput = overlay.querySelector('#dlg-rule-name');
    const queryInput = overlay.querySelector('#dlg-rule-query');
    const errorEl = overlay.querySelector('#dlg-rule-error');
    const previewEl = overlay.querySelector('#dlg-rule-preview');

    // Shows how the ";" was read before saving — avoids finding out only when
    // running it that "acme ;" became a term with a stray space.
    const updatePreview = () => {
      const terms = queryInput.value.split(';').map(normalizeTerm).filter(Boolean);
      previewEl.hidden = terms.length < 2;
      if (terms.length < 2) return;
      previewEl.innerHTML = `It will clean e-mails from ${terms.length} senders: ` +
        terms.map((t) => `<span class="rule-term-chip">${escapeHtml(t)}</span>`).join('');
    };
    queryInput.addEventListener('input', updatePreview);
    updatePreview();

    const submit = () => {
      const values = { name: nameInput.value.trim(), query: queryInput.value.trim() };
      const error = validate(values);
      if (error) {
        errorEl.hidden = false;
        errorEl.textContent = error;
        return;
      }
      close(values);
    };

    overlay.querySelector('[data-action="cancel"]').addEventListener('click', () => close(null));
    overlay.querySelector('[data-action="confirm"]').addEventListener('click', submit);
    overlay.addEventListener('mousedown', (e) => {
      if (e.target === overlay) close(null);
    });
    document.addEventListener('keydown', (e) => {
      if (!isTop()) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        close(null);
      }
      // Enter only confirms from one of the fields — not by accident.
      if (e.key === 'Enter' && (e.target === nameInput || e.target === queryInput)) submit();
    }, { signal });

    nameInput.focus();
    nameInput.select();
  });
}

// Preferences. Resolves when closed; `onChange(patch)` is called as each
// option is toggled and must return the saved preferences.
export function preferencesDialog({ preferences, appInfo, onChange }) {
  const protectionNotes = {
    os: 'Tokens and the local e-mail cache are encrypted with a key kept by your system keyring.',
    weak: 'No system keyring was found, so the encryption key is a fixed one: tokens and the e-mail cache are not really protected from other programs of your user. Install and unlock a keyring (GNOME Keyring or KWallet) to fix this.',
    none: 'Encryption is not available on this system: tokens and the e-mail cache are stored unprotected.',
  };
  return new Promise((resolve) => {
    let prefs = { ...preferences };
    const { overlay, close, isTop, signal } = mountModal(`
      <div class="modal modal-form" role="dialog" aria-modal="true">
        <h3>Preferences</h3>

        <label class="pref-row">
          <span class="pref-text">
            <strong>Always load remote images</strong>
            <span>Off: images hosted on the web stay blocked until you ask, so a sender can't tell that — or when and where — you opened a message.</span>
          </span>
          <span class="switch"><input type="checkbox" id="pref-images"><span class="switch-track"></span></span>
        </label>

        <label class="pref-row">
          <span class="pref-text">
            <strong>Desktop notifications</strong>
            <span>Tells you when new mail arrives while the window is not in front.</span>
          </span>
          <span class="switch"><input type="checkbox" id="pref-notifications"><span class="switch-track"></span></span>
        </label>

        <div class="pref-row pref-static">
          <span class="pref-text">
            <strong>Senders allowed to show images</strong>
            <span id="pref-trusted-count"></span>
          </span>
          <button class="btn btn-ghost" id="pref-clear-trusted">Clear</button>
        </div>

        <div class="pref-note ${appInfo.protection === 'os' ? '' : 'warning'}">
          ${escapeHtml(protectionNotes[appInfo.protection] || protectionNotes.none)}
        </div>

        <div class="modal-actions">
          <span class="pref-version">Mail Reader ${escapeHtml(appInfo.version)}</span>
          <button class="btn btn-primary" data-action="close">Done</button>
        </div>
      </div>
    `, resolve);

    const imagesInput = overlay.querySelector('#pref-images');
    const notificationsInput = overlay.querySelector('#pref-notifications');
    const trustedCount = overlay.querySelector('#pref-trusted-count');
    const clearTrusted = overlay.querySelector('#pref-clear-trusted');

    const render = () => {
      imagesInput.checked = prefs.remoteImages === 'always';
      notificationsInput.checked = prefs.notifications;
      const n = prefs.trustedImageSenders.length;
      trustedCount.textContent = n === 0 ? 'None yet. "Always show from this sender" adds one.' : `${n} sender${n === 1 ? '' : 's'}`;
      clearTrusted.disabled = n === 0;
    };
    const change = async (patch) => {
      try {
        prefs = await onChange(patch);
      } catch {}
      render();
    };
    render();

    imagesInput.addEventListener('change', () => change({ remoteImages: imagesInput.checked ? 'always' : 'ask' }));
    notificationsInput.addEventListener('change', () => change({ notifications: notificationsInput.checked }));
    clearTrusted.addEventListener('click', () => change({ trustedImageSenders: [] }));

    overlay.querySelector('[data-action="close"]').addEventListener('click', () => close(prefs));
    overlay.addEventListener('mousedown', (e) => {
      if (e.target === overlay) close(prefs);
    });
    document.addEventListener('keydown', (e) => {
      if (isTop() && e.key === 'Escape') {
        e.preventDefault();
        close(prefs);
      }
    }, { signal });
    overlay.querySelector('[data-action="close"]').focus();
  });
}
