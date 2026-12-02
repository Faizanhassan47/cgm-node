'use strict';

const { ping } = require('../config/db');

function health(_req, res) {
  res.json({ status: 'ok', service: 'cgm-new-node' });
}

function live(_req, res) {
  res.json({ status: 'live' });
}

async function ready(_req, res) {
  await ping();
  res.json({ status: 'ready', database: true });
}

module.exports = { health, live, ready };