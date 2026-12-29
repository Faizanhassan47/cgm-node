'use strict';

const multer = require('multer');
const adminService = require('../services/admin.service');
const familyService = require('../services/family.service');
const inventoryService = require('../services/inventory.service');
const { HttpError } = require('../middlewares/errors');

const inventoryUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
});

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

async function updateUserProfile(req, res) {
  res.json(await adminService.updateUserProfile(req.params.id, req.body || {}));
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

async function listSensorGlucoseSeries(req, res) {
  res.json(
    await adminService.listSensorGlucoseSeries({
      userId: req.query.userId,
      sensorId: req.query.sensorId,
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

async function listInventory(req, res) {
  res.json(
    await inventoryService.listInventory({
      q: req.query.q,
      page: req.query.page,
      pageSize: req.query.pageSize,
      filter: req.query.filter,
    }),
  );
}

async function createInventory(req, res) {
  const result = await inventoryService.createInventory(req.body || {});
  res.status(201).json(result);
}

function receiveInventoryFile(req, res, next) {
  inventoryUpload.single('file')(req, res, (err) => {
    if (!err) return next();
    if (err.code === 'LIMIT_FILE_SIZE') {
      return next(new HttpError(400, 'The file must be 5 MB or smaller.'));
    }
    return next(new HttpError(400, err.message || 'Could not read the upload.'));
  });
}

async function bulkCreateInventory(req, res) {
  res.status(201).json(await inventoryService.bulkCreateInventory(req.file));
}

module.exports = {
  stats,
  listUsers,
  getUser,
  createUser,
  resetPassword,
  updateUserRole,
  updateUserProfile,
  listSensors,
  listDevices,
  listRecentGlucose,
  listSensorGlucoseSeries,
  listActivityLogs,
  listFamilyData,
  listInventory,
  createInventory,
  receiveInventoryFile,
  bulkCreateInventory,
};
