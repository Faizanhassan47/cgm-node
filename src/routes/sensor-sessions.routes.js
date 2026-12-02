'use strict';

const express = require('express');
const ctrl = require('../controllers/sensor-sessions.controller');
const { requireAuth, requireActiveUser } = require('../middlewares/auth');
const { asyncHandler } = require('../middlewares/errors');

const router = express.Router();
router.use(requireAuth, requireActiveUser);

router.post('/activate', asyncHandler(ctrl.activate));
router.get('/session', asyncHandler(ctrl.session));
router.post('/ready', asyncHandler(ctrl.ready));

module.exports = router;
