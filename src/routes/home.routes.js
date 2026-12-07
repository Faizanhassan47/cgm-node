'use strict';

const express = require('express');
const ctrl = require('../controllers/home.controller');
const { requireAuth, requireActiveUser } = require('../middlewares/auth');
const { asyncHandler } = require('../middlewares/errors');

const router = express.Router();
router.use(requireAuth, requireActiveUser);

router.get('/dashboard', asyncHandler(ctrl.dashboard));

module.exports = router;
