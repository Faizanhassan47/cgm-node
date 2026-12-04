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

run('P6-OFF-01', 'deploy', 'scaling-profiles.json loads', '4 profiles', () => {
  const data = JSON.parse(
    fs.readFileSync(path.join(root, 'deploy/scaling-profiles.json'), 'utf8'),
  );
  const keys = Object.keys(data.profiles);
  assert.ok(keys.length >= 4, `expected >=4 profiles, got ${keys.length}`);
  assert.strictEqual(data.hostinger_constraints.max_user_connections, 75);
  return `profiles=${keys.join(',')}`;
});

run('P6-OFF-02', 'deploy', 'nginx prod config has least_conn + no POST retry', 'present', () => {
  const conf = fs.readFileSync(
    path.join(root, 'deploy/nginx/cgm-api.conf'),
    'utf8',
  );
  assert.ok(conf.includes('least_conn'), 'missing least_conn');
  assert.ok(conf.includes('proxy_next_upstream off'), 'must disable POST retries');
  assert.ok(conf.includes('keepalive'), 'missing upstream keepalive');
  assert.ok(conf.includes('ssl'), 'missing TLS server');
  return 'ok';
});

run('P6-OFF-03', 'deploy', 'nginx staging + dev configs exist', '3 files', () => {
  for (const f of [
    'deploy/nginx/cgm-api.conf',
    'deploy/nginx/cgm-api.staging.conf',
    'deploy/nginx/cgm-api.dev.conf',
  ]) {
    assert.ok(fs.existsSync(path.join(root, f)), `missing ${f}`);
  }
  return '3 configs';
});

run('P6-OFF-04', 'deploy', 'ecosystem + multi-api scripts exist', 'present', () => {
  assert.ok(fs.existsSync(path.join(root, 'deploy/ecosystem.config.cjs')));
  assert.ok(fs.existsSync(path.join(root, 'scripts/start-multi-api.js')));
  assert.ok(fs.existsSync(path.join(root, 'scripts/apply-scaling-profile.js')));
  return 'ok';
});

run('P6-OFF-05', 'glucose', 'critical durable enqueue on queue-full path', 'source present', () => {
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

run('P6-OFF-06', 'push', 'enqueueAlert idempotent SQL', 'NOT EXISTS Pending/Processing', () => {
  const src = fs.readFileSync(
    path.join(root, 'src/services/push.service.js'),
    'utf8',
  );
  assert.ok(src.includes('NOT EXISTS'));
  assert.ok(src.includes("Status IN ('Pending', 'Processing')"));
  return 'idempotent enqueue';
});

run('P6-OFF-07', 'worker', 'Firebase-down defers AlertQueue (no silent drop)', 'deferred update', () => {
  const src = fs.readFileSync(
    path.join(root, 'src/workers/notification.worker.js'),
    'utf8',
  );
  assert.ok(src.includes('Firebase unavailable; deferred'));
  assert.ok(src.includes('recoverExpiredLeases'));
  assert.ok(!/if \(!firebase\.isReady\(\)\) return;/.test(src));
  return 'defer path present';
});

run('P6-OFF-08', 'security', 'prod bans test suppression flags', 'exit on banned env', () => {
  const src = fs.readFileSync(path.join(root, 'src/app.js'), 'utf8');
  assert.ok(src.includes('GLUCOSE_SKIP_NOTIFY'));
  assert.ok(src.includes('DISABLE_EXTERNAL_NOTIFY'));
  assert.ok(src.includes('PERF_BENCH'));
  return 'banned flags checked';
});

run('P6-OFF-09', 'config', 'apply-scaling-profile prints staging-4c-8g', 'DB_POOL_LIMIT=8', () => {
  const { execFileSync } = require('child_process');
  const out = execFileSync(
    process.execPath,
    ['scripts/apply-scaling-profile.js', 'staging-4c-8g'],
    { cwd: root, encoding: 'utf8' },
  );
  assert.ok(out.includes('DB_POOL_LIMIT=8'));
  assert.ok(out.includes('API_PORTS=5002,5003'));
  return out.split('\n').slice(0, 4).join(' | ');
});

run('P6-OFF-10', 'db', 'pool session wait_timeout + idleTimeout present', 'present', () => {
  const src = fs.readFileSync(path.join(root, 'src/config/db.js'), 'utf8');
  assert.ok(src.includes('wait_timeout'));
  assert.ok(src.includes('idleTimeout'));
  assert.ok(src.includes('max_connections_per_hour') || src.includes('quota') || src.includes('CONNECTIONS_PER_HOUR') || src.includes('ER_USER_LIMIT'));
  return 'pool hardening present';
});

const failed = results.filter((r) => r.status === 'Fail');
const outPath = path.join(root, 'docs/PHASE6_OFFLINE_TEST_RESULTS.json');
fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, JSON.stringify({ generatedAt: new Date().toISOString(), results }, null, 2));

console.log(`Phase6 offline: ${results.length - failed.length}/${results.length} passed`);
for (const r of results) {
  console.log(`${r.status.padEnd(4)} ${r.testId} ${r.scenario} (${r.durationMs}ms)`);
}
if (failed.length) process.exit(1);
