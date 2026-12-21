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

test('enable preserves quoted keys, comments, multiline text and unrelated tables', (t) => {
  const { config, command } = setup(t);
  const original = [
    '\uFEFF# example',
    'note = """',
    'model_provider = "literal"',
    '[model_providers.openai]',
    'base_url = "unchanged"',
    '"""',
    '"model_provider"  =  "before" # root',
    '[model_providers."openai"] # selected provider',
    "'name' = 'Custom'",
    '"base_url" = "https://old.test"  # preserve',
    '[profiles.other]',
    'model_provider = "elsewhere"'
  ].join('\r\n');
  fs.writeFileSync(config, original);
  const enabled = command('enable', '--base-url', 'http://localhost:4321');
  assert.equal(enabled.status, 0, enabled.stderr);
  assert.equal(fs.readFileSync(config, 'utf8'), original
    .replace('"before"', '"openai"')
    .replace('"https://old.test"', '"http://localhost:4321"'));
  assert.equal(command('disable').status, 0);
  assert.equal(fs.readFileSync(config, 'utf8'), original);
});

test('invalid or conflicting TOML leaves all files intact and diagnostics omit the contents', (t) => {
  const { config, shim, command } = setup(t);
  for (const original of [
    'model_provider = "PRIVATE_CONTENT',
    'model_provider = ["PRIVATE_CONTENT"]',
    'model_providers = { openai = { name = "PRIVATE_CONTENT" } }',
    'model_providers.openai.base_url = "PRIVATE_CONTENT"'
  ]) {
    fs.writeFileSync(config, original);
    const result = command('enable');
    assert.equal(result.status, 1);
    assert.match(result.stderr, /config\.toml/);
    assert.doesNotMatch(result.stderr + result.stdout, /PRIVATE_CONTENT/);
    assert.equal(fs.readFileSync(config, 'utf8'), original);
    assert.equal(fs.existsSync(shim), false);
    assert.deepEqual(fs.readdirSync(path.dirname(config)), ['config.toml']);
  }
});

test('missing or damaged recovery files cannot overwrite the config or remove the shim', (t) => {
  const { config, shim, command } = setup(t);
  const original = 'model = "original"\n';
  fs.writeFileSync(config, original);
  assert.equal(command('enable').status, 0);
  const installed = fs.readFileSync(config, 'utf8');
  const script = fs.readFileSync(shim, 'utf8');
  const state = fs.readFileSync(config + '.cao.state', 'utf8');
  for (const [backup, record] of [[undefined, state], ['# damaged', state], [original, 'damaged']]) {
    if (backup === undefined) fs.unlinkSync(config + '.cao.bak');
    else fs.writeFileSync(config + '.cao.bak', backup);
    fs.writeFileSync(config + '.cao.state', record);
    for (const action of [['enable', '--base-url', 'http://localhost:6000'], ['disable']]) {
      const result = command(...action);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /backup/);
      assert.equal(fs.readFileSync(config, 'utf8'), installed);
      assert.equal(fs.readFileSync(shim, 'utf8'), script);
      assert.equal(fs.readFileSync(config + '.cao.state', 'utf8'), record);
    }
  }
  fs.writeFileSync(config + '.cao.state', state);
  assert.equal(command('disable').status, 0);
  assert.equal(fs.readFileSync(config, 'utf8'), original);
});

test('legacy installations with a single fingerprint or just a backup still restore', (t) => {
  const { config, command } = setup(t);
  const original = '[model_providers.openai] # no final newline';
  fs.writeFileSync(config, original);
  assert.equal(command('enable').status, 0);
  const state = config + '.cao.state';
  fs.writeFileSync(state, fs.readFileSync(state, 'utf8').split(' ').slice(0, 2).join(' '));
  assert.equal(command('enable').status, 0);
  assert.equal(fs.readFileSync(state, 'utf8').split(' ').length, 3);
  fs.unlinkSync(state);
  const disabled = command('disable');
  assert.equal(disabled.status, 0, disabled.stderr);
  assert.match(disabled.stderr, /cao-edits-/);
  assert.equal(fs.readFileSync(config, 'utf8'), original);
});

test('a locally edited shim survives re-enable and is saved before removal', (t) => {
  const { config, shim, command } = setup(t);
  assert.equal(command('enable').status, 0);
  const installed = fs.readFileSync(config, 'utf8');
  const modified = fs.readFileSync(shim, 'utf8').replace('4319', '6123');
  fs.writeFileSync(shim, modified);
  const result = command('enable', '--base-url', 'http://localhost:5555');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /shim has local edits/);
  assert.equal(fs.readFileSync(shim, 'utf8'), modified);
  assert.equal(fs.readFileSync(config, 'utf8'), installed);
  const disabled = command('disable');
  assert.equal(disabled.status, 0);
  assert.match(disabled.stderr, /codex\.cao-edits-/);
  const saved = fs.readdirSync(path.dirname(shim)).find((name) => name.startsWith('codex.cao-edits-'));
  assert.equal(fs.readFileSync(path.join(path.dirname(shim), saved), 'utf8'), modified);
  assert.equal(fs.existsSync(shim), false);
});

test('an unmodified legacy shim can be upgraded and removed cleanly', (t) => {
  const { shim, command } = setup(t);
  fs.writeFileSync(shim, [
    '#!/usr/bin/env bash', '# CAO GATEWAY SHIM', 'REAL_CODEX="/old/path/codex"',
    'export OPENAI_BASE_URL="http://localhost:4319"', 'exec "$REAL_CODEX" "$@"', ''
  ].join('\n'), { mode: 0o755 });
  assert.equal(command('enable').status, 0);
  assert.equal(command('disable').status, 0);
  assert.deepEqual(fs.readdirSync(path.dirname(shim)), []);
});
