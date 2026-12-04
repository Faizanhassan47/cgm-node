'use strict';

/**
 * Phase 7 constant-arrival-rate glucose benches (Node, no k6 required).
 * Counts actual DB rows for lt_phase3_* sensors.
 *
 *   CGM_ALLOW_STAGING_DB=1 node tests/performance/phase7-car-bench.js
 *
 * Env:
 *   BASE=http://127.0.0.1:5002
 *   RATES=5,10,20
 *   DURATION_SEC=30
 *   MODE=single|bulk
 *   BULK_SIZES=10,25,50,100,250,500
 *   BULK_RPS=2
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const mysql = require('mysql2/promise');
const dotenv = require('dotenv');

const root = path.join(__dirname, '../..');
dotenv.config({ path: path.join(root, '.env'), override: true });
const lt = path.join(root, '.env.loadtest');
if (fs.existsSync(lt)) {
  const parsed = dotenv.parse(fs.readFileSync(lt));
  for (const [k, v] of Object.entries(parsed)) {
    if (
      [
        'DB_HOST',
        'DB_PORT',
        'DB_USER',
        'DB_PASSWORD',
        'DB_NAME',
        'DB_CONNECTION_STRING',
        'JWT_SECRET',
        'JWT_REFRESH_SECRET',
        'JWT_ISSUER',
      ].includes(k)
    ) {
      continue;
    }
    process.env[k] = v;
  }
}

if (String(process.env.CGM_ALLOW_STAGING_DB || '') !== '1') {
  console.error('Refusing: set CGM_ALLOW_STAGING_DB=1 for Hostinger benches');
  process.exit(1);
}

const BASE = (process.env.BASE || 'http://127.0.0.1:5002').replace(/\/$/, '');
const USERS = JSON.parse(
  fs.readFileSync(path.join(root, 'tests/loadtest-data/phase3-users.json'), 'utf8'),
);
const RUN_ID = Date.now() % 1_000_000_000;

function parseConn() {
  const raw = process.env.DB_CONNECTION_STRING;
  if (!raw) throw new Error('DB_CONNECTION_STRING required');
  const c = Object.fromEntries(
    String(raw)
      .split(';')
      .filter(Boolean)
      .map((item) => {
        const i = item.indexOf('=');
        return [item.slice(0, i).trim().toLowerCase(), item.slice(i + 1).trim()];
      }),
  );
  return {
    host: c.server || c.host,
    port: c.port ? Number(c.port) : 3306,
    user: c.user || c['user id'],
    password: c.password || '',
    database: c.database || c['initial catalog'],
    ssl: { rejectUnauthorized: false },
  };
}

function request(method, urlPath, { token, body, timeoutMs = 30000 } = {}) {
  return new Promise((resolve) => {
    const u = new URL(urlPath, BASE);
    const payload = body == null ? null : Buffer.from(JSON.stringify(body));
    const t0 = process.hrtime.bigint();
    const req = http.request(
      {
        protocol: u.protocol,
        hostname: u.hostname,
        port: u.port,
        path: u.pathname,
        method,
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(payload ? { 'Content-Length': payload.length } : {}),
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const ms = Number(process.hrtime.bigint() - t0) / 1e6;
          const raw = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = raw ? JSON.parse(raw) : null;
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode, ms, json, raw });
        });
      },
    );
    req.on('timeout', () => {
      req.destroy();
      resolve({ status: 0, ms: timeoutMs, json: null, error: 'timeout' });
    });
    req.on('error', (err) => {
      resolve({ status: 0, ms: Number(process.hrtime.bigint() - t0) / 1e6, error: err.message });
    });
    if (payload) req.write(payload);
    req.end();
  });
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[idx];
}

async function openDb() {
  const conn = await mysql.createConnection(parseConn());
  await conn.query('SET SESSION wait_timeout=600, interactive_timeout=600');
  return conn;
}

async function countGlucose(sourceLike = null) {
  const conn = await openDb();
  try {
    if (sourceLike) {
      const [rows] = await conn.query(
        `SELECT COUNT(*) AS c
         FROM GlucoseMeasurements gm
         JOIN Users u ON u.Id = gm.UserId
         WHERE u.Email LIKE 'lt_phase3_%@loadtest.local'
           AND gm.Source = ?`,
        [sourceLike],
      );
      return Number(rows[0].c);
    }
    const [rows] = await conn.query(
      `SELECT COUNT(*) AS c
       FROM GlucoseMeasurements gm
       JOIN Users u ON u.Id = gm.UserId
       WHERE u.Email LIKE 'lt_phase3_%@loadtest.local'`,
    );
    return Number(rows[0].c);
  } finally {
    await conn.end().catch(() => {});
  }
}

async function poolStats(base) {
  const token = process.env.METRICS_TOKEN || 'local-metrics-token';
  const res = await request('GET', '/metrics', { token });
  // metrics uses header x-metrics-token
  return new Promise((resolve) => {
    const u = new URL('/metrics', base);
    const req = http.request(
      {
        hostname: u.hostname,
        port: u.port,
        path: '/metrics',
        method: 'GET',
        headers: { 'x-metrics-token': token },
      },
      (r) => {
        const chunks = [];
        r.on('data', (c) => chunks.push(c));
        r.on('end', () => {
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
}

async function runCar({ rate, durationSec, source }) {
  const latencies = [];
  let ok = 0;
  let fail = 0;
  let dropped = 0;
  const intervalMs = 1000 / rate;
  const endAt = Date.now() + durationSec * 1000;
  let iter = 0;
  const inFlight = new Set();
  // Stay inside active sensor window (started ~7d ago). Unique per-run seconds.
  const epochBase =
    Date.now() - 2 * 3600_000 - (RUN_ID % 50_000) * 1000 - rate * 1_000_000;

  const fire = async () => {
    const u = USERS[iter % USERS.length];
    const myIter = iter;
    iter += 1;
    if (!u?.accessToken) {
      dropped += 1;
      return;
    }
    const t = new Date(epochBase - myIter * 1000);
    t.setMilliseconds(0);
    // Keep within signed 32-bit range; uniqueness is per-sensor.
    const seq = ((RUN_ID % 900_000) + myIter) % 2_000_000_000;
    const res = await request('POST', '/api/Glucose/measurement', {
      token: u.accessToken,
      body: {
        sensorId: u.sensorId,
        glucoseValue: 90 + (myIter % 40),
        measurementTime: t.toISOString(),
        sequenceNumber: seq,
        source,
      },
    });
    latencies.push(res.ms);
    if (res.status >= 200 && res.status < 300) ok += 1;
    else {
      fail += 1;
      if (fail <= 3) {
        console.warn('[single] fail sample', res.status, res.raw?.slice?.(0, 180));
      }
    }
  };

  let nextAt = Date.now();
  while (Date.now() < endAt) {
    const now = Date.now();
    if (now >= nextAt) {
      const p = fire();
      inFlight.add(p);
      p.finally(() => inFlight.delete(p));
      nextAt += intervalMs;
      if (nextAt < now - 1000) {
        dropped += 1;
        nextAt = now;
      }
    } else {
      await new Promise((r) => setTimeout(r, Math.min(5, nextAt - now)));
    }
  }
  await Promise.all([...inFlight]);
  const sorted = latencies.slice().sort((a, b) => a - b);
  return {
    rate,
    durationSec,
    ok,
    fail,
    dropped,
    httpRps: ok / durationSec,
    p50: Number(percentile(sorted, 50).toFixed(2)),
    p95: Number(percentile(sorted, 95).toFixed(2)),
    p99: Number(percentile(sorted, 99).toFixed(2)),
    samples: sorted.length,
  };
}

async function runBulk({ batchSize, requests }) {
  const latencies = [];
  let ok = 0;
  let fail = 0;
  let claimedInserted = 0;
  const tWall0 = Date.now();

  for (let iter = 1; iter <= requests; iter += 1) {
    // Rotate users so same-sensor lock contention does not dominate.
    const u = USERS[(iter * 17) % Math.min(USERS.length, 2000)];
    if (!u?.accessToken) {
      fail += 1;
      continue;
    }
    const readings = [];
    const baseMs =
      Date.now() -
      3 * 3600_000 -
      (RUN_ID % 20_000) * 1000 -
      batchSize * 10_000 -
      iter * (batchSize + 5) * 1000;
    for (let i = 0; i < batchSize; i += 1) {
      const t = new Date(baseMs - i * 1000);
      t.setMilliseconds(0);
      readings.push({
        glucoseValue: 85 + (i % 50),
        measurementTime: t.toISOString(),
        sequenceNumber: ((RUN_ID % 800_000) + iter * 10_000 + i) % 2_000_000_000,
      });
    }
    const res = await request('POST', '/api/Glucose/sync-bulk', {
      token: u.accessToken,
      body: {
        sensorId: u.sensorId,
        measurements: readings,
        source: `p7b-${RUN_ID}-${batchSize}`,
      },
      timeoutMs: 180000,
    });
    latencies.push(res.ms);
    if (res.status >= 200 && res.status < 300) {
      ok += 1;
      claimedInserted += Number(
        res.json?.insertedCount || res.json?.inserted || 0,
      );
    } else {
      fail += 1;
      if (iter === 1) {
        console.warn('[bulk] first failure', res.status, res.raw?.slice?.(0, 200));
      }
    }
    // Gentle pacing for Hostinger
    await new Promise((r) => setTimeout(r, 200));
  }

  const wallSec = Math.max(0.001, (Date.now() - tWall0) / 1000);
  const sorted = latencies.slice().sort((a, b) => a - b);
  return {
    batchSize,
    requests,
    wallSec: Number(wallSec.toFixed(2)),
    ok,
    fail,
    claimedInserted,
    claimedInsertsPerSec: Number((claimedInserted / wallSec).toFixed(2)),
    httpRps: Number((ok / wallSec).toFixed(2)),
    p50: Number(percentile(sorted, 50).toFixed(2)),
    p95: Number(percentile(sorted, 95).toFixed(2)),
    p99: Number(percentile(sorted, 99).toFixed(2)),
  };
}

async function main() {
  const health = await request('GET', '/health');
  if (health.status !== 200) {
    console.error('API not healthy at', BASE, health);
    process.exit(1);
  }

  const mode = process.env.MODE || 'single';
  const stages = [];
  const memBefore = process.memoryUsage();
  const metricsBefore = await poolStats(BASE);

  if (mode === 'single' || mode === 'all') {
    const rates = String(process.env.RATES || '5,10,20')
      .split(',')
      .map((x) => Number(x.trim()))
      .filter((n) => n > 0);
    const durationSec = Number(process.env.DURATION_SEC || 30);
    for (const rate of rates) {
      const source = `p7s-${RUN_ID}-${rate}`;
      console.log(`[bench] single CAR rate=${rate} dur=${durationSec}s source=${source}`);
      const before = await countGlucose(source);
      const t0 = Date.now();
      const httpStats = await runCar({ rate, durationSec, source });
      const after = await countGlucose(source);
      const wall = (Date.now() - t0) / 1000;
      const delta = after - before;
      const stage = {
        mode: 'single',
        source,
        ...httpStats,
        wallSec: Number(wall.toFixed(2)),
        dbRowsBefore: before,
        dbRowsAfter: after,
        dbNewRows: delta,
        actualInsertsPerSec: Number((delta / durationSec).toFixed(2)),
        passAcceptance:
          httpStats.fail === 0 &&
          httpStats.dropped === 0 &&
          httpStats.p95 < 500 &&
          Math.abs(delta - httpStats.ok) <= Math.max(2, httpStats.ok * 0.02),
      };
      stages.push(stage);
      console.log(JSON.stringify(stage));
      if (httpStats.p95 >= 500 || httpStats.fail > 0) {
        console.warn('[bench] stop escalate — acceptance failed');
        break;
      }
    }
  }

  if (mode === 'bulk' || mode === 'all') {
    const sizes = String(process.env.BULK_SIZES || '10,25,50,100,250,500')
      .split(',')
      .map((x) => Number(x.trim()))
      .filter((n) => n > 0);
    const requests = Number(process.env.BULK_REQUESTS || 3);
    for (const batchSize of sizes) {
      console.log(`[bench] bulk size=${batchSize} requests=${requests}`);
      const before = await countGlucose();
      const httpStats = await runBulk({ batchSize, requests });
      const after = await countGlucose();
      const delta = after - before;
      const stage = {
        mode: 'bulk',
        ...httpStats,
        dbRowsBefore: before,
        dbRowsAfter: after,
        dbNewRows: delta,
        actualInsertsPerSec: Number(
          (delta / Math.max(0.001, httpStats.wallSec)).toFixed(2),
        ),
        passAcceptance:
          httpStats.fail === 0 &&
          httpStats.p95 < 500 &&
          delta >= 0,
      };
      stages.push(stage);
      console.log(JSON.stringify(stage));
      if (httpStats.fail > 0 || httpStats.p95 >= 5000) {
        console.warn('[bench] bulk stop escalate');
        break;
      }
    }
  }

  const metricsAfter = await poolStats(BASE);
  const memAfter = process.memoryUsage();
  const out = {
    at: new Date().toISOString(),
    base: BASE,
    runId: RUN_ID,
    stages,
    memoryMb: {
      before: Number((memBefore.rss / 1048576).toFixed(1)),
      after: Number((memAfter.rss / 1048576).toFixed(1)),
    },
    metricsBefore: metricsBefore
      ? {
          pool: metricsBefore.database?.pool,
          glucoseWrites: metricsBefore.glucoseWrites,
        }
      : null,
    metricsAfter: metricsAfter
      ? {
          pool: metricsAfter.database?.pool,
          glucoseWrites: metricsAfter.glucoseWrites,
          latency: metricsAfter.http?.latencyMs,
        }
      : null,
  };
  const outPath = path.join(root, 'docs/PHASE7_BENCH_RESULTS.json');
  fs.writeFileSync(outPath, JSON.stringify(out, null, 2));
  console.log('wrote', outPath);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
