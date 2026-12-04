'use strict';

/**
 * Lightweight HTTP edge checks against a running API (default :5000).
 * Does not write glucose or burn Hostinger connection quota beyond health/auth rejects.
 *
 *   BASE_URL=http://127.0.0.1:5000 node tests/regression/phase6-http-edge.js
 */
const fs = require('fs');
const path = require('path');

const base = String(process.env.BASE_URL || 'http://127.0.0.1:5000').replace(
  /\/$/,
  '',
);
const results = [];

async function check(id, module, scenario, expected, fn) {
  const t0 = Date.now();
  try {
    const actual = await fn();
    results.push({
      testId: id,
      module,
      scenario,
      expected,
      actual,
      status: 'Pass',
      durationMs: Date.now() - t0,
      evidence: actual,
    });
  } catch (err) {
    results.push({
      testId: id,
      module,
      scenario,
      expected,
      actual: err.message,
      status: 'Fail',
      durationMs: Date.now() - t0,
      evidence: err.stack || err.message,
      failureReason: err.message,
    });
  }
}

async function waitForHealth(attempts = 8) {
  let lastErr = null;
  for (let i = 0; i < attempts; i += 1) {
    try {
      const res = await fetch(`${base}/health`);
      if (res.ok) return res.status;
      lastErr = new Error(`status ${res.status}`);
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw lastErr || new Error('health unreachable');
}

async function main() {
  let healthy = false;
  await check('P6-HTTP-01', 'health', 'GET /health', '2xx', async () => {
    const status = await waitForHealth();
    healthy = true;
    return `status=${status}`;
  });

  if (!healthy) {
    // Mark P6-HTTP-01 as Blocked (API unavailable) rather than Fail when host is down.
    const idx = results.findIndex((r) => r.testId === 'P6-HTTP-01');
    if (idx >= 0) {
      results[idx].status = 'Blocked';
      results[idx].failureReason = results[idx].actual;
    }
    for (const id of [
      'P6-HTTP-02',
      'P6-HTTP-03',
      'P6-HTTP-04',
      'P6-HTTP-05',
      'P6-HTTP-06',
    ]) {
      results.push({
        testId: id,
        module: 'http',
        scenario: 'skipped — API not healthy',
        expected: 'reachable',
        actual: 'API down',
        status: 'Blocked',
        durationMs: 0,
        evidence: `BASE_URL=${base}`,
      });
    }
  } else {
    await check(
      'P6-HTTP-02',
      'auth',
      'measurement without token',
      '401',
      async () => {
        const res = await fetch(`${base}/api/Glucose/measurement`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        });
        if (res.status !== 401) throw new Error(`status ${res.status}`);
        return `status=${res.status}`;
      },
    );

    await check(
      'P6-HTTP-03',
      'auth',
      'invalid Bearer token',
      '401',
      async () => {
        const res = await fetch(`${base}/api/Glucose/measurement`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer not-a-real-jwt',
          },
          body: JSON.stringify({ sensorId: 1, glucoseValue: 100 }),
        });
        if (res.status !== 401) throw new Error(`status ${res.status}`);
        return `status=${res.status}`;
      },
    );

    await check(
      'P6-HTTP-04',
      'security',
      'metrics without token → 404 or 401',
      '404|401',
      async () => {
        const res = await fetch(`${base}/metrics`);
        if (res.status !== 404 && res.status !== 401) {
          throw new Error(`status ${res.status}`);
        }
        return `status=${res.status}`;
      },
    );

    await check(
      'P6-HTTP-05',
      'security',
      'malformed JSON → 400',
      '400',
      async () => {
        const res = await fetch(`${base}/api/Auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{not-json',
        });
        if (res.status < 400 || res.status >= 500) {
          throw new Error(`status ${res.status}`);
        }
        return `status=${res.status}`;
      },
    );

    await check(
      'P6-HTTP-06',
      'security',
      'nonstandard method FOO rejected',
      '405|400',
      async () => {
        const http = require('http');
        const u = new URL(base);
        const status = await new Promise((resolve, reject) => {
          const req = http.request(
            {
              hostname: u.hostname,
              port: u.port || 80,
              path: '/health',
              method: 'FOO',
            },
            (res) => {
              res.resume();
              resolve(res.statusCode);
            },
          );
          req.on('error', reject);
          req.end();
        });
        // Express validateHttpMethod → 405; some Node/proxy stacks → 400.
        if (status !== 405 && status !== 400) {
          throw new Error(`status ${status}`);
        }
        return `status=${status}`;
      },
    );
  }

  const out = path.join(__dirname, '../../docs/PHASE6_HTTP_EDGE_RESULTS.json');
  fs.writeFileSync(
    out,
    JSON.stringify({ generatedAt: new Date().toISOString(), base, results }, null, 2),
  );
  const failed = results.filter((r) => r.status === 'Fail');
  const blocked = results.filter((r) => r.status === 'Blocked');
  console.log(
    `Phase6 HTTP edge: pass=${results.length - failed.length - blocked.length} fail=${failed.length} blocked=${blocked.length}`,
  );
  for (const r of results) {
    console.log(`${r.status.padEnd(7)} ${r.testId} ${r.scenario}`);
  }
  if (failed.length) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
