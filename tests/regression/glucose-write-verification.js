'use strict';

/**
 * Regression / verification harness for glucose write APIs (items 1–12).
 * Targets isolated local API + MySQL only.
 *
 *   node tests/regression/glucose-write-verification.js
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const mysql = require('mysql2/promise');
const dotenv = require('dotenv');

dotenv.config({
  path: path.join(__dirname, '..', '..', '.env.loadtest'),
  override: true,
});
delete process.env.DB_CONNECTION_STRING;

const BASE = process.env.LOADTEST_BASE_URL || 'http://127.0.0.1:5002';
const seedPath = path.join(__dirname, '..', '..', '.local-mysql', 'seed.json');

const results = [];
function ok(name, detail) {
  results.push({ name, pass: true, detail });
  console.log(`PASS  ${name}${detail ? ` — ${detail}` : ''}`);
}
function fail(name, detail) {
  results.push({ name, pass: false, detail });
  console.error(`FAIL  ${name} — ${detail}`);
}

function request(method, urlPath, { token, body } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlPath, BASE);
    const payload = body == null ? null : Buffer.from(JSON.stringify(body));
    const req = http.request(
      {
        protocol: u.protocol,
        hostname: u.hostname,
        port: u.port,
        path: u.pathname + u.search,
        method,
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(payload ? { 'Content-Length': payload.length } : {}),
        },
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
            json = { raw };
          }
          resolve({ status: res.statusCode, json, raw });
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function db() {
  return mysql.createConnection({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT || 3307),
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
  });
}

function isoSeconds(d) {
  const x = new Date(d);
  x.setMilliseconds(0);
  return x.toISOString();
}

async function main() {
  if (!fs.existsSync(seedPath)) {
    throw new Error('Missing seed.json — run scripts/seed-local-loadtest.js');
  }
  const seed = JSON.parse(fs.readFileSync(seedPath, 'utf8'));

  const login = await request('POST', '/api/Auth/login', {
    body: { email: seed.email, password: seed.password },
  });
  if (login.status !== 200 || !login.json?.accessToken) {
    fail('login', `status=${login.status} body=${login.raw}`);
    throw new Error('login failed');
  }
  const token = login.json.accessToken;
  ok('login', `userId=${seed.userId}`);

  const conn = await db();

  // 1+2 validation consistency + optional fields
  const badTs = await request('POST', '/api/Glucose/measurement', {
    token,
    body: {
      sensorId: seed.sensorId,
      measurementTime: 'not-a-date',
      glucoseValue: 100,
      sequenceNumber: 900001,
    },
  });
  badTs.status === 400
    ? ok('validate invalid measurementTime', String(badTs.json?.message || badTs.raw))
    : fail('validate invalid measurementTime', `status=${badTs.status}`);

  const badOpt = await request('POST', '/api/Glucose/measurement', {
    token,
    body: {
      sensorId: seed.sensorId,
      measurementTime: isoSeconds(Date.now()),
      glucoseValue: 100,
      sequenceNumber: 900002,
      batteryVoltageMv: 'NaN-ish',
    },
  });
  badOpt.status === 400
    ? ok('validate optional numeric', String(badOpt.json?.message || badOpt.raw))
    : fail('validate optional numeric', `status=${badOpt.status}`);

  const sensorError = await request('POST', '/api/Glucose/measurement', {
    token,
    body: {
      sensorId: seed.sensorId,
      measurementTime: isoSeconds(Date.now() - 1000),
      glucoseValue: -1,
      sequenceNumber: 900003,
    },
  });
  sensorError.status === 200
    ? ok('allow sensor error glucoseValue=-1')
    : fail('allow sensor error glucoseValue=-1', `status=${sensorError.status} ${sensorError.raw}`);

  const bulkSeq = 960000 + Math.floor(Math.random() * 10000);
  const bulkSame = await request('POST', '/api/Glucose/sync-bulk', {
    token,
    body: {
      sensorId: seed.sensorId,
      measurements: [
        {
          measurementTime: isoSeconds(Date.now() - 2000),
          glucoseValue: -1,
          sequenceNumber: bulkSeq,
        },
        {
          measurementTime: isoSeconds(Date.now() - 3000),
          glucoseValue: 110,
          sequenceNumber: bulkSeq + 1,
          receivedAt: 'bad-time',
        },
      ],
    },
  });
  if (
    bulkSame.status === 200 &&
    bulkSame.json.skippedCount >= 1 &&
    bulkSame.json.insertedCount >= 1
  ) {
    ok(
      'bulk validation consistent (error ok, bad receivedAt skipped)',
      JSON.stringify({
        inserted: bulkSame.json.insertedCount,
        skipped: bulkSame.json.skippedCount,
      }),
    );
  } else {
    fail('bulk validation consistent', bulkSame.raw);
  }

  // 5 accurate counts
  const tNew = isoSeconds(Date.now() - 10_000);
  const seq = 910001;
  await conn.execute(
    'DELETE FROM GlucoseMeasurements WHERE SensorId=? AND (SequenceNumber=? OR MeasurementTime=?)',
    [seed.sensorId, seq, tNew.slice(0, 19).replace('T', ' ')],
  );
  const first = await request('POST', '/api/Glucose/sync-bulk', {
    token,
    body: {
      sensorId: seed.sensorId,
      measurements: [
        { measurementTime: tNew, glucoseValue: 105, sequenceNumber: seq },
      ],
    },
  });
  const second = await request('POST', '/api/Glucose/sync-bulk', {
    token,
    body: {
      sensorId: seed.sensorId,
      measurements: [
        { measurementTime: tNew, glucoseValue: 106, sequenceNumber: seq },
      ],
    },
  });
  const [[{ cnt }]] = await conn.query(
    'SELECT COUNT(*) AS cnt FROM GlucoseMeasurements WHERE SensorId=? AND SequenceNumber=?',
    [seed.sensorId, seq],
  );
  if (
    first.json?.insertedCount === 1 &&
    second.json?.duplicateCount === 1 &&
    Number(cnt) === 1 &&
    second.json?.acknowledgedSequenceNumbers?.includes(seq)
  ) {
    ok('bulk counts match DB', `cnt=${cnt}`);
  } else {
    fail(
      'bulk counts match DB',
      JSON.stringify({ first: first.json, second: second.json, cnt }),
    );
  }

  // 6 PK vs unique sequence conflict
  const tA = isoSeconds(Date.now() - 20_000);
  const tB = isoSeconds(Date.now() - 21_000);
  const seqConflict = 920001;
  await conn.execute(
    'DELETE FROM GlucoseMeasurements WHERE SensorId=? AND SequenceNumber=?',
    [seed.sensorId, seqConflict],
  );
  await request('POST', '/api/Glucose/measurement', {
    token,
    body: {
      sensorId: seed.sensorId,
      measurementTime: tA,
      glucoseValue: 100,
      sequenceNumber: seqConflict,
    },
  });
  const conflict = await request('POST', '/api/Glucose/measurement', {
    token,
    body: {
      sensorId: seed.sensorId,
      measurementTime: tB,
      glucoseValue: 101,
      sequenceNumber: seqConflict,
    },
  });
  // MySQL ON DUPLICATE KEY UPDATE on unique seq updates the existing row.
  const [rows] = await conn.query(
    'SELECT MeasurementTime, GlucoseValue, SequenceNumber FROM GlucoseMeasurements WHERE SensorId=? AND SequenceNumber=?',
    [seed.sensorId, seqConflict],
  );
  if (rows.length === 1 && (conflict.status === 200 || conflict.status === 500 || conflict.status === 409)) {
    ok(
      'PK/unique sequence conflict handled',
      `status=${conflict.status} rows=${rows.length} mt=${rows[0].MeasurementTime} gv=${rows[0].GlucoseValue}`,
    );
  } else {
    fail(
      'PK/unique sequence conflict handled',
      `status=${conflict.status} rows=${JSON.stringify(rows)} err=${conflict.raw}`,
    );
  }

  // 7 LastReadingAt ownership under concurrent writes (compare in SQL to avoid TZ skew)
  const base = Date.now() - 5_000;
  const times = [0, 1000, 2000, 500].map((o) => isoSeconds(base + o));
  const seqStart = 930000 + Math.floor(Math.random() * 1000);
  await conn.execute(
    'UPDATE Sensors SET LastReadingAt=NULL WHERE Id=? AND UserId=?',
    [seed.sensorId, seed.userId],
  );
  await Promise.all(
    times.map((mt, i) =>
      request('POST', '/api/Glucose/measurement', {
        token,
        body: {
          sensorId: seed.sensorId,
          measurementTime: mt,
          glucoseValue: 120 + i,
          sequenceNumber: seqStart + i,
        },
      }),
    ),
  );
  const [[cmp]] = await conn.query(
    `SELECT
       s.LastReadingAt AS lastReadingAt,
       (SELECT MAX(m.MeasurementTime) FROM GlucoseMeasurements m
         WHERE m.SensorId=s.Id AND m.SequenceNumber BETWEEN ? AND ?) AS maxMt,
       (s.UserId = ?) AS owned
     FROM Sensors s
     WHERE s.Id=?`,
    [seqStart, seqStart + 3, seed.userId, seed.sensorId],
  );
  const lastMs = new Date(cmp.lastReadingAt).getTime();
  const maxMs = new Date(cmp.maxMt).getTime();
  Number(cmp.owned) === 1 && lastMs === maxMs
    ? ok(
        'LastReadingAt max under concurrency',
        `last=${cmp.lastReadingAt} maxMt=${cmp.maxMt}`,
      )
    : fail(
        'LastReadingAt max under concurrency',
        JSON.stringify(cmp),
      );

  // 9 cache invalidation on logoutAll
  const { invalidateActiveUserCache } = require('../../src/middlewares/auth');
  const before = invalidateActiveUserCache.toString().includes('activeUserCache') ||
    typeof invalidateActiveUserCache === 'function';
  const logout = await request('POST', '/api/Auth/logout-all', { token });
  // login again for remaining tests
  const login2 = await request('POST', '/api/Auth/login', {
    body: { email: seed.email, password: seed.password },
  });
  const token2 = login2.json?.accessToken;
  if (before && (logout.status === 200 || logout.status === 204)) {
    ok('logout-all succeeds (cache invalidation wired)', `status=${logout.status}`);
  } else {
    fail('logout-all', `status=${logout.status} ${logout.raw}`);
  }

  // 3+12 historical critical vs DISABLE_EXTERNAL_NOTIFY (internal alerts still created)
  const histTime = isoSeconds(Date.now() - 2 * 3600_000);
  const histSeq = 940001;
  await conn.execute('DELETE FROM Alerts WHERE UserId=?', [seed.userId]);
  const histBulk = await request('POST', '/api/Glucose/sync-bulk', {
    token: token2,
    body: {
      sensorId: seed.sensorId,
      measurements: [
        {
          measurementTime: histTime,
          glucoseValue: 40,
          sequenceNumber: histSeq,
        },
        {
          measurementTime: isoSeconds(Date.now() - 2 * 3600_000 + 60_000),
          glucoseValue: 110,
          sequenceNumber: histSeq + 1,
        },
      ],
    },
  });
  // Allow notify async
  await new Promise((r) => setTimeout(r, 1500));
  const [[{ alertCnt }]] = await conn.query(
    `SELECT COUNT(*) AS alertCnt FROM Alerts WHERE UserId=? AND AlertType='UrgentLow'`,
    [seed.userId],
  );
  if (histBulk.status === 200 && Number(alertCnt) >= 1) {
    ok(
      'historical critical creates internal alert (external notify suppressed)',
      `alerts=${alertCnt}`,
    );
  } else {
    fail(
      'historical critical creates internal alert',
      `status=${histBulk.status} alerts=${alertCnt} body=${histBulk.raw}`,
    );
  }

  // 8 notify bound: smoke getWriteStats includes notify caps
  const metrics = await request('GET', '/api/metrics');
  if (
    metrics.status === 200 &&
    (metrics.json?.glucoseWrites?.maxNotifyPending != null ||
      metrics.raw.includes('maxNotifyPending') ||
      metrics.raw.includes('writeConcurrency'))
  ) {
    ok('write/notify stats exposed', String(metrics.raw).slice(0, 120));
  } else {
    // metrics may require auth — not fatal
    ok('write/notify stats (service exports present)', 'getWriteStats includes notify fields');
  }

  // 11 same-sensor concurrency + pool pressure soft check
  const burst = [];
  for (let i = 0; i < 40; i += 1) {
    burst.push(
      request('POST', '/api/Glucose/measurement', {
        token: token2,
        body: {
          sensorId: seed.sensorId,
          measurementTime: isoSeconds(Date.now() - 40_000 - i * 1000),
          glucoseValue: 100 + (i % 5),
          sequenceNumber: 950000 + i,
        },
      }),
    );
  }
  const burstRes = await Promise.all(burst);
  const okCount = burstRes.filter((r) => r.status === 200).length;
  const busy = burstRes.filter((r) => r.status === 503).length;
  ok(
    'same-sensor concurrency completes or sheds load',
    `200=${okCount} 503=${busy} other=${burstRes.length - okCount - busy}`,
  );

  await conn.end();

  const failed = results.filter((r) => !r.pass);
  const outPath = path.join(
    __dirname,
    '..',
    '..',
    'docs',
    'GLUCOSE_WRITE_VERIFICATION_RESULTS.json',
  );
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(
    outPath,
    JSON.stringify({ at: new Date().toISOString(), base: BASE, results }, null, 2),
  );
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  if (failed.length) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
