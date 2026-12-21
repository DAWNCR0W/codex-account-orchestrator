const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { runCli, tempDir } = require('./helpers');

function setup(t) {
  const home = tempDir(t);
  const bin = path.join(home, "bin with ' space");
  const local = path.join(home, '.local', 'bin');
  const shim = path.join(local, 'codex');
  const config = path.join(home, '.codex', 'config.toml');
  for (const dir of [bin, local, path.dirname(config)]) fs.mkdirSync(dir, { recursive: true });
  const real = path.join(bin, 'codex');
  fs.writeFileSync(real, '#!/bin/sh\nprintf "%s\\n" "$OPENAI_BASE_URL" "$@"\n', { mode: 0o755 });
  const command = (...args) => runCli(home, ['gateway', ...args], { PATH: [local, bin].join(path.delimiter) });
  return { config, shim, real, command };
}

test('enable only touches the intended provider and disable restores exact bytes', (t) => {
  const { config, shim, command } = setup(t);
  const original = [
    '# [model_providers.openai]', 'model = "example"', '[profiles.work]',
    'model_provider = "another"', '  [model_providers.openai] # existing',
    '  name = "Existing"', '  base_url = "https://example.test"', '[other]', 'base_url = "unchanged"', ''
  ].join('\r\n');
  fs.writeFileSync(config, original);
  const first = command('enable');
  assert.equal(first.status, 0, first.stderr);
  const url = "http://127.0.0.1:5000/a'b";
  const second = command('enable', '--base-url', url);
  assert.equal(second.status, 0, second.stderr);
  const applied = fs.readFileSync(config, 'utf8');
  assert.match(applied, /^model_provider = "openai"\r\n/);
  assert.match(applied, /\[profiles.work\]\r\nmodel_provider = "another"/);
  assert.match(applied, /name = "Existing"/);
  assert.equal(applied.match(/base_url = /g).length, 2);
  assert.match(applied, /base_url = "unchanged"/);
  assert.ok(applied.includes(url));
  if (process.platform !== 'win32') {
    const output = execFileSync('/bin/bash', [shim, 'two words', '--version'], {
      encoding: 'utf8', timeout: 3000, env: { PATH: '/bin' }
    });
    assert.deepEqual(output.trim().split('\n'), [url, 'two words', '--version']);
  }
  assert.equal(command('disable').status, 0);
  assert.equal(fs.readFileSync(config, 'utf8'), original);
  assert.equal(fs.existsSync(shim), false);
  assert.deepEqual(fs.readdirSync(path.dirname(config)), ['config.toml']);
  assert.equal(command('disable').status, 0);
});

test('disable removes an unmodified config created by CAO', (t) => {
  const { config, command } = setup(t);
  assert.equal(command('enable').status, 0);
  assert.ok(fs.existsSync(config));
  assert.equal(command('disable').status, 0);
  assert.equal(fs.existsSync(config), false);
});

test('a preexisting executable or symlink is never replaced or removed', (t) => {
  const { config, shim, real, command } = setup(t);
  fs.writeFileSync(shim, 'original executable');
  assert.equal(command('enable').status, 1);
  assert.equal(command('disable').status, 0);
  assert.equal(fs.readFileSync(shim, 'utf8'), 'original executable');
  assert.equal(fs.existsSync(config), false);
  if (process.platform === 'win32') return;
  fs.unlinkSync(shim);
  fs.symlinkSync(real, shim);
  assert.equal(command('enable').status, 1);
  assert.equal(command('disable').status, 0);
  assert.equal(fs.readlinkSync(shim), real);
});

test('a missing binary or failed config update leaves no half-installed shim', (t) => {
  const { config, shim, real, command } = setup(t);
  fs.mkdirSync(config);
  assert.equal(command('enable').status, 1);
  assert.equal(fs.existsSync(shim), false);
  fs.rmdirSync(config);
  fs.unlinkSync(real);
  assert.equal(command('enable').status, 1);
  assert.equal(fs.existsSync(config), false);
  assert.equal(fs.existsSync(shim), false);
});

test('edits made while enabled survive re-enable and are preserved on disable', (t) => {
  const { config, shim, command } = setup(t);
  fs.writeFileSync(config, 'model = "before"\n');
  assert.equal(command('enable').status, 0);
  const installed = fs.readFileSync(shim, 'utf8');
  fs.appendFileSync(config, '# user changes\n');
  const edited = fs.readFileSync(config, 'utf8');
  assert.equal(command('enable', '--base-url', 'http://localhost:8000').status, 1);
  assert.equal(fs.readFileSync(config, 'utf8'), edited);
  assert.equal(fs.readFileSync(shim, 'utf8'), installed);
  const disabled = command('disable');
  assert.equal(disabled.status, 0, disabled.stderr);
  assert.match(disabled.stderr, /cao-edits-/);
  const backup = fs.readdirSync(path.dirname(config)).find((name) => name.includes('.cao-edits-'));
  assert.equal(fs.readFileSync(path.join(path.dirname(config), backup), 'utf8'), edited);
  assert.equal(fs.readFileSync(config, 'utf8'), 'model = "before"\n');
});
