'use strict';

/**
 * Lightweight Socket.IO connect storm (auth required).
 * Requires: BENCH_ACCESS_TOKEN
 */
const { resolveBaseUrl } = require('./lib/bench');

async function main() {
  const token = process.env.BENCH_ACCESS_TOKEN;
  if (!token) {
    console.log(
      JSON.stringify({
        suite: 'websocket',
        skipped: true,
        reason: 'Set BENCH_ACCESS_TOKEN.',
      }),
    );
    return;
  }

  let io;
  try {
    // Optional peer dep — use socket.io-client if present, else skip.
    // eslint-disable-next-line import/no-extraneous-dependencies, global-require
    io = require('socket.io-client');
  } catch {
    console.log(
      JSON.stringify({
        suite: 'websocket',
        skipped: true,
        reason: 'Install socket.io-client to run this bench.',
      }),
    );
    return;
  }

  const base = resolveBaseUrl();
  const count = Number(process.env.BENCH_WS_CONNECTIONS || 50);
  const holdMs = Number(process.env.BENCH_WS_HOLD_MS || 3000);
  const url = `${base}/hubs/glucose`;

  const started = Date.now();
  let connected = 0;
  let failed = 0;
  const sockets = [];

  await Promise.all(
    Array.from({ length: count }, () =>
      new Promise((resolve) => {
        const s = io(url, {
          transports: ['websocket'],
          auth: { token },
          forceNew: true,
          timeout: 8000,
        });
        sockets.push(s);
        s.on('connect', () => {
          connected += 1;
          resolve();
        });
        s.on('connect_error', () => {
          failed += 1;
          resolve();
        });
      }),
    ),
  );

  await new Promise((r) => setTimeout(r, holdMs));
  for (const s of sockets) s.close();

  console.log(
    JSON.stringify(
      {
        suite: 'websocket',
        url,
        attempted: count,
        connected,
        failed,
        elapsedMs: Date.now() - started,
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
