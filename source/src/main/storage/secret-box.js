// Encryption at rest for tokens and the e-mail cache, on top of Electron's
// safeStorage (the OS keyring: libsecret/KWallet on Linux, Keychain on macOS,
// DPAPI on Windows).

// `safeStorage` is injected so the stores can be tested without Electron.
function createSecretBox(safeStorage) {
  const available = () => {
    try {
      return safeStorage.isEncryptionAvailable();
    } catch {
      return false;
    }
  };

  return {
    encrypt(text) {
      if (!available()) return Buffer.from(String(text), 'utf-8').toString('base64');
      return safeStorage.encryptString(String(text)).toString('base64');
    },

    decrypt(encoded) {
      const buffer = Buffer.from(String(encoded), 'base64');
      if (!available()) return buffer.toString('utf-8');
      return safeStorage.decryptString(buffer);
    },

    // 'os' — a real keyring protects the data;
    // 'weak' — Linux without a keyring: Electron falls back to a fixed key;
    // 'none' — nothing available: the data is only base64-encoded.
    protection() {
      if (!available()) return 'none';
      try {
        const backend = safeStorage.getSelectedStorageBackend?.();
        if (backend === 'basic_text' || backend === 'unknown') return 'weak';
      } catch {}
      return 'os';
    },
  };
}

module.exports = { createSecretBox };
