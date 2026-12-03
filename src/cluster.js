'use strict';

/**
 * Optional multi-process API launcher (disabled by default).
 *
 * Enable with:
 *   CLUSTER_WORKERS=2 PROCESS_ROLE=api node src/cluster.js
 *
 * Requirements before production enablement:
 * - Sticky sessions or Redis Socket.IO adapter for WebSockets
 * - Distributed rate limiting (in-memory limiters are per-process)
 * - Notification workers MUST run separately (PROCESS_ROLE=worker)
 * - DB pool size × worker count must stay under MySQL max_connections
 *
 * Do not enable until distributed state is approved.
 */
const cluster = require('cluster');
const os = require('os');
const { loadEnv, getEnv } = require('./config/env');

loadEnv();
const env = getEnv();

const workers = Math.max(
  0,
  Number(env.clusterWorkers || process.env.CLUSTER_WORKERS || 0),
);

if (workers <= 0) {
  console.error(
    '[cluster] Set CLUSTER_WORKERS>=1 before using cluster mode. Example: CLUSTER_WORKERS=2 node src/cluster.js',
  );
  process.exit(1);
}

// Cluster must never start notification workers inside each fork.
process.env.PROCESS_ROLE = 'api';

if (cluster.isPrimary) {
  const count = Math.min(workers, os.cpus().length);
  console.log(
    `[cluster] primary ${process.pid} forking ${count} API workers (cpus=${os.cpus().length})`,
  );

  for (let i = 0; i < count; i += 1) {
    cluster.fork();
  }

  cluster.on('exit', (worker, code, signal) => {
    console.warn(
      `[cluster] worker ${worker.process.pid} exited code=${code} signal=${signal}; restarting`,
    );
    cluster.fork();
  });

  const shutdown = (signal) => {
    console.log(`[cluster] ${signal} shutting down workers…`);
    for (const id of Object.keys(cluster.workers || {})) {
      cluster.workers[id]?.process.kill(signal);
    }
    setTimeout(() => process.exit(0), 5_000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
} else {
  const { main } = require('./app');
  main().catch((err) => {
    console.error('[cluster] worker failed:', err.message || err);
    process.exit(1);
  });
}
