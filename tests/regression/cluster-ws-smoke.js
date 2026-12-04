'use strict';

/**
 * Smoke-verify sticky + cluster-adapter modules resolve (no Redis).
 * Full multi-worker emit fan-out requires CLUSTER_WORKERS>=2 against local API.
 */
function main() {
  const sticky = require('@socket.io/sticky');
  const adapter = require('@socket.io/cluster-adapter');
  if (typeof sticky.setupMaster !== 'function') {
    throw new Error('sticky.setupMaster missing');
  }
  if (typeof sticky.setupWorker !== 'function') {
    throw new Error('sticky.setupWorker missing');
  }
  if (typeof adapter.createAdapter !== 'function') {
    throw new Error('cluster-adapter.createAdapter missing');
  }
  if (typeof adapter.setupPrimary !== 'function') {
    throw new Error('cluster-adapter.setupPrimary missing');
  }
  const clusterJs = require('fs').readFileSync(
    require('path').join(__dirname, '..', '..', 'src', 'cluster.js'),
    'utf8',
  );
  if (!clusterJs.includes('setupMaster') || !clusterJs.includes('setupWorker')) {
    throw new Error('cluster.js missing sticky wiring');
  }
  const hub = require('fs').readFileSync(
    require('path').join(__dirname, '..', '..', 'src', 'websocket', 'glucoseHub.js'),
    'utf8',
  );
  if (!hub.includes('createAdapter') || !hub.includes('CGM_CLUSTER_WORKER')) {
    throw new Error('glucoseHub.js missing cluster-adapter wiring');
  }
  console.log(
    JSON.stringify({
      pass: true,
      sticky: Object.keys(sticky),
      adapter: Object.keys(adapter),
      note: 'Modules + wiring verified. Run CLUSTER_WORKERS=2 against local DB for live fan-out.',
    }),
  );
}

main();
