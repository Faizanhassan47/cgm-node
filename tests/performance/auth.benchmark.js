'use strict';

/**
 * Auth login burst (expects 400/401 without valid creds — measures limiter + handler cost).
 * Set BENCH_AUTH_EMAIL / BENCH_AUTH_PASSWORD for real 200s against staging.
 */
const { runProgressive } = require('./lib/bench');

async function main() {
  if (process.env.SKIP_AUTH_BENCH === '1') {
    console.log(JSON.stringify({ suite: 'auth', skipped: true }));
    return;
  }

  const email = process.env.BENCH_AUTH_EMAIL || 'bench-nonexistent@example.com';
  const password = process.env.BENCH_AUTH_PASSWORD || 'invalid-password-xx';
  const list = process.env.BENCH_CONNECTIONS
    ? process.env.BENCH_CONNECTIONS.split(',').map((n) => Number(n.trim()))
    : [10, 50, 100, 250];
  const duration = Number(process.env.BENCH_DURATION || 5);

  const rows = await runProgressive({
    path: '/api/Auth/login',
    method: 'POST',
    duration,
    connectionsList: list,
    body: { email, password },
    headers: { 'content-type': 'application/json' },
    label: 'auth-login',
    stopErrorRate: 1, // 401s are expected without fixtures
  });

  console.log(JSON.stringify({ suite: 'auth-login', rows }, null, 2));
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
