const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { cliPath, runCli, tempDir } = require('./helpers');
const { parseUsage } = require('../dist/usage');
const { usageDashboard } = require('../dist/usage_output');

function setup(t, names) {
  const base = tempDir(t);
  fs.writeFileSync(
    path.join(base, 'registry.json'),
    JSON.stringify({ accounts: names, default_account: names[0] })
  );
  for (const name of names) {
    fs.mkdirSync(path.join(base, name));
    if (name !== 'missing') fs.writeFileSync(path.join(base, name, 'auth.json'), '{}');
  }
  const codex = path.join(base, 'fake codex');
  fs.writeFileSync(
    codex,
    `#!/usr/bin/env node
const fs = require('node:fs');
const profile = require('node:path').basename(process.env.CODEX_HOME);
if (process.env.OPENAI_API_KEY || process.env.CODEX_API_KEY || process.env.CHATGPT_BASE_URL ||
    !process.argv.includes('cli_auth_credentials_store="file"') || !process.argv.includes('app-server')) process.exit(3);
const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n');
let initialized = false;
process.stderr.write('PRIVATE_FIXTURE');
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const request = JSON.parse(line);
  if (request.method === 'initialize') {
    send({ method: 'account/rateLimits/updated', params: { internal: 'PRIVATE_FIXTURE' } });
    return send({ id: request.id, result: {} });
  }
  if (request.method === 'initialized') { initialized = true; return; }
  if (!initialized || request.method !== 'account/rateLimits/read') process.exit(4);
  if (profile === 'stall') return;
  if (profile === 'corrupt') return process.stdout.write('PRIVATE_FIXTURE\\n');
  if (profile === 'huge') return process.stdout.write('x'.repeat(1100000));
  if (profile === 'error') return send({ id: request.id, error: { message: 'PRIVATE_FIXTURE' } });
  const result = { rateLimits: { primary: { usedPercent: profile === 'one' ? 0 : 38.5, resetsAt: 1800000000,
    windowDurationMins: 300 }, secondary: { usedPercent: 100, windowDurationMins: 10080, resetsAt: null },
    credits: { balance: 'PRIVATE_FIXTURE' } }, accountId: 'PRIVATE_FIXTURE' };
  const response = JSON.stringify({ id: request.id, result });
  process.stdout.write(response.slice(0, 9));
  setTimeout(() => process.stdout.write(response.slice(9)+'\\n'), 5);
});
`,
    { mode: 0o700 }
  );
  return { base, codex };
}

test('usage selects only Codex windows and handles optional and invalid fields', () => {
  const secondary = { usedPercent: 54, resetsAt: Number.MAX_SAFE_INTEGER, windowDurationMins: -1 };
  const result = parseUsage({
    rateLimits: { primary: { usedPercent: 12 } },
    rateLimitsByLimitId: { codex: { secondary }, other: { primary: { usedPercent: 90 } } }
  });
  assert.deepEqual(result, {
    status: 'ok',
    windows: [{ kind: 'secondary', usedPercent: 54, resetsAt: null, windowDurationMins: null }]
  });
  for (const value of [null, '', -1, 101, '15', NaN, Infinity]) {
    assert.equal(parseUsage({ rateLimits: { primary: { usedPercent: value } } }).status, 'unavailable');
  }
  for (const value of [
    null,
    {},
    { rateLimits: {} },
    { rateLimits: { limitId: 'other', primary: { usedPercent: 25 } } }
  ]) {
    assert.equal(parseUsage(value).status, 'unavailable');
  }
});

test('usage shows real zeroes, window sizes, UTC resets and the default without changing the registry', (t) => {
  const { base, codex } = setup(t, ['one', 'two']);
  const before = fs.readFileSync(path.join(base, 'registry.json'));
  const r = runCli(base, ['usage', '--codex', codex], {
    OPENAI_API_KEY: 'UNRELATED',
    CODEX_API_KEY: 'UNRELATED',
    CHATGPT_BASE_URL: 'UNRELATED'
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /\* one\s+5h\s+0%\s+-{10}\s+2027-01-15 08:00:00/);
  assert.match(r.stdout, /two\s+5h\s+38\.5%/);
  assert.match(r.stdout, /7d\s+100%\s+#{10}\s+unknown/);
  assert.doesNotMatch(r.stdout + r.stderr, /PRIVATE_FIXTURE/);
  assert.deepEqual(fs.readFileSync(path.join(base, 'registry.json')), before);
  assert.equal(fs.existsSync(path.join(base, 'account_status.json')), false);
});

test('usage isolates errors and restricts the JSON output to dashboard fields', (t) => {
  const { base, codex } = setup(t, ['error', 'missing', 'corrupt', 'huge', 'two']);
  const r = runCli(base, ['usage', '--json', '--codex', codex]);
  assert.equal(r.status, 2);
  assert.doesNotMatch(r.stdout + r.stderr, /PRIVATE_FIXTURE|accountId|credits|auth\.json/);
  assert.ok(!r.stdout.includes(base));
  const rows = JSON.parse(r.stdout);
  assert.deepEqual(
    rows.map((r) => r.status),
    ['unavailable', 'not-signed-in', 'unavailable', 'unavailable', 'ok']
  );
  assert.deepEqual(rows[4], {
    name: 'two',
    isDefault: false,
    status: 'ok',
    windows: [
      { kind: 'primary', usedPercent: 38.5, windowDurationMins: 300, resetsAt: 1800000000 },
      { kind: 'secondary', usedPercent: 100, windowDurationMins: 10080, resetsAt: null }
    ]
  });
  assert.match(usageDashboard(rows), /not-signed-in/);
});

test('usage accepts one account, rejects unsafe or conflicting requests, and bounds waiting', (t) => {
  const { base, codex } = setup(t, ['stall', 'one']);
  const run = (...args) => runCli(base, ['usage', '--codex', codex, ...args]);
  const r = run('--account', 'one', '--json');
  assert.equal(r.status, 0);
  assert.deepEqual(
    JSON.parse(r.stdout).map((row) => row.name),
    ['one']
  );
  for (const args of [
    ['--timeout-ms', '0'],
    ['--timeout-ms', '120001'],
    ['--account', '../one'],
    ['--account', 'absent'],
    ['--select', '--json'],
    ['--select', '--account', 'one'],
    ['--select']
  ]) {
    assert.equal(run(...args).status, 1);
  }
  const stalled = run('--account', 'stall', '--json', '--timeout-ms', '250');
  assert.equal(stalled.status, 2);
  assert.equal(JSON.parse(stalled.stdout)[0].status, 'timeout');
});

test('usage rejects linked profiles and login files and reports a missing executable', (t) => {
  const { base } = setup(t, ['one', 'two', 'three']);
  fs.unlinkSync(path.join(base, 'one', 'auth.json'));
  fs.symlinkSync(path.join(base, 'two', 'auth.json'), path.join(base, 'one', 'auth.json'));
  fs.renameSync(path.join(base, 'three'), path.join(base, 'elsewhere'));
  fs.symlinkSync(path.join(base, 'elsewhere'), path.join(base, 'three'), 'dir');
  const r = runCli(base, ['usage', '--json', '--codex', path.join(base, 'absent')]);
  assert.equal(r.status, 2);
  assert.deepEqual(
    JSON.parse(r.stdout).map((r) => r.status),
    ['invalid-profile', 'codex-unavailable', 'invalid-profile']
  );
});

test('usage never treats damaged metadata as a clean empty registry', (t) => {
  const base = tempDir(t);
  assert.deepEqual(JSON.parse(runCli(base, ['usage', '--json']).stdout), []);
  fs.writeFileSync(path.join(base, 'registry.json'), '{');
  const r = runCli(base, ['usage', '--json']);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /Invalid registry/);
  assert.deepEqual(JSON.parse(r.stdout), []);
});

test('usage --select keeps the default on cancel and changes it only on explicit input', async (t) => {
  const { base, codex } = setup(t, ['one', 'two']);
  const preload = path.join(base, 'tty.cjs');
  fs.writeFileSync(preload, "Object.defineProperty(process.stdin,'isTTY',{value:true});");
  for (const [answer, expected] of [
    ['', 'one'],
    ['2', 'two']
  ]) {
    const p = spawn(
      process.execPath,
      ['--require', preload, cliPath, '--data-dir', base, 'usage', '--select', '--codex', codex],
      {
        env: { HOME: base, PATH: process.env.PATH },
        timeout: 8000
      }
    );
    let output = '',
      sent = false;
    p.stdout.on('data', (chunk) => {
      output += chunk;
      if (!sent && output.includes('blank to cancel')) {
        sent = true;
        p.stdin.write(answer + '\n');
      }
    });
    const [status] = await once(p, 'close');
    assert.equal(status, 0);
    assert.equal(sent, true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(base, 'registry.json'))).default_account, expected);
  }
});
