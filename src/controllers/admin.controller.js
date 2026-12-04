'use strict';

const adminService = require('../services/admin.service');

async function stats(_req, res) {
  res.json(await adminService.stats());
}

async function listUsers(req, res) {
  res.json(
    await adminService.listUsers({
      q: req.query.q,
      page: req.query.page,
      pageSize: req.query.pageSize,
    }),
  );
}

async function getUser(req, res) {
  res.json(await adminService.getUser(req.params.id));
}

async function createUser(req, res) {
  res.status(201).json(await adminService.createUser(req.body || {}));
}

async function resetPassword(req, res) {
  res.json(await adminService.resetPassword(req.params.id, req.body || {}));
}

async function listSensors(req, res) {
  res.json(
    await adminService.listSensors({
      q: req.query.q,
      page: req.query.page,
      pageSize: req.query.pageSize,
    }),
  );
}

async function listDevices(req, res) {
  res.json(
    await adminService.listDevices({
      q: req.query.q,
      page: req.query.page,
      pageSize: req.query.pageSize,
    }),
  );
}

async function listRecentGlucose(req, res) {
  res.json(
    await adminService.listRecentGlucose({
      page: req.query.page,
      pageSize: req.query.pageSize,
    }),
  );
}

module.exports = {
  stats,
  listUsers,
  getUser,
  createUser,
  resetPassword,
  listSensors,
  listDevices,
  listRecentGlucose,
};
