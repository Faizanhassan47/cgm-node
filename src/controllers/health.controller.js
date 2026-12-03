'use strict';

const { ping } = require('../config/db');

// Precomputed bodies — avoid per-request JSON.stringify under load tests.
const HEALTH_BODY = Buffer.from(
  JSON.stringify({ status: 'ok', service: 'cgm-new-node' }),
);
const LIVE_BODY = Buffer.from(JSON.stringify({ status: 'live' }));
const JSON_TYPE = 'application/json; charset=utf-8';

function sendFixed(res, body, status = 200) {
  res.statusCode = status;
  res.setHeader('Content-Type', JSON_TYPE);
  res.setHeader('Content-Length', body.length);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.end(body);
}

function health(_req, res) {
  sendFixed(res, HEALTH_BODY);
}

function live(_req, res) {
  sendFixed(res, LIVE_BODY);
}

async function ready(_req, res) {
  await ping();
  res.json({ status: 'ready', database: true });
}

module.exports = { health, live, ready };
