const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const manifest = require('../package.json');

const root = path.resolve(__dirname, '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cao-package-'));
const npm = (...args) => execFileSync(process.execPath, [process.env.npm_execpath, ...args], {
  cwd: root, encoding: 'utf8', timeout: 120000
});

try {
  // Check the exact build that passed the tests, without running publish hooks.
  const [pack] = JSON.parse(npm('pack', '--ignore-scripts', '--json', '--pack-destination', temp));
  for (const { path: file } of pack.files) {
    assert.match(file, /^(dist\/.+\.(js|d\.ts)|README(\.[a-z]+)?\.md|package\.json|LICENSE|CHANGELOG\.md)$/);
  }
  npm('install', '--prefix', temp, '--ignore-scripts', '--no-fund', '--no-audit',
    '--no-package-lock', path.join(temp, pack.filename));

  const pkg = path.join(temp, 'node_modules', manifest.name);
  assert.ok(fs.existsSync(path.join(pkg, manifest.types)));
  for (const alias of ['cao', 'codex-account-orchestrator']) {
    const binary = path.join(temp, 'node_modules', '.bin', alias);
    const run = (...args) => execFileSync(binary, args, {
      cwd: temp, encoding: 'utf8', timeout: 10000,
      env: { PATH: process.env.PATH, HOME: temp, USERPROFILE: temp }
    });
    assert.equal(run('--version').trim(), manifest.version);
    assert.deepEqual(JSON.parse(run('status', '--json')), []);
    console.log('Verified installed ' + alias + ' ' + manifest.version);
  }
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
