'use strict';

/**
 * API-only entry — HTTP + WebSocket, no background workers.
 *
 *   node src/api.js
 *   npm run start:api
 *
 * Pair with: npm run start:worker
 * Set WS_BRIDGE_URL + INTERNAL_API_TOKEN so workers can publish WS events.
 */
process.env.PROCESS_ROLE = process.env.PROCESS_ROLE || 'api';

const { loadEnv } = require('./config/env');
loadEnv();

const { main } = require('./app');

main().catch((err) => {
  console.error('API failed to start:', err.message || err);
  process.exit(1);
});
