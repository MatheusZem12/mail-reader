const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('net');

const { startRedirectListener, createPkce, createState } = require('../../src/main/auth/loopback');
const googleAuth = require('../../src/main/auth/google-auth');
const microsoftAuth = require('../../src/main/auth/microsoft-auth');
const { createFakeFetch } = require('../fakes/fake-fetch');

// The redirect listener binds real loopback ports; the "browser" below reaches
// it with the real fetch, while the token endpoints are faked.
const realFetch = globalThis.fetch;

function freePort() {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

test('pkce and state are well formed', () => {
  const { verifier, challenge } = createPkce();
  assert.match(verifier, /^[A-Za-z0-9_-]{43,128}$/);
  assert.match(challenge, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(createState(), createState());
});

test('the listener returns the code only for the right state and path', async () => {
  const port = await freePort();
  const listener = await startRedirectListener({ port, state: 'good-state' });

  assert.equal((await realFetch(`http://127.0.0.1:${port}/favicon.ico`)).status, 404);
  const wrong = await realFetch(`http://127.0.0.1:${port}/oauth2callback?code=stolen&state=bad-state!`);
  assert.equal(wrong.status, 400);
  const missing = await realFetch(`http://127.0.0.1:${port}/oauth2callback?state=good-state`);
  assert.equal(missing.status, 400);

  const ok = await realFetch(`http://127.0.0.1:${port}/oauth2callback?code=the-code&state=good-state`);
  assert.equal(ok.status, 200);
  assert.match(await ok.text(), /Authorization complete/);
  assert.equal(await listener.result, 'the-code');

  // The port is free again.
  const again = await startRedirectListener({ port, state: 's' });
  again.cancel();
  await assert.rejects(again.result, /cancelled/);
});

test('a provider error is reported, with its text escaped on the page', async () => {
  const port = await freePort();
  const listener = await startRedirectListener({ port, state: 's' });
  const res = await realFetch(`http://127.0.0.1:${port}/oauth2callback?error=server_error&error_description=${encodeURIComponent('<script>alert(1)</script>')}`);
  const html = await res.text();
  assert.doesNotMatch(html, /<script>/);
  assert.match(html, /&lt;script&gt;/);
  await assert.rejects(listener.result, /Authorization failed/);

  const denied = await startRedirectListener({ port, state: 's' });
  await realFetch(`http://127.0.0.1:${port}/oauth2callback?error=access_denied`);
  await assert.rejects(denied.result, /Authorization denied/);
});

test('a new sign-in cancels the one left pending, and a stale one times out', async () => {
  const port = await freePort();
  const first = await startRedirectListener({ port, state: 'a' });
  const second = await startRedirectListener({ port, state: 'b' });
  await assert.rejects(first.result, /new attempt/);
  second.cancel();
  await assert.rejects(second.result, /cancelled/);

  const stale = await startRedirectListener({ port, state: 'c', timeoutMs: 20 });
  await assert.rejects(stale.result, /timed out/);
});

test('a port taken by another program gives a clear error', async () => {
  const blocker = net.createServer();
  await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));
  const { port } = blocker.address();
  await assert.rejects(startRedirectListener({ port, state: 's' }), /in use by another program/);
  blocker.close();
});

// Plays the browser: follows the authorization URL straight to the redirect.
function browserThatApproves(capture) {
  return async (authUrl) => {
    const url = new URL(authUrl);
    capture.url = url;
    const redirect = new URL(url.searchParams.get('redirect_uri'));
    redirect.searchParams.set('code', 'auth-code');
    redirect.searchParams.set('state', url.searchParams.get('state'));
    await realFetch(redirect.href.replace('localhost', '127.0.0.1'));
  };
}

test('google: full sign-in and refresh', async (t) => {
  process.env.MAIL_READER_GOOGLE_CLIENT_ID = 'cid.apps.googleusercontent.com';
  process.env.MAIL_READER_GOOGLE_CLIENT_SECRET = 'GOCSPX-test';
  const tokenRequests = [];
  globalThis.fetch = createFakeFetch({
    'https://oauth2.googleapis.com': ({ body }) => {
      const form = Object.fromEntries(new URLSearchParams(body));
      tokenRequests.push(form);
      if (form.grant_type === 'refresh_token' && form.refresh_token === 'dead') {
        return { status: 400, body: { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' } };
      }
      return { body: { access_token: `at-${tokenRequests.length}`, expires_in: 3599, refresh_token: form.grant_type === 'authorization_code' ? 'rt-1' : undefined } };
    },
    'https://gmail.googleapis.com': ({ headers }) => {
      assert.equal(headers.get('authorization'), 'Bearer at-1');
      return { body: { emailAddress: 'Me@Gmail.com' } };
    },
  });
  t.after(() => { globalThis.fetch = realFetch; });

  const capture = {};
  const account = await googleAuth.startAuthFlow({ openExternal: browserThatApproves(capture) });

  const auth = capture.url.searchParams;
  assert.equal(capture.url.origin + capture.url.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
  assert.equal(auth.get('scope'), 'https://mail.google.com/');
  assert.equal(auth.get('access_type'), 'offline');
  assert.equal(auth.get('code_challenge_method'), 'S256');
  assert.match(auth.get('prompt'), /consent/);
  assert.equal(auth.get('redirect_uri'), 'http://localhost:42813/oauth2callback');

  assert.deepEqual(
    (({ grant_type, code, client_id, client_secret, redirect_uri }) => ({ grant_type, code, client_id, client_secret, redirect_uri }))(tokenRequests[0]),
    { grant_type: 'authorization_code', code: 'auth-code', client_id: 'cid.apps.googleusercontent.com', client_secret: 'GOCSPX-test', redirect_uri: 'http://localhost:42813/oauth2callback' }
  );
  assert.ok(tokenRequests[0].code_verifier.length >= 43);

  assert.equal(account.id, 'google-me@gmail.com');
  assert.equal(account.email, 'me@gmail.com');
  assert.equal(account.accessToken, 'at-1');
  assert.equal(account.refreshToken, 'rt-1');
  assert.ok(account.expiresAt > Date.now() + 3500 * 1000);

  const refreshed = await googleAuth.refreshAccessToken({ refreshToken: 'rt-1' });
  assert.equal(refreshed.accessToken, 'at-2');
  assert.equal(refreshed.refreshToken, undefined);
  await assert.rejects(googleAuth.refreshAccessToken({ refreshToken: 'dead' }), /invalid_grant/);
  await assert.rejects(googleAuth.refreshAccessToken({}), /reconnect the account/);
});

test('google: not configured', async () => {
  const saved = process.env.MAIL_READER_GOOGLE_CLIENT_SECRET;
  process.env.MAIL_READER_GOOGLE_CLIENT_SECRET = '';
  await assert.rejects(googleAuth.startAuthFlow({ openExternal: async () => {} }), /not configured/);
  process.env.MAIL_READER_GOOGLE_CLIENT_SECRET = saved;
});

test('microsoft: full sign-in and a rotating refresh token', async (t) => {
  process.env.MAIL_READER_MICROSOFT_CLIENT_ID = '11111111-2222-3333-4444-555555555555';
  const tokenRequests = [];
  globalThis.fetch = createFakeFetch({
    'https://login.microsoftonline.com': ({ url, body }) => {
      assert.equal(url.pathname, '/common/oauth2/v2.0/token');
      const form = Object.fromEntries(new URLSearchParams(body));
      tokenRequests.push(form);
      return { body: { access_token: `at-${tokenRequests.length}`, refresh_token: `rt-${tokenRequests.length}`, expires_in: 3600 } };
    },
    'https://graph.microsoft.com': () => ({ body: { id: 'user-42', displayName: 'Me', mail: null, userPrincipalName: 'Me@Outlook.com' } }),
  });
  t.after(() => { globalThis.fetch = realFetch; });

  const capture = {};
  const account = await microsoftAuth.startAuthFlow({ openExternal: browserThatApproves(capture) });
  const auth = capture.url.searchParams;
  assert.equal(capture.url.pathname, '/common/oauth2/v2.0/authorize');
  assert.match(auth.get('scope'), /offline_access/);
  assert.match(auth.get('scope'), /Mail\.Send/);
  assert.match(auth.get('scope'), /Mail\.ReadWrite/);
  assert.equal(auth.get('redirect_uri'), 'http://localhost:42814/oauth2callback');
  assert.equal(tokenRequests[0].client_secret, undefined, 'a public client sends no secret');
  assert.ok(tokenRequests[0].code_verifier);

  assert.deepEqual(
    (({ id, email, name, accessToken, refreshToken }) => ({ id, email, name, accessToken, refreshToken }))(account),
    { id: 'microsoft-user-42', email: 'me@outlook.com', name: 'Me', accessToken: 'at-1', refreshToken: 'rt-1' }
  );

  const refreshed = await microsoftAuth.refreshAccessToken({ refreshToken: 'rt-1' });
  assert.equal(refreshed.refreshToken, 'rt-2');
  assert.equal(tokenRequests[1].grant_type, 'refresh_token');

  // An account saved by a version that kept no refresh token.
  await assert.rejects(microsoftAuth.refreshAccessToken({ refreshToken: undefined }), /session expired, reconnect/);
});

test('a browser that cannot be opened fails the sign-in at once', async () => {
  await assert.rejects(
    microsoftAuth.startAuthFlow({ openExternal: async () => { throw new Error('no browser'); } }),
    /Could not open the browser/
  );
});
