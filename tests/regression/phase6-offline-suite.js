'use strict';

/**
 * Phase 6 offline / structural regression suite (no live Hostinger load).
 * Run: node tests/regression/phase6-offline-suite.js
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const root = path.join(__dirname, '../..');
const results = [];

function record(id, module, scenario, expected, actual, status, evidence, ms) {
  results.push({
    testId: id,
    module,
    scenario,
    expected,
    actual,
    status,
    evidence,
    durationMs: ms,
  });
}

function run(id, module, scenario, expected, fn) {
  const t0 = Date.now();
  try {
    const actual = fn();
    record(id, module, scenario, expected, actual, 'Pass', actual, Date.now() - t0);
  } catch (err) {
    record(
      id,
      module,
      scenario,
      expected,
      err.message,
      'Fail',
      err.stack || err.message,
      Date.now() - t0,
    );
  }
}

run('P6-OFF-01', 'scripts', 'multi-api launcher exists', 'present', () => {
  assert.ok(fs.existsSync(path.join(root, 'scripts/start-multi-api.js')));
  return 'ok';
});

run('P6-OFF-02', 'glucose', 'critical durable enqueue on queue-full path', 'source present', () => {
  const src = fs.readFileSync(
    path.join(root, 'src/services/glucose.service.js'),
    'utf8',
  );
  assert.ok(src.includes('critical_alert_durable_enqueue') || src.includes('enqueueAlert'));
  assert.ok(src.includes('notify_dropped_queue_full'));
  assert.ok(src.includes('maybeCreateAlert'));
  assert.ok(/likelyCritical[\s\S]*enqueueAlert/.test(src));
  return 'notifySafely durable path present';
});

run('P6-OFF-03', 'push', 'enqueueAlert idempotent SQL', 'NOT EXISTS Pending/Processing', () => {
  const src = fs.readFileSync(
    path.join(root, 'src/services/push.service.js'),
    'utf8',
  );
  assert.ok(src.includes('NOT EXISTS'));
  assert.ok(src.includes("Status IN ('Pending', 'Processing')"));
  return 'idempotent enqueue';
});

run('P6-OFF-04', 'worker', 'Firebase-down defers AlertQueue (no silent drop)', 'deferred update', () => {
  const src = fs.readFileSync(
    path.join(root, 'src/workers/notification.worker.js'),
    'utf8',
  );
  assert.ok(src.includes('Firebase unavailable; deferred'));
  assert.ok(src.includes('recoverExpiredLeases'));
  assert.ok(!/if \(!firebase\.isReady\(\)\) return;/.test(src));
  return 'defer path present';
});

run('P6-OFF-05', 'security', 'prod bans test suppression flags', 'exit on banned env', () => {
  const src = fs.readFileSync(path.join(root, 'src/app.js'), 'utf8');
  assert.ok(src.includes('GLUCOSE_SKIP_NOTIFY'));
  assert.ok(src.includes('DISABLE_EXTERNAL_NOTIFY'));
  assert.ok(src.includes('PERF_BENCH'));
  return 'banned flags checked';
});

run('P6-OFF-06', 'db', 'pool session wait_timeout + idleTimeout present', 'present', () => {
  const src = fs.readFileSync(path.join(root, 'src/config/db.js'), 'utf8');
  assert.ok(src.includes('wait_timeout'));
  assert.ok(src.includes('idleTimeout'));
  assert.ok(
    src.includes('max_connections_per_hour') ||
      src.includes('quota') ||
      src.includes('CONNECTIONS_PER_HOUR') ||
      src.includes('ER_USER_LIMIT'),
  );
  return 'pool hardening present';
});

const failed = results.filter((r) => r.status === 'Fail');
console.log(`Phase6 offline: ${results.length - failed.length}/${results.length} passed`);
for (const r of results) {
  console.log(`${r.status.padEnd(4)} ${r.testId} ${r.scenario} (${r.durationMs}ms)`);
}
if (failed.length) process.exit(1);
