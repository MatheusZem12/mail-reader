// A stand-in for global fetch that routes requests to in-memory fake servers
// by origin. Anything aimed at an origin with no fake fails loudly: a test
// must never reach the real network.

function createFakeFetch(routes) {
  const calls = [];

  async function fakeFetch(input, init = {}) {
    const url = new URL(typeof input === 'string' ? input : input.url);
    const method = (init.method || 'GET').toUpperCase();
    const headers = new Headers(init.headers || {});
    const body = init.body == null ? '' : String(init.body);
    calls.push({ method, url: url.href, body });

    const handler = routes[url.origin];
    if (!handler) throw new TypeError(`fake fetch: no route for ${url.origin}`);

    const result = await handler({ method, url, headers, body });
    const status = result.status ?? 200;
    const responseHeaders = { ...(result.headers || {}) };
    let payload = result.body;
    if (payload !== undefined && payload !== null && !Buffer.isBuffer(payload) && typeof payload !== 'string') {
      payload = JSON.stringify(payload);
      responseHeaders['content-type'] = 'application/json';
    }
    // Statuses with no body must not be given one.
    const empty = status === 204 || status === 202 || payload === undefined || payload === null;
    return new Response(empty ? null : payload, { status, headers: responseHeaders });
  }

  fakeFetch.calls = calls;
  fakeFetch.count = (pattern) => calls.filter((c) => pattern.test(`${c.method} ${c.url}`)).length;
  fakeFetch.reset = () => {
    calls.length = 0;
  };
  return fakeFetch;
}

module.exports = { createFakeFetch };
