'use strict';

const autocannon = require('autocannon');

const DEFAULT_CONNECTIONS = [10, 50, 100, 250, 500, 1000, 2000];

function resolveBaseUrl() {
  const base =
    process.env.BENCH_BASE_URL ||
    `http://127.0.0.1:${process.env.API_PORT || process.env.PORT || 5000}`;
  const url = new URL(base);
  const host = url.hostname.toLowerCase();
  const isLocal =
    host === '127.0.0.1' || host === 'localhost' || host === '::1';
  if (!isLocal && process.env.ALLOW_PROD_BENCH !== '1') {
    throw new Error(
      `Refusing to bench non-local host ${host}. Set ALLOW_PROD_BENCH=1 only for isolated staging.`,
    );
  }
  return base.replace(/\/$/, '');
}

function summarize(result) {
  const status = result.statusCodeStats || {};
  let ok2xx = 0;
  let code429 = 0;
  let code5xx = 0;
  for (const [code, info] of Object.entries(status)) {
    const n = Number(info.count || 0);
    const c = Number(code);
    if (c >= 200 && c < 300) ok2xx += n;
    if (c === 429) code429 += n;
    if (c >= 500) code5xx += n;
  }

  const lat = result.latency || {};
  // autocannon reports duration in seconds
  const durationSec = Math.max(0.001, Number(result.duration) || 1);
  const p95 = lat.p95 != null ? lat.p95 : lat.p97_5;
  return {
    connections: result.connections,
    durationSec: Number(durationSec.toFixed(2)),
    requestsPerSec: Number((result.requests?.average || 0).toFixed(2)),
    success2xxPerSec: Number((ok2xx / durationSec).toFixed(2)),
    latencyAvgMs: Number((lat.average || 0).toFixed(2)),
    latencyP50Ms: Number((lat.p50 || lat.mean || 0).toFixed(2)),
    latencyP95Ms: Number((p95 || 0).toFixed(2)),
    latencyP99Ms: Number((lat.p99 || 0).toFixed(2)),
    latencyMaxMs: Number((lat.max || 0).toFixed(2)),
    errors: result.errors || 0,
    timeouts: result.timeouts || 0,
    non2xx: result.non2xx || 0,
    status2xx: ok2xx,
    status429: code429,
    status5xx: code5xx,
    statusCodes: Object.fromEntries(
      Object.entries(status).map(([k, v]) => [k, v.count || 0]),
    ),
  };
}

async function runOnce(opts) {
  const {
    path = '/health',
    method = 'GET',
    connections = 100,
    duration = 10,
    headers = {},
    body,
    title,
  } = opts;

  const base = resolveBaseUrl();
  const url = `${base}${path}`;

  const result = await autocannon({
    url,
    method,
    connections,
    duration,
    headers,
    body: body ? JSON.stringify(body) : undefined,
    setupClient: body
      ? (client) => {
          client.setHeaders({
            'content-type': 'application/json',
            ...headers,
          });
        }
      : undefined,
  });

  const summary = summarize({ ...result, connections });
  if (title) summary.title = title;
  summary.url = url;
  summary.method = method;
  return summary;
}

async function runProgressive(opts = {}) {
  const {
    path = '/health',
    method = 'GET',
    duration = 8,
    connectionsList = DEFAULT_CONNECTIONS,
    headers = {},
    body,
    stopErrorRate = 0.15,
    label = 'bench',
  } = opts;

  const rows = [];
  for (const connections of connectionsList) {
    process.stderr.write(
      `[${label}] connections=${connections} duration=${duration}s …\n`,
    );
    const row = await runOnce({
      path,
      method,
      connections,
      duration,
      headers,
      body,
      title: `${label}@${connections}`,
    });
    rows.push(row);

    const total =
      row.status2xx + row.non2xx + row.errors + row.timeouts || 1;
    const failRate =
      (row.non2xx + row.errors + row.timeouts) / Math.max(1, total);
    const unstable =
      failRate >= stopErrorRate ||
      row.timeouts > connections ||
      row.latencyAvgMs > 5000;

    console.log(JSON.stringify(row));

    if (unstable && connections >= 500) {
      process.stderr.write(
        `[${label}] stopping at ${connections}: unstable (failRate=${failRate.toFixed(3)}, timeouts=${row.timeouts})\n`,
      );
      break;
    }
  }
  return rows;
}

module.exports = {
  resolveBaseUrl,
  runOnce,
  runProgressive,
  summarize,
  DEFAULT_CONNECTIONS,
};
