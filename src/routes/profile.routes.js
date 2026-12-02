'use strict';

const express = require('express');
const ctrl = require('../controllers/profile.controller');
const { requireAuth, requireActiveUser } = require('../middlewares/auth');
const { asyncHandler } = require('../middlewares/errors');

const router = express.Router();
router.use(requireAuth, requireActiveUser);

router.get('/', asyncHandler(ctrl.getProfile));
router.put('/', asyncHandler(ctrl.updateProfile));
router.get('/picture', asyncHandler(ctrl.getPicture));
router.post('/picture', ctrl.upload.single('file'), asyncHandler(ctrl.uploadPicture));

module.exports = router;