// The main process: wires storage, auth and the mail service together, opens
// the window and locks it down.

const { app, BrowserWindow, Menu, dialog, shell, safeStorage, session } = require('electron');
const path = require('path');
const { pathToFileURL } = require('url');

const oauthConfig = require('./auth/oauth-config');
const googleAuth = require('./auth/google-auth');
const microsoftAuth = require('./auth/microsoft-auth');
const gmail = require('./providers/gmail');
const outlook = require('./providers/outlook');
const { createSecretBox } = require('./storage/secret-box');
const { createAccountStore } = require('./storage/account-store');
const { createEmailCache } = require('./storage/email-cache');
const { createAppSettings } = require('./storage/app-settings');
const { createAutomationStore } = require('./storage/automation-store');
const { createEnvStore } = require('./storage/env-store');
const { createEmailService } = require('./email-service');
const { registerIpcHandlers, createAttachmentVault } = require('./ipc-handlers');

const APP_ROOT = path.join(__dirname, '..', '..');
const INDEX_FILE = path.join(APP_ROOT, 'src', 'renderer', 'index.html');
const ICON_FILE = path.join(APP_ROOT, 'assets', 'icon.png');

const SHORTCUTS_TEXT = [
  'Reading',
  '  ↑ / ↓  or  K / J      Previous / next e-mail',
  '  Shift + ↑ / ↓         Select several e-mails in a row',
  '  Delete  or  #         Move to the trash (delete forever inside the trash)',
  '  E                     Archive',
  '  S                     Star / unstar',
  '  U                     Mark as read / unread',
  '  !                     Mark as spam',
  '  Z                     Undo the last move',
  '  /                     Search',
  '  Esc                   Clear the selection / close a dialog',
  '',
  'Writing',
  '  C  or  Ctrl/Cmd + N   New message',
  '  R                     Reply',
  '  A                     Reply to all',
  '  F                     Forward',
  '  Ctrl/Cmd + Enter      Send',
  '',
  'E-mail body zoom',
  '  Ctrl/Cmd + =  /  -  /  0   Zoom in / out / reset',
].join('\n');

let mainWindow = null;

function buildMenu() {
  const send = (channel, payload) => mainWindow?.webContents.send(channel, payload);

  return Menu.buildFromTemplate([
    {
      label: 'File',
      submenu: [
        { label: 'New message', accelerator: 'CmdOrCtrl+N', click: () => send('menu-command', 'compose') },
        { label: 'Sync now', accelerator: 'F5', click: () => send('menu-command', 'sync') },
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'selectAll' },
      ],
    },
    {
      label: 'View',
      submenu: [
        { label: 'Zoom in on the e-mail', accelerator: 'CmdOrCtrl+=', click: () => send('zoom-change', 0.1) },
        { label: 'Zoom out of the e-mail', accelerator: 'CmdOrCtrl+-', click: () => send('zoom-change', -0.1) },
        { label: 'Reset e-mail zoom', accelerator: 'CmdOrCtrl+0', click: () => send('zoom-change', 'reset') },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    {
      label: 'Help',
      submenu: [
        {
          label: 'Keyboard shortcuts',
          click: () => {
            dialog.showMessageBox(mainWindow, {
              type: 'info',
              title: 'Keyboard shortcuts',
              message: 'Keyboard shortcuts',
              detail: SHORTCUTS_TEXT,
            });
          },
        },
        {
          label: `Mail Reader ${app.getVersion()}`,
          enabled: false,
        },
      ],
    },
  ]);
}

// Right-click menu: the clipboard basics, plus "copy link" — the only way to
// see where a link in an e-mail really goes before opening it.
function attachContextMenu(win) {
  win.webContents.on('context-menu', (_event, params) => {
    const items = [];
    if (params.linkURL) {
      items.push({
        label: 'Copy link address',
        click: () => require('electron').clipboard.writeText(params.linkURL),
      });
      if (/^https?:\/\//i.test(params.linkURL)) {
        items.push({ label: 'Open link in the browser', click: () => shell.openExternal(params.linkURL) });
      }
      items.push({ type: 'separator' });
    }
    if (params.isEditable) {
      items.push({ role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { type: 'separator' }, { role: 'selectAll' });
    } else if (params.selectionText) {
      items.push({ role: 'copy' });
    }
    while (items.length && items[items.length - 1].type === 'separator') items.pop();
    if (items.length > 0) Menu.buildFromTemplate(items).popup({ window: win });
  });
}

function validBounds(bounds) {
  if (!bounds || typeof bounds !== 'object') return null;
  const { width, height, x, y } = bounds;
  if (!Number.isFinite(width) || !Number.isFinite(height) || width < 800 || height < 600) return null;
  const result = { width: Math.round(width), height: Math.round(height) };
  if (Number.isFinite(x) && Number.isFinite(y)) {
    result.x = Math.round(x);
    result.y = Math.round(y);
  }
  return result;
}

function createWindow({ show, appSettings }) {
  const saved = validBounds(appSettings.getSettings().windowBounds);

  mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    ...saved,
    minWidth: 800,
    minHeight: 600,
    show: false,
    backgroundColor: '#08090d',
    icon: ICON_FILE,
    webPreferences: {
      preload: path.join(APP_ROOT, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      spellcheck: false,
    },
  });

  const appPageUrl = pathToFileURL(INDEX_FILE).href;
  const { webContents } = mainWindow;

  // The window shows the app and nothing else: it never navigates away and
  // never opens another window. Links go to the system browser, on request.
  webContents.on('will-navigate', (event, url) => {
    if (url.split(/[?#]/)[0] !== appPageUrl) event.preventDefault();
  });
  // The frame an e-mail is shown in never loads anything but that e-mail.
  webContents.on('will-frame-navigate', (event) => {
    if (!event.isMainFrame && !/^about:(srcdoc|blank)$/.test(event.url)) event.preventDefault();
  });
  webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  webContents.on('will-attach-webview', (event) => event.preventDefault());

  attachContextMenu(mainWindow);

  // Shown only once painted, so there is no white flash on a dark app.
  if (show) mainWindow.once('ready-to-show', () => mainWindow?.show());

  mainWindow.on('close', () => {
    if (!mainWindow.isMinimized() && !mainWindow.isMaximized() && !mainWindow.isFullScreen()) {
      appSettings.saveSettings({ windowBounds: mainWindow.getBounds() });
    }
  });
  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  Menu.setApplicationMenu(buildMenu());
  mainWindow.loadFile(INDEX_FILE);
  return mainWindow;
}

// `show: false` runs the whole app with no visible window (the end-to-end
// tests use it, along with `envFile`, so that they never touch the real
// configuration). `onReady` is called with the window once it is created.
function start({ show = true, onReady, envFile = path.join(APP_ROOT, '.env') } = {}) {
  if (!app.requestSingleInstanceLock()) {
    app.quit();
    return;
  }
  app.on('second-instance', () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  });

  // Matches StartupWMClass in the launcher install-desktop.sh creates.
  app.setName('mail-reader');
  if (process.platform === 'linux') app.setDesktopName?.('mail-reader.desktop');

  app.whenReady().then(() => {
    const userData = app.getPath('userData');
    const secretBox = createSecretBox(safeStorage);
    const envStore = createEnvStore({ filePath: envFile });
    envStore.load();

    const accountStore = createAccountStore({ filePath: path.join(userData, 'accounts.json'), secretBox });
    const emailCache = createEmailCache({ filePath: path.join(userData, 'email-cache.bin'), secretBox });
    const appSettings = createAppSettings({ filePath: path.join(userData, 'settings.json') });
    const automationStore = createAutomationStore({ filePath: path.join(userData, 'automation-rules.json') });
    const attachmentVault = createAttachmentVault();

    const emailService = createEmailService({
      accountStore,
      emailCache,
      providers: { google: gmail, microsoft: outlook },
      auth: { google: googleAuth, microsoft: microsoftAuth },
      emit: (channel, payload) => mainWindow?.webContents.send(channel, payload),
      resolveAttachmentTokens: (tokens) => attachmentVault.resolve(tokens),
    });

    // The app asks the browser engine for nothing: no camera, no location, no
    // notifications API (its own notifications come from the main process).
    session.defaultSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
    session.defaultSession.setPermissionCheckHandler(() => false);

    // The window itself fetches one thing from the network: the images of an
    // e-mail, when the user allows them. (The mail APIs are called from this
    // process, not from the window.) Anything else is refused here, whatever
    // the page — or an e-mail shown in it — manages to ask for.
    session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
      const remote = /^(https?|wss?|ftp):/i.test(details.url);
      callback({ cancel: remote && details.resourceType !== 'image' });
    });

    registerIpcHandlers({
      getWindow: () => mainWindow,
      indexFile: INDEX_FILE,
      // TERMS-OF-USE.md lives at the repository root, one level above source/.
      termsFile: path.join(APP_ROOT, '..', 'TERMS-OF-USE.md'),
      iconFile: ICON_FILE,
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
    });

    createWindow({ show, appSettings });
    onReady?.(mainWindow);

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow({ show, appSettings });
    });
    app.on('before-quit', () => emailCache.flush());
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}

module.exports = { start };
