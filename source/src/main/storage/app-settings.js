// The app's local preferences (settings.json): Terms of Use acceptance, body
// zoom, window geometry and the few options of the Preferences dialog.

const { readJson, writeJson } = require('./files');

const DEFAULT_PREFERENCES = {
  // 'ask' blocks remote images until the user asks for them (they are how a
  // sender learns that — and when and where — a message was opened).
  remoteImages: 'ask',
  notifications: true,
};

function createAppSettings({ filePath }) {
  let settings = null;

  function load() {
    if (!settings) {
      const data = readJson(filePath, {});
      settings = data && typeof data === 'object' && !Array.isArray(data) ? data : {};
    }
    return settings;
  }

  return {
    getSettings() {
      return { ...load() };
    },

    saveSettings(patch) {
      settings = { ...load(), ...patch };
      writeJson(filePath, settings);
      return { ...settings };
    },

    getPreferences() {
      const stored = load().preferences || {};
      return {
        remoteImages: stored.remoteImages === 'always' ? 'always' : DEFAULT_PREFERENCES.remoteImages,
        notifications: stored.notifications !== false,
        trustedImageSenders: Array.isArray(stored.trustedImageSenders) ? stored.trustedImageSenders : [],
      };
    },

    savePreferences(patch) {
      const next = { ...this.getPreferences() };
      if (patch.remoteImages === 'ask' || patch.remoteImages === 'always') next.remoteImages = patch.remoteImages;
      if (typeof patch.notifications === 'boolean') next.notifications = patch.notifications;
      if (Array.isArray(patch.trustedImageSenders)) {
        next.trustedImageSenders = [...new Set(
          patch.trustedImageSenders.map((s) => String(s).trim().toLowerCase()).filter(Boolean)
        )].slice(0, 2000);
      }
      this.saveSettings({ preferences: next });
      return next;
    },
  };
}

module.exports = { createAppSettings, DEFAULT_PREFERENCES };
