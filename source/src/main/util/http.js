// A thin wrapper around fetch for the Gmail, Microsoft Graph and OAuth token
// endpoints: timeout, retries with backoff and one error shape for all three.
// No SDK is involved — the app only talks to a handful of REST endpoints.

const DEFAULT_TIMEOUT_MS = 30000;
const MAX_RETRY_WAIT_MS = 20000;

class ApiError extends Error {
  constructor(message, { status = 0, code = '', body = '' } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// The three services describe an error in three ways:
//   Google API   { error: { message, status, errors: [{ reason }] } }
//   OAuth token  { error: 'invalid_grant', error_description: '...' }
//   Graph        { error: { code, message } }
function describeError(status, text) {
  let code = '';
  let message = '';
  try {
    const data = JSON.parse(text);
    if (typeof data.error === 'string') {
      code = data.error;
      message = data.error_description ? `${data.error}: ${data.error_description}` : data.error;
    } else if (data.error) {
      // Google's `code` is just the HTTP status; the useful part is the reason.
      const graphCode = typeof data.error.code === 'string' ? data.error.code : '';
      code = data.error.errors?.[0]?.reason || graphCode || data.error.status || '';
      message = data.error.message || '';
    }
  } catch {
    message = String(text || '').slice(0, 300);
  }
  return {
    code: String(code || ''),
    message: (message || `HTTP ${status}`).split('\r\n')[0].trim(),
  };
}

function isRetryableStatus(status, code) {
  if (status === 429 || status === 503) return true;
  // Gmail reports its per-user rate limit as a 403 with one of these reasons.
  if (status === 403 && /rateLimitExceeded|userRateLimitExceeded/i.test(code)) return true;
  return false;
}

function retryDelay(attempt, retryAfterHeader) {
  const retryAfter = Number(retryAfterHeader);
  if (Number.isFinite(retryAfter) && retryAfter > 0) {
    return Math.min(retryAfter * 1000, MAX_RETRY_WAIT_MS);
  }
  const base = 600 * 2 ** attempt;
  return Math.min(base + Math.random() * 400, MAX_RETRY_WAIT_MS);
}

function networkErrorMessage(err) {
  if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
    return 'Network error: the server took too long to answer';
  }
  const cause = err?.cause?.code || err?.cause?.message || err?.message || 'unknown';
  return `Network error: no connection to the server (${cause})`;
}

// `idempotent` says whether repeating the request after a failure whose outcome
// is unknown (timeout, dropped connection, 5xx) is safe. It defaults to true
// for everything but POST — a POST is only repeated when the server refused it
// outright (429/503), never when it may have been carried out (think "send").
async function request(url, options = {}) {
  const {
    method = 'GET',
    headers = {},
    body,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    retries = 3,
    responseType = 'json',
    idempotent = method !== 'POST',
  } = options;

  for (let attempt = 0; ; attempt++) {
    let response;
    try {
      response = await fetch(url, { method, headers, body, signal: AbortSignal.timeout(timeoutMs) });
    } catch (err) {
      if (idempotent && attempt < retries) {
        await sleep(retryDelay(attempt));
        continue;
      }
      throw new ApiError(networkErrorMessage(err), { code: 'NETWORK' });
    }

    if (response.ok) {
      if (responseType === 'buffer') return Buffer.from(await response.arrayBuffer());
      const text = await response.text();
      if (responseType === 'text') return text;
      if (!text) return null;
      try {
        return JSON.parse(text);
      } catch {
        return text;
      }
    }

    const text = await response.text().catch(() => '');
    const { code, message } = describeError(response.status, text);
    const retryable =
      isRetryableStatus(response.status, code) || (idempotent && response.status >= 500);
    if (retryable && attempt < retries) {
      await sleep(retryDelay(attempt, response.headers.get('retry-after')));
      continue;
    }
    throw new ApiError(message, { status: response.status, code, body: text.slice(0, 2000) });
  }
}

function formBody(params) {
  const form = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') form.set(key, String(value));
  }
  return form.toString();
}

// Builds a query string; an array value repeats the key (Gmail's
// metadataHeaders=A&metadataHeaders=B).
function queryString(params = {}) {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '' || value === false) continue;
    if (Array.isArray(value)) value.forEach((v) => search.append(key, String(v)));
    else search.append(key, String(value));
  }
  const text = search.toString();
  return text ? `?${text}` : '';
}

module.exports = { ApiError, request, formBody, queryString, describeError };
