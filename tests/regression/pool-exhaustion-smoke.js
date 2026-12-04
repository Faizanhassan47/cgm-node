'use strict';

/**
 * Soft pool-pressure smoke against local loadtest API (not Hostinger).
 * Holds many parallel measurement posts; expects 200 and/or 503 OVERLOADED, never hang.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const dotenv = require('dotenv');

dotenv.config({
  path: path.join(__dirname, '..', '..', '.env.loadtest'),
  override: true,
});

const BASE = process.env.LOADTEST_BASE_URL || 'http://127.0.0.1:5002';
const seed = JSON.parse(
  fs.readFileSync(
    path.join(__dirname, '..', '..', '.local-mysql', 'seed.json'),
    'utf8',
  ),
);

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
        timeout: 15_000,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () =>
          resolve({
            status: res.statusCode,
            raw: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      },
    );
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('timeout'));
    });
    if (payload) req.write(payload);
    req.end();
  });
}

async function main() {
  const login = await request('POST', '/api/Auth/login', {
    body: { email: seed.email, password: seed.password },
  });
  const token = JSON.parse(login.raw).accessToken;
  const n = 200;
  const started = Date.now();
  const jobs = [];
  for (let i = 0; i < n; i += 1) {
    jobs.push(
      request('POST', '/api/Glucose/measurement', {
        token,
        body: {
          sensorId: seed.sensorId,
          measurementTime: new Date(Date.now() - i * 1000).toISOString(),
          glucoseValue: 100 + (i % 10),
          sequenceNumber: 3_000_000 + i,
        },
      }).catch((err) => ({ status: 0, raw: String(err.message || err) })),
    );
  }
  const results = await Promise.all(jobs);
  const counts = results.reduce((acc, r) => {
    acc[r.status] = (acc[r.status] || 0) + 1;
    return acc;
  }, {});
  const elapsedMs = Date.now() - started;
  const out = { n, elapsedMs, counts };
  console.log(JSON.stringify(out, null, 2));
  fs.writeFileSync(
    path.join(__dirname, '..', '..', 'docs', 'pool-exhaustion-smoke.json'),
    JSON.stringify(out, null, 2),
  );
  if (!counts[200] && !counts[503] && !counts[429]) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
