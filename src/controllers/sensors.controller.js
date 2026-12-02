'use strict';

const sensorsService = require('../services/sensors.service');

async function active(req, res) {
  res.json(await sensorsService.active(req.user.sub));
}

async function start(req, res) {
  res.json(await sensorsService.start(req.user.sub, req.body || {}));
}

async function stop(req, res) {
  res.json(await sensorsService.stop(req.user.sub));
}

async function calibrate(req, res) {
  res.json(await sensorsService.calibrate(req.user.sub, req.body || {}));
}

module.exports = { active, start, stop, calibrate };