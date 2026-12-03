'use strict';

/** Higher concurrency stress on /health. Stops early if unstable. */
const { runProgressive } = require('./lib/bench');

async function main() {
  const list = process.env.BENCH_CONNECTIONS
    ? process.env.BENCH_CONNECTIONS.split(',').map((n) => Number(n.trim()))
    : [500, 1000, 2000, 5000];
  const duration = Number(process.env.BENCH_DURATION || 6);

  const rows = await runProgressive({
    path: '/health',
    duration,
    connectionsList: list,
    label: 'stress-health',
    stopErrorRate: 0.1,
  });

  console.log(JSON.stringify({ suite: 'stress-health', rows }, null, 2));
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
