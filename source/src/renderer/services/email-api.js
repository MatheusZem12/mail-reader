// The renderer's view of the main process: every function here goes through
// the bridge preload.js exposes. Nothing else in the renderer touches it.

const api = window.electronAPI;

export const getTerms = () => api.getTerms();
export const acceptTerms = () => api.acceptTerms();
export const declineTerms = () => api.declineTerms();

export const getOAuthStatus = () => api.getOAuthStatus();
export const getOAuthConfig = () => api.getOAuthConfig();
export const saveOAuthConfig = (config) => api.saveOAuthConfig(config);
export const getPreferences = () => api.getPreferences();
export const savePreferences = (patch) => api.savePreferences(patch);
export const getAppInfo = () => api.getAppInfo();
export const getBodyZoom = () => api.getBodyZoom();
export const setBodyZoom = (value) => api.setBodyZoom(value);
export const openExternal = (url) => api.openExternal(url);

export const getAccounts = () => api.getAccounts();
export const removeAccount = (id) => api.removeAccount(id);
export const authGoogle = () => api.authGoogle();
export const authMicrosoft = () => api.authMicrosoft();

export const listEmails = (options = {}) => api.listEmails(options);
export const getEmail = (emailId, options = {}) => api.getEmail(emailId, options);
// action: trash | delete | restore | archive | unarchive | spam | read | unread | star | unstar
// view: the listing the row is in ({ folder, query, ... })
export const emailAction = (emailId, action, view = {}) => api.emailAction(emailId, action, view);
export const emptyFolder = (folder) => api.emptyFolder(folder);
export const getUnreadCounts = () => api.getUnreadCounts();
export const listDomains = (options = {}) => api.listDomains(options);
export const getInlineImages = (emailId, messageId) => api.getInlineImages(emailId, messageId);
export const sendEmail = (message) => api.sendEmail(message);

export const pickAttachments = () => api.pickAttachments();
export const saveAttachment = (emailId, messageId, attachmentId) => api.saveAttachment(emailId, messageId, attachmentId);
export const showSavedFile = (path) => api.showSavedFile(path);

export const getAutomationRules = () => api.getAutomationRules();
export const saveAutomationRule = (rule) => api.saveAutomationRule(rule);
export const deleteAutomationRule = (id) => api.deleteAutomationRule(id);

export const notifyNewMail = (message) => api.notifyNewMail(message);

// Each returns the function that unsubscribes.
export const onZoomChange = (callback) => api.onZoomChange(callback);
export const onListTotal = (callback) => api.onListTotal(callback);
export const onMenuCommand = (callback) => api.onMenuCommand(callback);
