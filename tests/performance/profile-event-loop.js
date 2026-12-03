'use strict';

/**
 * Lightweight event-loop / CPU sampler while the API is under load.
 * Run against a live server (separate terminal with autocannon).
 *
 *   node tests/performance/profile-event-loop.js
 *   METRICS_TOKEN=... API_PORT=5000 node tests/performance/profile-event-loop.js
 */
const http = require('http');
const { monitorEventLoopDelay, performance } = require('perf_hooks');
const os = require('os');

const delay = monitorEventLoopDelay({ resolution: 10 });
delay.enable();
let elu = performance.eventLoopUtilization();
let cpu = process.cpuUsage();
let wall = process.hrtime.bigint();

const intervalMs = Number(process.env.PROFILE_INTERVAL_MS || 2000);
const rounds = Number(process.env.PROFILE_ROUNDS || 15);

function sampleLocal() {
  const nextElu = performance.eventLoopUtilization(elu);
  elu = performance.eventLoopUtilization();
  const cpuNow = process.cpuUsage(cpu);
  cpu = process.cpuUsage();
  const wallNow = process.hrtime.bigint();
  const wallMs = Number(wallNow - wall) / 1e6;
  wall = wallNow;
  const cpuPct =
    wallMs > 0
      ? (((cpuNow.user + cpuNow.system) / 1000 / wallMs) * 100).toFixed(1)
      : '0';

  return {
    local: true,
    cores: os.cpus().length,
    elu: Number(nextElu.utilization.toFixed(4)),
    delayMeanMs: Number((delay.mean / 1e6).toFixed(3)),
    delayP99Ms: Number((delay.percentile(99) / 1e6).toFixed(3)),
    cpuPct: Number(cpuPct),
    rssMb: Number((process.memoryUsage().rss / 1024 / 1024).toFixed(1)),
  };
}

async function sampleRemote() {
  const token = String(process.env.METRICS_TOKEN || '').trim();
  if (!token) return null;
  const port = process.env.API_PORT || process.env.PORT || 5000;
  const url = `http://127.0.0.1:${port}/metrics`;
  return new Promise((resolve) => {
    const req = http.get(
      url,
      { headers: { Authorization: `Bearer ${token}` }, timeout: 2000 },
      (res) => {
        let data = '';
        res.on('data', (c) => {
          data += c;
        });
        res.on('end', () => {
          try {
            resolve(JSON.parse(data));
          } catch {
            resolve(null);
          }
        });
      },
    );
    req.on('error', () => resolve(null));
  });
}

async function main() {
  console.log(
    JSON.stringify({
      msg: 'profile_start',
      intervalMs,
      rounds,
      hint: 'Run autocannon in another terminal against /health',
    }),
  );

  for (let i = 0; i < rounds; i += 1) {
    await new Promise((r) => setTimeout(r, intervalMs));
    const local = sampleLocal();
    const remote = await sampleRemote();
    console.log(
      JSON.stringify({
        round: i + 1,
        profiler: local,
        server: remote
          ? {
              elu: remote.eventLoop?.utilization,
              delayP99Ms: remote.eventLoop?.delayMs?.p99,
              cpuPct: remote.cpu?.processPercentApprox,
              rssMb: remote.memory?.rssMb,
              inFlight: remote.http?.inFlight,
              p99: remote.http?.latencyMs?.p99,
            }
          : null,
      }),
    );
    delay.reset();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
