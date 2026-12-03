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

router.get('/metrics', authorizeMetrics, async (req, res, next) => {
  try {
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
    res.json(
      snapshot({
        inFlight: overload?.getInFlight?.() ?? null,
        maxInFlight: overload?.getMaxInFlight?.() ?? null,
        pool: poolStats(),
        wsConnections: getActiveConnectionCount(),
        alertQueueBacklog,
      }),
    );
  } catch (err) {
    next(err);
  }
});

module.exports = router;
