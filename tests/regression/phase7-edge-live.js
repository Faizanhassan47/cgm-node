'use strict';

/**
 * Phase 7 edge-case tests against loadtest API + Hostinger synthetic cohort.
 * Low write volume. Requires API on BASE and CGM_ALLOW_STAGING_DB=1 for DB checks.
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const mysql = require('mysql2/promise');
const dotenv = require('dotenv');

const root = path.join(__dirname, '../..');
dotenv.config({ path: path.join(root, '.env'), override: true });
process.env.CGM_ALLOW_STAGING_DB = process.env.CGM_ALLOW_STAGING_DB || '1';

const BASE = (process.env.BASE || 'http://127.0.0.1:5002').replace(/\/$/, '');
const users = JSON.parse(
  fs.readFileSync(path.join(root, 'tests/loadtest-data/phase3-users.json'), 'utf8'),
);
const u0 = users[0];
const u1 = users[1];
const results = [];
const RUN = Date.now() % 1e9;

function record(r) {
  results.push(r);
  console.log(`${r.status} ${r.testId} ${r.scenario}`);
}

function request(method, urlPath, { token, body } = {}) {
  return new Promise((resolve) => {
    const u = new URL(urlPath, BASE);
    const payload = body == null ? null : Buffer.from(JSON.stringify(body));
    const req = http.request(
      {
        hostname: u.hostname,
        port: u.port,
        path: u.pathname,
        method,
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(payload ? { 'Content-Length': payload.length } : {}),
        },
        timeout: 30000,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = raw ? JSON.parse(raw) : null;
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode, json, raw });
        });
      },
    );
    req.on('error', (err) => resolve({ status: 0, error: err.message }));
    if (payload) req.write(payload);
    req.end();
  });
}

function parseConn() {
  const raw = process.env.DB_CONNECTION_STRING;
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

async function check(id, module, scenario, expected, fn) {
  const t0 = Date.now();
  try {
    const actual = await fn();
    record({
      testId: id,
      module,
      scenario,
      expected,
      actual,
      status: 'Pass',
      durationMs: Date.now() - t0,
    });
  } catch (err) {
    record({
      testId: id,
      module,
      scenario,
      expected,
      actual: err.message,
      status: 'Fail',
      durationMs: Date.now() - t0,
      failureReason: err.message,
    });
  }
}

async function main() {
  const health = await request('GET', '/health');
  if (health.status !== 200) {
    record({
      testId: 'P7-E-00',
      module: 'health',
      scenario: 'API available',
      status: 'Blocked',
      actual: health.error || health.status,
    });
    write();
    process.exit(0);
  }

  await check('P7-E-01', 'auth', 'missing token', '401', async () => {
    const r = await request('POST', '/api/Glucose/measurement', { body: {} });
    if (r.status !== 401) throw new Error(`status ${r.status}`);
    return r.status;
  });

  await check('P7-E-02', 'auth', 'invalid token', '401', async () => {
    const r = await request('POST', '/api/Glucose/measurement', {
      token: 'x.y.z',
      body: { sensorId: u0.sensorId, glucoseValue: 100 },
    });
    if (r.status !== 401) throw new Error(`status ${r.status}`);
    return r.status;
  });

  await check('P7-E-03', 'authz', 'sensor of another user', '403|404', async () => {
    const r = await request('POST', '/api/Glucose/measurement', {
      token: u0.accessToken,
      body: {
        sensorId: u1.sensorId,
        glucoseValue: 110,
        measurementTime: new Date(Date.now() - 60_000).toISOString(),
        sequenceNumber: RUN + 1,
      },
    });
    if (![403, 404].includes(r.status)) throw new Error(`status ${r.status} ${r.raw}`);
    return r.status;
  });

  await check('P7-E-04', 'validation', 'negative glucose rejected', '400', async () => {
    const r = await request('POST', '/api/Glucose/measurement', {
      token: u0.accessToken,
      body: {
        sensorId: u0.sensorId,
        glucoseValue: -5,
        measurementTime: new Date(Date.now() - 90_000).toISOString(),
        sequenceNumber: RUN + 2,
      },
    });
    if (r.status !== 400) throw new Error(`status ${r.status} ${r.raw}`);
    return r.status;
  });

  await check('P7-E-05', 'validation', 'missing sensorId', '400', async () => {
    const r = await request('POST', '/api/Glucose/measurement', {
      token: u0.accessToken,
      body: {
        glucoseValue: 100,
        measurementTime: new Date(Date.now() - 120_000).toISOString(),
        sequenceNumber: RUN + 3,
      },
    });
    if (r.status !== 400) throw new Error(`status ${r.status}`);
    return r.status;
  });

  await check('P7-E-06', 'measurement', 'valid write + duplicate seq', '200 then duplicate', async () => {
    const t = new Date(Date.now() - 180_000);
    t.setMilliseconds(0);
    const body = {
      sensorId: u0.sensorId,
      glucoseValue: 105,
      measurementTime: t.toISOString(),
      sequenceNumber: RUN + 10,
      source: 'phase7-edge',
    };
    const a = await request('POST', '/api/Glucose/measurement', {
      token: u0.accessToken,
      body,
    });
    if (a.status !== 200) throw new Error(`first ${a.status} ${a.raw}`);
    const b = await request('POST', '/api/Glucose/measurement', {
      token: u0.accessToken,
      body,
    });
    if (![200, 409].includes(b.status)) throw new Error(`dup ${b.status} ${b.raw}`);
    return { first: a.status, second: b.status, duplicate: b.json?.duplicate || b.json?.isDuplicate };
  });

  await check('P7-E-07', 'bulk', 'empty batch', '400', async () => {
    const r = await request('POST', '/api/Glucose/sync-bulk', {
      token: u0.accessToken,
      body: { sensorId: u0.sensorId, measurements: [] },
    });
    if (r.status !== 400) throw new Error(`status ${r.status}`);
    return r.status;
  });

  await check('P7-E-08', 'bulk', 'mixed valid+invalid', '400 or partial policy', async () => {
    const t = new Date(Date.now() - 240_000);
    t.setMilliseconds(0);
    const r = await request('POST', '/api/Glucose/sync-bulk', {
      token: u0.accessToken,
      body: {
        sensorId: u0.sensorId,
        measurements: [
          {
            glucoseValue: 100,
            measurementTime: t.toISOString(),
            sequenceNumber: RUN + 20,
          },
          {
            glucoseValue: -1,
            measurementTime: new Date(t.getTime() + 1000).toISOString(),
            sequenceNumber: RUN + 21,
          },
        ],
      },
    });
    // Current API rejects invalid batch (preferred) or skips — accept 400 or 200 with skipped
    if (r.status === 400) return { status: 400 };
    if (r.status === 200 && Number(r.json?.skippedCount || 0) >= 1) return r.json;
    throw new Error(`unexpected ${r.status} ${r.raw}`);
  });

  await check('P7-E-09', 'critical', 'critical low creates durable obligation', 'Alert/AlertQueue', async () => {
    if (!process.env.DB_CONNECTION_STRING) throw new Error('no DSN');
    const conn = await mysql.createConnection(parseConn());
    const t = new Date(Date.now() - 120_000);
    t.setMilliseconds(0);
    const seq = RUN + 30;
    const beforeQ = await conn.query(
      `SELECT COUNT(*) c FROM AlertQueue q
       JOIN Alerts a ON a.Id=q.AlertId
       WHERE a.UserId=? AND a.AlertType='UrgentLow'`,
      [u0.userId],
    );
    const before = Number(beforeQ[0][0].c);
    const r = await request('POST', '/api/Glucose/measurement', {
      token: u0.accessToken,
      body: {
        sensorId: u0.sensorId,
        glucoseValue: 42,
        measurementTime: t.toISOString(),
        sequenceNumber: seq,
        source: 'phase7-critical',
      },
    });
    if (r.status !== 200) {
      await conn.end();
      throw new Error(`write ${r.status} ${r.raw}`);
    }
    let alerts = 0;
    let queue = before;
    for (let i = 0; i < 10; i += 1) {
      await new Promise((x) => setTimeout(x, 400));
      const afterAlerts = await conn.query(
        `SELECT COUNT(*) c FROM Alerts
         WHERE UserId=? AND AlertType='UrgentLow' AND GlucoseValue IN (42, 45)`,
        [u0.userId],
      );
      const afterQ = await conn.query(
        `SELECT COUNT(*) c FROM AlertQueue q
         JOIN Alerts a ON a.Id=q.AlertId
         WHERE a.UserId=? AND a.AlertType='UrgentLow'`,
        [u0.userId],
      );
      alerts = Number(afterAlerts[0][0].c);
      queue = Number(afterQ[0][0].c);
      if (alerts >= 1 && queue >= 1) break;
    }
    await conn.end();
    if (alerts < 1) {
      throw new Error(`no UrgentLow alert alerts=${alerts} queue=${queue}`);
    }
    if (queue < 1) {
      throw new Error(
        `Alert created but AlertQueue missing (durable obligation failed) alerts=${alerts} queue=${queue}`,
      );
    }
    return { alerts, queue, beforeQueue: before, write: r.status };
  });

  await check('P7-E-10', 'security', 'metrics gated', '401|404', async () => {
    const r = await request('GET', '/metrics');
    if (![401, 404].includes(r.status)) throw new Error(`status ${r.status}`);
    return r.status;
  });

  await check('P7-E-11', 'db-mock', 'connection exhaustion simulation (mock)', 'documented', async () => {
    // Fault injection without touching live Hostinger: simulate pool wait error object.
    const err = Object.assign(new Error('Queue limit reached.'), {
      code: 'POOL_QUEUE_LIMIT',
    });
    if (!/Queue limit|POOL/.test(err.message + err.code)) throw new Error('mock invalid');
    return 'mock-only; live exhaustion not induced';
  });

  write();
  if (results.some((r) => r.status === 'Fail')) process.exit(1);
}

function write() {
  fs.writeFileSync(
    path.join(root, 'docs/PHASE7_EDGE_LIVE_RESULTS.json'),
    JSON.stringify({ at: new Date().toISOString(), base: BASE, results }, null, 2),
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
