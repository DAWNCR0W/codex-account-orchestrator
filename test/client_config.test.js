const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tempDir } = require('./helpers');
const {
  configureClientProvider,
  removeClientProvider,
  listClientProviders
} = require('../dist/client_config');
const { ClientStore } = require('../dist/client_store');

const original = '# retain this comment\nmodel_provider = "openai"\n[model_providers.openai]\nbase_url = "https://example.test"\n[other]\nvalue = 1\n';

test('client provider TOML preserves unrelated settings and round-trips removal', () => {
  const updated = configureClientProvider(original, {
    name: 'cao', baseUrl: 'http://100.91.114.100:4319', tokenFile: '/tmp/client.key'
  });
  assert.match(updated, /# retain this comment/);
  assert.match(updated, /model_provider = "openai"/);
  assert.match(updated, /\[model_providers\."cao"\]/);
  assert.match(updated, /\[model_providers\."cao"\.auth\]/);
  assert.deepEqual(listClientProviders(updated).map((provider) => provider.name), ['cao']);
  assert.equal(removeClientProvider(updated, 'cao'), original);
  assert.throws(() => configureClientProvider('[model_providers.cao]\nbase_url="x"\n', {
    name: 'cao', baseUrl: 'http://127.0.0.1:4319', tokenFile: '/tmp/client.key'
  }), /unmanaged model provider/);
  assert.throws(() => configureClientProvider('model_providers.cao.base_url="x"\n', {
    name: 'cao', baseUrl: 'http://127.0.0.1:4319', tokenFile: '/tmp/client.key'
  }), /inline or dotted/);
});

test('client store backs up, restores, and does not copy the token into TOML', (t) => {
  const dir = tempDir(t);
  const configPath = path.join(dir, 'config.toml');
  const tokenFile = path.join(dir, 'client.key');
  fs.writeFileSync(configPath, original);
  fs.writeFileSync(tokenFile, 'super-secret-token\n', { mode: 0o600 });
  const store = new ClientStore(configPath);
  store.add({ name: 'cao', baseUrl: 'http://100.91.114.100:4319', tokenFile });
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
