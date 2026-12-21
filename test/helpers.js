const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const cliPath = path.resolve(__dirname, '..', 'dist', 'cli_main.js');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cao-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function runCli(baseDir, args, env = {}) {
  const result = spawnSync(process.execPath, [cliPath, '--data-dir', baseDir, ...args], {
    encoding: 'utf8',
    timeout: 10000,
    env: { HOME: baseDir, USERPROFILE: baseDir, PATH: process.env.PATH, NO_COLOR: '1', ...env }
  });
  if (result.error) throw result.error;
  return result;
}

module.exports = { cliPath, tempDir, runCli };
