const test = require('node:test');
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const path = require('node:path');
const fs = require('node:fs');
const { tempDir } = require('./helpers');
const { getAccountStatus, updateAccountStatus } = require('../dist/account_status_store');
const { loadRegistry } = require('../dist/registry_store');

test('concurrent processes retain every registered account and status update', async (t) => {
  const dir = tempDir(t);
  const worker = [
    'const { addAccount } = require("./dist/account_manager");',
    'const { updateAccountStatus } = require("./dist/account_status_store");',
    'const [dir, name] = process.argv.slice(1);',
    'addAccount(dir, name);',
    'for (let i = 0; i < 30; i++) {',
    '  updateAccountStatus(dir, "shared", (previous) => ({',
    '    consecutiveFailures: (previous.consecutiveFailures ?? 0) + 1',
    '  }));',
    '}'
  ].join('\n');
  const names = Array.from({ length: 6 }, (_, i) => 'worker-' + i);
  const results = await Promise.allSettled(names.map((name) => promisify(execFile)(
    process.execPath, ['-e', worker, dir, name],
    { cwd: path.resolve(__dirname, '..'), timeout: 15000 }
  )));
  for (const result of results) if (result.status === 'rejected') throw result.reason;
  const registry = loadRegistry(dir);
  assert.deepEqual(registry.accounts.slice().sort(), names);
  assert.equal(registry.default_account, registry.accounts[0]);
  assert.equal(getAccountStatus(dir, 'shared').consecutiveFailures, names.length * 30);
  assert.equal(fs.readdirSync(dir).some((file) => file.endsWith('.lock')), false);
});

test('an exception releases the lock and leaves the previous state available', (t) => {
  const dir = tempDir(t);
  updateAccountStatus(dir, 'fixture', () => ({ consecutiveFailures: 5 }));
  assert.throws(() => updateAccountStatus(dir, 'fixture', () => { throw new Error('stop'); }), /stop/);
  assert.equal(getAccountStatus(dir, 'fixture').consecutiveFailures, 5);
  assert.equal(fs.existsSync(path.join(dir, 'account_status.json.lock')), false);
  updateAccountStatus(dir, 'fixture', () => ({ consecutiveFailures: 6 }));
  assert.equal(getAccountStatus(dir, 'fixture').consecutiveFailures, 6);
});

test('a terminated writer does not permanently block the next process', async (t) => {
  const dir = tempDir(t);
  await assert.rejects(promisify(execFile)(process.execPath, ['-e',
    'require("./dist/account_status_store").updateAccountStatus(process.argv[1], "fixture", () => process.exit(9))',
    dir], { cwd: path.resolve(__dirname, '..'), timeout: 10000 }), { code: 9 });
  const lock = path.join(dir, 'account_status.json.lock');
  assert.equal(fs.existsSync(lock), true);
  updateAccountStatus(dir, 'fixture', () => ({ consecutiveFailures: 1 }));
  assert.equal(fs.existsSync(lock), false);
  assert.equal(getAccountStatus(dir, 'fixture').consecutiveFailures, 1);
});
