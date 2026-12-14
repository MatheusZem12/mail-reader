// Everything the renderer can ask of the main process. The renderer is the
// only caller, but it also displays e-mail from strangers, so nothing here
// trusts its arguments: each request must come from the app's own page, and
// each handler checks what it was given.

const { app, ipcMain, shell, dialog, Notification } = require('electron');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');

// Bump when TERMS-OF-USE.md changes: it forces a new acceptance.
const TERMS_VERSION = 2;

const ZOOM_MIN = 0.5;
const ZOOM_MAX = 2;
const ZOOM_DEFAULT = 1;

function clampZoom(value) {
  return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, value));
}

function publicAccount(account) {
  return { id: account.id, email: account.email, provider: account.provider, name: account.name };
}

function registerIpcHandlers({
  getWindow,
  indexFile,
  termsFile,
  iconFile,
  accountStore,
  appSettings,
  automationStore,
  envStore,
  oauthConfig,
  secretBox,
  emailService,
  googleAuth,
  microsoftAuth,
  attachmentVault,
}) {
  const appPageUrl = pathToFileURL(indexFile).href;

  // Only the app's own page, in the top frame of the app's own window, may
  // call in. An e-mail body lives in a sandboxed iframe with no access to the
  // bridge; this is the second lock on the same door.
  function fromApp(event) {
    const frame = event.senderFrame;
    return Boolean(frame) && frame === event.sender.mainFrame && frame.url.split(/[?#]/)[0] === appPageUrl;
  }

  function handle(channel, fn) {
    ipcMain.handle(channel, async (event, ...args) => {
      if (!fromApp(event)) throw new Error('Request refused.');
      try {
        return await fn(...args);
      } catch (err) {
        // Electron prefixes whatever is thrown with its own text; a plain
        // Error with just the message keeps what reaches the screen readable.
        throw new Error(err?.message || 'Unexpected error');
      }
    });
  }

  const openExternal = (url) => shell.openExternal(url);

  // ---------------- Terms, setup and preferences ----------------

  handle('get-terms', () => {
    const settings = appSettings.getSettings();
    let text = 'Terms of Use not found (TERMS-OF-USE.md).';
    try {
      text = fs.readFileSync(termsFile, 'utf-8');
    } catch {}
    return {
      accepted: (settings.termsAcceptedVersion || 0) >= TERMS_VERSION,
      version: TERMS_VERSION,
      text,
    };
  });

  handle('accept-terms', () => {
    appSettings.saveSettings({
      termsAcceptedVersion: TERMS_VERSION,
      termsAcceptedAt: new Date().toISOString(),
    });
  });

  // Declined the terms: the app can't be used.
  handle('decline-terms', () => app.quit());

  handle('get-oauth-status', () => oauthConfig.getStatus());
  handle('get-oauth-config', () => envStore.getConfig());
  handle('save-oauth-config', (config) => {
    envStore.saveConfig(config && typeof config === 'object' ? config : {});
    return oauthConfig.getStatus();
  });

  handle('get-preferences', () => appSettings.getPreferences());
  handle('save-preferences', (patch) => appSettings.savePreferences(patch && typeof patch === 'object' ? patch : {}));

  handle('get-body-zoom', () => clampZoom(appSettings.getSettings().bodyZoom ?? ZOOM_DEFAULT));
  handle('set-body-zoom', (value) => {
    const zoom = clampZoom(Number(value) || ZOOM_DEFAULT);
    appSettings.saveSettings({ bodyZoom: zoom });
    return zoom;
  });

  handle('get-app-info', () => ({
    version: app.getVersion(),
    // 'os' | 'weak' | 'none' — how well tokens and the cache are protected.
    protection: secretBox.protection(),
  }));

  // Only http(s) links leave the app — never file:, javascript: and the like.
  handle('open-external', (url) => {
    if (typeof url === 'string' && /^https?:\/\//i.test(url)) return openExternal(url);
    return undefined;
  });

  // ---------------- Accounts ----------------

  handle('get-accounts', () => accountStore.getAccounts());
  handle('remove-account', (id) => emailService.removeAccount(String(id)));

  async function connect(auth) {
    const account = await auth.startAuthFlow({ openExternal });
    accountStore.addAccount(account);
    emailService.accountAdded();
    getWindow()?.show();
    getWindow()?.focus();
    return { success: true, account: publicAccount(account) };
  }
  handle('auth-google', () => connect(googleAuth));
  handle('auth-microsoft', () => connect(microsoftAuth));

  // ---------------- Mail ----------------

  handle('list-emails', (options) => emailService.listEmails(options || {}));
  handle('get-email', (emailId, options) => emailService.getEmail(String(emailId), options || {}));
  handle('email-action', async (emailId, action, view) => {
    await emailService.applyAction(String(emailId), String(action), view || {});
    return { success: true };
  });
  handle('empty-folder', async (folder) => {
    await emailService.emptyFolder(String(folder));
    return { success: true };
  });
  handle('get-unread-counts', () => emailService.getUnreadCounts());
  handle('list-domains', (options) => emailService.listDomains(options || {}));
  handle('get-inline-images', (emailId, messageId) => emailService.getInlineImages(String(emailId), messageId));

  handle('send-email', async (message) => {
    await emailService.sendEmail(message && typeof message === 'object' ? message : {});
    return { success: true };
  });

  // ---------------- Attachments ----------------

  // The renderer never names a file on disk. It gets opaque tokens for what
  // the user picked in the native dialog and sends those back when sending.
  handle('pick-attachments', async () => {
    const result = await dialog.showOpenDialog(getWindow(), {
      title: 'Attach files',
      properties: ['openFile', 'multiSelections'],
    });
    if (result.canceled) return [];
    return result.filePaths.map((filePath) => attachmentVault.add(filePath)).filter(Boolean);
  });

  const savedFiles = new Set();

  handle('save-attachment', async (emailId, messageId, attachmentId) => {
    const attachment = await emailService.getAttachment(String(emailId), messageId, attachmentId);
    // The name comes from the e-mail: only its last segment is kept.
    const safeName = path.basename(String(attachment.name || 'attachment').replace(/[\\/\0]/g, '_')) || 'attachment';
    const result = await dialog.showSaveDialog(getWindow(), {
      title: 'Save attachment',
      defaultPath: path.join(app.getPath('downloads'), safeName),
    });
    if (result.canceled || !result.filePath) return null;
    await fs.promises.writeFile(result.filePath, attachment.content);
    savedFiles.add(result.filePath);
    return { path: result.filePath, name: path.basename(result.filePath) };
  });

  // Reveals a file in the file manager — only one saved through the handler above.
  handle('show-saved-file', (filePath) => {
    if (savedFiles.has(filePath)) shell.showItemInFolder(filePath);
  });

  // ---------------- Automations ----------------

  handle('get-automation-rules', () => automationStore.getRules());
  handle('save-automation-rule', (rule) => automationStore.saveRule(rule));
  handle('delete-automation-rule', (id) => automationStore.deleteRule(String(id)));

  // ---------------- Notifications ----------------

  handle('notify-new-mail', ({ title, body } = {}) => {
    if (!appSettings.getPreferences().notifications || !Notification.isSupported()) return;
    const win = getWindow();
    // No point announcing mail the user is looking at.
    if (win?.isFocused()) return;
    const notification = new Notification({
      title: String(title || 'New e-mail').slice(0, 120),
      body: String(body || '').slice(0, 300),
      icon: iconFile,
    });
    notification.on('click', () => {
      const target = getWindow();
      if (!target) return;
      if (target.isMinimized()) target.restore();
      target.show();
      target.focus();
    });
    notification.show();
  });
}

// Remembers which files the user chose to attach, by token.
function createAttachmentVault() {
  const files = new Map();
  return {
    add(filePath) {
      let stat;
      try {
        stat = fs.statSync(filePath);
      } catch {
        return null;
      }
      if (!stat.isFile()) return null;
      const token = crypto.randomUUID();
      files.set(token, { path: filePath, name: path.basename(filePath), size: stat.size });
      return { token, name: path.basename(filePath), size: stat.size };
    },
    resolve(tokens) {
      return (Array.isArray(tokens) ? tokens : []).map((token) => files.get(token)).filter(Boolean);
    },
  };
}

module.exports = { registerIpcHandlers, createAttachmentVault };
