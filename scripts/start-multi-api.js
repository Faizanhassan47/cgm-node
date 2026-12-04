'use strict';

/**
 * Launch N independent API processes on consecutive ports (no nested cluster).
 *
 *   node scripts/start-multi-api.js
 *   API_PORTS=5001,5002,5003,5004 node scripts/start-multi-api.js
 *
 * Pair with a single: npm run start:worker
 */
const { spawn } = require('child_process');
const path = require('path');

const root = path.join(__dirname, '..');
const ports = String(process.env.API_PORTS || '5001,5002,5003,5004')
  .split(/[,;\s]+/)
  .map((s) => s.trim())
  .filter(Boolean)
  .map((p) => Number(p))
  .filter((n) => Number.isFinite(n) && n > 0);

if (!ports.length) {
  console.error('[multi-api] No valid API_PORTS');
  process.exit(1);
}

const children = [];

function startOne(port) {
  const env = {
    ...process.env,
    PROCESS_ROLE: 'api',
    PORT: String(port),
    CLUSTER_WORKERS: '0',
  };
  const child = spawn(process.execPath, ['src/api.js'], {
    cwd: root,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (buf) => {
    process.stdout.write(`[api:${port}] ${buf}`);
  });
  child.stderr.on('data', (buf) => {
    process.stderr.write(`[api:${port}] ${buf}`);
  });
  child.on('exit', (code, signal) => {
    console.warn(
      `[multi-api] api:${port} exited code=${code} signal=${signal}; restarting in 1s`,
    );
    setTimeout(() => {
      const idx = children.findIndex((c) => c.port === port);
      const next = startOne(port);
      if (idx >= 0) children[idx] = { port, child: next };
      else children.push({ port, child: next });
    }, 1000);
  });
  return child;
}

for (const port of ports) {
  children.push({ port, child: startOne(port) });
  console.log(`[multi-api] started API on ${port}`);
}

function shutdown() {
  console.log('[multi-api] shutting down children…');
  for (const { child } of children) {
    try {
      child.removeAllListeners('exit');
      child.kill('SIGTERM');
    } catch (_) {
      /* ignore */
    }
  }
  setTimeout(() => process.exit(0), 2000).unref();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
