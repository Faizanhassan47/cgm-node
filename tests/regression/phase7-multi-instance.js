'use strict';

/**
 * Phase 7 — multi-instance request distribution WITHOUT Nginx (Windows blocker).
 * Spawns N loadtest API children on consecutive ports; client round-robins.
 *
 *   CGM_ALLOW_STAGING_DB=1 node tests/regression/phase7-multi-instance.js
 */
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '../..');
const INSTANCES = Number(process.env.P7_INSTANCES || 2);
const BASE_PORT = Number(process.env.P7_BASE_PORT || 5002);
const results = [];
const children = [];

function record(id, scenario, status, evidence) {
  results.push({ testId: id, scenario, status, evidence });
  console.log(`${status} ${id} ${scenario}`, evidence || '');
}

function request(port, method, urlPath, { token, body } = {}) {
  return new Promise((resolve) => {
    const payload = body == null ? null : Buffer.from(JSON.stringify(body));
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: urlPath,
        method,
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(payload ? { 'Content-Length': payload.length } : {}),
        },
        timeout: 20000,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode,
            raw: Buffer.concat(chunks).toString('utf8'),
            port,
          });
        });
      },
    );
    req.on('error', (err) => resolve({ status: 0, error: err.message, port }));
    if (payload) req.write(payload);
    req.end();
  });
}

function waitHealth(port, ms = 45000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = async () => {
      const r = await request(port, 'GET', '/health');
      if (r.status === 200) return resolve();
      if (Date.now() - start > ms) return reject(new Error(`health ${port}`));
      setTimeout(tick, 400);
    };
    tick();
  });
}

function startApi(port) {
  const child = spawn(
    process.execPath,
    ['scripts/start-loadtest-api.js'],
    {
      cwd: root,
      env: {
        ...process.env,
        CGM_ALLOW_STAGING_DB: '1',
        API_PORT: String(port),
        PORT: String(port),
        PROCESS_ROLE: 'api',
        DB_POOL_LIMIT: process.env.DB_POOL_LIMIT || '4',
        CLUSTER_WORKERS: '0',
        DISABLE_EXTERNAL_NOTIFY: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  child.stdout.on('data', (b) => process.stdout.write(`[api:${port}] ${b}`));
  child.stderr.on('data', (b) => process.stderr.write(`[api:${port}] ${b}`));
  children.push({ port, child });
  return child;
}

async function main() {
  if (String(process.env.CGM_ALLOW_STAGING_DB || '') !== '1') {
    record(
      'P7-MI-00',
      'staging flag',
      'Blocked',
      'CGM_ALLOW_STAGING_DB!=1',
    );
    writeOut();
    return;
  }

  const ports = Array.from({ length: INSTANCES }, (_, i) => BASE_PORT + i);
  for (const p of ports) startApi(p);
  try {
    for (const p of ports) await waitHealth(p);
    record('P7-MI-01', `start ${INSTANCES} API instances`, 'Pass', { ports });
  } catch (err) {
    record('P7-MI-01', `start ${INSTANCES} API instances`, 'Fail', err.message);
    cleanup();
    writeOut();
    process.exit(1);
  }

  // Distribution: hit each port health equally
  const hits = Object.fromEntries(ports.map((p) => [p, 0]));
  for (let i = 0; i < ports.length * 10; i += 1) {
    const p = ports[i % ports.length];
    const r = await request(p, 'GET', '/health');
    if (r.status === 200) hits[p] += 1;
  }
  const balanced = ports.every((p) => hits[p] === 10);
  record('P7-MI-02', 'client round-robin distribution', balanced ? 'Pass' : 'Fail', hits);

  // Auth isolation: missing token on each instance
  let authOk = true;
  for (const p of ports) {
    const r = await request(p, 'POST', '/api/Glucose/measurement', {
      body: { sensorId: 1 },
    });
    if (r.status !== 401) authOk = false;
  }
  record('P7-MI-03', 'auth enforced on every instance', authOk ? 'Pass' : 'Fail', {});

  // One instance stop — others remain
  if (ports.length >= 2) {
    const victim = children[0];
    victim.child.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 1500));
    const survivor = ports[1];
    const r = await request(survivor, 'GET', '/health');
    record(
      'P7-MI-04',
      'survivor healthy after peer stop',
      r.status === 200 ? 'Pass' : 'Fail',
      { survivor, status: r.status },
    );
  } else {
    record('P7-MI-04', 'survivor after peer stop', 'Blocked', 'need >=2 instances');
  }

  // Metrics pool on survivor
  const livePort = ports.find((p) => children.some((c) => c.port === p && !c.child.killed)) || ports[ports.length - 1];
  const metrics = await new Promise((resolve) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: livePort,
        path: '/metrics',
        headers: { 'x-metrics-token': process.env.METRICS_TOKEN || 'local-metrics-token' },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
          } catch {
            resolve(null);
          }
        });
      },
    );
    req.on('error', () => resolve(null));
    req.end();
  });
  record(
    'P7-MI-05',
    'DB pool stats exposed per instance',
    metrics?.database?.pool ? 'Pass' : 'Fail',
    metrics?.database?.pool || null,
  );

  record(
    'P7-MI-06',
    'Nginx request distribution',
    'Blocked',
    'No WSL/Linux Nginx on this host — client RR only',
  );

  cleanup();
  writeOut();
  if (results.some((r) => r.status === 'Fail')) process.exit(1);
}

function cleanup() {
  for (const { child } of children) {
    try {
      child.removeAllListeners('exit');
      child.kill('SIGKILL');
    } catch (_) {}
  }
}

function writeOut() {
  fs.writeFileSync(
    path.join(root, 'docs/PHASE7_MULTI_INSTANCE_RESULTS.json'),
    JSON.stringify(
      { at: new Date().toISOString(), instances: INSTANCES, results },
      null,
      2,
    ),
  );
}

process.on('SIGINT', () => {
  cleanup();
  process.exit(1);
});

main().catch((err) => {
  console.error(err);
  cleanup();
  process.exit(1);
});
