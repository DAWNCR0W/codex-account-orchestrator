const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { once } = require('node:events');
const { runCli, tempDir } = require('./helpers');
const { AccountPool } = require('../dist/gateway/account_pool');
const { makeClientConfig } = require('../dist/gateway/client_auth');
const { loadGatewayConfig, resolveGatewayConfig, validateBaseUrl } = require('../dist/gateway/gateway_config');
const { startGatewayServer } = require('../dist/gateway/server');

function remoteFixture(t, options = {}) {
  const dir = tempDir(t);
  const accountDir = path.join(dir, 'account');
  fs.mkdirSync(accountDir);
  fs.writeFileSync(path.join(accountDir, 'auth.json'), JSON.stringify({
    tokens: { access_token: 'upstream-token', refresh_token: 'refresh' }
  }));
  const upstreamAuthorizations = [];
  const upstream = http.createServer((req, res) => {
    upstreamAuthorizations.push(req.headers.authorization);
    req.resume();
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  });
  t.after(() => { upstream.closeAllConnections(); upstream.close(); });
  upstream.listen(0, '127.0.0.1');
  return once(upstream, 'listening').then(() => {
    const token = 'client-secret';
    const pool = new AccountPool(dir, [{
      name: 'account', accountDir,
      tokens: { accessToken: 'upstream-token', refreshToken: 'refresh' },
      cooldownUntilMs: 0, consecutiveFailures: 0
    }]);
    const config = resolveGatewayConfig({
      baseUrl: `http://127.0.0.1:${upstream.address().port}/api`,
      remote: true,
      bindAddress: '127.0.0.1',
      clients: [makeClientConfig('mac', token, ['127.0.0.1'])],
      overrideAuth: true,
      upstreamMaxRetries: 0,
      ...options
    });
    const gateway = startGatewayServer(pool, { ...config, port: 0 });
    t.after(() => { gateway.closeAllConnections(); gateway.close(); });
    return once(gateway, 'listening').then(() => ({
      dir,
      token,
      config,
      upstreamAuthorizations,
      request(route, init) {
        return fetch(`http://127.0.0.1:${gateway.address().port}${route}`, {
          signal: AbortSignal.timeout(5000), ...init
        });
      }
    }));
  });
}

test('remote configuration requires explicit private networking and clients', () => {
  const client = makeClientConfig('mac', 'secret', ['100.101.102.3']);
  const config = resolveGatewayConfig({
    remote: true,
    bindAddress: '100.101.102.4',
    clients: [client]
  });
  assert.equal(config.remote, true);
  assert.equal(config.clients[0].id, 'mac');
  assert.equal(validateBaseUrl('http://100.101.102.4:4319'), 'http://100.101.102.4:4319');
  assert.throws(() => resolveGatewayConfig({ bindAddress: '0.0.0.0' }), /loopback/);
  assert.throws(() => resolveGatewayConfig({
    remote: true, bindAddress: '8.8.8.8', clients: [client]
  }), /private network/);
  assert.throws(() => resolveGatewayConfig({ clients: [client] }), /explicit remote mode/);
  assert.throws(() => resolveGatewayConfig({
    remote: true, clients: [client], overrideAuth: false
  }), /Authorization override/);
  assert.throws(() => validateBaseUrl('http://8.8.8.8:4319'), /private-network HTTP/);
});

test('remote gateway authenticates clients and keeps upstream credentials separate', async (t) => {
  const f = await remoteFixture(t);
  const unauthorized = await f.request('/health');
  assert.equal(unauthorized.status, 401);
  assert.deepEqual(await unauthorized.json(), { error: 'unauthorized' });
  const wrong = await f.request('/health', { headers: { authorization: 'Bearer wrong' } });
  assert.equal(wrong.status, 401);
  const browser = await f.request('/health', {
    headers: { authorization: `Bearer ${f.token}`, origin: 'https://example.test' }
  });
  assert.equal(browser.status, 403);
  const healthy = await f.request('/health', { headers: { authorization: `Bearer ${f.token}` } });
  assert.equal(healthy.status, 200);
  assert.deepEqual(await healthy.json(), { status: 'ok' });
  const status = await f.request('/status', { headers: { authorization: `Bearer ${f.token}` } });
  assert.equal(status.status, 200);
  const statusBody = await status.json();
  assert.equal(statusBody.pid, process.pid);
  assert.equal(statusBody.transport, 'loopback');
  assert.equal(statusBody.remote, true);
  assert.ok(statusBody.totalRequests >= 1);
  assert.equal(statusBody.configurationValid, true);
  assert.equal(JSON.stringify(statusBody).includes(f.token), false);
  const ready = await f.request('/ready', { headers: { authorization: `Bearer ${f.token}` } });
  assert.equal(ready.status, 200);
  assert.deepEqual(await ready.json(), { status: 'ready' });

  const response = await f.request('/responses', {
    method: 'POST',
    headers: { authorization: `Bearer ${f.token}`, 'content-type': 'application/json' },
    body: '{}'
  });
  assert.equal(response.status, 200);
  assert.deepEqual(f.upstreamAuthorizations, ['Bearer upstream-token']);
});

test('remote client IP restrictions and forwarded headers are enforced', async (t) => {
  const restricted = await remoteFixture(t, {
    clients: [makeClientConfig('mac', 'client-secret', ['127.0.0.2'])]
  });
  const denied = await restricted.request('/health', { headers: { authorization: 'Bearer client-secret' } });
  assert.equal(denied.status, 403);

  const forwarded = await remoteFixture(t, {
    trustForwardedFor: true,
    clients: [makeClientConfig('mac', 'client-secret', ['100.101.102.3'])]
  });
  const allowed = await forwarded.request('/health', {
    headers: { authorization: 'Bearer client-secret', 'x-forwarded-for': '100.101.102.3' }
  });
  assert.equal(allowed.status, 200);
  const invalid = await forwarded.request('/health', {
    headers: { authorization: 'Bearer client-secret', 'x-forwarded-for': 'not-an-ip' }
  });
  assert.equal(invalid.status, 403);
});

test('client credentials are stored as owner-only files and hashes', (t) => {
  const dir = tempDir(t);
  const added = runCli(dir, ['gateway', 'auth', 'add', 'mac', '--ips', '127.0.0.1']);
  assert.equal(added.status, 0, added.stderr);
  const config = loadGatewayConfig(dir);
  assert.equal(config.remote, true);
  assert.equal(config.clients.length, 1);
  assert.match(config.clients[0].tokenHash, /^[a-f0-9]{64}$/);
  const tokenFile = path.join(dir, 'clients', 'mac.key');
  const token = fs.readFileSync(tokenFile, 'utf8').trim();
  assert.equal(added.stdout.includes(token), false);
  assert.equal(fs.statSync(tokenFile).mode & 0o077, 0);
  const listed = runCli(dir, ['gateway', 'auth', 'list']);
  assert.equal(listed.status, 0, listed.stderr);
  assert.doesNotMatch(listed.stdout, new RegExp(token));
  assert.doesNotMatch(listed.stdout, new RegExp(config.clients[0].tokenHash));
  const status = runCli(dir, ['gateway', 'status', '--json']);
  assert.equal(status.status, 0, status.stderr);
  const payload = JSON.parse(status.stdout);
  assert.equal(payload.remote, true);
  assert.equal(payload.clients[0].id, 'mac');
  assert.equal(JSON.stringify(payload).includes(token), false);
  assert.equal(JSON.stringify(payload).includes(config.clients[0].tokenHash), false);
});

test('client token rotation and revocation invalidate old credentials', (t) => {
  const dir = tempDir(t);
  assert.equal(runCli(dir, ['gateway', 'auth', 'add', 'mac', '--ips', '127.0.0.1']).status, 0);
  const tokenFile = path.join(dir, 'clients', 'mac.key');
  const oldToken = fs.readFileSync(tokenFile, 'utf8');
  const oldHash = loadGatewayConfig(dir).clients[0].tokenHash;
  assert.equal(runCli(dir, ['gateway', 'auth', 'rotate', 'mac']).status, 0);
  const rotated = loadGatewayConfig(dir);
  assert.notEqual(rotated.clients[0].tokenHash, oldHash);
  assert.notEqual(fs.readFileSync(tokenFile, 'utf8'), oldToken);
  assert.equal(runCli(dir, ['gateway', 'auth', 'revoke', 'mac']).status, 0);
  assert.equal(loadGatewayConfig(dir).clients[0].revoked, true);
  assert.equal(fs.existsSync(tokenFile), false);
  assert.equal(runCli(dir, ['gateway', 'auth', 'remove', 'mac']).status, 0);
  assert.equal(loadGatewayConfig(dir).clients.length, 0);
});

test('remote usage reports missing sign-in instead of an authenticated sample', async (t) => {
  const f = await remoteFixture(t);
  fs.unlinkSync(path.join(f.dir, 'account', 'auth.json'));
  const response = await f.request('/usage', { headers: { authorization: 'Bearer ' + f.token } });
  const { accounts } = await response.json();
  assert.equal(accounts[0].authentication, 'not-signed-in');
  assert.equal(accounts[0].observedAtMs, null);
  assert.equal(accounts[0].stale, true);
});

test('remote usage endpoint keeps independent windows and redacts credentials', async (t) => {
  const f = await remoteFixture(t);
  const bin = path.join(f.dir, 'bin');
  fs.mkdirSync(bin);
  const shimBin = path.join(f.dir, 'shim-bin');
  fs.mkdirSync(shimBin);
  fs.writeFileSync(path.join(shimBin, 'codex'), '#!/usr/bin/env bash\n# CAO GATEWAY SHIM\nexit 99\n', { mode: 0o700 });
  fs.writeFileSync(path.join(bin, 'codex'), `#!/usr/bin/env node
const send = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
let initialized = false;
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const request = JSON.parse(line);
  if (request.method === 'initialize') return send({ id: request.id, result: {} });
  if (request.method === 'initialized') { initialized = true; return; }
  if (!initialized || request.method !== 'account/rateLimits/read') process.exit(4);
  send({ id: request.id, result: { rateLimits: {
    primary: { usedPercent: 13, windowDurationMins: 300, resetsAt: 1800000000 },
    secondary: { usedPercent: 63, windowDurationMins: 10080, resetsAt: null }
  } } });
});
`, { mode: 0o700 });
  const previousPath = process.env.PATH;
  process.env.PATH = [shimBin, bin, previousPath].filter(Boolean).join(path.delimiter);
  t.after(() => { process.env.PATH = previousPath; });
  const response = await f.request('/usage', { headers: { authorization: `Bearer ${f.token}` } });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.accounts[0].windows[0].usedPercent, 13);
  assert.equal(body.accounts[0].windows[1].usedPercent, 63);
  assert.equal(body.accounts[0].stale, false);
  assert.equal(JSON.stringify(body).includes('upstream-token'), false);
  assert.equal(JSON.stringify(body).includes(f.token), false);
});
