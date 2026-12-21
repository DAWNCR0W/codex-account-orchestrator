const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tempDir, runCli } = require('./helpers');
const { addAccount, removeAccount, setDefaultAccount } = require('../dist/account_manager');
const { loadRegistry } = require('../dist/registry_store');
const { getAccountStatus, updateAccountStatus } = require('../dist/account_status_store');
const { writeFileAtomic } = require('../dist/local_files');
const { AccountPool } = require('../dist/gateway/account_pool');

test('registries are isolated and remove --keep-files preserves local data', (t) => {
  const first = tempDir(t);
  const other = tempDir(t);
  addAccount(first, 'alpha');
  addAccount(other, 'gamma');
  addAccount(first, 'beta');
  setDefaultAccount(first, 'beta');
  removeAccount(first, 'beta', false);
  assert.deepEqual(loadRegistry(first), { accounts: ['alpha'], default_account: 'alpha' });
  assert.deepEqual(loadRegistry(other), { accounts: ['gamma'], default_account: 'gamma' });
  assert.ok(fs.existsSync(path.join(first, 'beta', 'config.toml')));
  assert.equal(getAccountStatus(first, 'beta'), undefined);
});

test('re-registering accounts preserves history even for object property names', (t) => {
  const dir = tempDir(t);
  for (const name of ['alpha', '__proto__', 'constructor']) {
    assert.equal(getAccountStatus(dir, name), undefined);
    addAccount(dir, name);
    updateAccountStatus(dir, name, () => ({ consecutiveFailures: 3, lastQuotaAtMs: 1e20 }));
    addAccount(dir, name);
    const status = getAccountStatus(dir, name);
    assert.equal(status.consecutiveFailures, 3);
    assert.equal(status.lastQuotaAtMs, undefined);
  }
  assert.deepEqual(loadRegistry(dir).accounts, ['alpha', '__proto__', 'constructor']);
});

test('non-object registry input is backed up before it is replaced', (t) => {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, 'registry.json'), 'null');
  const result = runCli(dir, ['add', 'alpha', '--no-login']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /backed up/);
  const backup = fs.readdirSync(dir).find((file) => file.startsWith('registry.json.corrupt-'));
  assert.equal(fs.readFileSync(path.join(dir, backup), 'utf8'), 'null');
  assert.deepEqual(loadRegistry(dir).accounts, ['alpha']);
});

test('atomic writes leave no staging files after a failed replacement', (t) => {
  const dir = tempDir(t);
  const target = path.join(dir, 'existing');
  fs.mkdirSync(target);
  assert.throws(() => writeFileAtomic(target, 'new data'));
  assert.deepEqual(fs.readdirSync(dir), ['existing']);
  assert.ok(fs.statSync(target).isDirectory());
});

test('invalid snapshots never replace existing data or register new accounts', (t) => {
  const dir = tempDir(t);
  const source = path.join(dir, 'input');
  fs.mkdirSync(source);
  const args = ['import', 'codex-auth', '--source', source];
  const fixture = JSON.stringify({ tokens: { access_token: 'fixture' } });
  fs.writeFileSync(path.join(source, 'alpha.json'), fixture);
  assert.equal(runCli(dir, args).status, 0);
  updateAccountStatus(dir, 'alpha', () => ({ consecutiveFailures: 4 }));
  assert.match(runCli(dir, args).stdout, /skipped: 1/);
  const target = path.join(dir, 'alpha', 'auth.json');
  const original = fs.readFileSync(target, 'utf8');
  fs.writeFileSync(path.join(source, 'alpha.json'), 'null');
  fs.writeFileSync(path.join(source, 'bad.json'), 'DO_NOT_ECHO');
  fs.writeFileSync(path.join(source, 'other.json'), '{"tokens":{"access_token":1}}');
  const result = runCli(dir, [...args, '--overwrite']);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /errors: 3/);
  assert.doesNotMatch(result.stderr, /DO_NOT_ECHO/);
  assert.equal(fs.readFileSync(target, 'utf8'), original);
  assert.equal(getAccountStatus(dir, 'alpha').consecutiveFailures, 4);
  assert.deepEqual(loadRegistry(dir).accounts, ['alpha']);
  if (process.platform !== 'win32') {
    for (const file of ['registry.json', 'account_status.json', 'alpha', 'alpha/auth.json', 'alpha/config.toml']) {
      assert.equal(fs.statSync(path.join(dir, file)).mode & 0o077, 0, file);
    }
  }
});

test('gateway status respects stored cooldowns and skips malformed accounts', (t) => {
  const dir = tempDir(t);
  addAccount(dir, 'alpha');
  addAccount(dir, 'bad');
  fs.writeFileSync(path.join(dir, 'alpha', 'auth.json'), JSON.stringify({
    tokens: { access_token: 'fixture', refresh_token: 'fixture' }
  }));
  fs.writeFileSync(path.join(dir, 'bad', 'auth.json'), 'null');
  const until = Date.now() + 60000;
  updateAccountStatus(dir, 'alpha', () => ({ cooldownUntilMs: until, consecutiveFailures: 2 }));
  const pool = AccountPool.loadFromRegistry(dir);
  assert.equal(pool.getAccounts().length, 1);
  assert.equal(pool.getAccounts()[0].cooldownUntilMs, until);
  assert.equal(pool.getAccounts()[0].consecutiveFailures, 2);
  assert.equal(pool.pickNextAvailable(new Set()), undefined);
  const result = runCli(dir, ['gateway', 'status']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /alpha \(cooldown/);
});

test('a failed local update cannot overwrite a file or recreate a removed account', (t) => {
  const dir = tempDir(t);
  addAccount(dir, 'alpha');
  const file = path.join(dir, 'alpha', 'auth.json');
  const original = JSON.stringify({ tokens: { access_token: 'test', refresh_token: 'test' } });
  fs.writeFileSync(file, original);
  const pool = AccountPool.loadFromRegistry(dir);
  const [account] = pool.getAccounts();
  assert.throws(() => pool.updateTokens(account, { accessToken: 'incomplete' }));
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  assert.equal(getAccountStatus(dir, 'alpha').lastSuccessAtMs, undefined);
  removeAccount(dir, 'alpha', true);
  assert.throws(() => pool.updateTokens(account, account.tokens));
  assert.equal(fs.existsSync(file), false);
});

test('case variants cannot share or remove one directory on case-insensitive volumes', (t) => {
  const dir = tempDir(t);
  addAccount(dir, 'alpha');
  const original = path.join(dir, 'alpha', 'config.toml');
  const alternate = path.join(dir, 'ALPHA');
  const contents = fs.readFileSync(original, 'utf8');
  if (!fs.existsSync(alternate)) {
    addAccount(dir, 'ALPHA');
    removeAccount(dir, 'ALPHA', true);
  } else {
    assert.throws(() => addAccount(dir, 'ALPHA'), /capitalization/);
    assert.deepEqual(loadRegistry(dir).accounts, ['alpha']);
    fs.writeFileSync(path.join(dir, 'registry.json'), JSON.stringify({
      accounts: ['alpha', 'ALPHA'], default_account: 'alpha'
    }));
    assert.throws(() => removeAccount(dir, 'alpha', true), /--keep-files/);
    assert.throws(() => removeAccount(dir, 'ALPHA', true), /capitalization/);
    assert.deepEqual(loadRegistry(dir).accounts, ['alpha', 'ALPHA']);
    removeAccount(dir, 'ALPHA', false);
  }
  assert.deepEqual(loadRegistry(dir).accounts, ['alpha']);
  assert.equal(fs.readFileSync(original, 'utf8'), contents);
});

test('linked account directories cannot redirect writes or destructive removals',
  { skip: process.platform === 'win32' }, (t) => {
    const dir = tempDir(t);
    const target = tempDir(t);
    const source = tempDir(t);
    const link = path.join(dir, 'alias');
    fs.symlinkSync(target, link, 'dir');
    const snapshot = JSON.stringify({ tokens: { access_token: 'fixture' } });
    fs.writeFileSync(path.join(source, 'alias.json'), snapshot);
    for (const args of [['add', 'alias', '--no-login'], ['import', 'codex-auth', '--source', source]]) {
      const result = runCli(dir, args);
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /real account directory/);
      assert.deepEqual(fs.readdirSync(target), []);
      assert.deepEqual(loadRegistry(dir).accounts, []);
    }

    fs.writeFileSync(path.join(target, 'auth.json'), snapshot);
    fs.writeFileSync(path.join(dir, 'registry.json'), JSON.stringify({ accounts: ['alias'] }));
    assert.equal(JSON.parse(runCli(dir, ['status', '--json']).stdout)[0].loggedIn, false);
    assert.throws(() => removeAccount(dir, 'alias', true), /real account directory/);
    assert.deepEqual(loadRegistry(dir).accounts, ['alias']);
    removeAccount(dir, 'alias', false);
    assert.equal(fs.readlinkSync(link), target);
    assert.equal(fs.readFileSync(path.join(target, 'auth.json'), 'utf8'), snapshot);
  });
