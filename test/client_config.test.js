const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const { once } = require('node:events');
const { promisify } = require('node:util');
const execFile = promisify(require('node:child_process').execFile);
const path = require('node:path');
const { tempDir, cliPath } = require('./helpers');
const {
  configureClientProvider,
  removeClientProvider,
  listClientProviders
} = require('../dist/client_config');
const { ClientStore } = require('../dist/client_store');

const original = '# retain this comment\nmodel_provider = "openai"\n[model_providers.openai]\nbase_url = "https://example.test"\n[other]\nvalue = 1\n';

test('client provider TOML preserves unrelated settings and round-trips removal', () => {
  const updated = configureClientProvider(original, {
    name: 'cao', baseUrl: 'http://100.101.102.4:4319', tokenFile: '/tmp/client.key'
  });
  assert.match(updated, /# retain this comment/);
  assert.match(updated, /model_provider = "openai"/);
  assert.match(updated, /\[model_providers\."cao"\]/);
  assert.match(updated, /\[model_providers\."cao"\.auth\]/);
  assert.deepEqual(listClientProviders(updated), [
    { name: 'cao', baseUrl: 'http://100.101.102.4:4319', tokenFile: '/tmp/client.key' }
  ]);
  assert.equal(removeClientProvider(updated, 'cao'), original);
  assert.throws(() => configureClientProvider('[model_providers.cao]\nbase_url="x"\n', {
    name: 'cao', baseUrl: 'http://127.0.0.1:4319', tokenFile: '/tmp/client.key'
  }), /unmanaged model provider/);
  assert.throws(() => configureClientProvider('model_providers.cao.base_url="x"\n', {
    name: 'cao', baseUrl: 'http://127.0.0.1:4319', tokenFile: '/tmp/client.key'
  }), /inline or dotted/);
  assert.throws(() => configureClientProvider('', {
    name: 'openai', baseUrl: 'http://127.0.0.1:4319', tokenFile: '/tmp/client.key'
  }), /reserved/);
});

test('client add, status, test, doctor and remove work together in an isolated home', async (t) => {
  const dir = tempDir(t);
  const tokenFile = path.join(dir, 'sample.key');
  fs.writeFileSync(tokenFile, 'sample-only\n', { mode: 0o600 });
  const run = async (...args) => (await execFile(process.execPath, [cliPath, 'client', ...args], {
    env: { HOME: dir, USERPROFILE: dir, PATH: process.env.PATH }, timeout: 10000
  })).stdout;
  let checks = 0;
  const server = http.createServer((req, res) => {
    if (req.url !== '/health' || req.headers.authorization !== 'Bearer sample-only') {
      return res.writeHead(401).end();
    }
    checks++;
    res.writeHead(200).end('{}');
  });
  t.after(() => { server.closeAllConnections(); server.close(); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  await run('add', 'dev2', '--url', 'http://127.0.0.1:' + server.address().port, '--token-file', tokenFile);
  assert.match(await run('status'), /credential=present/);
  assert.match(await run('test', 'dev2'), /health status: 200/);
  assert.match(await run('doctor'), /checks passed/);
  assert.equal(checks, 2);
  await run('remove', 'dev2');
  assert.equal(await run('list'), '');
});

test('client rollback validates both backups before restoring either file', (t) => {
  const dir = tempDir(t);
  const config = path.join(dir, 'config.toml');
  const profile = path.join(dir, 'cao.config.toml');
  const tokenFile = path.join(dir, 'client.key');
  fs.writeFileSync(config, original);
  fs.writeFileSync(tokenFile, 'sample\n', { mode: 0o600 });
  const store = new ClientStore(config);
  store.add({ name: 'cao', baseUrl: 'http://127.0.0.1:4319', tokenFile });
  const installed = fs.readFileSync(config, 'utf8');
  fs.writeFileSync(profile + '.cao-client.bak', '# changed');
  assert.throws(() => store.remove('cao'), /inconsistent/);
  assert.equal(fs.readFileSync(config, 'utf8'), installed);
  assert.ok(fs.existsSync(profile));
});

test('a failed client update on an initially empty home retains the working installation', (t) => {
  const dir = tempDir(t);
  const config = path.join(dir, 'config.toml');
  const tokenFile = path.join(dir, 'client.key');
  fs.writeFileSync(tokenFile, 'sample\n', { mode: 0o600 });
  const store = new ClientStore(config);
  const options = { name: 'cao', baseUrl: 'http://127.0.0.1:4319', tokenFile };
  store.add(options);
  const rename = fs.renameSync;
  try {
    fs.renameSync = (from, to) => {
      if (to === config + '.cao-client.state') throw new Error('simulated write failure');
      return rename(from, to);
    };
    assert.throws(() => store.add({ ...options, baseUrl: 'http://127.0.0.1:4320' }), /simulated/);
  } finally {
    fs.renameSync = rename;
  }
  assert.deepEqual(store.list(), [options]);
  store.remove('cao');
  assert.equal(fs.existsSync(config), false);
});

test('client store backs up, restores, and does not copy the token into TOML', (t) => {
  const dir = tempDir(t);
  const configPath = path.join(dir, 'config.toml');
  const tokenFile = path.join(dir, 'client.key');
  fs.writeFileSync(configPath, original);
  fs.writeFileSync(tokenFile, 'super-secret-token\n', { mode: 0o600 });
  const store = new ClientStore(configPath);
  store.add({ name: 'cao', baseUrl: 'http://100.101.102.4:4319', tokenFile });
  const updated = fs.readFileSync(configPath, 'utf8');
  assert.match(updated, /model_provider = "openai"/);
  assert.match(updated, /\[model_providers\."cao"\]/);
  assert.doesNotMatch(updated, /super-secret-token/);
  assert.equal(fs.readFileSync(path.join(dir, 'cao.config.toml'), 'utf8'), 'model_provider = "cao"\n');
  assert.deepEqual(store.list().map((provider) => provider.name), ['cao']);
  store.remove('cao');
  assert.equal(fs.readFileSync(configPath, 'utf8'), original);
  assert.equal(fs.existsSync(path.join(dir, 'cao.config.toml')), false);
  assert.equal(fs.existsSync(configPath + '.cao-client.state'), false);
});

test('client store refuses to remove manually changed configuration', (t) => {
  const dir = tempDir(t);
  const configPath = path.join(dir, 'config.toml');
  const tokenFile = path.join(dir, 'client.key');
  fs.writeFileSync(configPath, original);
  fs.writeFileSync(tokenFile, 'secret\n', { mode: 0o600 });
  const store = new ClientStore(configPath);
  store.add({ name: 'cao', baseUrl: 'http://127.0.0.1:4319', tokenFile });
  fs.appendFileSync(configPath, '# local edit\n');
  assert.throws(() => store.remove('cao'), /changed/);
  assert.match(fs.readFileSync(configPath, 'utf8'), /# local edit/);
});
