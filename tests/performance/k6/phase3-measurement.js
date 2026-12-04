/**
 * Phase 3 — multi-user constant-arrival-rate measurement benchmark.
 *
 *   k6 run -e BASE=http://127.0.0.1:5002 -e RATE=100 -e DURATION=60s \
 *     -e USERS_FILE=tests/loadtest-data/phase3-users.json \
 *     tests/performance/k6/phase3-measurement.js
 *
 * Pre-signed tokens — no login storm.
 */
import http from 'k6/http';
import { check } from 'k6';
import { SharedArray } from 'k6/data';
import { Counter, Rate, Trend } from 'k6/metrics';
import exec from 'k6/execution';

const users = new SharedArray('users', () => {
  const path = __ENV.USERS_FILE || 'tests/loadtest-data/phase3-users.json';
  return JSON.parse(open(path));
});

const RATE = Number(__ENV.RATE || 100);
const DURATION = __ENV.DURATION || '60s';
const BASE = __ENV.BASE || 'http://127.0.0.1:5002';
const RUN_ID = Number(__ENV.RUN_ID || Date.now() % 1_000_000_000);
const PRE_ALLOC = Number(__ENV.PRE_ALLOC_VUS || Math.min(2000, Math.max(50, RATE * 2)));
const MAX_VUS = Number(__ENV.MAX_VUS || Math.min(5000, Math.max(PRE_ALLOC, RATE * 4)));

const okHttp = new Counter('ok_http');
const failHttp = new Counter('fail_http');
const status429 = new Counter('http_429');
const status503 = new Counter('http_503');
const statusOther = new Counter('http_other_err');
const insertedClaim = new Counter('api_inserted_claim');
const droppedIter = new Counter('dropped_iterations');
const successRate = new Rate('successful_http');
const latency = new Trend('measurement_latency', true);

export const options = {
  scenarios: {
    measurement_car: {
      executor: 'constant-arrival-rate',
      rate: RATE,
      timeUnit: '1s',
      duration: DURATION,
      preAllocatedVUs: PRE_ALLOC,
      maxVUs: MAX_VUS,
    },
  },
  thresholds: {
    // Informational — stages decide stop; keep soft so summary always emits.
    http_req_failed: ['rate<1'],
  },
};

function pickUser() {
  const i = exec.scenario.iterationInTest % users.length;
  return users[i];
}

function uniqueTime(user) {
  // Keep within ~6 days (sensor started ~7d ago, expires +21d).
  // Uniqueness: runId bucket + sensor + iteration → distinct seconds.
  const iter = exec.scenario.iterationInTest;
  const offsetSec =
    ((RUN_ID % 500) * 50_000 +
      (user.sensorId % 200) * 200 +
      iter) %
    500_000; // <= ~5.8 days
  const t = new Date(Date.now() - 3_600_000 - offsetSec * 1000);
  t.setMilliseconds(0);
  return t.toISOString();
}

export default function () {
  const u = pickUser();
  if (!u || !u.accessToken) {
    droppedIter.add(1);
    return;
  }
  // Globally unique across runs/sensors/iterations.
  const seq =
    100_000_000 +
    (RUN_ID % 1000) * 1_000_000 +
    (u.sensorId % 1000) * 1000 +
    (exec.scenario.iterationInTest % 1000) +
    exec.scenario.iterationInTest;
  const body = JSON.stringify({
    sensorId: u.sensorId,
    measurementTime: uniqueTime(u),
    glucoseValue: 80 + (exec.scenario.iterationInTest % 50),
    sequenceNumber: seq,
  });
  const res = http.post(`${BASE}/api/Glucose/measurement`, body, {
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${u.accessToken}`,
    },
    tags: { name: 'measurement' },
  });
  latency.add(res.timings.duration);
  const ok = res.status === 200;
  successRate.add(ok);
  if (ok) {
    okHttp.add(1);
    insertedClaim.add(1);
  } else {
    failHttp.add(1);
    if (res.status === 429) status429.add(1);
    else if (res.status === 503) status503.add(1);
    else statusOther.add(1);
  }
  check(res, { 'status 200': (r) => r.status === 200 });
}

export function handleSummary(data) {
  const m = data.metrics || {};
  const summary = {
    rateTarget: RATE,
    duration: DURATION,
    http_reqs: m.http_reqs?.values?.count || 0,
    http_req_rate: m.http_reqs?.values?.rate || 0,
    ok_http: m.ok_http?.values?.count || 0,
    fail_http: m.fail_http?.values?.count || 0,
    http_429: m.http_429?.values?.count || 0,
    http_503: m.http_503?.values?.count || 0,
    http_other_err: m.http_other_err?.values?.count || 0,
    dropped_iterations: m.dropped_iterations?.values?.count || 0,
    p95: m.http_req_duration?.values['p(95)'] || null,
    p99: m.http_req_duration?.values['p(99)'] || null,
    avg: m.http_req_duration?.values.avg || null,
    checks_failed: m.checks?.values?.fails || 0,
    max_vus: m.vus_max?.values?.max || m.vus?.values?.max || null,
  };
  summary.successful_rps =
    summary.ok_http / Math.max(1, Number(String(DURATION).replace('s', '')));
  return {
    stdout: `${JSON.stringify(summary, null, 2)}\n`,
    [`docs/phase3-measurement-rate-${RATE}.json`]: JSON.stringify(summary, null, 2),
  };
}
