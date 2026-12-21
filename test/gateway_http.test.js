const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const http = require('node:http');
const { gzipSync } = require('node:zlib');
const { tempDir } = require('./helpers');
const { getAccountStatus } = require('../dist/account_status_store');
const { AccountPool } = require('../dist/gateway/account_pool');
const { resolveGatewayConfig } = require('../dist/gateway/gateway_config');
const { startGatewayServer } = require('../dist/gateway/server');

function closeAfter(t, server) {
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
}

async function fixture(t, handler, options = {}) {
  const dir = tempDir(t);
  const upstream = http.createServer(handler);
  closeAfter(t, upstream);
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const pool = new AccountPool(dir, [{
    name: 'fixture', accountDir: dir, tokens: {}, cooldownUntilMs: 0, consecutiveFailures: 0
  }]);
  const config = resolveGatewayConfig({
    baseUrl: 'http://127.0.0.1:' + upstream.address().port + '/api',
    overrideAuth: false, upstreamMaxRetries: 0, ...options
  });
  const gateway = startGatewayServer(pool, { ...config, port: 0 });
  closeAfter(t, gateway);
  await once(gateway, 'listening');
  const base = 'http://127.0.0.1:' + gateway.address().port;
  const request = (route, opts) => fetch(base + route, { signal: AbortSignal.timeout(5000), ...opts });
  return { dir, base, request };
}

test('streaming preserves decoded bytes and discards stale transport headers', async (t) => {
  const expected = 'a large response\n'.repeat(32768);
  const compressed = gzipSync(expected);
  let url;
  const { request } = await fixture(t, (req, res) => {
    url = req.url;
    res.writeHead(200, {
      'content-encoding': 'gzip', 'content-length': compressed.length,
      'content-type': 'text/plain', connection: 'x-local', 'x-local': 'local'
    });
    res.end(compressed);
  });
  const response = await request('/status?q=1');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-local'), null);
  assert.equal(response.headers.get('content-encoding'), null);
  assert.equal(response.headers.get('content-length'), null);
  assert.equal((await response.text()) === expected, true);
  assert.equal(url, '/api/status?q=1');
});

test('limits apply before forwarding both fixed and chunked bodies', async (t) => {
  let received = 0;
  const { base, request } = await fixture(t, (req, res) => {
    received++;
    req.pipe(res);
  }, { maxRequestBytes: 4 });
  const fixed = await request('/data', { method: 'POST', body: '12345' });
  assert.equal(fixed.status, 413);
  assert.deepEqual(await fixed.json(), { error: 'request_too_large' });
  const chunked = await new Promise((resolve, reject) => {
    const req = http.request(base + '/data', { method: 'POST', signal: AbortSignal.timeout(5000) }, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on('error', reject);
    req.write('123');
    req.end('45');
  });
  assert.equal(chunked, 413);
  assert.equal(received, 0);
  const ok = await request('/data', { method: 'POST', body: '1234' });
  assert.equal(await ok.text(), '1234');
  assert.equal(received, 1);
});

test('a disconnect cancels a stalled stream without recording success', { timeout: 8000 }, async (t) => {
  let close;
  const disconnected = new Promise((resolve) => { close = resolve; });
  const { dir, request } = await fixture(t, (req, res) => {
    res.once('close', close);
    res.write('first chunk\n');
  });
  const controller = new AbortController();
  const response = await request('/events', { signal: controller.signal });
  const reader = response.body.getReader();
  assert.equal((await reader.read()).done, false);
  controller.abort();
  await disconnected;
  assert.equal(getAccountStatus(dir, 'fixture')?.lastSuccessAtMs, undefined);
});

test('the request deadline covers a stalled upstream error body', { timeout: 8000 }, async (t) => {
  const { request } = await fixture(t, (req, res) => {
    res.writeHead(500);
    res.write('partial');
  }, { requestTimeoutMs: 1000 });
  const response = await request('/timeout');
  assert.equal(response.status, 504);
  assert.deepEqual(await response.json(), { error: 'gateway_timeout' });
});

test('redirects are not followed and private request values stay out of diagnostics', async (t) => {
  let received = 0;
  const { request } = await fixture(t, (req, res) => {
    received++;
    res.writeHead(307, { location: '/other' });
    res.end();
  });
  const original = process.stdout.write;
  const previousDebug = process.env.CAO_DEBUG_HEADERS;
  let log = '';
  try {
    process.env.CAO_DEBUG_HEADERS = '1';
    process.stdout.write = function (chunk, ...args) {
      if (!String(chunk).startsWith('Gateway')) return original.call(this, chunk, ...args);
      log += chunk;
      return true;
    };
    const response = await request('/private-path?q=private-query', {
      method: 'POST', body: 'private-body', headers: { 'x-openai-example': 'private-value' }
    });
    assert.equal(response.status, 502);
    assert.deepEqual(await response.json(), { error: 'upstream_redirect' });
  } finally {
    process.stdout.write = original;
    if (previousDebug === undefined) delete process.env.CAO_DEBUG_HEADERS;
    else process.env.CAO_DEBUG_HEADERS = previousDebug;
  }
  assert.equal(received, 1);
  assert.match(log, /x-openai-example/);
  assert.doesNotMatch(log, /private-/);
});

test('passthrough errors are returned once without penalizing a local account', async (t) => {
  let received = 0;
  const { request, dir } = await fixture(t, (req, res) => {
    received++;
    res.writeHead(401);
    res.end('private error detail');
  });
  const response = await request('/resource');
  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: 'upstream_auth_failed' });
  assert.equal(received, 1);
  assert.equal(getAccountStatus(dir, 'fixture')?.cooldownUntilMs, undefined);
});

test('empty responses and transient upstream failures produce valid final responses', async (t) => {
  let requests = 0;
  const { request } = await fixture(t, (req, res) => {
    res.writeHead(++requests === 1 ? 503 : 204);
    res.end();
  }, { upstreamMaxRetries: 1, upstreamRetryBaseMs: 0 });
  const response = await request('/status');
  assert.equal(response.status, 204);
  assert.equal(await response.text(), '');
  assert.equal(requests, 2);
});

test('a transient failure never replays a write request', async (t) => {
  const methods = [];
  const { request } = await fixture(t, (req, res) => {
    methods.push(req.method);
    req.resume();
    res.writeHead(503);
    res.end('temporarily unavailable');
  }, { upstreamMaxRetries: 2, upstreamRetryBaseMs: 0 });
  for (const method of ['POST', 'PATCH', 'PUT', 'DELETE']) {
    const response = await request('/write', { method, body: 'value' });
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: 'temporarily unavailable' });
  }
  assert.deepEqual(methods, ['POST', 'PATCH', 'PUT', 'DELETE']);
});

test('a dropped connection after accepting a POST does not cause a replay', async (t) => {
  let received = 0;
  const { request } = await fixture(t, (req) => {
    req.once('end', () => {
      received++;
      req.socket.destroy();
    });
    req.resume();
  }, { upstreamMaxRetries: 2, upstreamRetryBaseMs: 0 });
  const response = await request('/write', { method: 'POST', body: 'value' });
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), { error: 'gateway_fetch_error' });
  assert.equal(received, 1);
});

test('Retry-After is returned to the caller without an immediate retry', async (t) => {
  let received = 0;
  const { request } = await fixture(t, (req, res) => {
    received++;
    res.writeHead(req.url.endsWith('/busy') ? 503 : 429, { 'retry-after': '60' });
    res.end('later');
  }, { upstreamMaxRetries: 2, upstreamRetryBaseMs: 0 });
  for (const [route, status] of [['/busy', 503], ['/limited', 429]]) {
    const response = await request(route);
    assert.equal(response.status, status);
    assert.equal(response.headers.get('retry-after'), '60');
    assert.deepEqual(await response.json(), { error: 'later' });
  }
  assert.equal(received, 2);
});

test('passthrough traffic leaves local attempts, successes and failures untouched', async (t) => {
  const { updateAccountStatus } = require('../dist/account_status_store');
  const { request, dir } = await fixture(t, (req, res) => {
    res.writeHead(req.url.endsWith('/ok') ? 200 : 403);
    res.end('response');
  });
  const before = updateAccountStatus(dir, 'fixture', () => ({
    lastAttemptAtMs: 100, lastSuccessAtMs: 50, lastError: 'prior', consecutiveFailures: 4
  }));
  for (const [route, status] of [['/ok', 200], ['/error', 403]]) {
    const response = await request(route);
    assert.equal(response.status, status);
    await response.text();
    assert.deepEqual(getAccountStatus(dir, 'fixture'), before);
  }
});

test('HEAD health probes stay local and 304 responses retain cache validators', async (t) => {
  const calls = [];
  const { request } = await fixture(t, (req, res) => {
    calls.push(req.url);
    res.writeHead(304, { etag: '"abc"', 'cache-control': 'max-age=120' });
    res.end();
  });
  const health = await request('/health', { method: 'HEAD' });
  assert.equal(health.status, 200);
  assert.equal(await health.text(), '');
  const response = await request('/cached', { headers: { 'if-none-match': '"abc"' } });
  assert.equal(response.status, 304);
  assert.equal(response.headers.get('etag'), '"abc"');
  assert.equal(response.headers.get('cache-control'), 'max-age=120');
  assert.equal(await response.text(), '');
  assert.deepEqual(calls, ['/api/cached']);
});

test('error bodies are bounded after decompression', async (t) => {
  const { request } = await fixture(t, (req, res) => {
    res.writeHead(400, { 'content-encoding': 'gzip' });
    res.end(gzipSync('x'.repeat(65537)));
  });
  const response = await request('/large-error');
  assert.equal(response.status, 400);
  const body = await response.text();
  assert.ok(body.length < 100);
  assert.deepEqual(JSON.parse(body), { error: 'upstream_error_body_too_large' });
});

test('an idle success stream is closed on both sides of the gateway', { timeout: 8000 }, async (t) => {
  let closed;
  const disconnected = new Promise((resolve) => { closed = resolve; });
  const { request } = await fixture(t, (req, res) => {
    res.once('close', closed);
    res.write('partial');
  }, { requestTimeoutMs: 1000 });
  const response = await request('/stalled');
  assert.equal(response.status, 200);
  await assert.rejects(response.text(), { name: 'TypeError' });
  await disconnected;
});

test('active streams can span more than one idle interval', { timeout: 8000 }, async (t) => {
  const { request } = await fixture(t, (req, res) => {
    res.write('first');
    const middle = setTimeout(() => res.write('middle'), 600);
    const last = setTimeout(() => res.end('last'), 1200);
    res.once('close', () => {
      clearTimeout(middle);
      clearTimeout(last);
    });
  }, { requestTimeoutMs: 1000 });
  const response = await request('/active');
  assert.equal(await response.text(), 'firstmiddlelast');
});

test('a GET request with a body is rejected before forwarding', async (t) => {
  let received = 0;
  const { base } = await fixture(t, (req, res) => {
    received++;
    res.end();
  });
  const status = await new Promise((resolve, reject) => {
    const request = http.request(base + '/unexpected', {
      method: 'GET', headers: { 'content-length': 1 }, signal: AbortSignal.timeout(5000)
    }, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    request.on('error', reject);
    request.end('x');
  });
  assert.equal(status, 400);
  assert.equal(received, 0);
});
