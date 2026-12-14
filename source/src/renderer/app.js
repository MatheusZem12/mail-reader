import { renderTermsScreen } from './screens/terms-screen.js';
import { renderSettingsScreen } from './screens/settings-screen.js';
import { renderLoginScreen } from './screens/login-screen.js';
import { renderListScreen } from './screens/list-screen.js';
import { getTerms, getOAuthStatus, getAccounts } from './services/email-api.js';

const app = document.getElementById('app');

const state = {
  screen: 'login',
  params: {},
};

// What the screen on display registered to undo when it goes away: global
// listeners, timers, subscriptions to the main process.
let disposers = [];

export function onScreenDispose(fn) {
  disposers.push(fn);
}

export function navigate(screen, params = {}) {
  for (const dispose of disposers) {
    try {
      dispose();
    } catch {}
  }
  disposers = [];
  state.screen = screen;
  state.params = params;
  render();
}

// After the terms are accepted: nothing configured → the setup screen; an
// account already connected → straight to the mail; otherwise the accounts.
export async function routeAfterTerms() {
  const status = await getOAuthStatus();
  if (!status.google && !status.microsoft) {
    navigate('settings');
    return;
  }
  const accounts = await getAccounts().catch(() => []);
  navigate(accounts.length > 0 ? 'list' : 'login');
}

async function init() {
  try {
    const terms = await getTerms();
    if (!terms.accepted) {
      navigate('terms', { terms });
      return;
    }
    await routeAfterTerms();
  } catch (err) {
    app.textContent = `Mail Reader could not start: ${err?.message || err}`;
  }
}

function render() {
  app.innerHTML = '';
  switch (state.screen) {
    case 'terms':
      renderTermsScreen(app, state.params.terms);
      break;
    case 'settings':
      renderSettingsScreen(app);
      break;
    case 'list':
      renderListScreen(app);
      break;
    case 'login':
    default:
      renderLoginScreen(app);
  }
}

init();
