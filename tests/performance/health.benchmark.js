'use strict';

/**
 * Health endpoint progressive load test.
 * Usage:
 *   node tests/performance/health.benchmark.js
 * Optional:
 *   BENCH_CONNECTIONS=10,50,100  BENCH_DURATION=8
 */
const { runProgressive } = require('./lib/bench');

async function main() {
  const list = process.env.BENCH_CONNECTIONS
    ? process.env.BENCH_CONNECTIONS.split(',').map((n) => Number(n.trim()))
    : [10, 50, 100, 250, 500, 1000, 2000];
  const duration = Number(process.env.BENCH_DURATION || 8);

  const rows = await runProgressive({
    path: '/health',
    method: 'GET',
    duration,
    connectionsList: list,
    label: 'health',
  });

  console.log(
    JSON.stringify(
      {
        suite: 'health',
        note: 'Pure JSON health — no DB. Compare with PERF_DISABLE_ACCESS_LOG=1 A/B.',
        rows,
      },
      null,
      2,
    ),
  );
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
