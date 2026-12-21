const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { once } = require('node:events');
const { spawn } = require('node:child_process');
const { cliPath, tempDir, runCli } = require('./helpers');
const { addAccount } = require('../dist/account_manager');
const { getAccountStatus, updateAccountStatus } = require('../dist/account_status_store');
const { MAX_CAPTURED_CHARS, MAX_CAPTURED_LINES } = require('../dist/constants');
const { OutputCapture } = require('../dist/output_capture');

function fixture(t) {
  const dir = tempDir(t);
  addAccount(dir, 'alpha');
  addAccount(dir, 'beta');
  return dir;
}

// Use this test process's Node binary as a deterministic stand-in for Codex.
function run(dir, script, options = [], args = []) {
  return runCli(dir, ['run', '--codex', process.execPath, ...options, '--', '-e', script, '--', ...args]);
}

test('output history bounds both incomplete lines and completed lines', () => {
  const capture = new OutputCapture();
  capture.addChunk('x'.repeat(MAX_CAPTURED_CHARS * 8));
  assert.equal(capture.getText().length, MAX_CAPTURED_CHARS);
  capture.addChunk('\nline\r\n'.repeat(MAX_CAPTURED_LINES));
  assert.equal(capture.getText().split('\n').length, MAX_CAPTURED_LINES);
  const bytes = Buffer.from('a€b');
  capture.addChunk(bytes.subarray(0, 2));
  capture.addChunk(bytes.subarray(2));
  assert.ok(capture.getText().endsWith('a€b'));
});

test('run preserves literal flags, selected home and the full stdout stream', (t) => {
  const dir = fixture(t);
  const args = ['--help', 'two words', '--', '--account', 'alpha'];
  const result = run(dir,
    'console.log(JSON.stringify([process.env.CODEX_HOME, ...process.argv.slice(1)]));' +
    'process.stdout.write("x".repeat(256 * 1024));', ['--account', 'beta'], args);
  assert.equal(result.status, 0, result.stderr);
  const [line, rest] = result.stdout.split('\n');
  assert.deepEqual(JSON.parse(line), [path.join(dir, 'beta'), ...args]);
  assert.equal(rest.length, 256 * 1024);
  assert.equal(getAccountStatus(dir, 'beta').consecutiveFailures, 0);
  assert.equal(getAccountStatus(dir, 'alpha').lastAttemptAtMs, undefined);
});

test('unrelated errors never replay a failed command under another account', (t) => {
  const dir = fixture(t);
  const result = run(dir, 'console.error("timeout exceeded, disk quota exceeded"); process.exitCode = 7');
  assert.equal(result.status, 7, result.stderr);
  assert.equal(getAccountStatus(dir, 'alpha').lastError, 'exit_code_7');
  assert.equal(getAccountStatus(dir, 'beta').lastAttemptAtMs, undefined);
});

test('no-fallback preserves failure status even on an explicit usage error', (t) => {
  const dir = fixture(t);
  const result = run(dir, 'console.error("usage_limit_reached"); process.exitCode = 4', ['--no-fallback']);
  assert.equal(result.status, 4);
  assert.equal(getAccountStatus(dir, 'beta').lastAttemptAtMs, undefined);
});

test('a terminated command is not replayed', { skip: process.platform === 'win32' }, (t) => {
  const dir = fixture(t);
  const result = run(dir, 'console.error("usage_limit_reached"); process.kill(process.pid, "SIGTERM")');
  assert.equal(result.status, 143, result.stderr);
  assert.equal(getAccountStatus(dir, 'beta').lastAttemptAtMs, undefined);
});

test('invalid run options are rejected before starting a child', (t) => {
  const dir = fixture(t);
  for (const options of [['--max-passes', '2x'], ['--retry-delay', 'Infinity'], ['--typo']]) {
    const result = run(dir, 'console.log("unexpected")', options);
    assert.notEqual(result.status, 0);
    assert.equal(result.stdout, '');
  }
  assert.equal(getAccountStatus(dir, 'alpha').lastAttemptAtMs, undefined);
});

test('blank selections and a gateway URL without --gateway never start the child', (t) => {
  const dir = fixture(t);
  for (const options of [['--account', ''], ['--gateway-url', 'http://localhost:5000']]) {
    const result = run(dir, 'console.log("unexpected")', options);
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.stdout, '');
  }
  assert.equal(runCli(dir, ['--data-dir', '  ', 'current']).status, 1);
  assert.equal(getAccountStatus(dir, 'alpha').lastAttemptAtMs, undefined);
});

test('quoted errors in normal output cannot trigger a replay', (t) => {
  const dir = fixture(t);
  const result = run(dir, 'console.log("example: usage_limit_reached"); process.exitCode = 3');
  assert.equal(result.status, 3);
  assert.equal(result.stdout, 'example: usage_limit_reached\n');
  assert.equal(getAccountStatus(dir, 'beta').lastAttemptAtMs, undefined);
});

test('gateway wrapper exits do not overwrite gateway health records', (t) => {
  const dir = fixture(t);
  const before = updateAccountStatus(dir, 'alpha', () => ({
    cooldownUntilMs: Date.now() + 60000, consecutiveFailures: 2, lastError: 'fixture'
  }));
  for (const exitCode of [0, 4]) {
    const result = run(dir, 'process.exitCode = ' + exitCode, ['--gateway']);
    assert.equal(result.status, exitCode, result.stderr);
    assert.deepEqual(getAccountStatus(dir, 'alpha'), before);
  }
});

test('a signal to the wrapper reaches the child and never replays the command',
  { skip: process.platform === 'win32', timeout: 10000 }, async (t) => {
    const dir = fixture(t);
    const script = [
      'process.on("SIGTERM", () => { console.log("stopping"); process.exit(0); });',
      'console.error("usage_limit_reached"); console.log("started");',
      'setTimeout(() => process.exit(9), 4000);'
    ].join('\n');
    const proc = spawn(process.execPath, [cliPath, '--data-dir', dir, 'run',
      '--codex', process.execPath, '--', '-e', script], {
      env: { HOME: dir, PATH: process.env.PATH }, timeout: 7000
    });
    const closed = once(proc, 'close');
    let output = '';
    proc.stdout.on('data', (chunk) => { output += chunk; });
    await Promise.race([once(proc.stdout, 'data'), closed]);
    proc.kill('SIGTERM');
    assert.deepEqual(await closed, [143, null]);
    assert.equal(output, 'started\nstopping\n');
    assert.equal(getAccountStatus(dir, 'alpha').consecutiveFailures, undefined);
    assert.equal(getAccountStatus(dir, 'beta').lastAttemptAtMs, undefined);
  });
