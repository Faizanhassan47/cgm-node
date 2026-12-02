'use strict';

const glucoseService = require('../services/glucose.service');

async function saveMeasurement(req, res) {
  res.json(await glucoseService.saveMeasurement(req.user.sub, req.body || {}));
}

async function syncBulk(req, res) {
  res.json(await glucoseService.syncBulk(req.user.sub, req.body || {}));
}

async function history(req, res) {
  res.json(await glucoseService.history(req.user.sub, req.query || {}));
}

async function summary(req, res) {
  res.json(await glucoseService.summary(req.user.sub, req.query || {}));
}

async function latest(req, res) {
  res.json(await glucoseService.latest(req.user.sub, req.query || {}));
}

module.exports = { saveMeasurement, syncBulk, history, summary, latest };