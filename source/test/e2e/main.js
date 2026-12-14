// End-to-end test: the real app — main process, preload bridge and renderer —
// with only the network replaced (fake Gmail and Microsoft Graph servers).
//
//   npm run test:e2e      (which runs run.js, the launcher)
//
// No window is shown, nothing outside a temporary folder is read or written
// (not the real accounts, not the real .env), and nothing reaches the internet.

const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { app, safeStorage, shell } = require('electron');

const { createFakeFetch } = require('../fakes/fake-fetch');
const { createFakeGmail } = require('../fakes/fake-gmail');
const { createFakeGraph } = require('../fakes/fake-graph');
const { createAccountStore } = require('../../src/main/storage/account-store');
const { createSecretBox } = require('../../src/main/storage/secret-box');

const TIMEOUT_MS = 120000;
// run.js creates this folder and removes it once Electron has exited.
const dir = process.env.MAIL_READER_E2E_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'mail-reader-e2e-'));
app.setPath('userData', dir);
fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ termsAcceptedVersion: 99 }));
process.env.MAIL_READER_GOOGLE_CLIENT_ID = 'e2e-google-id';
process.env.MAIL_READER_GOOGLE_CLIENT_SECRET = 'e2e-google-secret';
process.env.MAIL_READER_MICROSOFT_CLIENT_ID = 'e2e-microsoft-id';

const NEWSLETTER_HTML = `
  <h1 id="headline">Weekly deals</h1>
  <p>Hello <b>there</b>.</p>
  <img src="TRACKER/open.gif?id=123" width="1" height="1">
  <script>window.top.document.title = 'hacked'</script>
  <a id="deal-link" href="https://shopco.example.com/deals">See the deals</a>`;

const fakeGmail = createFakeGmail({
  messages: [
    { id: 'g1', threadId: 'G1', date: '2026-01-06T10:00:00Z', headers: { From: 'Shopco <news@mail.shopco.com>', Subject: 'Weekly deals', 'List-Unsubscribe': '<https://shopco.example.com/unsubscribe?u=1>' }, html: NEWSLETTER_HTML, snippet: 'Hello there' },
    { id: 'g2', threadId: 'G2', date: '2026-01-04T10:00:00Z', headers: { From: 'Ana Lima <ana@friends.example>', Subject: 'Lunch on Friday?' }, text: 'Are you free on Friday?' },
    { id: 'g3', threadId: 'G3', date: '2026-01-02T10:00:00Z', headers: { From: 'Shopco <offers@shopco.com>', Subject: 'Last chance' }, text: 'Ends today.' },
    { id: 'g4', threadId: 'G4', date: '2026-01-01T09:00:00Z', labelIds: ['INBOX'], headers: { From: 'A friend <friend@gmail.example>', Subject: 'I went to shopco yesterday' }, text: 'shopco was packed' },
  ],
});
const fakeGraph = createFakeGraph({
  messages: [
    { id: 'o1', conversationId: 'O1', date: '2026-01-05T10:00:00Z', subject: 'Invoice 42', from: 'billing@acmebank.com', fromName: 'Acme Bank', text: 'Your invoice is attached.', preview: 'Your invoice is attached.' },
    { id: 'o2', conversationId: 'O2', date: '2026-01-03T10:00:00Z', subject: 'Project update', from: 'rui@work.example', fromName: 'Rui Souza', text: 'All on track.', preview: 'All on track.', isRead: true },
  ],
});
globalThis.fetch = createFakeFetch({ [fakeGmail.origin]: fakeGmail.handler, [fakeGraph.origin]: fakeGraph.handler });

// A "sender's server" on this machine: everything the window asks it for is
// recorded, which shows what an e-mail can and cannot make the app fetch.
const trackerHits = [];
const GIF = Buffer.from('R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==', 'base64');
const tracker = http.createServer((req, res) => {
  trackerHits.push(req.url);
  res.writeHead(200, { 'Content-Type': 'image/gif' });
  res.end(GIF);
});
tracker.listen(0, '127.0.0.1', () => {
  const origin = `http://127.0.0.1:${tracker.address().port}`;
  const message = fakeGmail.state.messages.find((m) => m.id === 'g1');
  message.html = message.html.replace('TRACKER', origin);
  tracker.origin = origin;
});

// Registered before start(): runs first, once the encryption is available.
app.whenReady().then(() => {
  const store = createAccountStore({ filePath: path.join(dir, 'accounts.json'), secretBox: createSecretBox(safeStorage) });
  const expiresAt = Date.now() + 3600000;
  store.addAccount({ id: 'google-me@gmail.test', provider: 'google', email: 'me@gmail.test', name: 'Me Gmail', accessToken: 'gmail-token', refreshToken: 'g-rt', expiresAt });
  store.addAccount({ id: 'microsoft-e2e', provider: 'microsoft', email: 'me@outlook.test', name: 'Me Outlook', accessToken: 'graph-token', refreshToken: 'm-rt', expiresAt });
});

// Links are handed to the system browser; here they are only recorded.
const openedExternally = [];
shell.openExternal = async (url) => {
  openedExternally.push(url);
};

const results = [];
const consoleErrors = [];
let win = null;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const js = (code) => win.webContents.executeJavaScript(`(() => { ${HELPERS}; ${code} })()`, true);

// Available to every snippet run in the page.
const HELPERS = `
  const $ = (s, root = document) => root.querySelector(s);
  const $$ = (s, root = document) => [...root.querySelectorAll(s)];
  const subjects = () => $$('.email-row .email-row-subject').map((e) => e.textContent);
  const row = (subject) => $$('.email-row').find((r) => $('.email-row-subject', r).textContent === subject);
  const key = (k) => document.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
  const type = (el, value) => { el.value = value; el.dispatchEvent(new Event('input', { bubbles: true })); };
  const frame = () => $('.thread-message.expanded .detail-body-frame');
`;

async function waitFor(code, what, timeout = 8000) {
  const started = Date.now();
  for (;;) {
    const value = await js(`return (${code});`).catch(() => false);
    if (value) return value;
    if (Date.now() - started > timeout) {
      const seen = await js(`return JSON.stringify({ subjects: subjects(), info: $('#selection-info')?.textContent, errors: $('#sync-errors')?.textContent })`).catch(() => '?');
      throw new Error(`timed out waiting for ${what} — on screen: ${seen}`);
    }
    await sleep(40);
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function same(actual, expected, what) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${what}: expected ${e}, got ${a}`);
}

async function step(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`ok   - ${name}`);
  } catch (err) {
    results.push({ name, ok: false });
    console.log(`FAIL - ${name}\n         ${err.message}`);
  }
}

const gmailMessage = (id) => fakeGmail.state.messages.find((m) => m.id === id);
const graphMessage = (id) => fakeGraph.state.messages.find((m) => m.id === id);

async function run() {
  await step('starts on the unified inbox, both accounts merged by date', async () => {
    await waitFor(`subjects().length === 6`, 'the six conversations');
    same(await js(`return subjects()`), ['Weekly deals', 'Invoice 42', 'Lunch on Friday?', 'Project update', 'Last chance', 'I went to shopco yesterday'], 'order');
    same(await js(`return $$('.email-row.unread').length`), 4, 'unread rows');
    assert(await js(`return $('#selection-info').textContent.includes('6')`), 'the toolbar shows the total');
  });

  await step('the page has no access to Node and cannot reach the network', async () => {
    same(await js(`return [typeof require, typeof process, typeof module]`), ['undefined', 'undefined', 'undefined'], 'node globals');
    same(await js(`return Object.keys(window.electronAPI).includes('listEmails')`), true, 'bridge');
    const blocked = await js(`return fetch('http://127.0.0.1:9/').then(() => 'reached', () => 'blocked')`);
    same(blocked, 'blocked', 'fetch from the page');
  });

  await step('unread counters show next to the folders', async () => {
    await waitFor(`$('[data-badge="inbox"]') && !$('[data-badge="inbox"]').hidden`, 'the inbox badge', 6000);
    same(await js(`return $('[data-badge="inbox"]').textContent`), '4', 'inbox badge');
  });

  await step('opening an e-mail shows it and marks it as read, here and on the server', async () => {
    await js(`row('Lunch on Friday?').click()`);
    await waitFor(`$('.reading-header h2')?.textContent === 'Lunch on Friday?'`, 'the reading pane');
    assert(await js(`return $('.detail-body').textContent.includes('Are you free on Friday?')`), 'body text');
    await waitFor(`!row('Lunch on Friday?').classList.contains('unread')`, 'the row to lose "unread"');
    await waitFor(`true`, 'a tick');
    const started = Date.now();
    while (gmailMessage('g2').labelIds.includes('UNREAD') && Date.now() - started < 3000) await sleep(30);
    assert(!gmailMessage('g2').labelIds.includes('UNREAD'), 'Gmail still has it as unread');
  });

  await step('an HTML e-mail is isolated: no scripts, remote images blocked until asked', async () => {
    await js(`row('Weekly deals').click()`);
    await waitFor(`frame()?.contentDocument?.getElementById('headline')`, 'the HTML body');
    same(await js(`return frame().getAttribute('sandbox')`), 'allow-same-origin', 'sandbox');
    same(await js(`return frame().contentDocument.querySelectorAll('script').length`), 0, 'scripts in the body');
    same(await js(`return document.title.includes('hacked')`), false, 'script ran');
    assert(await js(`return /img-src data:;/.test(frame().srcdoc)`), 'the frame policy lets remote images through');
    same(await js(`return $('.thread-message.expanded .images-banner').hidden`), false, 'banner hidden');
    await sleep(300);
    same(trackerHits, [], "requests to the sender's server just by opening the e-mail");
    assert(await js(`return Boolean($('#reading-unsubscribe'))`), 'no unsubscribe button');

    await js(`$('.images-banner [data-images="once"]').click()`);
    await waitFor(`$('.thread-message.expanded .images-banner').hidden && /img-src data: https: http:;/.test(frame().srcdoc)`, 'images to be allowed');
    await waitFor(`frame()?.contentDocument?.querySelector('img')?.naturalWidth === 1`, 'the image to load');
    same(trackerHits, ['/open.gif?id=123'], "requests to the sender's server after allowing images");
  });

  await step('hovering a link shows where it leads', async () => {
    await waitFor(`frame()?.contentDocument?.getElementById('deal-link')`, 'the link');
    await js(`frame().contentDocument.getElementById('deal-link').dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))`);
    same(await js(`return $('#link-preview').textContent`), 'https://shopco.example.com/deals', 'link preview');
  });

  await step('a link opens in the system browser, never inside the app', async () => {
    await js(`frame().contentDocument.getElementById('deal-link').click()`);
    await sleep(300);
    same(openedExternally, ['https://shopco.example.com/deals'], 'opened externally');
    same(await js(`return [frame().contentDocument.URL, Boolean(frame().contentDocument.getElementById('headline'))]`), ['about:srcdoc', true], 'the frame after the click');
  });

  await step('the window refuses to load a site, even when pushed', async () => {
    trackerHits.length = 0;
    await js(`frame().contentWindow.location.href = '${tracker.origin}/page'`).catch(() => {});
    await js(`fetch('${tracker.origin}/api').catch(() => {})`);
    await sleep(500);
    same(trackerHits, [], "requests to the sender's server");
  });

  await step('star and unstar', async () => {
    await js(`$('.row-star', row('Invoice 42')).click()`);
    await waitFor(`$('.row-star', row('Invoice 42')).classList.contains('on')`, 'the star');
    const started = Date.now();
    while (graphMessage('o1').flag.flagStatus !== 'flagged' && Date.now() - started < 3000) await sleep(30);
    same(graphMessage('o1').flag.flagStatus, 'flagged', 'Outlook flag');

    await js(`$('[data-folder="starred"]').click()`);
    await waitFor(`subjects().length === 1 && subjects()[0] === 'Invoice 42'`, 'the starred folder');
    await js(`$('[data-folder="inbox"]').click()`);
    await waitFor(`subjects().length === 6`, 'the inbox again');
  });

  await step('archive with the keyboard, then undo', async () => {
    await js(`row('Project update').click()`);
    await waitFor(`$('.reading-header h2')?.textContent === 'Project update'`, 'the e-mail');
    await js(`document.activeElement?.blur(); key('e')`);
    await waitFor(`!row('Project update')`, 'the row to leave');
    assert(await js(`return $('.toast-message').textContent.includes('archived')`), 'no toast');
    same(graphMessage('o2').parentFolderId, 'fid-archive', 'Outlook folder');

    await js(`$('.toast-action').click()`);
    await waitFor(`row('Project update')`, 'the row to come back');
    same(graphMessage('o2').parentFolderId, 'fid-inbox', 'Outlook folder after undo');
  });

  await step('trash, see it in the trash, restore it', async () => {
    await js(`$('[data-row-action="trash"]', row('Last chance')).click()`);
    await waitFor(`!row('Last chance')`, 'the row to leave');
    assert(gmailMessage('g3').labelIds.includes('TRASH'), 'not in the Gmail trash');

    await js(`$('[data-folder="trash"]').click()`);
    await waitFor(`subjects().length === 1 && subjects()[0] === 'Last chance'`, 'the trash folder');
    assert(await js(`return !$('#empty-folder-btn').hidden`), 'no "Empty trash" button');
    await js(`$('[data-row-action="restore"]', row('Last chance')).click()`);
    await waitFor(`subjects().length === 0`, 'the trash to empty');
    assert(gmailMessage('g3').labelIds.includes('INBOX'), 'not back in the Gmail inbox');

    await js(`$('[data-folder="inbox"]').click()`);
    await waitFor(`subjects().length === 6`, 'the inbox with everything back');
  });

  await step('search and the unread filter', async () => {
    await js(`type($('#search-input'), 'invoice')`);
    await waitFor(`subjects().length === 1 && subjects()[0] === 'Invoice 42'`, 'the search result', 10000);
    await js(`$('#search-clear').click()`);
    await waitFor(`subjects().length === 6`, 'the full list');

    await js(`$('#filter-unread').click()`);
    await waitFor(`subjects().length > 0 && subjects().length < 6 && $$('.email-row').every((r) => r.classList.contains('unread'))`, 'only unread rows');
    assert(await js(`return !$('#filter-badge').hidden`), 'no filter indicator');
    await js(`$('#filter-clear').click()`);
    await waitFor(`subjects().length === 6`, 'the full list again');
  });

  await step('multiple selection and bulk mark as read', async () => {
    await js(`$('#select-all').click()`);
    await waitFor(`$('#selection-info').textContent === '6 selected'`, 'everything selected');
    await js(`$('#read-selected').click()`);
    await waitFor(`$$('.email-row.unread').length === 0`, 'no unread rows');
    await js(`$('#select-all').click()`);
  });

  await step('write a new message (Gmail)', async () => {
    await js(`document.activeElement?.blur(); key('c')`);
    await waitFor(`$('.compose')`, 'the compose window');
    await js(`
      $('#compose-from').value = 'google-me@gmail.test';
      type($('#compose-to'), 'Zé Ação <ze@example.com>');
      type($('#compose-subject'), 'Olá — reunião');
      type($('#compose-body'), 'Até amanhã.');
      $('#compose-send').click();
    `);
    await waitFor(`!$('.compose')`, 'the window to close');
    same(fakeGmail.state.sent.length, 1, 'messages sent through Gmail');
    const raw = fakeGmail.state.sent[0].raw;
    assert(/^To: =\?UTF-8\?B\?.+\?= <ze@example\.com>/m.test(raw), `recipient header: ${raw.split('\n').find((l) => l.startsWith('To:'))}`);
    assert(/^Subject: =\?UTF-8\?B\?/m.test(raw), 'subject not encoded');
    assert(raw.includes(Buffer.from('Até amanhã.').toString('base64')), 'body missing');
  });

  await step('reply keeps the conversation (Outlook)', async () => {
    await js(`row('Invoice 42').click()`);
    await waitFor(`$('.reading-header h2')?.textContent === 'Invoice 42'`, 'the e-mail');
    await js(`$('#reading-reply').click()`);
    await waitFor(`$('.compose')`, 'the compose window');
    same(await js(`return [$('#compose-to').value, $('#compose-subject').value, $('#compose-from').value]`), ['Acme Bank <billing@acmebank.com>', 'Re: Invoice 42', 'microsoft-e2e'], 'prefilled fields');
    assert(await js(`return $('#compose-body').value.includes('> Your invoice is attached.')`), 'the original is not quoted');
    await js(`type($('#compose-body'), 'Thanks!' + $('#compose-body').value); $('#compose-send').click()`);
    await waitFor(`!$('.compose')`, 'the window to close');
    same(fakeGraph.state.sent.length, 1, 'messages sent through Outlook');
    assert(/^In-Reply-To: <o1@outlook\.test>/m.test(fakeGraph.state.sent[0].raw), 'no In-Reply-To header');
  });

  await step('closing a draft asks before discarding', async () => {
    await js(`$('#compose-btn').click()`);
    await waitFor(`$('.compose')`, 'the compose window');
    await js(`type($('#compose-body'), 'half a thought'); key('Escape')`);
    await waitFor(`$$('.modal-overlay').length === 2`, 'the confirmation');
    await js(`$$('.modal-overlay')[1].querySelector('[data-action="cancel"]').click()`);
    await waitFor(`$$('.modal-overlay').length === 1`, 'back to the draft');
    same(await js(`return $('#compose-body').value`), 'half a thought', 'draft text');
    await js(`$('#compose-discard').click()`);
    await waitFor(`$$('.modal-overlay').length === 2`, 'the confirmation again');
    await js(`$$('.modal-overlay')[1].querySelector('[data-action="confirm"]').click()`);
    await waitFor(`$$('.modal-overlay').length === 0`, 'everything closed');
  });

  await step('automation: shows the count first, moves only what came from the sender', async () => {
    await js(`$('[data-folder="automator"]').click()`);
    await waitFor(`!$('#new-automation-btn').hidden`, 'the automator');
    await js(`$('#new-automation-btn').click()`);
    await waitFor(`$('#dlg-rule-name')`, 'the form');
    await js(`type($('#dlg-rule-name'), 'Shops'); type($('#dlg-rule-query'), 'shopco'); $('.modal [data-action="confirm"]').click()`);
    await waitFor(`$$('.automation-row').length === 1`, 'the rule in the list');

    await js(`$('.automation-row [data-action="run"]').click()`);
    await waitFor(`$('.modal-overlay h3')?.textContent.startsWith('Move 2 e-mails')`, 'the confirmation with the count', 15000);
    // Nothing moved yet.
    assert(gmailMessage('g1').labelIds.includes('INBOX') && gmailMessage('g3').labelIds.includes('INBOX'), 'moved before confirming');
    await js(`$('.modal [data-action="confirm"]').click()`);
    await waitFor(`$('#run-all-summary')?.textContent.startsWith('Done')`, 'the run to finish', 15000);
    assert(gmailMessage('g1').labelIds.includes('TRASH') && gmailMessage('g3').labelIds.includes('TRASH'), 'Shopco mail not in the trash');
    // It only mentions "shopco" — it must stay.
    assert(gmailMessage('g4').labelIds.includes('INBOX'), 'an e-mail that merely mentions the sender was moved');
    assert(await js(`return $('.automation-row-line2').textContent.includes('last: 2 e-mails')`), 'the run is not recorded on the rule');
  });

  await step('domains: who writes to you, and a shortcut back to their e-mails', async () => {
    await js(`$('[data-folder="domains"]').click()`);
    await waitFor(`$$('.domain-row').length >= 3`, 'the domains');
    const names = await js(`return $$('.domain-row .domain-row-line2').map((e) => e.textContent.split(' · ')[0])`);
    assert(names.includes('acmebank.com'), `acmebank.com not listed: ${names.join(', ')}`);
    await js(`$$('.domain-row').find((r) => r.dataset.domain === 'acmebank.com').click()`);
    await waitFor(`$('#domain-see-emails')`, 'the details');
    await js(`$('#domain-see-emails').click()`);
    await waitFor(`$('#search-input').value === 'from:acmebank.com' && subjects().length === 1 && subjects()[0] === 'Invoice 42'`, 'the filtered inbox', 10000);
    await js(`$('#search-clear').click()`);
    await waitFor(`subjects().length === 4`, 'the inbox without the two trashed e-mails');
  });

  await step('preferences are saved', async () => {
    await js(`$('#preferences-btn').click()`);
    await waitFor(`$('#pref-images')`, 'the dialog');
    await js(`$('#pref-images').click()`);
    await sleep(300);
    await js(`$('.modal [data-action="close"]').click()`);
    await waitFor(`!$('.modal-overlay')`, 'the dialog to close');
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf-8'));
    same(saved.preferences.remoteImages, 'always', 'saved preference');
  });

  await step('accounts screen lists both and asks before removing', async () => {
    await js(`$('#accounts-btn').click()`);
    await waitFor(`$$('.account-item').length === 2`, 'the accounts');
    await js(`$('.remove-account-btn').click()`);
    await waitFor(`$('.modal-overlay')`, 'the confirmation');
    await js(`$('.modal [data-action="cancel"]').click()`);
    same(await js(`return $$('.account-item').length`), 2, 'accounts after cancelling');
    await js(`$('#continue-btn').click()`);
    await waitFor(`subjects().length === 4`, 'the inbox again');
  });

  await step('tokens and cached mail are not stored in the clear', async () => {
    app.emit('before-quit'); // flushes the cache as a real quit does
    await sleep(200);
    const accountsFile = fs.readFileSync(path.join(dir, 'accounts.json'), 'utf-8');
    assert(!accountsFile.includes('gmail-token') && !accountsFile.includes('g-rt'), 'a token is readable in accounts.json');
    const cacheFile = path.join(dir, 'email-cache.bin');
    assert(fs.existsSync(cacheFile), 'the cache was not written');
    assert(!fs.readFileSync(cacheFile).includes('Invoice 42'), 'a subject is readable in the cache');
    same((fs.statSync(cacheFile).mode & 0o777).toString(8), '600', 'cache file mode');
  });

  await step('no errors in the page console', async () => {
    same(consoleErrors, [], 'console errors');
  });
}

function finish() {
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed} passed, ${failed} failed`);
  tracker.close();
  app.exit(failed === 0 && results.length > 0 ? 0 : 1);
}

setTimeout(() => {
  console.log('FAIL - the run did not finish in time');
  results.push({ name: 'timeout', ok: false });
  finish();
}, TIMEOUT_MS);

require('../../src/main/app').start({
  show: false,
  envFile: path.join(dir, '.env'),
  onReady: (window) => {
    win = window;
    win.webContents.on('console-message', (event) => {
      const level = event.level ?? '';
      const message = String(event.message ?? '');
      // A refusal by the content policy is the policy working, not a fault.
      if ((level === 'error' || level === 3) && !/Content Security Policy/.test(message)) consoleErrors.push(message);
    });
    win.webContents.once('did-finish-load', () => run().then(finish, (err) => {
      console.log(`FAIL - harness: ${err.stack || err}`);
      results.push({ name: 'harness', ok: false });
      finish();
    }));
  },
});
