const test = require('node:test');
const assert = require('node:assert/strict');
const { runCli, tempDir } = require('./helpers');
const fs = require('node:fs');
const path = require('node:path');

function base64Url(input) {
  return Buffer.from(input)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function createJwt(payload) {
  const header = { alg: 'none', typ: 'JWT' };
  return `${base64Url(JSON.stringify(header))}.${base64Url(JSON.stringify(payload))}.sig`;
}

function createAuthJson(accountId, expiresAtMs) {
  const exp = Math.floor(expiresAtMs / 1000);
  const accessToken = createJwt({
    exp,
    'https://api.openai.com/auth': {
      chatgpt_account_id: accountId,
      chatgpt_user_id: 'user',
      user_id: 'user'
    }
  });

  return {
    tokens: {
      access_token: accessToken,
      refresh_token: 'refresh_token',
      id_token: accessToken,
      account_id: accountId
    },
    last_refresh: new Date(expiresAtMs - 3600 * 1000).toISOString()
  };
}

function writeRegistry(baseDir, accounts, defaultAccount) {
  const registry = {
    accounts,
    default_account: defaultAccount
  };
  fs.writeFileSync(path.join(baseDir, 'registry.json'), JSON.stringify(registry, null, 2));
}

function writeAccount(baseDir, name, authJson) {
  const accountDir = path.join(baseDir, name);
  fs.mkdirSync(accountDir, { recursive: true });
  fs.writeFileSync(path.join(accountDir, 'auth.json'), JSON.stringify(authJson, null, 2));
}

test('status default output is compact (non-tty)', (t) => {
  const baseDir = tempDir(t);
  const now = Date.now();
  writeRegistry(baseDir, ['alpha', 'beta'], 'alpha');
  writeAccount(baseDir, 'alpha', createAuthJson('acc-alpha', now + 48 * 3600 * 1000));
  writeAccount(baseDir, 'beta', createAuthJson('acc-beta', now + 24 * 3600 * 1000));

  const result = runCli(baseDir, ['status']);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /alpha/);
  assert.match(result.stdout, /beta/);
  assert.match(result.stdout, /expires:/);
});

test('status --pretty renders a framed dashboard', (t) => {
  const baseDir = tempDir(t);
  const now = Date.now();
  writeRegistry(baseDir, ['alpha'], 'alpha');
  writeAccount(baseDir, 'alpha', createAuthJson('acc-alpha', now + 24 * 3600 * 1000));

  const result = runCli(baseDir, ['status', '--pretty']);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /CAO Status/);
  assert.match(result.stdout, /Accounts:/);
  assert.match(result.stdout, /alpha/);
  assert.match(result.stdout, /failures: 0/);
  for (const line of result.stdout.trimEnd().split('\n')) assert.equal(line.length, 88);
});

test('status --doctor --json returns JSON and exit code 0', (t) => {
  const baseDir = tempDir(t);
  const now = Date.now();
  writeRegistry(baseDir, ['alpha'], 'alpha');
  writeAccount(baseDir, 'alpha', createAuthJson('acc-alpha', now + 48 * 3600 * 1000));

  const result = runCli(baseDir, ['status', '--doctor', '--json']);
  assert.equal(result.status, 0);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.totals.errors, 0);
});

test('list shows registered accounts', (t) => {
  const baseDir = tempDir(t);
  const now = Date.now();
  writeRegistry(baseDir, ['alpha', 'beta'], 'beta');
  writeAccount(baseDir, 'alpha', createAuthJson('acc-alpha', now + 24 * 3600 * 1000));
  writeAccount(baseDir, 'beta', createAuthJson('acc-beta', now + 24 * 3600 * 1000));

  const result = runCli(baseDir, ['list']);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /alpha/);
  assert.match(result.stdout, /beta/);
});

test('empty registries produce parseable JSON in current and deprecated commands', (t) => {
  const dir = tempDir(t);
  assert.deepEqual(JSON.parse(runCli(dir, ['status', '--json']).stdout), []);
  for (const args of [['status', '--doctor', '--json'], ['doctor', '--json']]) {
    const result = runCli(dir, args);
    assert.equal(result.status, 0, result.stderr);
    const payload = JSON.parse(result.stdout);
    assert.deepEqual(payload.totals, { accounts: 0, ok: 0, warnings: 0, errors: 0 });
    assert.deepEqual(payload.issues, []);
  }
  for (const args of [['status', '--report', 'json'], ['status', '--report', '--json'], ['report', '--format', 'json']]) {
    const result = runCli(dir, args);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout).accounts, []);
  }
  assert.match(runCli(dir, ['status', '--report']).stdout, /CAO Account Report/);
});

test('shareable reports exclude paths, identifiers and free-form error details', (t) => {
  const dir = tempDir(t);
  writeRegistry(dir, ['alpha'], 'alpha');
  writeAccount(dir, 'alpha', createAuthJson('private-id', Date.now() + 3600000));
  fs.writeFileSync(path.join(dir, 'account_status.json'), JSON.stringify({
    statuses: { alpha: { lastError: 'private-message', consecutiveFailures: 5 } }
  }));
  const local = JSON.parse(runCli(dir, ['status', '--json']).stdout)[0];
  assert.equal(local.accountId, 'private-id');
  assert.equal(local.authFilePath, path.join(dir, 'alpha', 'auth.json'));
  assert.equal(local.lastError, 'private-message');

  for (const args of [['status', '--report'], ['status', '--report', 'json'], ['report', '--format', 'json']]) {
    const result = runCli(dir, args);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /alpha/);
    assert.doesNotMatch(result.stdout, /private-|accountId|organizationId|lastError|accountDir|authFilePath/);
    assert.ok(!result.stdout.includes(dir));
    if (args.includes('json')) {
      const record = JSON.parse(result.stdout).accounts[0];
      assert.equal(record.consecutiveFailures, 5);
      assert.ok(record.tokenExpiresAtIso);
    }
  }
});

test('doctor counts each account once at its highest severity and retains each issue', (t) => {
  const dir = tempDir(t);
  writeRegistry(dir, ['alpha'], 'alpha');
  writeAccount(dir, 'alpha', createAuthJson('alpha', Date.now() + 3600000));
  fs.writeFileSync(path.join(dir, 'account_status.json'), JSON.stringify({
    statuses: { alpha: { consecutiveFailures: 4, lastError: 'example' } }
  }));
  const args = ['status', '--doctor', '--json'];
  const warning = runCli(dir, args);
  assert.equal(warning.status, 1);
  assert.deepEqual(JSON.parse(warning.stdout).totals, { accounts: 1, ok: 0, warnings: 1, errors: 0 });
  assert.equal(JSON.parse(warning.stdout).issues.length, 3);
  writeAccount(dir, 'alpha', createAuthJson('alpha', 0));
  const error = runCli(dir, args);
  assert.equal(error.status, 2);
  assert.deepEqual(JSON.parse(error.stdout).totals, { accounts: 1, ok: 0, warnings: 0, errors: 1 });
  assert.match(error.stdout, /token_expired/);
  assert.match(runCli(dir, ['status', '--compact']).stdout, /expires: expired/);
});

test('bad input fails cleanly without a stack trace or accidental output', (t) => {
  const dir = tempDir(t);
  writeRegistry(dir, ['alpha'], 'alpha');
  for (const args of [
    ['status', '--doctor', '--report'], ['status', '--full', '--compact'],
    ['status', '--report', 'csv'], ['status', '--doctor', '--max-failures', '3x'],
    ['status', '--report', 'md', '--json'], ['status', '--expires-within-hours', '-4'],
    ['use', 'absent'], ['switch']
  ]) {
    const result = runCli(dir, args);
    assert.notEqual(result.status, 0, args.join(' '));
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /error/i);
    assert.doesNotMatch(result.stderr, /\n\s+at /);
  }
});

test('version output follows package metadata', (t) => {
  const result = runCli(tempDir(t), ['--version']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), require('../package.json').version);
});

test('doctor distinguishes invalid metadata from a healthy empty registry', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'registry.json');
  const invalid = Buffer.from([0xff, 0x61, 0x7b]);
  fs.writeFileSync(file, invalid);
  for (const args of [['status', '--doctor'], ['doctor']]) {
    const result = runCli(dir, [...args, '--json']);
    assert.equal(result.status, 2);
    assert.deepEqual(JSON.parse(result.stdout).invalidFiles, ['registry.json']);
  }
  const text = runCli(dir, ['status', '--doctor']);
  assert.equal(text.status, 2);
  assert.match(text.stdout, /ERROR: Invalid account metadata/);
  assert.doesNotMatch(text.stdout, /healthy|No accounts registered/);
  const backups = () => fs.readdirSync(dir).filter((name) => name.startsWith('registry.json.corrupt-'));
  assert.equal(backups().length, 1);
  assert.deepEqual(fs.readFileSync(path.join(dir, backups()[0])), invalid);
  assert.deepEqual(fs.readFileSync(file), invalid);
  fs.writeFileSync(file, '{"accounts":42}');
  assert.equal(runCli(dir, ['status', '--doctor']).status, 2);
  assert.equal(backups().length, 2);
});

test('doctor preserves account totals when status metadata needs repair', (t) => {
  const dir = tempDir(t);
  writeRegistry(dir, ['alpha'], 'alpha');
  writeAccount(dir, 'alpha', createAuthJson('fixture', Date.now() + 48 * 3600000));
  fs.writeFileSync(path.join(dir, 'account_status.json'), '{"statuses":[]}');
  const result = runCli(dir, ['status', '--doctor', '--json']);
  assert.equal(result.status, 2);
  const payload = JSON.parse(result.stdout);
  assert.deepEqual(payload.invalidFiles, ['account_status.json']);
  assert.equal(payload.totals.accounts, 1);
  assert.doesNotMatch(runCli(dir, ['status', '--doctor']).stdout, /healthy/);
});

test('doctor thresholds cannot be silently ignored by other output modes', (t) => {
  const dir = tempDir(t);
  const result = runCli(dir, ['status', '--max-failures', '2']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /require --doctor/);
  const doctor = runCli(dir, ['status', '--doctor', '--max-failures', '2', '--json']);
  assert.equal(doctor.status, 0);
  assert.equal(JSON.parse(doctor.stdout).thresholds.maxFailures, 2);
});

test('doctor reports partially damaged metadata while retaining usable records', (t) => {
  const dir = tempDir(t);
  writeRegistry(dir, ['alpha', null, 'beta', '../invalid'], 'missing');
  writeAccount(dir, 'alpha', createAuthJson('alpha', Date.now() + 48 * 3600000));
  writeAccount(dir, 'beta', createAuthJson('beta', Date.now() + 48 * 3600000));
  fs.writeFileSync(path.join(dir, 'account_status.json'), JSON.stringify({
    statuses: { alpha: { lastSuccessAtMs: 'bad', consecutiveFailures: 4 }, beta: {} }
  }));
  const result = runCli(dir, ['status', '--doctor', '--json']);
  assert.equal(result.status, 2, result.stderr);
  const doctor = JSON.parse(result.stdout);
  assert.deepEqual(doctor.invalidFiles, ['registry.json', 'account_status.json']);
  assert.deepEqual(doctor.totals, { accounts: 2, ok: 1, warnings: 1, errors: 0 });
  assert.equal(doctor.issues[0].code, 'failures_high');
  assert.equal(doctor.issues[0].account, 'alpha');
  assert.equal(fs.readdirSync(dir).filter((name) => name.includes('.corrupt-')).length, 2);
  const full = runCli(dir, ['status', '--full']);
  assert.equal(full.status, 0);
  assert.match(full.stdout, /consecutive_failures: 4/);
  assert.match(full.stdout, /account_id: beta/);
  assert.doesNotMatch(full.stdout, /\.\.\/invalid/);
});
