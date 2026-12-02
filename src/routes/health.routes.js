'use strict';

const express = require('express');
const ctrl = require('../controllers/health.controller');
const { asyncHandler } = require('../middlewares/errors');

const router = express.Router();

router.get('/health', ctrl.health);
router.get('/health/live', ctrl.live);
router.get('/health/ready', asyncHandler(ctrl.ready));

module.exports = router;