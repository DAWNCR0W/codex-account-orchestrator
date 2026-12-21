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
  const expected = fs.readdirSync(path.join(root, 'src'), { recursive: true })
    .filter((file) => file.endsWith('.ts') && !file.endsWith('.d.ts'))
    .flatMap((file) => {
      const stem = 'dist/' + file.split(path.sep).join('/').slice(0, -3);
      return [stem + '.js', stem + '.d.ts'];
    });
  const compiled = pack.files.map((entry) => entry.path).filter((file) => file.startsWith('dist/'));
  assert.deepEqual(compiled.sort(), expected.sort(), 'Packed files do not match the TypeScript source tree');
  for (const { path: file } of pack.files) {
    if (!file.startsWith('dist/')) assert.match(file, /^(README(\.[a-z]+)?\.md|package\.json|LICENSE|CHANGELOG\.md)$/);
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
    assert.deepEqual(JSON.parse(run('usage', '--json')), []);
    assert.deepEqual(JSON.parse(run('status', '--doctor', '--json')).invalidFiles, []);
    console.log('Verified installed ' + alias + ' ' + manifest.version);
  }
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
