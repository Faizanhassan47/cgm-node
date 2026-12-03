'use strict';

/** Mixed: health + optional glucose latest (if token set). */
const { runOnce } = require('./lib/bench');

async function main() {
  const duration = Number(process.env.BENCH_DURATION || 8);
  const connections = Number(process.env.BENCH_MIXED_CONNECTIONS || 100);
  const token = process.env.BENCH_ACCESS_TOKEN;

  const health = await runOnce({
    path: '/health',
    connections: Math.ceil(connections * 0.7),
    duration,
    title: 'mixed-health',
  });

  let glucose = null;
  if (token) {
    glucose = await runOnce({
      path: '/api/Glucose/latest',
      connections: Math.ceil(connections * 0.3),
      duration,
      headers: { authorization: `Bearer ${token}` },
      title: 'mixed-glucose-latest',
    });
  }

  console.log(
    JSON.stringify(
      {
        suite: 'mixed-workload',
        health,
        glucose: glucose || { skipped: true },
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
