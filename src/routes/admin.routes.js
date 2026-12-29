'use strict';

const express = require('express');
const ctrl = require('../controllers/admin.controller');
const {
  requireAuth,
  requireActiveUser,
  requireAdmin,
} = require('../middlewares/auth');
const { asyncHandler } = require('../middlewares/errors');
const { adminValidators } = require('../middlewares/validate');

const router = express.Router();

router.use(requireAuth, requireActiveUser, requireAdmin);

router.get('/stats', asyncHandler(ctrl.stats));
router.get('/users', asyncHandler(ctrl.listUsers));
router.get('/users/:id', asyncHandler(ctrl.getUser));
router.post(
  '/users',
  ...adminValidators.createUser,
  asyncHandler(ctrl.createUser),
);
router.post(
  '/users/:id/reset-password',
  ...adminValidators.resetPassword,
  asyncHandler(ctrl.resetPassword),
);
router.patch(
  '/users/:id/role',
  ...adminValidators.updateRole,
  asyncHandler(ctrl.updateUserRole),
);
router.patch('/users/:id/profile', asyncHandler(ctrl.updateUserProfile));
router.get('/sensors', asyncHandler(ctrl.listSensors));
router.get('/devices', asyncHandler(ctrl.listDevices));
router.get('/glucose/series', asyncHandler(ctrl.listSensorGlucoseSeries));
router.get('/glucose', asyncHandler(ctrl.listRecentGlucose));
router.get('/family-data', asyncHandler(ctrl.listFamilyData));
router.get('/logs', asyncHandler(ctrl.listActivityLogs));
router.get('/inventory', asyncHandler(ctrl.listInventory));
router.post(
  '/inventory',
  ...adminValidators.createInventory,
  asyncHandler(ctrl.createInventory),
);
router.post(
  '/inventory/bulk',
  ctrl.receiveInventoryFile,
  asyncHandler(ctrl.bulkCreateInventory),
);

module.exports = router;
