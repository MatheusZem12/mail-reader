// The bridge between the page and the main process. The page gets exactly
// these functions — no Node, no Electron, no generic "send anything" channel.

const { contextBridge, ipcRenderer } = require('electron');

const invoke = (channel) => (...args) => ipcRenderer.invoke(channel, ...args);

// Subscribes to a main → renderer event; returns the function that unsubscribes.
const subscribe = (channel) => (callback) => {
  const handler = (_event, payload) => callback(payload);
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.removeListener(channel, handler);
};

contextBridge.exposeInMainWorld('electronAPI', {
  getTerms: invoke('get-terms'),
  acceptTerms: invoke('accept-terms'),
  declineTerms: invoke('decline-terms'),

  getOAuthStatus: invoke('get-oauth-status'),
  getOAuthConfig: invoke('get-oauth-config'),
  saveOAuthConfig: invoke('save-oauth-config'),
  getPreferences: invoke('get-preferences'),
  savePreferences: invoke('save-preferences'),
  getAppInfo: invoke('get-app-info'),
  getBodyZoom: invoke('get-body-zoom'),
  setBodyZoom: invoke('set-body-zoom'),
  openExternal: invoke('open-external'),

  getAccounts: invoke('get-accounts'),
  removeAccount: invoke('remove-account'),
  authGoogle: invoke('auth-google'),
  authMicrosoft: invoke('auth-microsoft'),

  listEmails: invoke('list-emails'),
  getEmail: invoke('get-email'),
  emailAction: invoke('email-action'),
  emptyFolder: invoke('empty-folder'),
  getUnreadCounts: invoke('get-unread-counts'),
  listDomains: invoke('list-domains'),
  getInlineImages: invoke('get-inline-images'),
  sendEmail: invoke('send-email'),

  pickAttachments: invoke('pick-attachments'),
  saveAttachment: invoke('save-attachment'),
  showSavedFile: invoke('show-saved-file'),

  getAutomationRules: invoke('get-automation-rules'),
  saveAutomationRule: invoke('save-automation-rule'),
  deleteAutomationRule: invoke('delete-automation-rule'),

  notifyNewMail: invoke('notify-new-mail'),

  onZoomChange: subscribe('zoom-change'),
  onListTotal: subscribe('list-total'),
  onMenuCommand: subscribe('menu-command'),
});
