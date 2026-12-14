const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { writeFileAtomic, readJson } = require('../../src/main/storage/files');
const { createSecretBox } = require('../../src/main/storage/secret-box');
const { createAccountStore } = require('../../src/main/storage/account-store');
const { createEmailCache } = require('../../src/main/storage/email-cache');
const { createAppSettings } = require('../../src/main/storage/app-settings');
const { createAutomationStore } = require('../../src/main/storage/automation-store');
const { createEnvStore, parseEnv } = require('../../src/main/storage/env-store');

const tmpDirs = [];
process.on('exit', () => tmpDirs.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));

function tmpDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mail-reader-test-'));
  tmpDirs.push(dir);
  return dir;
}

// A reversible stand-in for the OS keyring.
function fakeSafeStorage({ available = true, backend = 'gnome_libsecret' } = {}) {
  return {
    isEncryptionAvailable: () => available,
    encryptString: (text) => Buffer.from(`enc:${text}`, 'utf-8'),
    decryptString: (buffer) => {
      const text = buffer.toString('utf-8');
      if (!text.startsWith('enc:')) throw new Error('cannot decrypt');
      return text.slice(4);
    },
    getSelectedStorageBackend: () => backend,
  };
}

const row = (id, date, extra = {}) => ({ id, accountId: 'acc1', date, subject: id, isRead: false, ...extra });

test('writeFileAtomic leaves no temporary file and restricts permissions', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'nested', 'data.json');
  writeFileAtomic(file, '{"a":1}');
  writeFileAtomic(file, '{"a":2}');
  assert.deepEqual(readJson(file, null), { a: 2 });
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['data.json']);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(readJson(path.join(dir, 'missing.json'), 'fallback'), 'fallback');
});

test('secret box: protection levels and fallback without a keyring', () => {
  const os_ = createSecretBox(fakeSafeStorage());
  assert.equal(os_.protection(), 'os');
  assert.equal(os_.decrypt(os_.encrypt('token')), 'token');
  assert.equal(createSecretBox(fakeSafeStorage({ backend: 'basic_text' })).protection(), 'weak');

  const none = createSecretBox(fakeSafeStorage({ available: false }));
  assert.equal(none.protection(), 'none');
  assert.equal(none.decrypt(none.encrypt('token')), 'token');
});

test('account store: tokens are encrypted, public view has none', () => {
  const file = path.join(tmpDir(), 'accounts.json');
  const store = createAccountStore({ filePath: file, secretBox: createSecretBox(fakeSafeStorage()) });
  store.addAccount({ id: 'google-a@x.com', provider: 'google', email: 'a@x.com', name: 'a@x.com', accessToken: 'AT', refreshToken: 'RT', expiresAt: 5 });

  const onDisk = fs.readFileSync(file, 'utf-8');
  assert.doesNotMatch(onDisk, /"AT"|"RT"/);
  assert.deepEqual(Object.keys(store.getAccounts()[0]).sort(), ['createdAt', 'email', 'id', 'name', 'provider']);

  const full = store.getAccountWithToken('google-a@x.com');
  assert.equal(full.accessToken, 'AT');
  assert.equal(full.refreshToken, 'RT');

  store.updateTokens('google-a@x.com', { accessToken: 'AT2', expiresAt: 9 });
  assert.equal(store.getAccountWithToken('google-a@x.com').refreshToken, 'RT', 'the refresh token is kept');
  store.updateTokens('google-a@x.com', { accessToken: 'AT3', expiresAt: 9, refreshToken: 'RT2' });
  assert.equal(store.getAccountWithToken('google-a@x.com').refreshToken, 'RT2', 'a rotated refresh token replaces it');

  // A second store reads what the first wrote.
  const reopened = createAccountStore({ filePath: file, secretBox: createSecretBox(fakeSafeStorage()) });
  assert.equal(reopened.getAccountWithToken('google-a@x.com').accessToken, 'AT3');
});

test('account store: reconnecting replaces, including an entry under an old id', () => {
  const file = path.join(tmpDir(), 'accounts.json');
  const store = createAccountStore({ filePath: file, secretBox: createSecretBox(fakeSafeStorage()) });
  store.addAccount({ id: 'microsoft-OLD.HOME.ID', provider: 'microsoft', email: 'Me@Outlook.com', name: 'Me', accessToken: 'a' });
  store.addAccount({ id: 'google-me@outlook.com', provider: 'google', email: 'me@outlook.com', name: 'x', accessToken: 'g', refreshToken: 'r' });
  store.addAccount({ id: 'microsoft-user-1', provider: 'microsoft', email: 'me@outlook.com', name: 'Me', accessToken: 'b', refreshToken: 'r2' });
  assert.deepEqual(store.getAccounts().map((a) => a.id).sort(), ['google-me@outlook.com', 'microsoft-user-1']);
  store.removeAccount('google-me@outlook.com');
  assert.equal(store.getAccounts().length, 1);
  assert.equal(store.getAccountWithToken('nope'), null);
});

test('account store: an undecryptable token reads as missing instead of crashing', () => {
  const file = path.join(tmpDir(), 'accounts.json');
  fs.writeFileSync(file, JSON.stringify([{ id: 'x', provider: 'google', email: 'a@x.com', accessToken: Buffer.from('garbage').toString('base64'), refreshToken: 'also-garbage' }]));
  const store = createAccountStore({ filePath: file, secretBox: createSecretBox(fakeSafeStorage()) });
  const account = store.getAccountWithToken('x');
  assert.equal(account.accessToken, undefined);
  assert.equal(account.refreshToken, undefined);

  fs.writeFileSync(file, '{ not json');
  assert.deepEqual(createAccountStore({ filePath: file, secretBox: createSecretBox(fakeSafeStorage()) }).getAccounts(), []);
});

test('email cache: persisted encrypted, reloaded, dropped on a schema change', () => {
  const file = path.join(tmpDir(), 'cache.bin');
  const box = createSecretBox(fakeSafeStorage());
  const cache = createEmailCache({ filePath: file, secretBox: box });
  cache.saveList('inbox', [row('a', '2026-01-02'), row('b', '2026-01-01')], true, 40);
  cache.saveBody('a', { id: 'a', accountId: 'acc1', messages: [{ body: 'secret text', isRead: false }] });
  assert.equal(fs.existsSync(file), false, 'the write is deferred');
  cache.flush();
  assert.doesNotMatch(Buffer.from(fs.readFileSync(file, 'utf-8'), 'base64').toString('utf-8').replace(/^enc:/, 'X'), /^secret text/);

  const reopened = createEmailCache({ filePath: file, secretBox: box });
  assert.equal(reopened.getList('inbox').emails.length, 2);
  assert.equal(reopened.getList('inbox').total, 40);
  assert.equal(reopened.getBody('a').messages[0].body, 'secret text');
  assert.equal(reopened.getList('trash'), null);

  fs.writeFileSync(file, box.encrypt(JSON.stringify({ schemaVersion: 1, folders: { inbox: { emails: [row('old', '2020-01-01')] } } })));
  assert.equal(createEmailCache({ filePath: file, secretBox: box }).getList('inbox'), null);

  fs.writeFileSync(file, 'not even base64 of anything useful');
  assert.equal(createEmailCache({ filePath: file, secretBox: box }).getList('inbox'), null);
});

test('email cache: moving, patching and removing rows', () => {
  const cache = createEmailCache({ filePath: path.join(tmpDir(), 'c.bin'), secretBox: createSecretBox(fakeSafeStorage()) });
  cache.saveList('inbox', [row('a', '2026-01-03'), row('b', '2026-01-02'), row('c', '2026-01-01')], false, 3);
  cache.saveList('starred', [row('b', '2026-01-02')], false, 1);
  cache.saveList('trash', [row('t', '2026-01-02T12:00:00Z')], false, 1);
  cache.saveBody('b', { id: 'b', accountId: 'acc1', messages: [{ isRead: false }, { isRead: false }] });

  cache.patchEmails(['b'], { isRead: true });
  assert.equal(cache.getList('inbox').emails.find((e) => e.id === 'b').isRead, true);
  assert.equal(cache.getList('starred').emails[0].isRead, true);
  assert.deepEqual(cache.getBody('b').messages.map((m) => m.isRead), [true, true]);

  // Archiving leaves "starred" alone; the archive list was never loaded.
  cache.moveEmails(['b'], 'archive', { fromFolders: ['inbox'] });
  assert.deepEqual(cache.getList('inbox').emails.map((e) => e.id), ['a', 'c']);
  assert.equal(cache.getList('inbox').total, 2);
  assert.equal(cache.getList('starred').emails.length, 1);
  assert.equal(cache.getList('archive'), null);

  // Trashing takes the row out of every list and puts it in the trash, by date.
  cache.moveEmails(['a', 'b'], 'trash');
  assert.deepEqual(cache.getList('inbox').emails.map((e) => e.id), ['c']);
  assert.equal(cache.getList('starred').emails.length, 0);
  assert.deepEqual(cache.getList('trash').emails.map((e) => e.id), ['a', 't', 'b']);
  assert.equal(cache.getList('trash').total, 3);

  cache.removeEmails(['b']);
  assert.deepEqual(cache.getList('trash').emails.map((e) => e.id), ['a', 't']);
  assert.equal(cache.getBody('b'), null);

  cache.clearFolder('trash');
  assert.deepEqual(cache.getList('trash'), { emails: [], syncedAt: cache.getList('trash').syncedAt, hasMore: false, total: 0 });
});

test('email cache: bodies are bounded and an account can be wiped', () => {
  const cache = createEmailCache({ filePath: path.join(tmpDir(), 'c.bin'), secretBox: createSecretBox(fakeSafeStorage()) });
  for (let i = 0; i < 170; i++) cache.saveBody(`id${i}`, { id: `id${i}`, accountId: i % 2 ? 'acc1' : 'acc2', messages: [{ body: 'x' }] });
  const kept = Array.from({ length: 170 }, (_, i) => cache.getBody(`id${i}`)).filter(Boolean).length;
  assert.equal(kept, 150);

  cache.saveBody('huge', { id: 'huge', accountId: 'acc1', messages: [{ bodyHtml: 'x'.repeat(1600000) }] });
  assert.equal(cache.getBody('huge'), null, 'an oversized conversation is not kept');

  cache.saveList('inbox', [row('a', '2026-01-02', { accountId: 'acc1' }), row('b', '2026-01-01', { accountId: 'acc2' })], false, 2);
  cache.saveDomains({ list: [{ domain: 'x.com' }], scanned: 1, hasMore: false, cursors: {} });
  cache.removeAccount('acc1');
  assert.deepEqual(cache.getList('inbox').emails.map((e) => e.id), ['b']);
  assert.equal(cache.getList('inbox').total, 1);
  assert.equal(cache.getDomains(), null);
  assert.equal(cache.getBody('id169'), null);
  assert.ok(cache.getBody('id168'));
});

test('app settings: preferences are validated', () => {
  const settings = createAppSettings({ filePath: path.join(tmpDir(), 's.json') });
  assert.deepEqual(settings.getPreferences(), { remoteImages: 'ask', notifications: true, trustedImageSenders: [] });
  settings.savePreferences({ remoteImages: 'everything', notifications: 'yes', trustedImageSenders: [' A@X.com ', 'a@x.com', ''] });
  assert.deepEqual(settings.getPreferences(), { remoteImages: 'ask', notifications: true, trustedImageSenders: ['a@x.com'] });
  settings.savePreferences({ remoteImages: 'always', notifications: false });
  assert.deepEqual(settings.getPreferences(), { remoteImages: 'always', notifications: false, trustedImageSenders: ['a@x.com'] });
  settings.saveSettings({ bodyZoom: 1.2 });
  assert.equal(settings.getSettings().bodyZoom, 1.2);
  assert.equal(settings.getPreferences().remoteImages, 'always', 'unrelated settings survive');
});

test('automation store: create, partial update, duplicate names', () => {
  const store = createAutomationStore({ filePath: path.join(tmpDir(), 'r.json') });
  store.saveRule({ id: '1', name: 'Banks', query: 'acmebank;shopco', enabled: true, evil: 'dropped' });
  assert.equal(store.getRules()[0].evil, undefined);
  assert.ok(store.getRules()[0].createdAt);

  assert.throws(() => store.saveRule({ id: '2', name: '  bánks ', query: 'x' }), /already exists/);
  assert.throws(() => store.saveRule({ id: '2', name: 'Shops' }), /Fill in/);
  assert.throws(() => store.saveRule({ name: 'No id', query: 'x' }), /no id/);

  store.saveRule({ id: '1', enabled: false, lastRunAt: 5, lastRunCount: 3 });
  assert.deepEqual(
    (({ name, query, enabled, lastRunCount }) => ({ name, query, enabled, lastRunCount }))(store.getRules()[0]),
    { name: 'Banks', query: 'acmebank;shopco', enabled: false, lastRunCount: 3 }
  );
  store.saveRule({ id: '1', name: 'Banks' }); // renaming to its own name is fine
  assert.deepEqual(store.deleteRule('1'), []);
});

test('env store: parse, load without overriding, save in place', () => {
  assert.deepEqual(parseEnv('# c\nA=1\n B = two words \nexport C="quoted"\nD=\'x\'\n\nbad line\nE=a=b'), {
    A: '1', B: 'two words', C: 'quoted', D: 'x', E: 'a=b',
  });

  const file = path.join(tmpDir(), '.env');
  fs.writeFileSync(file, '# mine\nMAIL_READER_GOOGLE_CLIENT_ID=old-id\nOTHER=keep\n');
  const env = { MAIL_READER_MICROSOFT_CLIENT_ID: 'from-real-env' };
  const store = createEnvStore({ filePath: file, env });
  store.load();
  assert.equal(env.MAIL_READER_GOOGLE_CLIENT_ID, 'old-id');
  assert.equal(env.OTHER, 'keep');

  store.saveConfig({ googleClientId: ' new-id\n', googleClientSecret: 'GOCSPX-x\r\nINJECTED=1', microsoftClientId: '' });
  const written = fs.readFileSync(file, 'utf-8');
  assert.equal(written, '# mine\nMAIL_READER_GOOGLE_CLIENT_ID=new-id\nOTHER=keep\nMAIL_READER_GOOGLE_CLIENT_SECRET=GOCSPX-xINJECTED=1\nMAIL_READER_MICROSOFT_CLIENT_ID=\n');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(store.getConfig(), { googleClientId: 'new-id', googleClientSecret: 'GOCSPX-xINJECTED=1', microsoftClientId: '' });

  const fresh = path.join(tmpDir(), '.env');
  createEnvStore({ filePath: fresh, env: {} }).saveConfig({ googleClientId: 'a' });
  assert.match(fs.readFileSync(fresh, 'utf-8'), /^# Mail Reader OAuth configuration[\s\S]*\nMAIL_READER_GOOGLE_CLIENT_ID=a\n$/);
});
