'use strict';

const sessions = require('../services/sensor-sessions.service');

async function activate(req, res) {
  res.json(await sessions.activate(req.user.sub, req.body || {}));
}

async function session(req, res) {
  res.json(await sessions.currentSession(req.user.sub));
}

async function ready(req, res) {
  res.json(await sessions.markReady(req.user.sub, req.body || {}));
}

async function requestUnpairOtp(req, res) {
  res.json(await sessions.requestUnpairOtp(req.user.sub));
}

async function permanentlyUnpair(req, res) {
  res.json(await sessions.permanentlyUnpair(req.user.sub, req.body || {}));
}

module.exports = {
  activate,
  session,
  ready,
  requestUnpairOtp,
  permanentlyUnpair,
};
