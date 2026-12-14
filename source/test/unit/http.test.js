const test = require('node:test');
const assert = require('node:assert/strict');
const { request, queryString, formBody, describeError, ApiError } = require('../../src/main/util/http');

function withFetch(impl, fn) {
  const original = globalThis.fetch;
  globalThis.fetch = impl;
  return fn().finally(() => {
    globalThis.fetch = original;
  });
}

const json = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers });

test('queryString repeats array keys and skips empties', () => {
  assert.equal(
    queryString({ q: 'in:inbox a b', metadataHeaders: ['From', 'To'], pageToken: undefined, flag: false, n: 0 }),
    '?q=in%3Ainbox+a+b&metadataHeaders=From&metadataHeaders=To&n=0'
  );
  assert.equal(queryString({}), '');
  assert.equal(formBody({ a: 'x y', b: '', c: undefined }), 'a=x+y');
});

test('describeError understands the three error shapes', () => {
  assert.deepEqual(
    describeError(403, JSON.stringify({ error: { code: 403, message: 'Rate limited', errors: [{ reason: 'userRateLimitExceeded' }] } })),
    { code: 'userRateLimitExceeded', message: 'Rate limited' }
  );
  assert.deepEqual(
    describeError(400, JSON.stringify({ error: 'invalid_grant', error_description: 'Token has been expired or revoked.' })),
    { code: 'invalid_grant', message: 'invalid_grant: Token has been expired or revoked.' }
  );
  assert.deepEqual(
    describeError(404, JSON.stringify({ error: { code: 'ErrorItemNotFound', message: 'Not found' } })),
    { code: 'ErrorItemNotFound', message: 'Not found' }
  );
  assert.equal(describeError(502, '<html>bad gateway</html>').message, '<html>bad gateway</html>');
  assert.equal(describeError(500, '').message, 'HTTP 500');
});

test('a 429 is retried, honoring Retry-After', async () => {
  let calls = 0;
  await withFetch(async () => {
    calls++;
    return calls < 3 ? json(429, { error: { message: 'slow down' } }, { 'retry-after': '0.01' }) : json(200, { ok: true });
  }, async () => {
    assert.deepEqual(await request('https://x.test/a'), { ok: true });
    assert.equal(calls, 3);
  });
});

test('a POST is not repeated when its outcome is unknown', async () => {
  let calls = 0;
  await withFetch(async () => {
    calls++;
    throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });
  }, async () => {
    await assert.rejects(
      request('https://x.test/send', { method: 'POST', body: '{}' }),
      (err) => err instanceof ApiError && err.code === 'NETWORK' && /^Network error/.test(err.message) && /ECONNRESET/.test(err.message)
    );
    assert.equal(calls, 1);
  });

  calls = 0;
  await withFetch(async () => {
    calls++;
    return json(500, { error: { message: 'boom' } });
  }, async () => {
    await assert.rejects(request('https://x.test/send', { method: 'POST', body: '{}' }), /boom/);
    assert.equal(calls, 1);
  });
});

test('a GET is retried on a network failure and on a 5xx', async () => {
  let calls = 0;
  await withFetch(async () => {
    calls++;
    if (calls === 1) throw new TypeError('fetch failed');
    if (calls === 2) return json(502, { error: { message: 'bad gateway' } });
    return json(200, { ok: 1 });
  }, async () => {
    assert.deepEqual(await request('https://x.test/a', { retries: 3 }), { ok: 1 });
    assert.equal(calls, 3);
  });
});

test('a 4xx is not retried and carries status and code', async () => {
  let calls = 0;
  await withFetch(async () => {
    calls++;
    return json(404, { error: { code: 'ErrorItemNotFound', message: 'gone' } });
  }, async () => {
    await assert.rejects(request('https://x.test/a'), (err) => err.status === 404 && err.code === 'ErrorItemNotFound' && err.message === 'gone');
    assert.equal(calls, 1);
  });
});

test('empty and binary responses', async () => {
  await withFetch(async () => new Response(null, { status: 204 }), async () => {
    assert.equal(await request('https://x.test/a', { method: 'DELETE' }), null);
  });
  await withFetch(async () => new Response(Buffer.from([1, 2, 3])), async () => {
    assert.deepEqual(await request('https://x.test/a', { responseType: 'buffer' }), Buffer.from([1, 2, 3]));
  });
});
