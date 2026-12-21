const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { once } = require('node:events');
const { runCli, tempDir } = require('./helpers');
const { getAccountStatus } = require('../dist/account_status_store');
const { AccountPool } = require('../dist/gateway/account_pool');
const {
  loadGatewayConfig,
  resolveGatewayConfig,
  saveGatewayConfig
} = require('../dist/gateway/gateway_config');
const { startGatewayServer } = require('../dist/gateway/server');
const { readUsage, remainingPercent, usagePercent, usageSpread } = require('../dist/usage');

function fixture(t) {
  const dir = tempDir(t);
  const names = ['low', 'high'];
  fs.writeFileSync(path.join(dir, 'registry.json'), JSON.stringify({
    accounts: names,
    default_account: 'low'
  }));
  for (const name of names) {
    fs.mkdirSync(path.join(dir, name));
    fs.writeFileSync(path.join(dir, name, 'auth.json'), JSON.stringify({
      tokens: { access_token: `${name}-token`, refresh_token: `${name}-refresh` }
    }));
  }

  const usageFile = path.join(dir, 'usage-fixture.json');
  const codex = path.join(dir, 'fake codex');
  fs.writeFileSync(codex, `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const profile = path.basename(process.env.CODEX_HOME);
const send = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
let initialized = false;
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const request = JSON.parse(line);
  if (request.method === 'initialize') return send({ id: request.id, result: {} });
  if (request.method === 'initialized') { initialized = true; return; }
  if (!initialized || request.method !== 'account/rateLimits/read') process.exit(4);
  const values = JSON.parse(fs.readFileSync(process.env.CAO_TEST_USAGE_FILE, 'utf8'));
  send({ id: request.id, result: { rateLimits: { primary: {
    usedPercent: values[profile], windowDurationMins: 300, resetsAt: 1800000000
  } } } });
});
`, { mode: 0o700 });
  process.env.CAO_TEST_USAGE_FILE = usageFile;
  t.after(() => { delete process.env.CAO_TEST_USAGE_FILE; });

  return {
    dir,
    codex,
    writeUsage(values) {
      fs.writeFileSync(usageFile, JSON.stringify(values));
    }
  };
}

test('usage metrics balance the most constrained window and report spread', () => {
  const sample = (primary, secondary) => ({
    observedAtMs: Date.now(),
    windows: [
      { kind: 'primary', usedPercent: primary, windowDurationMins: 300, resetsAt: 1800000000 },
      { kind: 'secondary', usedPercent: secondary, windowDurationMins: 10080, resetsAt: null }
    ]
  });
  const low = sample(13, 20);
  const high = sample(63, 40);
  assert.equal(usagePercent(low), 20);
  assert.equal(remainingPercent(low), 80);
  assert.equal(usageSpread([low, high]), 43);
  assert.equal(usagePercent(undefined), undefined);
});

test('balanced selection uses refreshed usage and retains samples across pool loads', async (t) => {
  const f = fixture(t);
  f.writeUsage({ low: 13, high: 63 });
  const pool = AccountPool.loadFromRegistry(f.dir);
  const options = { codex: f.codex, timeoutMs: 2000 };
  await pool.refreshUsage(options);
  assert.equal(pool.pickBalancedAvailable(new Set()).name, 'low');
  assert.equal(getAccountStatus(f.dir, 'low').usage.windows[0].usedPercent, 13);

  f.writeUsage({ low: 80, high: 20 });
  await pool.refreshUsage(options);
  assert.equal(pool.pickBalancedAvailable(new Set()).name, 'high');
  const reloaded = AccountPool.loadFromRegistry(f.dir);
  assert.equal(reloaded.getAccounts().find((account) => account.name === 'high').usage.observedAtMs > 0, true);
  const status = runCli(f.dir, ['gateway', 'status']);
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, /Saved settings:/);
  assert.match(status.stdout, /Verified local file state:/);
  assert.match(status.stdout, /Running gateway state: not verified/);
  assert.match(status.stdout, /Short window \(primary\): valid samples: 2 \| difference: 60 pp/);
  assert.match(status.stdout, /Weekly window \(secondary\): valid samples: 0 \| difference: N\/A/);
  assert.match(status.stdout, /low: used=80% \| saved_remaining=20%/);
  assert.match(status.stdout, /window_minutes=300/);
  assert.match(status.stdout, /reset_at=2027-01-15T08:00:00.000Z/);
});

test('usage lookup automatically skips the CAO shim when codex is not specified', async (t) => {
  const f = fixture(t);
  f.writeUsage({ low: 13, high: 63 });
  const realBin = path.join(f.dir, 'real-bin');
  const shimBin = path.join(f.dir, 'shim-bin');
  fs.mkdirSync(realBin);
  fs.mkdirSync(shimBin);
  const realCodex = path.join(realBin, 'codex');
  fs.copyFileSync(f.codex, realCodex);
  fs.chmodSync(realCodex, 0o700);
  fs.writeFileSync(path.join(shimBin, 'codex'), '#!/usr/bin/env bash\n# CAO GATEWAY SHIM\nexit 99\n', { mode: 0o700 });
  const previousPath = process.env.PATH;
  process.env.PATH = [shimBin, realBin, previousPath].filter(Boolean).join(path.delimiter);
  t.after(() => { process.env.PATH = previousPath; });

  const result = await readUsage(f.dir, 'low', { codex: 'codex', timeoutMs: 2000 });
  assert.equal(result.status, 'ok');
  assert.equal(result.windows[0].usedPercent, 13);
});

test('balanced mode rotates only when usage is tied', (t) => {
  const dir = tempDir(t);
  const usage = {
    observedAtMs: Date.now(),
    windows: [{ kind: 'primary', usedPercent: 40, windowDurationMins: 300, resetsAt: null }]
  };
  const accounts = ['first', 'second'].map((name) => ({
    name,
    accountDir: dir,
    tokens: {},
    cooldownUntilMs: 0,
    consecutiveFailures: 0,
    usage
  }));
  const pool = new AccountPool(dir, accounts);
  assert.deepEqual([
    pool.pickBalancedAvailable(new Set())?.name,
    pool.pickBalancedAvailable(new Set())?.name,
    pool.pickBalancedAvailable(new Set())?.name
  ], ['first', 'second', 'first']);
  accounts[0].usage = { ...usage, windows: [{ ...usage.windows[0], usedPercent: 80 }] };
  accounts[1].usage = { ...usage, windows: [{ ...usage.windows[0], usedPercent: 20 }] };
  assert.equal(pool.pickBalancedAvailable(new Set())?.name, 'second');
});

test('balanced settings are validated and persisted', (t) => {
  const dir = tempDir(t);
  saveGatewayConfig({ balanced: true, codex: '/fake/codex', usageRefreshMs: 0 }, dir);
  const saved = loadGatewayConfig(dir);
  assert.equal(saved.balanced, true);
  assert.equal(saved.codex, '/fake/codex');
  assert.equal(saved.usageRefreshMs, 0);
  assert.throws(() => resolveGatewayConfig({ balanced: true, overrideAuth: false }), /Authorization override/);
  const status = runCli(dir, ['gateway', 'status']);
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, /Balanced: yes/);
  const passthrough = runCli(dir, ['gateway', 'start', '--balanced', '--passthrough-auth', '--no-app-env']);
  assert.equal(passthrough.status, 1);
  assert.match(passthrough.stderr, /Balanced mode requires the default Authorization override/);
  fs.writeFileSync(path.join(dir, 'gateway.json'), JSON.stringify({ balanced: 'yes' }));
  assert.throws(() => loadGatewayConfig(dir), /Invalid gateway.json/);
});

test('gateway routes consecutive requests using current usage', async (t) => {
  const f = fixture(t);
  f.writeUsage({ low: 13, high: 63 });
  const authorizations = [];
  const upstream = http.createServer((req, res) => {
    authorizations.push(req.headers.authorization);
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('ok');
  });
  t.after(() => { upstream.closeAllConnections(); upstream.close(); });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');

  const pool = AccountPool.loadFromRegistry(f.dir);
  const config = resolveGatewayConfig({
    baseUrl: `http://127.0.0.1:${upstream.address().port}/api`,
    balanced: true,
    codex: f.codex,
    usageRefreshMs: 0,
    usageTimeoutMs: 2000,
    overrideAuth: true,
    upstreamMaxRetries: 0
  });
  const gateway = startGatewayServer(pool, { ...config, port: 0 });
  t.after(() => { gateway.closeAllConnections(); gateway.close(); });
  await once(gateway, 'listening');
  const base = `http://127.0.0.1:${gateway.address().port}`;

  const first = await fetch(base + '/v1/test');
  assert.equal(first.status, 200);
  await first.text();
  f.writeUsage({ low: 80, high: 20 });
  const second = await fetch(base + '/v1/test');
  assert.equal(second.status, 200);
  await second.text();
  assert.deepEqual(authorizations, ['Bearer low-token', 'Bearer high-token']);
});
