'use strict';

/**
 * Background worker entry — notification / wellness jobs only.
 * Does not bind an HTTP port.
 *
 *   node src/worker.js
 *   npm run start:worker
 */
process.env.PROCESS_ROLE = 'worker';

const { loadEnv } = require('./config/env');
loadEnv();

const { main } = require('./app');

main().catch((err) => {
  console.error('Worker failed to start:', err.message || err);
  process.exit(1);
});
