'use strict';

const express = require('express');
const { snapshot } = require('../middlewares/metrics');
const { poolStats, query } = require('../config/db');
const { getActiveConnectionCount } = require('../websocket/glucoseHub');

const router = express.Router();

function authorizeMetrics(req, res, next) {
  const expected = String(process.env.METRICS_TOKEN || '').trim();
  if (!expected) {
    // Disabled unless explicitly configured — avoid exposing ops data.
    return res.status(404).json({ message: 'Not found.' });
  }

  const header = String(req.headers.authorization || '');
  const bearer = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  const token = bearer || String(req.headers['x-metrics-token'] || '').trim();
  if (!token || token !== expected) {
    return res.status(401).json({ message: 'Unauthorized.' });
  }
  return next();
}

async function collectExtras(req) {
  let alertQueueBacklog = null;
  try {
    const rows = await query(
      `SELECT COUNT(*) AS c FROM AlertQueue
       WHERE Status IN ('Pending','Failed','Processing')`,
    );
    alertQueueBacklog = Number(rows[0]?.c || 0);
  } catch {
    alertQueueBacklog = null;
  }

  const overload = req.app.get('overload');
  let glucoseWrites = null;
  try {
    glucoseWrites = require('../services/glucose.service').getWriteStats();
  } catch (_) {
    glucoseWrites = null;
  }
  return {
    inFlight: overload?.getInFlight?.() ?? null,
    maxInFlight: overload?.getMaxInFlight?.() ?? null,
    pool: poolStats(),
    wsConnections: getActiveConnectionCount(),
    alertQueueBacklog,
    glucoseWrites,
  };
}

router.get('/metrics', authorizeMetrics, async (req, res, next) => {
  try {
    res.json(snapshot(await collectExtras(req)));
  } catch (err) {
    next(err);
  }
});

/** Prometheus text exposition (same auth as /metrics). */
router.get('/metrics/prometheus', authorizeMetrics, async (req, res, next) => {
  try {
    const snap = snapshot(await collectExtras(req));
    const lines = [];
    const num = (n) => (Number.isFinite(Number(n)) ? Number(n) : 0);
    lines.push('# HELP cgm_http_requests_total Total HTTP requests');
    lines.push('# TYPE cgm_http_requests_total counter');
    lines.push(`cgm_http_requests_total ${num(snap.http?.requestsTotal)}`);
    lines.push('# HELP cgm_http_success_total Successful HTTP requests');
    lines.push('# TYPE cgm_http_success_total counter');
    lines.push(`cgm_http_success_total ${num(snap.http?.requestsSuccess)}`);
    lines.push('# HELP cgm_http_failed_total Failed HTTP requests');
    lines.push('# TYPE cgm_http_failed_total counter');
    lines.push(`cgm_http_failed_total ${num(snap.http?.requestsFailed)}`);
    lines.push('# HELP cgm_http_latency_ms Request latency');
    lines.push('# TYPE cgm_http_latency_ms summary');
    lines.push(
      `cgm_http_latency_ms{quantile="0.5"} ${num(snap.http?.latencyMs?.p50)}`,
    );
    lines.push(
      `cgm_http_latency_ms{quantile="0.95"} ${num(snap.http?.latencyMs?.p95)}`,
    );
    lines.push(
      `cgm_http_latency_ms{quantile="0.99"} ${num(snap.http?.latencyMs?.p99)}`,
    );
    lines.push('# HELP cgm_db_pool_total Pool connections');
    lines.push('# TYPE cgm_db_pool_total gauge');
    const poolTotal =
      snap.database?.pool?.totalConnections ??
      snap.database?.pool?.connectionLimit ??
      snap.database?.pool?.total ??
      0;
    lines.push(`cgm_db_pool_total ${num(poolTotal)}`);
    lines.push('# HELP cgm_alert_queue_backlog AlertQueue pending/failed/processing');
    lines.push('# TYPE cgm_alert_queue_backlog gauge');
    lines.push(
      `cgm_alert_queue_backlog ${num(snap.notifications?.queueBacklog)}`,
    );
    lines.push('# HELP cgm_ws_connections Active WebSocket connections');
    lines.push('# TYPE cgm_ws_connections gauge');
    lines.push(
      `cgm_ws_connections ${num(snap.websocket?.activeConnections)}`,
    );
    lines.push('# HELP cgm_notify_pending In-process notify queue depth');
    lines.push('# TYPE cgm_notify_pending gauge');
    lines.push(
      `cgm_notify_pending ${num(snap.glucoseWrites?.pendingNotifies)}`,
    );
    lines.push('# HELP cgm_notify_dropped_queue_full Notify drops due to full queue');
    lines.push('# TYPE cgm_notify_dropped_queue_full counter');
    lines.push(
      `cgm_notify_dropped_queue_full ${num(snap.glucoseWrites?.notifyDroppedQueueFull)}`,
    );
    res.type('text/plain; version=0.0.4').send(`${lines.join('\n')}\n`);
  } catch (err) {
    next(err);
  }
});

module.exports = router;
