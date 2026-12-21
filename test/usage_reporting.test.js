const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { runCli, tempDir } = require('./helpers');
const {
  buildSavedUsageReport,
  renderSavedUsageReport
} = require('../dist/usage_output');

const NOW = Date.UTC(2026, 0, 15, 12, 0, 0);
const FUTURE_RESET = (NOW + 60 * 60 * 1000) / 1000;
const PAST_RESET = (NOW - 60 * 1000) / 1000;

function window(kind, usedPercent, resetsAt = FUTURE_RESET, windowDurationMins = 300) {
  return { kind, usedPercent, resetsAt, windowDurationMins };
}

function sample(observedAtMs, windows) {
  return { observedAtMs, windows };
}

function account(name, usage) {
  return { name, ...(usage ? { usage } : {}) };
}

function byAccount(report, kind, name) {
  return report.windows.find((entry) => entry.kind === kind).observations.find((entry) => entry.account === name);
}

test('missing, partial, and unknown-reset observations remain N/A and are not comparable', () => {
  const observedAtMs = NOW - 1000;
  const report = buildSavedUsageReport([
    account('missing'),
    account('partial', sample(observedAtMs, [window('primary', 25)])),
    account('unknown-reset', sample(observedAtMs, [window('primary', 50, null)]))
  ], NOW, 60_000);
  const primary = report.windows.find((entry) => entry.kind === 'primary');
  const secondary = report.windows.find((entry) => entry.kind === 'secondary');
  assert.equal(primary.validSamples, 1);
  assert.equal(primary.differencePp, null);
  assert.equal(secondary.validSamples, 0);
  assert.equal(secondary.differencePp, null);
  assert.equal(byAccount(report, 'primary', 'missing').state, 'missing');
  assert.equal(byAccount(report, 'secondary', 'partial').state, 'missing');
  assert.equal(byAccount(report, 'primary', 'unknown-reset').state, 'unknown_reset');
  assert.equal(byAccount(report, 'primary', 'unknown-reset').remainingPercent, null);
  const output = renderSavedUsageReport(report);
  assert.match(output, /missing: used=N\/A/);
  assert.match(output, /state=missing/);
  assert.match(output, /state=unknown_reset/);
  assert.match(output, /difference: N\/A/);
});

test('stale and expired observations are labeled and excluded from current comparisons', () => {
  const report = buildSavedUsageReport([
    account('fresh', sample(NOW - 1000, [window('primary', 20)])),
    account('stale', sample(NOW - 120_000, [window('primary', 40, PAST_RESET)])),
    account('expired', sample(NOW - 1000, [window('primary', 60, PAST_RESET)]))
  ], NOW, 60_000);
  const primary = report.windows.find((entry) => entry.kind === 'primary');
  assert.equal(primary.validSamples, 1);
  assert.equal(primary.differencePp, null);
  assert.equal(byAccount(report, 'primary', 'stale').state, 'stale');
  assert.equal(byAccount(report, 'primary', 'stale').expired, true);
  assert.equal(byAccount(report, 'primary', 'stale').remainingPercent, null);
  assert.equal(byAccount(report, 'primary', 'expired').state, 'expired');
  assert.equal(byAccount(report, 'primary', 'expired').remainingPercent, null);
  const output = renderSavedUsageReport(report);
  assert.match(output, /state=stale,expired/);
  assert.match(output, /state=expired/);
  assert.match(output, /reset_at=2026-01-15T11:59:00.000Z/);
  assert.match(output, /remaining=N\/A/);
});

test('fractional samples are rounded without floating-point noise', () => {
  const report = buildSavedUsageReport([
    account('a', sample(NOW - 1000, [window('primary', 13.333)])),
    account('b', sample(NOW - 1000, [window('primary', 63.333)]))
  ], NOW, 60_000);
  const primary = report.windows.find((entry) => entry.kind === 'primary');
  assert.equal(primary.validSamples, 2);
  assert.equal(primary.differencePp, 50);
  const output = renderSavedUsageReport(report);
  assert.match(output, /used=13.33%/);
  assert.match(output, /used=63.33%/);
  assert.match(output, /remaining=86.67%/);
  assert.match(output, /remaining=36.67%/);
  assert.match(output, /difference: 50 pp/);
  assert.doesNotMatch(output, /13\.333|63\.333|50\.00000000000001/);
});

test('a single valid observation reports N/A instead of a difference', () => {
  const report = buildSavedUsageReport([
    account('only', sample(NOW - 1000, [window('primary', 42)])),
    account('missing')
  ], NOW, 60_000);
  const primary = report.windows.find((entry) => entry.kind === 'primary');
  assert.equal(primary.validSamples, 1);
  assert.equal(primary.differencePp, null);
  const output = renderSavedUsageReport(report);
  assert.match(output, /valid samples: 1 \| difference: N\/A/);
});

test('equal and different usage in distinct windows is reported independently', () => {
  const equalShort = buildSavedUsageReport([
    account('a', sample(NOW - 1000, [window('primary', 40), window('secondary', 10, FUTURE_RESET, 10080)])),
    account('b', sample(NOW - 1000, [window('primary', 40), window('secondary', 70, FUTURE_RESET, 10080)]))
  ], NOW, 60_000);
  assert.equal(equalShort.windows.find((entry) => entry.kind === 'primary').differencePp, 0);
  assert.equal(equalShort.windows.find((entry) => entry.kind === 'secondary').differencePp, 60);
  const equalWeekly = buildSavedUsageReport([
    account('a', sample(NOW - 1000, [window('primary', 10), window('secondary', 80, FUTURE_RESET, 10080)])),
    account('b', sample(NOW - 1000, [window('primary', 20), window('secondary', 80, FUTURE_RESET, 10080)]))
  ], NOW, 60_000);
  assert.equal(equalWeekly.windows.find((entry) => entry.kind === 'primary').differencePp, 10);
  assert.equal(equalWeekly.windows.find((entry) => entry.kind === 'secondary').differencePp, 0);
  const output = renderSavedUsageReport(equalWeekly);
  assert.match(output, /Short window \(primary\): valid samples: 2 \| difference: 10 pp/);
  assert.match(output, /Weekly window \(secondary\): valid samples: 2 \| difference: 0 pp/);
});

test('last successful observation and reset timestamps are shown only when known', () => {
  const empty = renderSavedUsageReport(buildSavedUsageReport([account('missing')], NOW, 60_000));
  assert.match(empty, /Last saved successful observation: N\/A/);
  assert.match(empty, /reset_at=N\/A/);
  const observedAtMs = NOW - 1000;
  const report = buildSavedUsageReport([
    account('known', sample(observedAtMs, [window('primary', 25)]))
  ], NOW, 60_000);
  assert.equal(report.lastSuccessfulObservationMs, observedAtMs);
  const output = renderSavedUsageReport(report);
  assert.ok(output.includes(new Date(observedAtMs).toISOString()));
  assert.match(output, /reset_at=2026-01-15T13:00:00.000Z/);
});

test('gateway status presents stale and expired saved observations without a lookup', (t) => {
  const dir = tempDir(t);
  const names = ['fresh', 'stale', 'expired'];
  fs.writeFileSync(path.join(dir, 'registry.json'), JSON.stringify({
    accounts: names, default_account: 'fresh'
  }));
  for (const name of names) {
    fs.mkdirSync(path.join(dir, name));
    fs.writeFileSync(path.join(dir, name, 'auth.json'), JSON.stringify({
      tokens: { access_token: `${name}-token`, refresh_token: `${name}-refresh` }
    }));
  }
  const now = Date.now();
  const futureReset = Math.floor((now + 3_600_000) / 1000);
  const pastReset = Math.floor((now - 1000) / 1000);
  const statuses = Object.fromEntries(names.map((name, index) => [name, {
    usage: {
      observedAtMs: now - (name === 'stale' ? 120_000 : 1000),
      windows: [{
        kind: 'primary',
        usedPercent: (index + 1) * 10,
        windowDurationMins: 300,
        resetsAt: name === 'expired' ? pastReset : futureReset
      }]
    }
  }]));
  fs.writeFileSync(path.join(dir, 'account_status.json'), JSON.stringify({ statuses }));
  fs.writeFileSync(path.join(dir, 'gateway.json'), JSON.stringify({ usageRefreshMs: 60_000 }));
  const result = runCli(dir, ['gateway', 'status']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Saved settings:/);
  assert.match(result.stdout, /Verified local file state:/);
  assert.match(result.stdout, /Running gateway state: not verified/);
  assert.match(result.stdout, /valid samples: 1 \| difference: N\/A/);
  assert.match(result.stdout, /state=stale/);
  assert.match(result.stdout, /state=expired/);
  assert.ok(result.stdout.includes(new Date(pastReset * 1000).toISOString()));
});
