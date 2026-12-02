'use strict';

const devicesService = require('../services/devices.service');

async function list(req, res) {
  res.json(await devicesService.list(req.user.sub));
}

async function one(req, res) {
  res.json(await devicesService.one(req.user.sub, Number(req.params.id)));
}

async function register(req, res) {
  res.json(await devicesService.register(req.user.sub, req.body || {}));
}

async function updateStatus(req, res) {
  res.json(
    await devicesService.updateStatus(req.user.sub, Number(req.params.id), req.body || {}),
  );
}

async function remove(req, res) {
  await devicesService.remove(req.user.sub, Number(req.params.id));
  res.status(204).end();
}

module.exports = { list, one, register, updateStatus, remove };