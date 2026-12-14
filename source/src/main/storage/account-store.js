// The connected accounts and their tokens (accounts.json in the user data
// directory). Tokens are encrypted; the rest is plain metadata.

const { readJson, writeJson } = require('./files');

function createAccountStore({ filePath, secretBox }) {
  let accounts = null; // loaded on first use, then kept in memory

  function load() {
    if (!accounts) {
      const data = readJson(filePath, []);
      accounts = Array.isArray(data) ? data : [];
    }
    return accounts;
  }

  function save() {
    writeJson(filePath, accounts);
  }

  // A token that can't be decrypted (the keyring changed, the file came from
  // another machine) is treated as missing — the account asks to reconnect
  // instead of the app failing to start.
  function open(value) {
    if (!value) return undefined;
    try {
      return secretBox.decrypt(value);
    } catch {
      return undefined;
    }
  }

  function publicView(account) {
    return {
      id: account.id,
      provider: account.provider,
      email: account.email,
      name: account.name,
      createdAt: account.createdAt,
    };
  }

  return {
    getAccounts() {
      return load().map(publicView);
    },

    getAccount(id) {
      const account = load().find((a) => a.id === id);
      return account ? publicView(account) : null;
    },

    getAccountWithToken(id) {
      const account = load().find((a) => a.id === id);
      if (!account) return null;
      return {
        ...publicView(account),
        expiresAt: account.expiresAt,
        accessToken: open(account.accessToken),
        refreshToken: open(account.refreshToken),
      };
    },

    // Connecting an account that is already there replaces it. The same
    // mailbox saved under an older id scheme is replaced too, instead of
    // leaving a dead duplicate behind.
    addAccount(account) {
      const email = String(account.email || '').toLowerCase();
      const previous = load().find((a) => a.id === account.id);
      accounts = load().filter(
        (a) => a.id !== account.id && !(a.provider === account.provider && String(a.email || '').toLowerCase() === email)
      );
      accounts.push({
        id: account.id,
        provider: account.provider,
        email: account.email,
        name: account.name,
        accessToken: secretBox.encrypt(account.accessToken),
        refreshToken: account.refreshToken ? secretBox.encrypt(account.refreshToken) : undefined,
        expiresAt: account.expiresAt,
        createdAt: previous?.createdAt || Date.now(),
      });
      save();
      return publicView(accounts[accounts.length - 1]);
    },

    removeAccount(id) {
      accounts = load().filter((a) => a.id !== id);
      save();
    },

    updateTokens(id, { accessToken, expiresAt, refreshToken }) {
      const account = load().find((a) => a.id === id);
      if (!account) return;
      account.accessToken = secretBox.encrypt(accessToken);
      account.expiresAt = expiresAt;
      if (refreshToken) account.refreshToken = secretBox.encrypt(refreshToken);
      save();
    },
  };
}

module.exports = { createAccountStore };
