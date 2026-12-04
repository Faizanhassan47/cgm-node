/**
 * k6 glucose write load — isolated local API only.
 *
 *   k6 run -e BASE=http://127.0.0.1:5002 -e EMAIL=... -e PASSWORD=... -e SENSOR_ID=1 tests/performance/k6/glucose-write.js
 */
import http from 'k6/http';
import { check, sleep } from 'k6';

export const options = {
  scenarios: {
    measurement_ramp: {
      executor: 'ramping-vus',
      startVUs: 0,
      stages: [
        { duration: '20s', target: 20 },
        { duration: '40s', target: 50 },
        { duration: '20s', target: 0 },
      ],
      gracefulRampDown: '10s',
      exec: 'measurement',
    },
    bulk_steady: {
      executor: 'constant-vus',
      vus: 10,
      duration: '60s',
      startTime: '10s',
      exec: 'bulk',
    },
  },
  thresholds: {
    http_req_failed: ['rate<0.05'],
    http_req_duration: ['p(95)<1500'],
  },
};

const BASE = __ENV.BASE || 'http://127.0.0.1:5002';
const EMAIL = __ENV.EMAIL || 'loadtest@local.test';
const PASSWORD = __ENV.PASSWORD || 'LoadTest!234';
const SENSOR_ID = Number(__ENV.SENSOR_ID || 1);

let token = null;
let seqBase = Math.floor(Math.random() * 1e7);

function login() {
  const res = http.post(
    `${BASE}/api/Auth/login`,
    JSON.stringify({ email: EMAIL, password: PASSWORD }),
    { headers: { 'Content-Type': 'application/json' } },
  );
  check(res, { 'login 200': (r) => r.status === 200 });
  const body = res.json();
  token = body.accessToken;
}

function authHeaders() {
  return {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${token}`,
  };
}

export function setup() {
  login();
  return { token };
}

export function measurement(data) {
  if (!token) token = data.token;
  seqBase += 1;
  const mt = new Date(Date.now() - (seqBase % 5000) * 1000).toISOString();
  const res = http.post(
    `${BASE}/api/Glucose/measurement`,
    JSON.stringify({
      sensorId: SENSOR_ID,
      measurementTime: mt,
      glucoseValue: 90 + (seqBase % 40),
      sequenceNumber: 1_000_000 + seqBase,
    }),
    { headers: authHeaders() },
  );
  check(res, {
    'measurement ok-or-busy': (r) => r.status === 200 || r.status === 503,
  });
  sleep(0.05);
}

export function bulk(data) {
  if (!token) token = data.token;
  const batch = [];
  const base = Date.now() - 600_000;
  for (let i = 0; i < 25; i += 1) {
    seqBase += 1;
    batch.push({
      measurementTime: new Date(base + seqBase * 1000).toISOString(),
      glucoseValue: 80 + (i % 50),
      sequenceNumber: 2_000_000 + seqBase,
    });
  }
  const res = http.post(
    `${BASE}/api/Glucose/sync-bulk`,
    JSON.stringify({ sensorId: SENSOR_ID, measurements: batch }),
    { headers: authHeaders() },
  );
  check(res, {
    'bulk ok-or-busy': (r) => r.status === 200 || r.status === 503,
  });
  sleep(0.2);
}
