'use strict';

const adminService = require('../services/admin.service');
const familyService = require('../services/family.service');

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
  const result = await adminService.createUser(req.body || {});
  res.status(result.updated ? 200 : 201).json(result);
}

async function resetPassword(req, res) {
  res.json(await adminService.resetPassword(req.params.id));
}

async function updateUserRole(req, res) {
  res.json(
    await adminService.updateUserRole(
      req.params.id,
      req.body || {},
      req.user?.id ?? req.user?.sub,
    ),
  );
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
      userId: req.query.userId,
      sensorId: req.query.sensorId,
      q: req.query.q,
      date: req.query.date,
      dateFrom: req.query.dateFrom,
      dateTo: req.query.dateTo,
    }),
  );
}

async function listActivityLogs(req, res) {
  res.json(
    await adminService.listActivityLogs({
      page: req.query.page,
      pageSize: req.query.pageSize,
      userId: req.query.userId,
      date: req.query.date,
      category: req.query.category,
      q: req.query.q,
    }),
  );
}

async function listFamilyData(req, res) {
  res.json(
    await familyService.listFamilyData({
      q: req.query.q,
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
  updateUserRole,
  listSensors,
  listDevices,
  listRecentGlucose,
  listActivityLogs,
  listFamilyData,
};
