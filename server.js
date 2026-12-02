'use strict';

const http = require('http');
const { createApp } = require('./src/app');
const { pingWithRetry, dbConfig } = require('./src/config/db');
const { attachGlucoseHub } = require('./src/websocket/glucoseHub');
const { corsOrigins } = require('./src/middlewares/cors');
const {
  startNotificationWorkers,
} = require('./src/workers/notification.worker');
const firebase = require('./src/services/firebase.service');

/** Resolve Express mount path from a layer regexp. */
function layerMountPath(layer) {
  if (!layer.regexp) return '';
  if (layer.regexp.fast_slash) return '';
  const match = layer.regexp
    .toString()
    .replace('\\/?', '')
    .replace('(?=\\/|$)', '')
    .match(/^\/\^((?:\\[.*+?^${}()|[\]\\\/]|[^.*+?^${}()|[\]\\\/])*)/);
  if (!match) return '';
  return match[1].replace(/\\(.)/g, '$1');
}

/** Collect METHOD + path for every registered Express route. */
function listApiRoutes(app) {
  const routes = [];

  function walk(stack, prefix) {
    for (const layer of stack || []) {
      if (layer.route) {
        const methods = Object.keys(layer.route.methods)
          .filter((m) => layer.route.methods[m] && m !== '_all')
          .map((m) => m.toUpperCase());
        const full = `${prefix}${layer.route.path}`.replace(/\/{2,}/g, '/') || '/';
        for (const method of methods) {
          routes.push({ method, path: full });
        }
      } else if (layer.name === 'router' && layer.handle?.stack) {
        walk(layer.handle.stack, `${prefix}${layerMountPath(layer)}`);
      }
    }
  }

  walk(app._router?.stack, '');
  routes.sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method));
  return routes;
}

async function main() {
  await pingWithRetry();
  console.log(`[DB] Connected to ${dbConfig.host}/${dbConfig.database}`);
  try {
    const { ensureAuthTables } = require('./src/utils/ensure-auth-tables');
    await ensureAuthTables();
    console.log('[DB] Auth tables ready');
  } catch (err) {
    console.warn('[DB] ensureAuthTables skipped:', err.message || err);
  }

  const app = createApp();
  const server = http.createServer(app);
  const origins = corsOrigins();
  attachGlucoseHub(server, origins);

  startNotificationWorkers();

  const port = Number(process.env.API_PORT || process.env.PORT || 5000);
  // Bind on all interfaces so the Flutter device can reach the LAN IP.
  const host = process.env.API_HOST || '0.0.0.0';
  server.on('error', (err) => {
    if (err && err.code === 'EADDRINUSE') {
      console.error(
        `[API] Port ${port} is already in use. Close the other Node process, then save a file to retry.`,
      );
      process.exit(1);
    }
    console.error('[API] Server error:', err.message || err);
    process.exit(1);
  });

  server.listen(port, host, () => {
    const displayHost = host === '0.0.0.0' ? 'localhost' : host;
    const base = `http://${displayHost}:${port}`;
    const routes = listApiRoutes(app);
    const fcm = firebase.status();

    console.log('');
    console.log('========================================');
    console.log(' CGM New_node — hosted APIs');
    console.log('========================================');
    console.log(` Base URL : ${base}`);
    console.log(` WebSocket: ${base}/hubs/glucose`);
    console.log(
      ` FCM      : ${
        fcm.ready
          ? 'ready'
          : `not configured (${fcm.error || 'missing credentials'})`
      }`,
    );
    console.log(` Routes   : ${routes.length} total`);
    console.log('----------------------------------------');

    // Group by first path segment after /api (or health).
    const groups = new Map();
    for (const r of routes) {
      const parts = r.path.split('/').filter(Boolean);
      const group =
        parts[0] === 'api' ? parts[1] || 'api' : parts[0] || 'root';
      if (!groups.has(group)) groups.set(group, []);
      groups.get(group).push(r);
    }

    for (const [group, items] of groups) {
      console.log(` [${group}]`);
      for (const r of items) {
        console.log(`  ${r.method.padEnd(6)} ${base}${r.path}`);
      }
    }

    console.log('========================================');
    console.log('');
  });
}

main().catch((err) => {
  console.error('Failed to start:', err.message || err);
  process.exit(1);
});