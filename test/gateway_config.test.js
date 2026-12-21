const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { cliPath, tempDir, runCli } = require('./helpers');
const { addAccount } = require('../dist/account_manager');
const {
  gatewayClientUrl, loadGatewayConfig, resolveGatewayConfig, saveGatewayConfig, validateBaseUrl
} = require('../dist/gateway/gateway_config');

async function listen(t) {
  const server = net.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { if (server.listening) server.close(); });
  return server;
}

function fixture(t) {
  const dir = tempDir(t);
  addAccount(dir, 'alpha');
  fs.writeFileSync(path.join(dir, 'alpha', 'auth.json'), JSON.stringify({
    tokens: { access_token: 'fixture', refresh_token: 'fixture' }
  }));
  return dir;
}

test('gateway configuration accepts loopback and normalizes IPv6 client URLs', () => {
  assert.equal(gatewayClientUrl(resolveGatewayConfig({})), 'http://127.0.0.1:4319');
  assert.equal(gatewayClientUrl(resolveGatewayConfig({ bindAddress: '::1' })), 'http://[::1]:4319');
  assert.equal(validateBaseUrl('https://example.test/v1/'), 'https://example.test/v1');
  assert.equal(validateBaseUrl('http://[::1]:8080'), 'http://[::1]:8080');
  const ipv6 = resolveGatewayConfig({ remote: true, bindAddress: '[fd00::10]' });
  assert.equal(ipv6.bindAddress, 'fd00::10');
  assert.equal(gatewayClientUrl(ipv6), 'http://[fd00::10]:4319');
  assert.throws(() => resolveGatewayConfig({ baseUrl: 'http://192.168.1.8' }), /Upstream URLs require HTTPS/);
  assert.throws(() => resolveGatewayConfig({ bindAddress: '0.0.0.0' }), /loopback/);
  for (const bad of ['http://example.test', 'file:///tmp', 'https://example.test/?a=1', 'https://name@example.test', 'bad']) {
    assert.throws(() => validateBaseUrl(bad));
  }
});

test('settings are isolated by --data-dir and run --gateway respects the saved port', (t) => {
  const dir = fixture(t);
  saveGatewayConfig({ port: 5291, overrideAuth: false }, dir);
  const status = runCli(dir, ['gateway', 'status']);
  assert.match(status.stdout, /Bind: 127.0.0.1:5291/);
  assert.match(status.stdout, /Override auth: no/);
  assert.deepEqual(loadGatewayConfig(tempDir(t)), {});
  for (const [args, url] of [
    [[], 'http://127.0.0.1:5291'],
    [['--gateway-url', 'http://localhost:6000'], 'http://localhost:6000']
  ]) {
    const result = runCli(dir, ['run', '--gateway', ...args, '--codex', process.execPath,
      '--', '-p', 'process.env.OPENAI_BASE_URL']);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), url);
  }
});

test('invalid settings fail before startup or persistence', (t) => {
  const dir = fixture(t);
  for (const options of [['--port', '65536'], ['--port', '80x'], ['--timeout-ms', '1'], ['--bind', '::']]) {
    const result = runCli(dir, ['gateway', 'start', '--no-app-env', '--save', ...options]);
    assert.equal(result.status, 1, result.stderr);
    assert.doesNotMatch(result.stdout, /started/);
    assert.deepEqual(loadGatewayConfig(dir), {});
  }
});

test('a busy port never reports success or overwrites previous settings', async (t) => {
  const dir = fixture(t);
  const busy = await listen(t);
  const settings = { port: busy.address().port, cooldownSeconds: 30 };
  saveGatewayConfig(settings, dir);
  const result = runCli(dir, ['gateway', 'start', '--save', '--no-app-env', '--cooldown-seconds', '60']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /EADDRINUSE/);
  assert.doesNotMatch(result.stdout, /started/);
  assert.deepEqual(loadGatewayConfig(dir), settings);
});

test('start uses explicit flags over saved values, serves health and stops cleanly',
  { timeout: 15000, skip: process.platform === 'win32' }, async (t) => {
    const dir = fixture(t);
    const reserved = await listen(t);
    const port = reserved.address().port;
    await new Promise((resolve) => reserved.close(resolve));
    saveGatewayConfig({ port, cooldownSeconds: 32, upstreamMaxRetries: 0, overrideAuth: false }, dir);
    const child = spawn(process.execPath, [cliPath, '--data-dir', dir, 'gateway', 'start',
      '--no-app-env', '--save', '--cooldown-seconds', '42'], {
      env: { HOME: dir, PATH: dir }, timeout: 10000, killSignal: 'SIGKILL'
    });
    t.after(() => { if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL'); });
    const closed = once(child, 'close');
    const [message] = await Promise.race([once(child.stdout, 'data'), closed]);
    assert.match(String(message), /Gateway started/);
    const response = await fetch('http://127.0.0.1:' + port + '/health', { signal: AbortSignal.timeout(3000) });
    assert.deepEqual(await response.json(), { status: 'ok' });
    const saved = loadGatewayConfig(dir);
    assert.equal(saved.port, port);
    assert.equal(saved.cooldownSeconds, 42);
    assert.equal(saved.upstreamMaxRetries, 0);
    assert.equal(saved.overrideAuth, false);
    assert.ok(!fs.existsSync(path.join(dir, '.codex-account-orchestrator')));
    child.kill('SIGTERM');
    assert.deepEqual(await closed, [0, null]);
  });

test('the running CLI observes client changes without restarting its listener', { timeout: 20000 }, async (t) => {
  const dir = fixture(t);
  const reserved = await listen(t);
  const port = reserved.address().port;
  await new Promise((resolve) => reserved.close(resolve));
  const auth = (...args) => {
    const result = runCli(dir, ['gateway', 'auth', ...args]);
    assert.equal(result.status, 0, result.stderr);
  };
  auth('add', 'test', '--ips', '127.0.0.1');
  const child = spawn(process.execPath, [cliPath, '--data-dir', dir, 'gateway', 'start',
    '--port', String(port), '--remote', '--save'], {
    env: { HOME: dir, PATH: dir }, timeout: 15000, killSignal: 'SIGKILL'
  });
  t.after(() => { if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL'); });
  const closed = once(child, 'close');
  const [message] = await Promise.race([once(child.stdout, 'data'), closed]);
  assert.match(String(message), /Gateway started/);
  const readKey = () => fs.readFileSync(path.join(dir, 'clients', 'test.key'), 'utf8').trim();
  const health = async (key) => {
    const response = await fetch('http://127.0.0.1:' + port + '/health', {
      headers: { authorization: 'Bearer ' + key }, signal: AbortSignal.timeout(3000)
    });
    await response.body?.cancel();
    return response.status;
  };
  const first = readKey();
  assert.equal(await health(first), 200);
  auth('rotate', 'test');
  const second = readKey();
  assert.equal(await health(first), 401);
  assert.equal(await health(second), 200);
  auth('revoke', 'test');
  assert.equal(await health(second), 401);
  child.kill('SIGTERM');
  assert.deepEqual(await closed, [0, null]);
});

test('an upstream cannot point at the gateway itself, including localhost and standard ports', (t) => {
  for (const settings of [
    { baseUrl: 'http://127.0.0.1:4319/v1' },
    { baseUrl: 'http://localhost:4319' },
    { bindAddress: '::1', baseUrl: 'http://[::1]:4319' },
    { bindAddress: 'localhost', baseUrl: 'http://127.0.0.1', port: 80 }
  ]) {
    assert.throws(() => resolveGatewayConfig(settings), /gateway listener/);
  }
  assert.equal(resolveGatewayConfig({ baseUrl: 'http://localhost:4320' }).port, 4319);
  assert.equal(resolveGatewayConfig({ baseUrl: 'http://127.0.0.2:4319' }).port, 4319);
  for (const url of ['https://example.test/path?', 'https://example.test/#']) {
    assert.throws(() => validateBaseUrl(url));
  }
  const dir = fixture(t);
  const result = runCli(dir, ['gateway', 'start', '--no-app-env', '--save',
    '--base-url', 'http://localhost:4319/api']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /gateway listener/);
  assert.deepEqual(loadGatewayConfig(dir), {});
});

test('invalid saved settings cannot silently change the listener or the authorization mode', (t) => {
  const dir = fixture(t);
  const file = path.join(dir, 'gateway.json');
  for (const invalid of ['{incomplete', '[]', '{"overrideAuth":"false"}', '{"baseUrl":null}',
    '{"port":0}', '{"requestTimeoutMs":100}', '{"maxRequestBytes":1.2}']) {
    fs.writeFileSync(file, invalid);
    const result = runCli(dir, ['gateway', 'status']);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Invalid gateway.json/);
    assert.doesNotMatch(result.stderr, /incomplete|overrideAuth/);
    assert.equal(result.stdout, '');
    assert.equal(fs.readFileSync(file, 'utf8'), invalid);
  }
  const run = runCli(dir, ['run', '--gateway', '--codex', process.execPath, '--', '-p', '1']);
  assert.equal(run.status, 1);
  assert.equal(run.stdout, '');
});

test('terminal hangup shuts down the listener and restores the macOS app environment',
  { timeout: 15000, skip: process.platform === 'win32' }, async (t) => {
    const dir = fixture(t);
    const reserved = await listen(t);
    const port = reserved.address().port;
    await new Promise((resolve) => reserved.close(resolve));
    const value = path.join(dir, 'app-env');
    fs.writeFileSync(value, 'previous');
    // The child has no system directories on PATH. Only this fixture can run.
    fs.writeFileSync(path.join(dir, 'launchctl'), [
      '#!/bin/sh',
      'case "$1" in',
      '  getenv) /bin/cat "$HOME/app-env" ;;',
      '  setenv) printf "%s" "$3" > "$HOME/app-env" ;;',
      '  *) exit 1 ;;',
      'esac'
    ].join('\n'), { mode: 0o755 });
    const child = spawn(process.execPath, [cliPath, '--data-dir', dir, 'gateway', 'start', '--port', String(port)], {
      env: { HOME: dir, PATH: dir }, timeout: 10000, killSignal: 'SIGKILL'
    });
    t.after(() => { if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL'); });
    const closed = once(child, 'close');
    const [message] = await Promise.race([once(child.stdout, 'data'), closed]);
    assert.match(String(message), /Gateway started/);
    const active = process.platform === 'darwin' ? 'http://127.0.0.1:' + port : 'previous';
    assert.equal(fs.readFileSync(value, 'utf8'), active);
    child.kill('SIGHUP');
    assert.deepEqual(await closed, [0, null]);
    assert.equal(fs.readFileSync(value, 'utf8'), 'previous');
  });
