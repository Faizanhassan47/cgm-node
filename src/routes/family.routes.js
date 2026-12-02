'use strict';

const express = require('express');
const ctrl = require('../controllers/family.controller');
const { requireAuth, requireActiveUser } = require('../middlewares/auth');
const { asyncHandler } = require('../middlewares/errors');

const router = express.Router();
router.use(requireAuth, requireActiveUser);

router.get('/', asyncHandler(ctrl.getFamily));
router.get('/members', asyncHandler(ctrl.members));
router.post('/create', asyncHandler(ctrl.create));
router.post('/join', asyncHandler(ctrl.join));
router.post('/leave', asyncHandler(ctrl.leave));
router.delete('/', asyncHandler(ctrl.deleteFamily));
router.put('/thresholds', asyncHandler(ctrl.setThresholds));
router.put('/members/:targetUserId/alerts', asyncHandler(ctrl.setAlerts));
router.put('/members/:targetUserId/role', asyncHandler(ctrl.setRole));
router.delete('/members/:targetUserId', asyncHandler(ctrl.removeMember));
router.post('/notify', asyncHandler(ctrl.notify));
router.get('/weekly-report', asyncHandler(ctrl.weeklyReport));
router.get('/members/:targetUserId/report-summary', asyncHandler(ctrl.memberReport));

module.exports = router;