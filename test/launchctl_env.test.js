const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { tempDir } = require('./helpers');

// Isolate both HOME and PATH. The test cannot call the machine's launchctl.
function exercise(t, previous, changeWhileRunning = false) {
  const home = tempDir(t);
  const valueFile = path.join(home, 'value');
  if (previous !== undefined) fs.writeFileSync(valueFile, previous);
  fs.writeFileSync(path.join(home, 'launchctl'), [
    '#!/bin/sh',
    'case "$1" in',
    '  getenv) [ -f "$HOME/value" ] && /bin/cat "$HOME/value" ;;',
    '  setenv) printf "%s" "$3" > "$HOME/value" ;;',
    '  unsetenv) /bin/rm -f "$HOME/value" ;;',
    '  *) exit 1 ;;',
    'esac'
  ].join('\n'), { mode: 0o755 });

  const script = [
    'const { applyLaunchctlEnv } = require(process.argv[1]);',
    'const fs = require("node:fs");',
    'const state = applyLaunchctlEnv("OPENAI_BASE_URL", "temporary");',
    'if (!state.applied || fs.readFileSync("value", "utf8") !== "temporary") process.exit(1);',
    'if (process.argv[2] === "edit") fs.writeFileSync("value", "user change");',
    'state.restore();'
  ].join('\n');
  execFileSync(process.execPath, ['-e', script, require.resolve('../dist/gateway/launchctl_env'),
    changeWhileRunning ? 'edit' : 'keep'], {
    cwd: home, env: { HOME: home, PATH: home }, timeout: 10000
  });
  return fs.existsSync(valueFile) ? fs.readFileSync(valueFile, 'utf8') : undefined;
}

test('launchctl restoration preserves the prior value or absence', { skip: process.platform === 'win32' }, (t) => {
  assert.equal(exercise(t, 'previous'), 'previous');
  assert.equal(exercise(t, undefined), undefined);
});

test('launchctl restoration preserves manual edits during the run', { skip: process.platform === 'win32' }, (t) => {
  assert.equal(exercise(t, 'previous', true), 'user change');
});
