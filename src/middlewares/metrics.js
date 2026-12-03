'use strict';

const { monitorEventLoopDelay, performance } = require('perf_hooks');
const os = require('os');

const WINDOW = 60_000;
const latencies = [];
let reqTotal = 0;
let reqSuccess = 0;
let reqFailed = 0;
let reqTimeouts = 0;
let rejectedOverload = 0;
let statusCounts = Object.create(null);
let activeHttp = 0;
let lastCpu = process.cpuUsage();
let lastCpuWall = process.hrtime.bigint();
let dbQueryMsSum = 0;
let dbQueryCount = 0;
let dbWaitMsSum = 0;
let dbWaitCount = 0;

const elDelay = monitorEventLoopDelay({ resolution: 20 });
elDelay.enable();

let eluStart = performance.eventLoopUtilization();

function pushLatency(ms) {
  latencies.push(ms);
  // Bound memory: keep ~last 60s of samples assuming high RPS.
  if (latencies.length > 50_000) latencies.splice(0, latencies.length - 40_000);
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(
    sorted.length - 1,
    Math.ceil((p / 100) * sorted.length) - 1,
  );
  return sorted[idx];
}

function recordRejected(reason) {
  if (reason === 'overload') rejectedOverload += 1;
}

function recordDbQuery(durationMs, waitMs) {
  dbQueryCount += 1;
  dbQueryMsSum += durationMs;
  if (waitMs != null) {
    dbWaitCount += 1;
    dbWaitMsSum += waitMs;
  }
}

function metricsMiddleware(req, res, next) {
  const p = req.path || '';
  if (p.startsWith('/health') || p.startsWith('/metrics')) {
    return next();
  }

  const start = process.hrtime.bigint();
  activeHttp += 1;
  reqTotal += 1;
  let done = false;

  const onDone = () => {
    if (done) return;
    done = true;
    activeHttp = Math.max(0, activeHttp - 1);
    const ms = Number(process.hrtime.bigint() - start) / 1e6;
    pushLatency(ms);
    const code = res.statusCode || 0;
    statusCounts[code] = (statusCounts[code] || 0) + 1;
    if (code >= 200 && code < 400) reqSuccess += 1;
    else reqFailed += 1;
    if (code === 408 || code === 504) reqTimeouts += 1;
  };

  res.on('finish', onDone);
  res.on('close', onDone);

  next();
}

function snapshot(extras = {}) {
  const sorted = latencies.slice().sort((a, b) => a - b);
  const elu = performance.eventLoopUtilization(eluStart);
  eluStart = performance.eventLoopUtilization();

  const cpuNow = process.cpuUsage();
  const wallNow = process.hrtime.bigint();
  const wallMs = Number(wallNow - lastCpuWall) / 1e6;
  const userMs = (cpuNow.user - lastCpu.user) / 1000;
  const systemMs = (cpuNow.system - lastCpu.system) / 1000;
  const cpuPct =
    wallMs > 0
      ? Number((((userMs + systemMs) / wallMs) * 100).toFixed(2))
      : 0;
  lastCpu = cpuNow;
  lastCpuWall = wallNow;

  const mem = process.memoryUsage();
  const delayNs = elDelay;
  const cores = os.cpus().length || 1;

  return {
    timestamp: new Date().toISOString(),
    process: {
      pid: process.pid,
      uptimeSec: Math.round(process.uptime()),
      node: process.version,
      cores,
    },
    http: {
      requestsTotal: reqTotal,
      requestsSuccess: reqSuccess,
      requestsFailed: reqFailed,
      requestsTimeouts: reqTimeouts,
      rejectedOverload,
      activeConnectionsApprox: activeHttp,
      inFlight: extras.inFlight ?? activeHttp,
      maxInFlight: extras.maxInFlight ?? null,
      statusDistribution: { ...statusCounts },
      latencyMs: {
        p50: Number(percentile(sorted, 50).toFixed(2)),
        p95: Number(percentile(sorted, 95).toFixed(2)),
        p99: Number(percentile(sorted, 99).toFixed(2)),
        samples: sorted.length,
        windowHintMs: WINDOW,
      },
    },
    eventLoop: {
      utilization: Number((elu.utilization || 0).toFixed(4)),
      delayMs: {
        mean: Number((delayNs.mean / 1e6).toFixed(3)),
        p50: Number((delayNs.percentile(50) / 1e6).toFixed(3)),
        p99: Number((delayNs.percentile(99) / 1e6).toFixed(3)),
        max: Number((delayNs.max / 1e6).toFixed(3)),
      },
    },
    cpu: {
      processPercentApprox: cpuPct,
      userMs: Number(userMs.toFixed(2)),
      systemMs: Number(systemMs.toFixed(2)),
    },
    memory: {
      rssMb: Number((mem.rss / 1024 / 1024).toFixed(2)),
      heapUsedMb: Number((mem.heapUsed / 1024 / 1024).toFixed(2)),
      heapTotalMb: Number((mem.heapTotal / 1024 / 1024).toFixed(2)),
      externalMb: Number((mem.external / 1024 / 1024).toFixed(2)),
    },
    database: {
      queryCount: dbQueryCount,
      avgQueryMs:
        dbQueryCount > 0
          ? Number((dbQueryMsSum / dbQueryCount).toFixed(2))
          : 0,
      avgWaitMs:
        dbWaitCount > 0 ? Number((dbWaitMsSum / dbWaitCount).toFixed(2)) : 0,
      pool: extras.pool || null,
    },
    websocket: {
      activeConnections: extras.wsConnections ?? null,
    },
    notifications: {
      queueBacklog: extras.alertQueueBacklog ?? null,
    },
  };
}

function resetDelayHistogram() {
  elDelay.reset();
}

module.exports = {
  metricsMiddleware,
  snapshot,
  recordRejected,
  recordDbQuery,
  resetDelayHistogram,
  // exposed for tests / overload coupling
  _internals: {
    getActiveHttp: () => activeHttp,
  },
};
