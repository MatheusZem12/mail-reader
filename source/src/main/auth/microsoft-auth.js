// Microsoft sign-in: the OAuth 2.0 authorization-code flow for a public client
// (no secret), with PKCE and a loopback redirect, against the Microsoft
// identity platform — no SDK.
//
// The refresh token is stored (encrypted) like Google's. Earlier versions kept
// the session only in an in-memory library cache, so an Outlook account stopped
// working an hour after every restart; accounts saved back then have no refresh
// token and are asked to reconnect once.

const oauthConfig = require('./oauth-config');
const { startRedirectListener, createPkce, createState } = require('./loopback');
const { request, formBody, queryString } = require('../util/http');

const AUTHORITY = 'https://login.microsoftonline.com/common/oauth2/v2.0';
const PROFILE_URL = 'https://graph.microsoft.com/v1.0/me?$select=id,displayName,mail,userPrincipalName';

const SCOPE = 'offline_access User.Read Mail.ReadWrite Mail.Send';
const REDIRECT_PORT = 42814;
const REDIRECT_URI = `http://localhost:${REDIRECT_PORT}/oauth2callback`;

function getClientId() {
  const clientId = oauthConfig.getClientId('microsoft');
  if (!clientId) {
    throw new Error('Microsoft OAuth is not configured. Open "Set up OAuth" and paste your Application (client) ID.');
  }
  return clientId;
}

function tokenRequest(params) {
  return request(`${AUTHORITY}/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: formBody(params),
    idempotent: true,
  });
}

function expiresAtFrom(expiresIn) {
  return Date.now() + (Number(expiresIn) || 3600) * 1000;
}

async function startAuthFlow({ openExternal }) {
  const clientId = getClientId();
  const { verifier, challenge } = createPkce();
  const state = createState();

  const listener = await startRedirectListener({ port: REDIRECT_PORT, state });

  const authUrl = `${AUTHORITY}/authorize` + queryString({
    client_id: clientId,
    response_type: 'code',
    redirect_uri: REDIRECT_URI,
    response_mode: 'query',
    scope: SCOPE,
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    prompt: 'select_account',
  });

  try {
    await openExternal(authUrl);
  } catch (err) {
    listener.cancel(new Error('Could not open the browser for the sign-in.'));
  }

  const code = await listener.result;
  const tokens = await tokenRequest({
    grant_type: 'authorization_code',
    client_id: clientId,
    code,
    redirect_uri: REDIRECT_URI,
    code_verifier: verifier,
    scope: SCOPE,
  });

  if (!tokens?.access_token) throw new Error('Microsoft returned no access token.');
  if (!tokens.refresh_token) {
    throw new Error('Microsoft returned no refresh token. Check that the app registration allows "offline_access".');
  }

  const profile = await request(PROFILE_URL, {
    headers: { Authorization: `Bearer ${tokens.access_token}` },
  });
  const email = String(profile?.mail || profile?.userPrincipalName || '').toLowerCase();
  if (!profile?.id || !email) throw new Error('Could not read the address of this Outlook account.');

  return {
    id: `microsoft-${profile.id}`,
    provider: 'microsoft',
    email,
    name: profile.displayName || email,
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token,
    expiresAt: expiresAtFrom(tokens.expires_in),
  };
}

// Microsoft rotates the refresh token on every use: the one that comes back
// replaces the stored one.
async function refreshAccessToken(account) {
  if (!account.refreshToken) {
    throw new Error('Outlook session expired, reconnect the account');
  }
  const tokens = await tokenRequest({
    grant_type: 'refresh_token',
    client_id: getClientId(),
    refresh_token: account.refreshToken,
    scope: SCOPE,
  });
  if (!tokens?.access_token) throw new Error('Microsoft returned no access token.');
  return {
    accessToken: tokens.access_token,
    expiresAt: expiresAtFrom(tokens.expires_in),
    refreshToken: tokens.refresh_token || undefined,
  };
}

module.exports = { startAuthFlow, refreshAccessToken, REDIRECT_URI, SCOPE };
