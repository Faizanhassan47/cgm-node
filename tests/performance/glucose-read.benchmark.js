'use strict';

const { runProgressive } = require('./lib/bench');

async function main() {
  const token = process.env.BENCH_ACCESS_TOKEN;
  if (!token) {
    console.log(
      JSON.stringify({
        suite: 'glucose-read',
        skipped: true,
        reason: 'Set BENCH_ACCESS_TOKEN.',
      }),
    );
    return;
  }

  const list = process.env.BENCH_CONNECTIONS
    ? process.env.BENCH_CONNECTIONS.split(',').map((n) => Number(n.trim()))
    : [10, 50, 100, 250];
  const duration = Number(process.env.BENCH_DURATION || 5);

  const rows = await runProgressive({
    path: '/api/Glucose/latest',
    method: 'GET',
    duration,
    connectionsList: list,
    headers: { authorization: `Bearer ${token}` },
    label: 'glucose-read',
  });

  console.log(JSON.stringify({ suite: 'glucose-read', rows }, null, 2));
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
