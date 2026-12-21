const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tempDir } = require('./helpers');
const { GatewayService } = require('../dist/service');

function fakeSystem(t) {
  const calls = [];
  let active = false;
  const runner = (command, args) => {
    calls.push({ command, args });
    if (args.includes('is-active')) return { status: active ? 0 : 3, stdout: '', stderr: '' };
    if (args.includes('start')) active = true;
    if (args.includes('stop') || args.includes('disable')) active = false;
    return { status: 0, stdout: '', stderr: '' };
  };
  t.after(() => { active = false; });
  return { calls, runner, isActive: () => active };
}

test('service installation is owned, idempotent, and preserves account data on removal', (t) => {
  const dir = tempDir(t);
  const unitPath = path.join(dir, 'unit', 'cao-gateway.service');
  const accountFile = path.join(dir, 'accounts', 'auth.json');
  fs.mkdirSync(path.dirname(accountFile), { recursive: true });
  fs.writeFileSync(accountFile, 'private');
  const fake = fakeSystem(t);
  const service = new GatewayService(dir, {
    runner: fake.runner, unitPath, cliPath: '/usr/bin/cao', skipPortCheck: true
  });
  service.install();
  service.install();
  const unit = fs.readFileSync(unitPath, 'utf8');
  assert.match(unit, /# Managed by CAO/);
  assert.match(unit, /Restart=on-failure/);
  assert.match(unit, /gateway start --no-app-env/);
  assert.equal(fake.calls.filter((call) => call.args.includes('daemon-reload')).length, 2);
  service.uninstall();
  assert.equal(fs.existsSync(unitPath), false);
  assert.equal(fs.readFileSync(accountFile, 'utf8'), 'private');
});

test('service uninstall leaves the unit in place if stopping or disabling fails', (t) => {
  for (const action of ['stop', 'disable']) {
    const dir = tempDir(t);
    const unitPath = path.join(dir, 'cao-gateway.service');
    const service = new GatewayService(dir, {
      unitPath,
      runner: (_, args) => ({ status: args.includes(action) ? 1 : 0, stdout: '', stderr: '' })
    });
    service.install();
    assert.throws(() => service.uninstall(), new RegExp(action + ' failed'));
    assert.ok(fs.existsSync(unitPath));
  }
});

test('service lifecycle, logs, and doctor use the managed unit safely', async (t) => {
  const dir = tempDir(t);
  const unitPath = path.join(dir, 'cao-gateway.service');
  const fake = fakeSystem(t);
  const service = new GatewayService(dir, {
    runner: fake.runner, unitPath, cliPath: '/usr/bin/cao', skipPortCheck: true,
    journalctlPath: '/usr/bin/journalctl'
  });
  service.install();
  assert.equal(await service.start(), 'started');
  assert.equal(await service.start(), 'already running');
  assert.equal(fake.calls.filter((call) => call.args.includes('start')).length, 1);
  service.restart();
  service.enable();
  service.disable();
  const status = service.status();
  assert.equal(status.status, 0);
  const originalRunner = fake.runner;
  const logs = new GatewayService(dir, {
    runner: (command, args) => command.includes('journalctl')
      ? { status: 0, stdout: 'Bearer supersecret token=abc\n', stderr: '' }
      : originalRunner(command, args),
    unitPath, cliPath: '/usr/bin/cao', skipPortCheck: true
  });
  assert.equal(logs.logs(), 'Bearer <redacted> token=<redacted>\n');
  const issues = await logs.doctor();
  assert.ok(issues.some((issue) => issue.includes('not active')));
});
