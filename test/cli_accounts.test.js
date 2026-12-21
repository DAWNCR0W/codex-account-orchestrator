const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tempDir, runCli } = require('./helpers');

test('listing, switching and removing accounts preserve the selected default', (t) => {
  const dir = tempDir(t);
  const data = path.join(dir, 'data');
  for (const action of ['list', 'current', 'status']) {
    assert.equal(runCli(data, [action]).status, 0);
    assert.equal(fs.existsSync(data), false);
  }
  const cli = (...args) => runCli(data, args);
  for (const account of ['alpha', '2nd']) {
    assert.equal(cli('add', account, '--no-login').status, 0);
  }
  assert.equal(cli('current').stdout.trim(), 'alpha');
  assert.equal(cli('switch', '2nd').status, 0);
  assert.equal(cli('current').stdout.trim(), '2nd');
  assert.equal(cli('remove', '2nd', '--keep-files').status, 0);
  assert.equal(cli('current').stdout.trim(), 'alpha');
  assert.ok(fs.existsSync(path.join(data, '2nd', 'config.toml')));
  assert.equal(cli('remove', 'alpha').status, 0);
  assert.equal(fs.existsSync(path.join(data, 'alpha')), false);
  assert.equal(cli('remove', 'alpha').status, 1);
});

test('an unavailable CLI stops after the status check', (t) => {
  const dir = tempDir(t);
  const result = runCli(dir, ['add', 'fixture', '--codex', path.join(dir, 'missing')]);
  assert.equal(result.status, 1);
  assert.equal(result.stderr.match(/ENOENT/g)?.length, 1);
  assert.doesNotMatch(result.stdout, /Starting OAuth login/);
  assert.equal(runCli(dir, ['add', 'other', '--device-auth', '--no-login']).status, 1);
});

test('login success requires a usable local file and login failures retain the exit code',
  { skip: process.platform === 'win32' }, (t) => {
    const dir = tempDir(t);
    const fake = path.join(dir, 'codex-stand-in');
    const add = (...args) => runCli(dir, ['add', 'fixture', '--codex', fake, ...args]);
    fs.writeFileSync(fake, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
    const missing = add();
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /missing or invalid/);
    fs.writeFileSync(fake, '#!/bin/sh\n[ "$2" = status ] && exit 1\nexit 8\n');
    assert.equal(add().status, 8);
    fs.writeFileSync(fake, [
      '#!/bin/sh', '[ "$2" = status ] && exit 1', '[ "$2" = --device-auth ] || exit 7',
      'echo \'{"tokens":{"access_token":"fixture"}}\' > "$CODEX_HOME/auth.json"'
    ].join('\n'));
    assert.equal(add('--device-auth').status, 0);
    fs.writeFileSync(fake, '#!/bin/sh\n[ "$2" = status ] || exit 5\n');
    assert.match(add().stdout, /already configured/);
  });
