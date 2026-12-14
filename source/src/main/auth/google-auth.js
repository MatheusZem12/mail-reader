// Google sign-in: the OAuth 2.0 authorization-code flow for a "Desktop app"
// client, with PKCE and a loopback redirect. Talks to Google's endpoints
// directly — no SDK.

const oauthConfig = require('./oauth-config');
const { startRedirectListener, createPkce, createState } = require('./loopback');
const { request, formBody, queryString } = require('../util/http');

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const PROFILE_URL = 'https://gmail.googleapis.com/gmail/v1/users/me/profile';

// The full-mailbox scope: reading, moving, permanently deleting and sending.
const SCOPE = 'https://mail.google.com/';
const REDIRECT_PORT = 42813;
const REDIRECT_URI = `http://localhost:${REDIRECT_PORT}/oauth2callback`;

function getCredentials() {
  const clientId = oauthConfig.getClientId('google');
  const clientSecret = oauthConfig.getClientSecret('google');
  if (!clientId || !clientSecret) {
    throw new Error('Google OAuth is not configured. Open "Set up OAuth" and paste your Client ID and Client Secret.');
  }
  return { clientId, clientSecret };
}

function tokenRequest(params) {
  return request(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: formBody(params),
    // Exchanging a code or a refresh token twice is harmless.
    idempotent: true,
  });
}

function expiresAtFrom(expiresIn) {
  return Date.now() + (Number(expiresIn) || 3600) * 1000;
}

async function startAuthFlow({ openExternal }) {
  const { clientId, clientSecret } = getCredentials();
  const { verifier, challenge } = createPkce();
  const state = createState();

  const listener = await startRedirectListener({ port: REDIRECT_PORT, state });

  const authUrl = AUTH_URL + queryString({
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    response_type: 'code',
    scope: SCOPE,
    access_type: 'offline',
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    // Consent is asked every time on purpose: it is the only way Google always
    // returns a refresh token. Without it, reconnecting an account whose
    // authorization had expired silently kept the dead token.
    prompt: 'consent select_account',
  });

  try {
    await openExternal(authUrl);
  } catch (err) {
    listener.cancel(new Error('Could not open the browser for the sign-in.'));
  }

  const code = await listener.result;
  const tokens = await tokenRequest({
    grant_type: 'authorization_code',
    code,
    client_id: clientId,
    client_secret: clientSecret,
    redirect_uri: REDIRECT_URI,
    code_verifier: verifier,
  });

  if (!tokens?.access_token) throw new Error('Google returned no access token.');
  if (!tokens.refresh_token) {
    throw new Error('Google returned no refresh token. Try again and accept the consent screen.');
  }

  // The mail scope doesn't cover the userinfo endpoint, but it covers the
  // Gmail profile — which is where the account's address comes from.
  const profile = await request(PROFILE_URL, {
    headers: { Authorization: `Bearer ${tokens.access_token}` },
  });
  const email = String(profile?.emailAddress || '').toLowerCase();
  if (!email) throw new Error('Could not read the Gmail address of this account.');

  return {
    id: `google-${email}`,
    provider: 'google',
    email,
    name: email,
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token,
    expiresAt: expiresAtFrom(tokens.expires_in),
  };
}

// Returns { accessToken, expiresAt, refreshToken? } — Google normally keeps the
// same refresh token, but when it sends a new one it must replace the old.
async function refreshAccessToken(account) {
  if (!account.refreshToken) throw new Error('refresh token missing, reconnect the account');
  const { clientId, clientSecret } = getCredentials();
  const tokens = await tokenRequest({
    grant_type: 'refresh_token',
    refresh_token: account.refreshToken,
    client_id: clientId,
    client_secret: clientSecret,
  });
  if (!tokens?.access_token) throw new Error('Google returned no access token.');
  return {
    accessToken: tokens.access_token,
    expiresAt: expiresAtFrom(tokens.expires_in),
    refreshToken: tokens.refresh_token || undefined,
  };
}

module.exports = { startAuthFlow, refreshAccessToken, REDIRECT_URI };
