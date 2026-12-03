'use strict';

const express = require('express');
const ctrl = require('../controllers/health.controller');
const { asyncHandler } = require('../middlewares/errors');

const router = express.Router();

/** Lightweight liveness — safe to mount before heavy middleware. */
const liveRouter = express.Router();
liveRouter.get('/health', ctrl.health);
liveRouter.get('/health/live', ctrl.live);

/** Readiness — requires DB; mount after core stack. */
router.get('/health/ready', asyncHandler(ctrl.ready));

module.exports = router;
module.exports.liveRouter = liveRouter;
