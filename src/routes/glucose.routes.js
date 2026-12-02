'use strict';

const express = require('express');
const ctrl = require('../controllers/glucose.controller');
const { requireAuth, requireActiveUser } = require('../middlewares/auth');
const { asyncHandler } = require('../middlewares/errors');

const router = express.Router();
router.use(requireAuth, requireActiveUser);

router.post('/measurement', asyncHandler(ctrl.saveMeasurement));
router.post('/sync-bulk', asyncHandler(ctrl.syncBulk));
router.get('/history', asyncHandler(ctrl.history));
router.get('/summary', asyncHandler(ctrl.summary));
router.get('/latest', asyncHandler(ctrl.latest));

module.exports = router;