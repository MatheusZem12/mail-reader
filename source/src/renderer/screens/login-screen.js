// Accounts: connect Gmail/Outlook mailboxes and remove them.

import { navigate } from '../app.js';
import { getAccounts, removeAccount, authGoogle, authMicrosoft, getOAuthStatus } from '../services/email-api.js';
import { confirmDialog } from '../services/dialogs.js';
import { escapeHtml } from '../services/format.js';
import { ICONS } from '../services/icons.js';

const GOOGLE_LOGO = '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path fill="currentColor" d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"/><path fill="currentColor" d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"/><path fill="currentColor" d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z"/><path fill="currentColor" d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z"/></svg>';
const MICROSOFT_LOGO = '<svg viewBox="0 0 21 21" width="18" height="18" aria-hidden="true"><path fill="currentColor" d="M1 1h9v9H1z"/><path fill="currentColor" d="M11 1h9v9h-9z"/><path fill="currentColor" d="M1 11h9v9H1z"/><path fill="currentColor" d="M11 11h9v9h-9z"/></svg>';

const PROVIDERS = {
  google: { label: 'Sign in with Google', logo: GOOGLE_LOGO, connect: authGoogle, failure: 'Error connecting to Google' },
  microsoft: { label: 'Sign in with Outlook', logo: MICROSOFT_LOGO, connect: authMicrosoft, failure: 'Error connecting to Outlook' },
};

export async function renderLoginScreen(container) {
  container.innerHTML = `
    <div class="login-container">
      <div class="login-card">
        <h1>Mail Reader</h1>
        <p>Connect your e-mail accounts</p>

        <div id="setup-notice" class="setup-notice" hidden>
          <strong>Initial setup needed</strong>
          <p>No provider configured yet. Click "Set up OAuth" below and follow
          the tutorial — it is done only once and stays saved on your machine
          only.</p>
        </div>

        <div class="oauth-buttons">
          <button class="btn oauth-btn google" id="google-btn">${GOOGLE_LOGO} Sign in with Google</button>
          <button class="btn oauth-btn microsoft" id="microsoft-btn">${MICROSOFT_LOGO} Sign in with Outlook</button>
        </div>
        <p class="login-hint">Sign in again with an account already listed to renew its access.</p>

        <div id="accounts-section" class="accounts-section" hidden>
          <h3>Connected accounts</h3>
          <div id="accounts-list"></div>
          <button class="btn btn-primary" id="continue-btn">Go to the inbox</button>
        </div>

        <button class="btn btn-text" id="settings-btn">Set up OAuth</button>
        <div id="error" class="error-message"></div>
      </div>
    </div>
  `;

  const buttons = {
    google: container.querySelector('#google-btn'),
    microsoft: container.querySelector('#microsoft-btn'),
  };
  const accountsSection = container.querySelector('#accounts-section');
  const accountsList = container.querySelector('#accounts-list');
  const setupNotice = container.querySelector('#setup-notice');
  const errorEl = container.querySelector('#error');

  let configured = { google: true, microsoft: true };
  try {
    configured = await getOAuthStatus();
    setupNotice.hidden = configured.google || configured.microsoft;
  } catch {
    // If the status can't be checked, leave the buttons enabled.
  }
  buttons.google.disabled = !configured.google;
  buttons.microsoft.disabled = !configured.microsoft;

  function renderAccounts(accounts) {
    accountsSection.hidden = accounts.length === 0;
    accountsList.innerHTML = accounts.map((account) => `
      <div class="account-item">
        <span class="provider-dot ${escapeHtml(account.provider)}"></span>
        <div class="account-info">
          <strong>${escapeHtml(account.name || account.email)}</strong>
          <span>${escapeHtml(account.email)}</span>
        </div>
        <button class="icon-btn remove-account-btn" data-id="${escapeHtml(account.id)}" data-email="${escapeHtml(account.email)}" title="Remove account">${ICONS.trash}</button>
      </div>
    `).join('');
  }

  async function loadAccounts() {
    try {
      renderAccounts(await getAccounts());
    } catch (err) {
      errorEl.textContent = err.message || 'Error loading accounts';
    }
  }

  accountsList.addEventListener('click', async (e) => {
    const btn = e.target.closest('.remove-account-btn');
    if (!btn) return;
    const confirmed = await confirmDialog({
      title: `Remove ${btn.dataset.email}?`,
      message: 'The account is disconnected from this app and its local cache is erased. Nothing changes in the mailbox itself.',
      confirmLabel: 'Remove',
      danger: true,
    });
    if (!confirmed) return;
    try {
      await removeAccount(btn.dataset.id);
    } catch (err) {
      errorEl.textContent = err.message || 'Error removing the account';
    }
    await loadAccounts();
  });

  for (const [name, provider] of Object.entries(PROVIDERS)) {
    const button = buttons[name];
    button.addEventListener('click', async () => {
      errorEl.textContent = '';
      button.disabled = true;
      button.textContent = 'Waiting for authorization in your browser…';
      try {
        await provider.connect();
        await loadAccounts();
      } catch (err) {
        errorEl.textContent = err.message || provider.failure;
      } finally {
        button.disabled = !configured[name];
        button.innerHTML = `${provider.logo} ${provider.label}`;
      }
    });
  }

  container.querySelector('#settings-btn').addEventListener('click', () => navigate('settings'));
  container.querySelector('#continue-btn').addEventListener('click', () => navigate('list'));

  await loadAccounts();
}
