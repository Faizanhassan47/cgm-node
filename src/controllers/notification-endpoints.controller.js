'use strict';

const pushService = require('../services/push.service');
const firebase = require('../services/firebase.service');

async function list(req, res) {
  res.json(await pushService.listEndpoints(req.user.sub));
}

async function save(req, res) {
  res.status(201).json(await pushService.upsertEndpoint(req.user.sub, req.body || {}));
}

async function remove(req, res) {
  res.json(await pushService.deleteEndpoint(req.user.sub, Number(req.params.id)));
}

async function status(_req, res) {
  res.json(firebase.status());
}

module.exports = { list, save, remove, status };
