'use strict';

const express = require('express');
const ctrl = require('../controllers/sensors.controller');
const { requireAuth, requireActiveUser } = require('../middlewares/auth');
const { asyncHandler } = require('../middlewares/errors');

const router = express.Router();
router.use(requireAuth, requireActiveUser);

router.get('/active', asyncHandler(ctrl.active));
router.post('/start', asyncHandler(ctrl.start));
router.post('/stop', asyncHandler(ctrl.stop));
router.post('/calibrate', asyncHandler(ctrl.calibrate));

module.exports = router;