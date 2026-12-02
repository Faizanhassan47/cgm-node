'use strict';

const express = require('express');
const ctrl = require('../controllers/notification-endpoints.controller');
const { requireAuth, requireActiveUser } = require('../middlewares/auth');
const { asyncHandler } = require('../middlewares/errors');

const router = express.Router();

router.get('/status', asyncHandler(ctrl.status));
router.use(requireAuth, requireActiveUser);
router.get('/', asyncHandler(ctrl.list));
router.post('/', asyncHandler(ctrl.save));
router.delete('/:id', asyncHandler(ctrl.remove));

module.exports = router;
