'use strict';

/**
 * Glucose write bench — requires BENCH_ACCESS_TOKEN (+ optional BENCH_SENSOR_ID).
 */
const { runProgressive } = require('./lib/bench');

async function main() {
  const token = process.env.BENCH_ACCESS_TOKEN;
  if (!token) {
    console.log(
      JSON.stringify({
        suite: 'glucose-write',
        skipped: true,
        reason: 'Set BENCH_ACCESS_TOKEN (and ideally BENCH_SENSOR_ID).',
      }),
    );
    return;
  }

  const sensorId = Number(process.env.BENCH_SENSOR_ID || 0);
  const list = process.env.BENCH_CONNECTIONS
    ? process.env.BENCH_CONNECTIONS.split(',').map((n) => Number(n.trim()))
    : [10, 50, 100];
  const duration = Number(process.env.BENCH_DURATION || 5);

  const rows = await runProgressive({
    path: '/api/Glucose/measurement',
    method: 'POST',
    duration,
    connectionsList: list,
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: {
      sensorId: sensorId || undefined,
      glucoseValue: 110,
      measurementTime: new Date().toISOString(),
    },
    label: 'glucose-write',
  });

  console.log(JSON.stringify({ suite: 'glucose-write', rows }, null, 2));
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
