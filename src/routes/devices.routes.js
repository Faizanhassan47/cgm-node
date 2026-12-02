'use strict';

const express = require('express');
const ctrl = require('../controllers/devices.controller');
const { requireAuth, requireActiveUser } = require('../middlewares/auth');
const { asyncHandler } = require('../middlewares/errors');

const router = express.Router();
router.use(requireAuth, requireActiveUser);

router.get('/', asyncHandler(ctrl.list));
router.get('/:id', asyncHandler(ctrl.one));
router.post('/register', asyncHandler(ctrl.register));
router.put('/:id', asyncHandler(ctrl.updateStatus));
router.put('/:id/status', asyncHandler(ctrl.updateStatus));
router.delete('/:id', asyncHandler(ctrl.remove));

module.exports = router;