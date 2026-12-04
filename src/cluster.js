'use strict';

/**
 * Multi-process API launcher with sticky sessions + Socket.IO cluster adapter.
 *
 * Enable with:
 *   CLUSTER_WORKERS=2 PROCESS_ROLE=api node src/cluster.js
 *
 * Requirements:
 * - Sticky sessions (@socket.io/sticky) so WS upgrades stay on one worker
 * - @socket.io/cluster-adapter so room emits fan out across workers (no Redis)
 * - Notification workers MUST run separately (PROCESS_ROLE=worker)
 * - DB pool size × worker count must stay under MySQL max_connections
 */
const cluster = require('cluster');
const http = require('http');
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
process.env.CLUSTER_WORKERS = String(workers);

if (cluster.isPrimary) {
  const count = Math.min(workers, os.cpus().length);
  console.log(
    `[cluster] primary ${process.pid} forking ${count} API workers (cpus=${os.cpus().length})`,
  );

  try {
    const { setupMaster } = require('@socket.io/sticky');
    const { setupPrimary } = require('@socket.io/cluster-adapter');
    const host = env.apiHost || process.env.API_HOST || '0.0.0.0';
    const port = Number(env.apiPort || process.env.API_PORT || 5088);
    const httpServer = http.createServer();
    setupMaster(httpServer, { loadBalancingMethod: 'least-connection' });
    setupPrimary();
    httpServer.listen(port, host, () => {
      console.log(
        `[cluster] sticky primary listening on ${host}:${port} (workers=${count})`,
      );
    });
  } catch (err) {
    console.error(
      '[cluster] sticky/cluster-adapter setup failed:',
      err.message || err,
    );
    process.exit(1);
  }

  for (let i = 0; i < count; i += 1) {
    cluster.fork({ CGM_CLUSTER_WORKER: '1', CLUSTER_WORKERS: String(workers) });
  }

  cluster.on('exit', (worker, code, signal) => {
    console.warn(
      `[cluster] worker ${worker.process.pid} exited code=${code} signal=${signal}; restarting`,
    );
    cluster.fork({
      CGM_CLUSTER_WORKER: '1',
      CLUSTER_WORKERS: String(workers),
    });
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
  process.env.CGM_CLUSTER_WORKER = '1';
  const { setupWorker } = require('@socket.io/sticky');
  const { main } = require('./app');
  main()
    .then((server) => {
      if (!server) {
        throw new Error('API server was not started in cluster worker');
      }
      setupWorker(server);
      console.log(`[cluster] sticky worker ready pid=${process.pid}`);
    })
    .catch((err) => {
      console.error('[cluster] worker failed:', err.message || err);
      process.exit(1);
    });
}
