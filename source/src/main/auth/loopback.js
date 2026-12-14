// The local half of the OAuth sign-in: a one-shot HTTP server on the loopback
// interface that receives the provider's redirect and hands the authorization
// code back to the app.

const http = require('http');
const crypto = require('crypto');
const { escapeHtml } = require('../util/text');

const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000;

// One pending sign-in per port. Starting another one cancels the first —
// otherwise giving up on a sign-in (closing the browser tab) left the port
// taken and every later attempt failed with EADDRINUSE.
const pending = new Map();

function page(title, message) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Mail Reader</title>
<style>
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #08090d;
         color: #eef1f6; font-family: system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif; }
  main { max-width: 420px; padding: 32px; text-align: center; }
  h1 { font-size: 20px; margin: 0 0 12px; }
  p { color: #9aa5b5; font-size: 14px; line-height: 1.5; margin: 0; }
</style></head><body><main><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p></main></body></html>`;
}

function listen(server, port, host) {
  return new Promise((resolve, reject) => {
    const onError = (err) => reject(err);
    server.once('error', onError);
    server.listen(port, host, () => {
      server.removeListener('error', onError);
      resolve();
    });
  });
}

// Resolves once the server is listening, with:
//   result  — a promise for the authorization code
//   cancel  — closes the server and rejects `result`
// `state` is the anti-forgery value sent to the provider; a redirect that
// doesn't bring it back is refused.
async function startRedirectListener({ port, path = '/oauth2callback', state, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  pending.get(port)?.cancel(new Error('Sign-in cancelled: a new attempt was started.'));

  let settle;
  const result = new Promise((resolve, reject) => {
    settle = { resolve, reject };
  });
  // The caller may not be listening yet when a cancel lands.
  result.catch(() => {});

  const servers = [];
  let done = false;
  let timer = null;

  const finish = (fn, value) => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    if (pending.get(port)?.cancel === cancel) pending.delete(port);
    for (const server of servers) {
      server.close();
      server.closeAllConnections?.();
    }
    fn(value);
  };
  const cancel = (reason) => finish(settle.reject, reason || new Error('Sign-in cancelled.'));

  const handler = (req, res) => {
    const url = new URL(req.url, `http://localhost:${port}`);
    if (url.pathname !== path) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }

    const send = (status, title, message) => {
      res.writeHead(status, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'",
        Connection: 'close',
      });
      res.end(page(title, message));
    };

    const error = url.searchParams.get('error');
    const code = url.searchParams.get('code');
    const returnedState = url.searchParams.get('state') || '';

    if (error) {
      const description = url.searchParams.get('error_description') || error;
      send(400, 'Authorization not completed', description);
      finish(settle.reject, new Error(error === 'access_denied' ? 'Authorization denied.' : `Authorization failed: ${description}`));
      return;
    }
    const stateMatches =
      returnedState.length === state.length &&
      crypto.timingSafeEqual(Buffer.from(returnedState), Buffer.from(state));
    if (!code || !stateMatches) {
      // Not the redirect we are waiting for: answer, but keep waiting.
      send(400, 'Invalid request', 'This sign-in link is not valid. Go back to Mail Reader and try again.');
      return;
    }

    send(200, 'Authorization complete', 'You can close this tab and go back to Mail Reader.');
    finish(settle.resolve, code);
  };

  // "localhost" may reach the machine over IPv4 or IPv6 depending on the
  // browser, so both loopback addresses listen. IPv6 can be disabled on the
  // machine — that one is allowed to fail.
  try {
    const v4 = http.createServer(handler);
    await listen(v4, port, '127.0.0.1');
    servers.push(v4);
  } catch (err) {
    throw new Error(
      err.code === 'EADDRINUSE'
        ? `Port ${port} is in use by another program, so the sign-in can't be received. Close it and try again.`
        : `Could not start the local sign-in listener: ${err.message}`
    );
  }
  try {
    const v6 = http.createServer(handler);
    await listen(v6, port, '::1');
    servers.push(v6);
  } catch {}

  timer = setTimeout(() => cancel(new Error('Sign-in timed out. Try again.')), timeoutMs);
  timer.unref?.();
  pending.set(port, { cancel });

  return { result, cancel };
}

function createPkce() {
  const verifier = crypto.randomBytes(48).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

function createState() {
  return crypto.randomBytes(24).toString('base64url');
}

module.exports = { startRedirectListener, createPkce, createState };
